import CoreGraphics
import Darwin
import Foundation
import ImageIO

struct HostRequest: Sendable {
    let method: String
    let path: String
    let body: Data
    let local: Bool
    let direct: Bool
    let directToken: String?
    let clientIP: String?
    let hostHeader: String?
    let query: [String: String]

    init(
        method: String,
        path: String,
        body: Data,
        local: Bool,
        direct: Bool,
        directToken: String?,
        clientIP: String?,
        hostHeader: String?,
        query: [String: String] = [:]
    ) {
        self.method = method
        self.path = path
        self.body = body
        self.local = local
        self.direct = direct
        self.directToken = directToken
        self.clientIP = clientIP
        self.hostHeader = hostHeader
        self.query = query
    }
}

struct HostResponse: Sendable {
    let status: Int
    let headers: [String: String]
    var body = Data()
    var file: HTTPFileBody?

    init(status: Int, headers: [String: String], body: Data = Data(), file: HTTPFileBody? = nil) {
        self.status = status
        self.headers = headers
        self.body = body
        self.file = file
    }

    @inline(never)
    init(status: Int, type: String, body: Data, extraHeaders: [String: String] = [:]) {
        var headers: [String: String] = [
            "content-type": type,
            "cache-control": "no-store",
            "x-frame-options": "DENY",
            "x-content-type-options": "nosniff"
        ]
        for (key, value) in extraHeaders {
            headers[key.lowercased()] = value
        }
        self.status = status
        self.headers = headers
        self.body = body
    }

    @inline(never)
    static func json(_ value: Any, status: Int = 200, extraHeaders: [String: String] = [:]) throws -> Self {
        Self(status: status, type: "application/json", body: try JSONSerialization.data(withJSONObject: value), extraHeaders: extraHeaders)
    }

    @inline(never)
    static func error(_ message: String, status: Int, code: String? = nil, authRequired: Bool = false) -> Self {
        var fields: [String: Any] = ["error": message]
        if let code { fields["code"] = code }
        if authRequired { fields["authRequired"] = true }
        return Self(status: status, type: "application/json", body: (try? JSONSerialization.data(withJSONObject: fields)) ?? Data())
    }
}

actor HostHTTPServer {
    typealias Handler = @Sendable (HostRequest) async throws -> HostResponse
    typealias UploadCreator = @Sendable (String, String, String?, String?, Bool, String?) async throws -> (url: URL, handle: FileHandle?, relativePath: String, releaseLease: (@Sendable () -> Void)?)
    typealias DownloadLookup = @Sendable (String) async -> (url: URL, name: String)?

    private let listener: TailHTTPServer
    private let pacer: HTTPTransferPacer
    private let webRoot: URL
    private let handler: Handler
    private let createUpload: UploadCreator
    private let downloadLookup: DownloadLookup
    private let appleTouchIconProvider: (@Sendable () -> Data?)?
    private var remoteOrigin: String?

    /// Thread-safe lazily-cached 180×180 PNG rendered once from `TailRemote.icns` in the app bundle.
    static let cachedAppleTouchIconPNG: Data? = {
        guard let url = Bundle.main.url(forResource: "TailRemote", withExtension: "icns") else {
            return nil
        }
        return renderAppleTouchIconPNG(from: url)
    }()

    static func renderAppleTouchIconPNG(from icnsURL: URL, size: Int = 180) -> Data? {
        guard let source = CGImageSourceCreateWithURL(icnsURL as CFURL, nil),
              let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            return nil
        }
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: size,
            height: size,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }
        ctx.interpolationQuality = .high
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: size, height: size))
        guard let scaled = ctx.makeImage(),
              let data = CFDataCreateMutable(nil, 0),
              let dest = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(dest, scaled, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }

    init(
        webRoot: URL,
        port: UInt16 = TSAccess.localPort,
        handler: @escaping Handler,
        createUpload: @escaping UploadCreator,
        downloadLookup: @escaping DownloadLookup,
        appleTouchIconProvider: (@Sendable () -> Data?)? = nil,
        pacer: HTTPTransferPacer = .shared
    ) {
        self.pacer = pacer
        self.listener = TailHTTPServer(host: "127.0.0.1", port: port, pacer: pacer)
        self.webRoot = webRoot
        self.handler = handler
        self.createUpload = createUpload
        self.downloadLookup = downloadLookup
        self.appleTouchIconProvider = appleTouchIconProvider
    }

    func setRemoteURL(_ url: URL?) { remoteOrigin = url?.absoluteString }
    func waitUntilListening() async throws { try await listener.waitUntilListening() }

    var listeningPort: UInt16? {
        get async {
            await listener.listeningPort
        }
    }

    func stop() async {
        await listener.stop()
    }

    func run() async throws {
        try await listener.run { request in await self.httpResponse(to: request) }
    }

    func configureDirect(_ config: DirectNetworkConfig) async throws {
        if config.enabled { throw PlatformError("DSH requires Tailscale Serve.", status: 403) }
    }

    // MARK: - Loopback & Tailscale Serve Handler

    private func httpResponse(to request: HTTPRequest) async -> HostResponse {
        let headers = request.headers
        // Serve passes the original authority. Never accept a public Funnel request.
        guard headers["tailscale-funnel-request"] == nil,
              let host = headers["host"] else {
            return .error("Private connection required.", status: 403)
        }
        let localAuthority = await listeningPort.map { "127.0.0.1:\($0)" }
        let local = host == localAuthority && headers["x-forwarded-for"] == nil
        let origin = (local ? "http://" : "https://") + host
        guard local || (origin == remoteOrigin && headers["x-forwarded-for"] != nil) else {
            return .error("Unknown host.", status: 403)
        }

        let clientIP = headers["x-forwarded-for"]?.split(separator: ",").last?
            .trimmingCharacters(in: .whitespaces)
        if !local {
            // Exact DSH embed path, reachable only after the Host + XFF /
            // Tailscale Serve guards above. HEAD is a capability probe only
            // (no consent, wake, content, status, or permission); GET is the
            // only framed page and the only /dsh-view entry into ConsentGate.
            if request.path == "/dsh-view" {
                if request.method == "HEAD" {
                    return await Self.dshViewHeadResponse(clientIP: clientIP)
                }
                guard request.method == "GET",
                      headers["sec-fetch-dest"] == "iframe",
                      headers["sec-fetch-mode"] == "navigate",
                      headers["referer"] == "http://127.0.0.1:3080/" else {
                    return Self.dshViewRejectionResponse()
                }
                do {
                    _ = try await ConsentGate.shared.authorize(clientIP: clientIP, allowPrompt: true, forceFresh: true)
                } catch {
                    return Self.dshViewRejectionResponse()
                }
                return await response(to: request, local: local, direct: false, origin: origin, clientIP: clientIP, hostHeader: host, dshViewEmbed: true)
            }
            let promptEligible = request.method == "GET" && request.path == "/" && headers["sec-fetch-dest"] == "document"
            let forceFresh = request.method != "GET" || request.path == "/api/files/download" || request.path == "/api/clipboard"
            do {
                _ = try await ConsentGate.shared.authorize(clientIP: clientIP, allowPrompt: promptEligible, forceFresh: forceFresh)
            } catch {
                if promptEligible {
                    return HostResponse(status: 403, type: "text/plain; charset=utf-8",
                        body: Data("未建立屏幕连接。请在被控 Mac 上确认这台设备。若刚才拒绝了请求，请等 5 分钟或在被控 Mac 上重新打开 TailRemote DSH。".utf8))
                }
                return .error("Host approval required.", status: 403)
            }
        }
        return await response(to: request, local: local, direct: false, origin: origin, clientIP: clientIP, hostHeader: host)
    }

    /// Fixed, sensitive-free rejection for the exact `/dsh-view` path only.
    /// Unlike every other path, this response carries no X-Frame-Options and
    /// allows framing solely by the local DSH page.
    private static func dshViewRejectionResponse() -> HostResponse {
        HostResponse(status: 403, headers: [
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "frame-ancestors http://127.0.0.1:3080"
        ], body: Data("未建立屏幕连接。请在被控 Mac 上确认这台设备；确认后从 DSH 专属页重新打开。".utf8))
    }

    private static func dshViewEmbedResponse(status: Int, contentType: String, body: Data) -> HostResponse {
        HostResponse(status: status, headers: [
            "content-type": contentType,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "frame-ancestors http://127.0.0.1:3080"
        ], body: body)
    }

    /// HEAD probe for the exact `/dsh-view` path. Exposes only the fixed
    /// capability marker after confirming, via live Tailscale status, that the
    /// forwarded peer is an online, non-local Tailscale device. It never enters
    /// ConsentGate, wakes the display, or reads status, content, or permissions.
    private static func dshViewHeadResponse(clientIP: String?) async -> HostResponse {
        guard let clientIP, !clientIP.isEmpty,
              let link = try? await TSAccess.link(from: clientIP),
              link.viewer.Online, !link.viewer.ID.isEmpty, !link.viewer.DNSName.isEmpty,
              link.viewer.TailscaleIPs?.contains(clientIP) == true else {
            return dshViewRejectionResponse()
        }
        return HostResponse(status: 204, headers: [
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "frame-ancestors http://127.0.0.1:3080",
            "x-dsh-screen": "inline-v1"
        ])
    }

    private func originMatches(_ actual: String?, expected: String) -> Bool {
        guard let actual else { return false }
        return actual.lowercased() == expected.lowercased()
    }

    // MARK: - Shared File & API Handlers

    private nonisolated func handleFileUpload(_ request: HTTPRequest) async -> HostResponse {
        let filename = request.headers["x-filename"] ?? "file"
        let relativePath = request.headers["x-relative-path"]
        let transferId = request.headers["x-transfer-id"]
        let isDirectory = (request.headers["x-entry-type"] ?? "").lowercased() == "directory"
        let destination = (request.headers["x-destination"] ?? "downloads").lowercased()
        let destinationPath = request.headers["x-destination-path"]
        do {
            let (targetURL, handle, storedPath, releaseLease) = try await createUpload(filename, destination, relativePath, transferId, isDirectory, destinationPath)
            defer { releaseLease?() }
            var bytesWritten: Int64 = 0
            if isDirectory || handle == nil {
                while (try await request.nextBodyChunk()) != nil {}
                return try .json([
                    "name": targetURL.lastPathComponent,
                    "path": storedPath,
                    "destination": destination,
                    "size": 0
                ])
            }
            let fileHandle = handle!
            let writeThreshold = 65536
            var pending = Data()
            do {
                while let chunk = try await request.nextBodyChunk() {
                    try await pacer.pace(bytes: chunk.count)
                    let batch: Data
                    if pending.isEmpty && chunk.count >= writeThreshold {
                        batch = chunk
                    } else {
                        pending.append(chunk)
                        guard pending.count >= writeThreshold else { continue }
                        batch = pending
                        pending = Data()
                    }
                    try await HTTPFileIO.run { try fileHandle.write(contentsOf: batch) }
                    bytesWritten += Int64(batch.count)
                }
                let tail = pending
                try await HTTPFileIO.run {
                    if !tail.isEmpty { try fileHandle.write(contentsOf: tail) }
                    try fileHandle.close()
                }
                bytesWritten += Int64(tail.count)
            } catch {
                try? await HTTPFileIO.run {
                    try? fileHandle.close()
                    try FileManager.default.removeItem(at: targetURL)
                }
                throw error
            }
            return try .json([
                "name": targetURL.lastPathComponent,
                "path": storedPath,
                "destination": destination,
                "size": bytesWritten
            ])
        } catch let error as TailHTTPConnection.FramingError {
            return .error("Invalid HTTP request body.", status: error.status)
        } catch let error as PlatformError {
            return .error(error.localizedDescription, status: error.status)
        } catch {
            return .error(error.localizedDescription, status: 500)
        }
    }

    private nonisolated func handleFileDownload(_ request: HTTPRequest) async -> HostResponse {
        guard let token = request.query["token"], !token.isEmpty,
              let entry = await downloadLookup(token),
              let body = try? await HTTPFileIO.run({ try HTTPFileBody(url: entry.url) }) else {
            return .error("File is no longer available.", status: 404)
        }
        let encoded = entry.name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? "download"
        var asciiFallback = ""
        asciiFallback.reserveCapacity(entry.name.count)
        for ch in entry.name {
            asciiFallback.append(ch.isASCII && ch != "\"" ? ch : "_")
        }
        return HostResponse(
            status: 200,
            headers: [
                "content-type": "application/octet-stream",
                "cache-control": "no-store",
                "x-frame-options": "DENY",
                "content-disposition": "attachment; filename=\"\(asciiFallback)\"; filename*=UTF-8''\(encoded)"
            ],
            file: body
        )
    }

    private static func staticResource(for path: String) -> (file: String, mime: String)? {
        if path == "/DSH-source.zip" { return ("DSH-source.zip", "application/zip") }
        if path == "/" || path.hasPrefix("/display/") {
            return ("index.html", "text/html; charset=utf-8")
        }
        // The bundle ships flat, read-only web assets.
        let file = String(path.dropFirst())
        guard !file.contains("/") else { return nil }
        switch (file as NSString).pathExtension {
        case "js": return (file, "text/javascript")
        case "css": return (file, "text/css")
        case "svg": return (file, "image/svg+xml")
        case "webmanifest": return (file, "application/manifest+json")
        case "png": return (file, "image/png")
        case "webp": return (file, "image/webp")
        default: return nil
        }
    }

    private static func inlineStatusHTML(_ body: Data, statusJSON: Data) -> Data? {
        guard let html = String(data: body, encoding: .utf8),
              let range = html.range(of: "<script"),
              let json = String(data: statusJSON, encoding: .utf8) else { return nil }
        var script = "<script>window.__trInitialStatus="
        script.reserveCapacity(json.count + 48)
        for scalar in json.unicodeScalars {
            switch scalar.value {
            case 0x3C: script += "\\u003c"
            case 0x3E: script += "\\u003e"
            case 0x26: script += "\\u0026"
            case 0x2028: script += "\\u2028"
            case 0x2029: script += "\\u2029"
            default: script.unicodeScalars.append(scalar)
            }
        }
        script += ";</script>"
        var inlined = html
        inlined.insert(contentsOf: script, at: range.lowerBound)
        return inlined.data(using: .utf8)!
    }

    private func response(to request: HTTPRequest, local: Bool, direct: Bool, origin: String, clientIP: String?, hostHeader: String?, inlineStatus: Bool = true, dshViewEmbed: Bool = false) async -> HostResponse {
        if request.path == "/api/files/upload" && request.method == "POST" {
            guard originMatches(request.headers["origin"], expected: origin) else {
                return .error("Open this action from TailRemote.", status: 403)
            }
            return await handleFileUpload(request)
        }
        if request.path == "/api/files/download" && request.method == "GET" {
            return await handleFileDownload(request)
        }
        if request.path.hasPrefix("/api/") {
            if request.method != "GET" && !originMatches(request.headers["origin"], expected: origin) {
                return .error("Open this action from TailRemote.", status: 403)
            }
            // JSON can encode each clipboard byte as a six-byte Unicode escape.
            let maxBytes = request.path == "/api/clipboard" ? (12 * 1024 * 1024 + 4096) : (512 * 1024)
            let token: String? = nil
            do {
                let input = HostRequest(
                    method: request.method,
                    path: request.path,
                    body: try await request.readBodyData(maxBytes: maxBytes),
                    local: local,
                    direct: direct,
                    directToken: token,
                    clientIP: clientIP,
                    hostHeader: hostHeader,
                    query: request.query
                )
                return try await handler(input)
            } catch HTTPBodyError.payloadTooLarge {
                return .error("Request body too large.", status: 413)
            } catch {
                return .error(error.localizedDescription, status: 400)
            }
        }

        guard request.method == "GET" || request.method == "HEAD" else {
            return .error("Method not supported.", status: 405)
        }
        // Only an authorized non-local GET /dsh-view (dshViewEmbed) maps to
        // index.html here; local requests and every other path keep the
        // original static mapping, so / and /display/... stay DENY-framed.
        let resource: (file: String, mime: String)?
        if dshViewEmbed, request.path == "/dsh-view", request.method == "GET" {
            resource = ("index.html", "text/html; charset=utf-8")
        } else {
            resource = Self.staticResource(for: request.path)
        }
        guard let resource else {
            return .error("Not found.", status: 404)
        }
        let url = webRoot.appendingPathComponent(resource.file)
        if let body = try? await HTTPFileIO.run({ try Data(contentsOf: url) }) {
            if resource.file == "index.html", request.method == "GET", inlineStatus,
               let statusResp = try? await handler(HostRequest(
                   method: "GET",
                   path: "/api/status",
                   body: Data(),
                   local: local,
                   direct: direct,
                   directToken: nil,
                   clientIP: clientIP,
                   hostHeader: hostHeader
               )),
               statusResp.status == 200,
               let inlined = Self.inlineStatusHTML(body, statusJSON: statusResp.body) {
                if dshViewEmbed {
                    return Self.dshViewEmbedResponse(status: 200, contentType: resource.mime, body: inlined)
                }
                return HostResponse(status: 200, type: resource.mime, body: inlined, extraHeaders: ["Cache-Control": "no-store"])
            }
            if dshViewEmbed {
                return Self.dshViewEmbedResponse(status: 200, contentType: resource.mime, body: body)
            }
            return HostResponse(status: 200, type: resource.mime, body: body)
        }
        if resource.file == "icon-180.png", let png = appleTouchIconProvider?() ?? Self.cachedAppleTouchIconPNG {
            return HostResponse(status: 200, type: "image/png", body: png, extraHeaders: [
                "Cache-Control": "public, max-age=86400"
            ])
        }
        return .error("Web resource not found.", status: 404)
    }
}
