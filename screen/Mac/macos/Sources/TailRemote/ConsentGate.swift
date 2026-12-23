import AppKit
import Foundation

/// DSH edition: explicit, visible, per-run consent for remote screen sharing.
///
/// Rules enforced here:
/// - Nothing remote is served until the owner clicks "allow" on this Mac.
/// - The first remote device may trigger a prompt ONLY from GET / (the caller
///   decides prompt eligibility); every other request is allowlist-checked.
/// - Identity always comes from the tail of X-Forwarded-For resolved through
///   TSAccess.link(from:) (live `tailscale status`), cached briefly for cheap
///   reads and re-resolved live for mutating requests.
/// - At most one device is authorized, for this process run only.
///   Denial / timeout / window close = rejection; nothing wakes the display.
enum ConsentGateError: LocalizedError, Equatable {
    case identityUnavailable
    case notAuthorized
    case denied
    case rateLimited

    var errorDescription: String? {
        switch self {
        case .identityUnavailable:
            return "DSH: could not identify the viewing device on Tailscale."
        case .notAuthorized:
            return "DSH: device not authorized on this Mac."
        case .denied:
            return "DSH: authorization denied on this Mac."
        case .rateLimited:
            return "DSH: authorization prompt rate limited."
        }
    }
}

@MainActor
final class ConsentGate: NSObject {
    static let shared = ConsentGate()

    private let cacheTTL: TimeInterval = 15
    private let promptTimeout: TimeInterval = 60
    private let promptCooldown: TimeInterval = 20
    private let denialCooldown: TimeInterval = 300

    private var authorizedNodeID: String?
    private var authorizedDeviceName: String?
    private var sharingStopped = false
    private var cache: [String: (node: TSAccess.Node, expiresAt: Date)] = [:]
    private var lastPromptAt: Date = .distantPast
    private var deniedUntil: [String: Date] = [:]

    private var pendingAlert: NSAlert?
    private var pendingContinuation: CheckedContinuation<Bool, Never>?
    private var promptTimeoutTask: Task<Void, Never>?

    var authorizedSummary: String? { authorizedDeviceName }
    private var screenComponentMode: Bool { DSHScreenComponent.isEnabled }
    func permits(_ node: TSAccess.Node) -> Bool {
        !sharingStopped && node.Online && authorizedNodeID == node.ID && !node.ID.isEmpty
    }

    private override init() {
        super.init()
    }

    /// Startup explanation shown right after the owner double-clicks the app.
    /// Default button is the reject/quit action; nothing auto-agrees.
    func awaitLocalStartupConsent() async -> Bool {
        if screenComponentMode {
            return await askUser(
                message: "DSH 内置屏幕组件请求启动",
                informative: "这是 DSH 插件内置的 TailRemote 屏幕组件，由本机 DSH 启动。通过 Tailscale 私网接收请求，不开放公网，不会自动授予任何系统权限。\n\n本次运行只允许一台经身份校验的设备，您还需要在这台 Mac 上核对并允许具体设备。\n\n关闭方法：点「退出」拒绝并结束本次启动；启动后可从菜单栏点「停止共享并退出」，或由 DSH 关闭本组件，立即结束共享。",
                rejectTitle: "退出",
                allowTitle: "接收连接请求",
                timeout: nil)
        }
        return await askUser(
            message: "允许其他设备请求控制这台 Mac？",
            informative: "将通过 Tailscale 私网接收请求，不开放公网。您还需要在这台 Mac 上核对并允许具体设备。\n\n本次运行只允许一台设备。可在菜单栏退出 TailRemote DSH，立即结束共享。",
            rejectTitle: "退出",
            allowTitle: "接收连接请求",
            timeout: nil)
    }

    /// Central gate for every non-local data request. Only the top-level
    /// viewer or the dedicated DSH frame may prompt. `forceFresh` re-resolves identity
    /// through the Tailscale CLI instead of using the short-lived cache.
    func authorize(clientIP: String?, allowPrompt: Bool, forceFresh: Bool) async throws -> TSAccess.Node {
        let ip = clientIP?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !ip.isEmpty, !sharingStopped else { throw ConsentGateError.identityUnavailable }
        guard authorizedNodeID != nil || (allowPrompt && pendingAlert == nil) else { throw ConsentGateError.notAuthorized }
        let node = try await resolve(clientIP: ip, forceFresh: forceFresh)
        guard !sharingStopped else { throw ConsentGateError.notAuthorized }
        if let authorizedNodeID {
            guard authorizedNodeID == node.ID else { throw ConsentGateError.notAuthorized }
            return node
        }
        guard allowPrompt, pendingAlert == nil else { throw ConsentGateError.notAuthorized }

        let now = Date()
        if let until = deniedUntil[node.ID], until > now {
            throw ConsentGateError.denied
        }
        if now.timeIntervalSince(lastPromptAt) < promptCooldown {
            throw ConsentGateError.rateLimited
        }
        lastPromptAt = now

        let deviceName = node.DNSName.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let approved = await askUser(
            message: screenComponentMode ? "DSH 内置屏幕组件：允许远程控制本机？" : "允许远程控制本机？",
            informative: screenComponentMode
                ? "设备「\(deviceName)」(\(ip)) 请求打开 DSH 内置屏幕组件（TailRemote DSH）。\n\n允许后：本次运行内、屏幕键鼠及文件、剪贴板、退出即停。仅此设备在其身份被重新校验时可用。\n\n拒绝或超时（60 秒无响应）：不亮屏、不建会话、不提供界面。关闭方法：点「拒绝」，或在菜单栏点「停止共享并退出」。"
                : "设备「\(deviceName)」(\(ip)) 请求打开 TailRemote DSH。\n\n允许后：本次运行内、屏幕键鼠及文件、剪贴板、退出即停。仅此设备在其身份被重新校验时可用。\n\n拒绝或超时：不亮屏、不建会话、不提供界面。60 秒无响应视为拒绝。",
            rejectTitle: "拒绝",
            allowTitle: "允许",
            timeout: promptTimeout)

        if approved {
            let verified = try await resolve(clientIP: ip, forceFresh: true)
            guard !sharingStopped, !Task.isCancelled, authorizedNodeID == nil,
                  verified.ID == node.ID, verified.DNSName == node.DNSName else { throw ConsentGateError.notAuthorized }
            authorizedNodeID = verified.ID
            authorizedDeviceName = deviceName
            return verified
        }
        deniedUntil[node.ID] = Date().addingTimeInterval(denialCooldown)
        throw ConsentGateError.denied
    }

    /// Immediately stop the current sharing run: drop authorization, cancel any
    /// pending prompt, and refuse all later remote requests until relaunch.
    func clearAuthorization() {
        authorizedNodeID = nil
        authorizedDeviceName = nil
        sharingStopped = true
        cache.removeAll()
        deniedUntil.removeAll()
        lastPromptAt = .distantPast
        finishPrompt(false)
    }

    private func resolve(clientIP: String, forceFresh: Bool) async throws -> TSAccess.Node {
        if !forceFresh, let hit = cache[clientIP], hit.expiresAt > Date() {
            return hit.node
        }
        let link = try await TSAccess.link(from: clientIP)
        guard link.viewer.Online, !link.viewer.ID.isEmpty, !link.viewer.DNSName.isEmpty,
              link.viewer.TailscaleIPs?.contains(clientIP) == true else { throw ConsentGateError.notAuthorized }
        cache[clientIP] = (link.viewer, Date().addingTimeInterval(cacheTTL))
        return link.viewer
    }

    // MARK: - Visible prompt (default-deny, no app activation / focus steal)

    private func askUser(
        message: String,
        informative: String,
        rejectTitle: String,
        allowTitle: String,
        timeout: TimeInterval?
    ) async -> Bool {
        guard pendingContinuation == nil, pendingAlert == nil, !sharingStopped else { return false }

        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = message
        alert.informativeText = informative
        let rejectButton = alert.addButton(withTitle: rejectTitle)
        rejectButton.keyEquivalent = "\u{1B}"
        rejectButton.tag = 0
        let allowButton = alert.addButton(withTitle: allowTitle)
        allowButton.tag = 1
        for button in [rejectButton, allowButton] {
            button.target = self
            button.action = #selector(promptButtonClicked(_:))
        }
        pendingAlert = alert
        let window = alert.window
        window.isReleasedWhenClosed = false
        window.level = .floating
        window.center()
        NotificationCenter.default.addObserver(
            self, selector: #selector(promptWindowWillClose(_:)),
            name: NSWindow.willCloseNotification, object: window)

        if let timeout {
            promptTimeoutTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(timeout))
                guard !Task.isCancelled else { return }
                self?.finishPrompt(false)
            }
        }

        // Deliberately no NSApp.activate: the floating panel is visible above
        // normal windows but never steals keyboard focus or auto-clicks.
        window.makeKeyAndOrderFront(nil)

        return await withCheckedContinuation { continuation in
            pendingContinuation = continuation
        }
    }

    private func finishPrompt(_ approved: Bool) {
        guard pendingContinuation != nil || pendingAlert != nil else { return }
        promptTimeoutTask?.cancel()
        promptTimeoutTask = nil
        NotificationCenter.default.removeObserver(self, name: NSWindow.willCloseNotification, object: pendingAlert?.window)
        let window = pendingAlert?.window
        pendingAlert = nil
        window?.orderOut(nil)
        let main = pendingContinuation
        pendingContinuation = nil
        main?.resume(returning: approved)
    }

    @objc private func promptButtonClicked(_ sender: NSButton) {
        finishPrompt(sender.tag == 1)
    }

    @objc private func promptWindowWillClose(_ notification: Notification) {
        finishPrompt(false)
    }
}
