#include "media/WgcTrayBridge.h"
#include "cli/Cli.h"
#include "Host.h"
#include "I18n.h"
#include "Json.h"
#include "Service.h"
#include "DirectNetwork.h"
#include "Tailnet.h"
#include "updater/Updater.h"
#include "VirtualDisplay.h"
#include "WinFs.h"
#include <windows.h>
#include <winhttp.h>
#include <objbase.h>
#include <shellapi.h>
#include <roapi.h>
#include <cstring>
#include <functional>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

namespace tv {
int runPanel(HINSTANCE instance, std::wstring_view cmdLine, int show);
}
namespace installer {
int runInstaller(HINSTANCE instance, int show);
}

namespace {
std::atomic_bool quitting = false;
HANDLE stopEvent = nullptr;
// ===== DSH 组件模式（2026-12-23）=====
// 仅当环境变量 DSH_SCREEN_COMPONENT=1、无命令行参数、且 stdin/stdout 均为匿名管道时进入此模式
// （JS 插件以 stdio:pipe 无参 spawn 本程序）。普通手动启动（双击/托盘/--host/服务）不设此变量，
// 行为与原版完全一致。此模式下：仍显示机主确认框、仍建托盘窗口（可见），但绝不：
//   安装/启动 Windows 服务、写入自启、自动打开面板并重定向已有会话、关闭已有托盘/主机实例、
//   打开第二个监听端口（直连已启用时直接拒绝）、在已有实例存在时抢占 17581。
// 父管道 stdin 出现 EOF（父进程关闭管道或退出）即触发退出；确认框选“否”或关闭托盘窗口亦退出。
std::atomic_bool dshPipeEof{false};
std::atomic<HWND> dshTrayWindow{nullptr};
void dshMarker(const char* text) {
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!out || out == INVALID_HANDLE_VALUE) return;
    DWORD written = 0;
    WriteFile(out, text, static_cast<DWORD>(std::strlen(text)), &written, nullptr);
}
const std::function<void(tv::ComponentState)> dshState = [](tv::ComponentState state) {
    switch (state) {
        case tv::ComponentState::Starting: dshMarker("DSH_SCREEN:starting\n"); break;
        case tv::ComponentState::PrivateEntryReady: dshMarker("DSH_SCREEN:ready\n"); break;
        case tv::ComponentState::Offline: dshMarker("DSH_SCREEN:error\n"); break;
    }
};
bool dshStdHandleIsPipe(DWORD which) {
    HANDLE h = GetStdHandle(which);
    return h && h != INVALID_HANDLE_VALUE && GetFileType(h) == FILE_TYPE_PIPE;
}
void dshSignalPipeEof() {
    if (dshPipeEof.exchange(true)) return;
    quitting = true;
    HWND w = dshTrayWindow.load();
    if (w) PostMessageW(w, WM_CLOSE, 0, 0);
}
void dshPipeWatcher() {
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    if (!in || in == INVALID_HANDLE_VALUE) { dshSignalPipeEof(); return; }
    char buf[256];
    for (;;) {
        DWORD read = 0;
        if (!ReadFile(in, buf, sizeof(buf), &read, nullptr) || read == 0) break;
        // 父进程不向本程序写入业务数据；读到内容仅丢弃，EOF/读失败才触发退出。
    }
    dshSignalPipeEof();
}
NOTIFYICONDATAW icon{sizeof(icon)};
constexpr UINT tray = WM_APP + 1;
constexpr UINT msgStartupWarning = WM_APP + 2;
UINT taskbarCreatedMsg = 0;

std::mutex startupWarningMutex;
std::wstring startupWarningText;

struct TrayUpdateState {
    std::string state;
    std::string available;
};

std::mutex trayUpdateMutex;
TrayUpdateState trayUpdateState;

INTERNET_PORT trayApiPort() {
    static const INTERNET_PORT cached = []() -> INTERNET_PORT {
        wchar_t buf[16]{};
        DWORD n = GetEnvironmentVariableW(L"TAILREMOTE_PANEL_PORT", buf, ARRAYSIZE(buf));
        if (n > 0 && n < ARRAYSIZE(buf)) {
            wchar_t* end = nullptr;
            unsigned long v = wcstoul(buf, &end, 10);
            if (end && *end == L'\0' && v >= 1024 && v <= 65535) {
                return static_cast<INTERNET_PORT>(v);
            }
        }
        return 17581;
    }();
    return cached;
}

bool fetchTrayUpdateState(TrayUpdateState& out) {
    using HttpHandle = std::unique_ptr<void, decltype(&WinHttpCloseHandle)>;
    HttpHandle http(WinHttpOpen(L"TailRemote", WINHTTP_ACCESS_TYPE_NO_PROXY, nullptr, nullptr, 0),
                    WinHttpCloseHandle);
    if (!http) return false;
    WinHttpSetTimeouts(http.get(), 500, 500, 500, 1000);
    const INTERNET_PORT port = trayApiPort();
    HttpHandle conn(WinHttpConnect(http.get(), L"127.0.0.1", port, 0), WinHttpCloseHandle);
    if (!conn) return false;
    HttpHandle req(WinHttpOpenRequest(conn.get(), L"GET", L"/api/status", nullptr,
                                      WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, 0),
                   WinHttpCloseHandle);
    if (!req) return false;
    DWORD redirects = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    const std::wstring headers = L"Origin: http://127.0.0.1:" + std::to_wstring(port) + L"\r\n";
    if (!WinHttpSetOption(req.get(), WINHTTP_OPTION_REDIRECT_POLICY, &redirects, sizeof(redirects)) ||
        !WinHttpSendRequest(req.get(), headers.c_str(), DWORD(-1), nullptr, 0, 0, 0) ||
        !WinHttpReceiveResponse(req.get(), nullptr)) {
        return false;
    }
    DWORD status = 0, sz = sizeof(status);
    if (!WinHttpQueryHeaders(req.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                             nullptr, &status, &sz, nullptr) ||
        status != 200) {
        return false;
    }
    std::string body;
    char buf[4096];
    DWORD count = 0;
    do {
        if (quitting || !WinHttpReadData(req.get(), buf, sizeof(buf), &count) ||
            body.size() + count > 256 * 1024) {
            return false;
        }
        body.append(buf, count);
    } while (count);
    auto doc = tv::JsonDoc::parse(body);
    if (!doc) return false;
    auto u = doc.root()["update"];
    if (!u.isObject()) return false;
    out.state = u.str("state", "idle");
    out.available = u.str("available");
    return true;
}

void sleepInterruptible(DWORD ms) {
    if (stopEvent) {
        WaitForSingleObject(stopEvent, ms);
        return;
    }
    const ULONGLONG deadline = GetTickCount64() + ms;
    while (!quitting && GetTickCount64() < deadline) {
        Sleep(100);
    }
}

void pollUpdateStateLoop() {
    sleepInterruptible(2000);
    while (!quitting) {
        TrayUpdateState next;
        bool inFlight = false;
        if (fetchTrayUpdateState(next)) {
            inFlight = (next.state == "downloading" ||
                        next.state == "verifying" ||
                        next.state == "installing");
            std::lock_guard lock(trayUpdateMutex);
            trayUpdateState = std::move(next);
        }
        sleepInterruptible(inFlight ? 2000 : 15000);
    }
}

std::wstring trayUpdateLabel(std::string_view lang, const TrayUpdateState& u) {
    if (u.state == "downloading") return tv::i18n::tr(lang, tv::i18n::Key::UpdateDownloading);
    if (u.state == "verifying") return tv::i18n::tr(lang, tv::i18n::Key::UpdateVerifying);
    if (u.state == "installing") return tv::i18n::tr(lang, tv::i18n::Key::UpdateInstalling);
    if (!u.available.empty()) {
        return tv::i18n::format(
            tv::i18n::tr(lang, tv::i18n::Key::TrayUpdateAvailableFmt),
            L"{version}",
            tv::i18n::toWide(u.available));
    }
    return {};
}

bool isServiceHostRunning() {
    HANDLE m = OpenMutexW(SYNCHRONIZE, FALSE, L"Global\\TailRemote.Host");
    if (m) {
        CloseHandle(m);
        return true;
    }
    return GetLastError() == ERROR_ACCESS_DENIED;
}

void waitForServiceHost(DWORD timeoutMs) {
    const ULONGLONG deadline = GetTickCount64() + timeoutMs;
    while (!quitting && !isServiceHostRunning() && GetTickCount64() < deadline) {
        Sleep(100);
    }
}

void panel(const wchar_t* params = nullptr);

void closeExistingTrayAndWait(DWORD timeoutMs) {
    HWND existing = FindWindowW(L"TailRemoteHost", nullptr);
    if (!existing) return;
    DWORD pid = 0;
    GetWindowThreadProcessId(existing, &pid);
    HANDLE proc = (pid && pid != GetCurrentProcessId()) ? OpenProcess(SYNCHRONIZE, FALSE, pid) : nullptr;
    PostMessageW(existing, WM_CLOSE, 0, 0);
    if (proc) {
        WaitForSingleObject(proc, timeoutMs);
        CloseHandle(proc);
    } else {
        const ULONGLONG deadline = GetTickCount64() + timeoutMs;
        while (IsWindow(existing) && GetTickCount64() < deadline) Sleep(50);
    }
}

HANDLE acquireTrayMutexWithHandoff(bool serviceMode, bool managedService, bool openPanelOnExisting) {
    HANDLE traySingle = CreateMutexW(nullptr, FALSE, L"Local\\TailRemote.Tray");
    if (!traySingle) return nullptr;
    if (GetLastError() != ERROR_ALREADY_EXISTS) return traySingle;

    // Wait for an existing Local\TailRemote.Tray mutex to clear during mode transitions.
    bool shouldReplace = !serviceMode;
    if (serviceMode) {
        if (HANDLE oldHost = OpenMutexW(SYNCHRONIZE, FALSE, L"Local\\TailRemote.Host")) {
            CloseHandle(oldHost);
            shouldReplace = true;
        }
    }
    if (!shouldReplace) {
        if (openPanelOnExisting) {
            if (managedService) {
                auto sr = tv::ensureServiceRunning(true);
                if (sr.status == tv::ServiceStartStatus::Failed && !sr.error.empty()) {
                    std::wstring text = tv::i18n::toWide(sr.error);
                    OutputDebugStringW(text.c_str());
                    MessageBoxW(nullptr, text.c_str(), L"TailRemote", MB_ICONWARNING);
                }
                if (sr.status == tv::ServiceStartStatus::AlreadyRunning ||
                    sr.status == tv::ServiceStartStatus::Started) {
                    waitForServiceHost(5000);
                }
            } else if (serviceMode) {
                waitForServiceHost(2000);
            }
            panel();
        }
        CloseHandle(traySingle);
        return nullptr;
    }

    CloseHandle(traySingle);
    closeExistingTrayAndWait(5000);
    const ULONGLONG deadline = GetTickCount64() + 5000;
    while (GetTickCount64() < deadline) {
        traySingle = CreateMutexW(nullptr, FALSE, L"Local\\TailRemote.Tray");
        if (!traySingle) return nullptr;
        if (GetLastError() != ERROR_ALREADY_EXISTS) return traySingle;
        CloseHandle(traySingle);
        Sleep(100);
    }
    return nullptr;
}

void panel(const wchar_t* params) {
    auto app = tv::fs::join(tv::executableDirectory(), L"TailRemote.exe");
    std::wstring fullParams = L"--panel";
    if (params && *params) {
        fullParams += L" ";
        fullParams += params;
    }
    ShellExecuteW(nullptr, L"open", app.c_str(), fullParams.c_str(), nullptr, SW_SHOWNORMAL);
}

LRESULT CALLBACK messages(HWND window, UINT msg, WPARAM w, LPARAM l) {
    if (taskbarCreatedMsg && msg == taskbarCreatedMsg) {
        Shell_NotifyIconW(NIM_ADD, &icon);
        return 0;
    }
    if (msg == msgStartupWarning) {
        std::wstring text;
        {
            std::lock_guard lock(startupWarningMutex);
            text = std::move(startupWarningText);
            startupWarningText.clear();
        }
        if (!quitting && !text.empty()) {
            MessageBoxW(window, text.c_str(), L"TailRemote", MB_ICONWARNING);
        }
        return 0;
    }
    if (msg == tray && l == WM_LBUTTONUP) { panel(); return 0; }
    if (msg == tray && l == WM_RBUTTONUP) {
        auto lang = tv::resolvedLanguage();
        TrayUpdateState cachedUpdate;
        {
            std::lock_guard lock(trayUpdateMutex);
            cachedUpdate = trayUpdateState;
        }
        std::wstring updateLabel = trayUpdateLabel(lang, cachedUpdate);
        HMENU menu = CreatePopupMenu();
        AppendMenuW(menu, MF_STRING, 1, tv::i18n::tr(lang, tv::i18n::Key::TrayOpen).c_str());
        if (!updateLabel.empty()) {
            AppendMenuW(menu, MF_STRING, 3, updateLabel.c_str());
        }
        AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(menu, MF_STRING, 2, tv::i18n::tr(lang, tv::i18n::Key::TrayQuit).c_str());
        POINT pt{}; GetCursorPos(&pt); SetForegroundWindow(window);
        auto choice = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, 0, window, nullptr);
        DestroyMenu(menu);
        if (choice == 1) panel();
        if (choice == 3) panel(L"--check-updates");
        if (choice == 2 && IsWindow(window)) DestroyWindow(window);
        return 0;
    }
    if (msg == WM_DESTROY) {
        quitting = true;
        dshTrayWindow.store(nullptr);
        if (stopEvent) SetEvent(stopEvent);
        Shell_NotifyIconW(NIM_DELETE, &icon);
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(window,msg,w,l);
}
}
int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR args, int show) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    // ===== DSH 组件模式入口（2026-12-23）=====
    // 环境变量已设但无参/管道前置校验不通过时，只写 error 标记并退出 1，绝不回退到普通流程
    // （避免带参误入 --service/--panel/--host 等旧路径）。校验通过才启动 stdin EOF 监视线程，
    // 其后所有组件分支都以 dshComponent 为门禁。
    const bool dshComponent = [] {
        wchar_t buf[8]{};
        DWORD n = GetEnvironmentVariableW(L"DSH_SCREEN_COMPONENT", buf, ARRAYSIZE(buf));
        return n == 1 && buf[0] == L'1';
    }();
    if (dshComponent) {
        bool hasArgs = true;
        int wargc = 0;
        if (LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc)) {
            hasArgs = wargc > 1;
            LocalFree(wargv);
        }
        if (hasArgs || !dshStdHandleIsPipe(STD_INPUT_HANDLE) || !dshStdHandleIsPipe(STD_OUTPUT_HANDLE)) {
            dshMarker("DSH_SCREEN:error\n");
            return 1;
        }
        std::thread(dshPipeWatcher).detach();
    }
    {
        int wargc = 0;
        if (LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc)) {
            if (wargc >= 2 && std::wstring_view(wargv[1]) == L"--setup") {
                LocalFree(wargv);
                return installer::runInstaller(instance, show);
            }
            if (wargc >= 2 && std::wstring_view(wargv[1]) == L"--panel") {
                LocalFree(wargv);
                return tv::runPanel(instance, args ? args : L"", show);
            }
            if (wargc >= 2 && std::wstring_view(wargv[1]) == L"--apply-update") {
                std::vector<std::wstring> uargs;
                for (int i = 1; i < wargc; ++i) uargs.emplace_back(wargv[i]);
                LocalFree(wargv);
                return tv::updater::runApplyUpdate(uargs);
            }
            if (wargc >= 2 && std::wstring_view(wargv[1]) == L"--install-vdd") {
                std::vector<std::wstring> vargs;
                for (int i = 1; i < wargc; ++i) vargs.emplace_back(wargv[i]);
                LocalFree(wargv);
                return tv::vdd::runInstallVdd(vargs);
            }
            LocalFree(wargv);
        }
    }
    auto cliArgs = tv::commandLineArgs();
    if (tv::isCliCommand(cliArgs)) return tv::runCli(cliArgs, true);
    std::wstring_view arg(args ? args : L"");
    if (arg == L"--service") return tv::runService();
    if (arg == L"--install-service") return tv::installService();
    if (arg == L"--uninstall-service") return tv::uninstallService();
    if (arg == L"--start-service") return tv::startService();
    if (arg == L"--request-start-service") return tv::requestStartService();
    if (arg == L"--host") {
        HANDLE single = CreateMutexW(nullptr, FALSE, L"Global\\TailRemote.Host");
        if (!single) return 1;
        if (GetLastError() == ERROR_ALREADY_EXISTS) { CloseHandle(single); return 0; }
        HANDLE stopEvt = OpenEventW(SYNCHRONIZE, FALSE, L"Global\\TailRemote.ServiceStop");
        std::thread watcher([stopEvt] {
            if (!stopEvt) return;
            WaitForSingleObject(stopEvt, INFINITE);
            quitting = true;
            CloseHandle(stopEvt);
        });
        int result = 0;
        RoInitialize(RO_INIT_MULTITHREADED);
        std::string err;
        if (!tv::serve(false, quitting, nullptr, nullptr, nullptr, &err)) {
            OutputDebugStringA(err.c_str());
            result = 1;
        }
        RoUninitialize();
        quitting = true;
        if (watcher.joinable()) watcher.detach();
        CloseHandle(single);
        return result;
    }

    const bool managedService = tv::serviceManaged();
    const bool serviceMode = managedService || isServiceHostRunning();
    // DSH 组件模式前置拒绝（2026-12-23）：已有服务/主机在跑、父管道已 EOF、或既有配置已启用
    // 直连（会另开端口并可能改防火墙规则）时，只写 error 标记并退出，绝不接管或改动已有实例，
    // 绝不打开面板、绝不 ensureServiceRunning。普通模式不受影响。
    if (dshComponent) {
        if (dshPipeEof.load()) return 0;
        if (serviceMode || tv::loadDirectConfig().enabled) {
            dshMarker("DSH_SCREEN:error\n");
            return 1;
        }
    }
    HANDLE hostSingle = nullptr;
    if (!serviceMode) {
        hostSingle = CreateMutexW(nullptr, FALSE, L"Local\\TailRemote.Host");
        if (!hostSingle) return 1;
        if (GetLastError() == ERROR_ALREADY_EXISTS) {
            if (dshComponent) {
                dshMarker("DSH_SCREEN:error\n");
                CloseHandle(hostSingle);
                return 1;
            }
            if (arg != L"--tray") panel();
            CloseHandle(hostSingle);
            return 0;
        }
    }
    HANDLE traySingle = nullptr;
    if (dshComponent) {
        // 组件模式禁止原 handoff 的“关掉已有托盘再抢占”行为：互斥已存在即 error 退出，不碰已有窗口。
        traySingle = CreateMutexW(nullptr, FALSE, L"Local\\TailRemote.Tray");
        if (!traySingle) {
            dshMarker("DSH_SCREEN:error\n");
            if (hostSingle) CloseHandle(hostSingle);
            return 1;
        }
        if (GetLastError() == ERROR_ALREADY_EXISTS) {
            dshMarker("DSH_SCREEN:error\n");
            CloseHandle(traySingle);
            if (hostSingle) CloseHandle(hostSingle);
            return 1;
        }
    } else {
        traySingle = acquireTrayMutexWithHandoff(serviceMode, managedService, arg != L"--tray");
    }
    if (!traySingle) {
        if (hostSingle) CloseHandle(hostSingle);
        return 0;
    }
    // ===== DSH 安全版修改（2026-12-23 · 出处：TailRemote-DSH Windows 安全版任务）=====
    // 删除原“首次运行默认写入开机启动项”行为：双击路径不再调用 ensureDefaultLaunchAtLogin()。
    // 改为直接启动前明确确认（系统确认框，默认按钮为“否”）；不同意则不创建窗口、不启动主机、不打开面板。
    // 边界：已有后台服务模式（serviceMode）不走此确认——服务已经在运行，确认框不能改变其暴露面；
    // 本次不触摸服务安装与启动逻辑。手动启用的登录启动项仍会在登录时经过同一确认，绝不静默启动。
    if (!serviceMode) {
        if (dshComponent) dshMarker("DSH_SCREEN:approval\n");
        const int decision = MessageBoxW(nullptr,
            L"即将启动 TailRemote 主机。\n\n"
            L"同一 Tailscale 网络中能够访问本机 7443 入口的已登录节点，将可以查看你的屏幕、控制鼠标和键盘、传输文件并读写剪贴板。\n\n"
            L"只有在你了解并同意上述范围时才应继续。选择“否”将不会启动。",
            L"TailRemote 启动确认",
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2);
        // 父管道在确认框弹出期间 EOF：即使用户点了“是”，父进程已不在，不启动主机。
        if (dshComponent && dshPipeEof.load()) {
            CloseHandle(traySingle);
            if (hostSingle) CloseHandle(hostSingle);
            return 0;
        }
        if (decision != IDYES) {
            if (dshComponent) dshMarker("DSH_SCREEN:declined\n");
            CloseHandle(traySingle);
            if (hostSingle) CloseHandle(hostSingle);
            return 0;
        }
    }

    taskbarCreatedMsg = RegisterWindowMessageW(L"TaskbarCreated");
    WNDCLASSW wc{};
    wc.lpfnWndProc = messages; wc.hInstance = instance; wc.lpszClassName = L"TailRemoteHost";
    RegisterClassW(&wc);
    HWND window = CreateWindowW(wc.lpszClassName, L"TailRemote", 0, 0,0,0,0,nullptr,nullptr,instance,nullptr);
    if (!window) {
        if (dshComponent) dshMarker("DSH_SCREEN:error\n");
        CloseHandle(traySingle);
        if (hostSingle) CloseHandle(hostSingle);
        return 1;
    }
    if (dshComponent) {
        dshTrayWindow.store(window);
        if (dshPipeEof.load()) { DestroyWindow(window); return 0; }
    }
    icon.hWnd = window; icon.uID = 1; icon.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    icon.uCallbackMessage = tray; icon.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(101));
    wcscpy_s(icon.szTip,L"TailRemote");
    Shell_NotifyIconW(NIM_ADD, &icon);
    stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    int result = 0;
    std::thread host;
    std::thread bridge;
    std::thread updatePoller;
    if (!dshComponent) updatePoller = std::thread(pollUpdateStateLoop);
    if (serviceMode) bridge = std::thread(tv::runWgcTrayBridgeServer, std::cref(quitting));
    if (!serviceMode) {
        host = std::thread([&]{
            RoInitialize(RO_INIT_MULTITHREADED);
            std::string err;
            // Local binding alone is not private network readiness.
            if (!tv::serve(false, quitting, nullptr, nullptr, nullptr, &err,
                           dshComponent ? &dshState : nullptr)) {
                if (dshComponent) dshMarker("DSH_SCREEN:error\n");
                std::wstring text = tv::i18n::toWide(err);
                OutputDebugStringW(text.c_str());
                MessageBoxW(nullptr, text.c_str(), L"TailRemote", MB_ICONERROR);
                result = 1;
            }
            PostMessageW(window,WM_CLOSE,0,0);
            RoUninitialize();
        });
    }
    std::thread serviceStartup;
    // 组件模式不自动打开面板：不 spawn --panel 新进程、不把用户重定向到已有会话窗口；
    // 可见性由确认框与托盘图标提供，用户可右键托盘图标手动打开面板。
    const bool openPanel = (arg != L"--tray") && !dshComponent;
    if (serviceMode && (openPanel || managedService)) {
        serviceStartup = std::thread([openPanel, managedService, window] {
            const HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
            bool waitHost = true;
            if (managedService && !quitting) {
                auto sr = tv::ensureServiceRunning(openPanel, &quitting);
                if (sr.status == tv::ServiceStartStatus::InProgress ||
                    sr.status == tv::ServiceStartStatus::Cancelled ||
                    sr.status == tv::ServiceStartStatus::Failed) {
                    waitHost = false;
                }
                if (sr.status == tv::ServiceStartStatus::Failed && openPanel && !quitting && !sr.error.empty()) {
                    std::wstring text = tv::i18n::toWide(sr.error);
                    OutputDebugStringW(text.c_str());
                    {
                        std::lock_guard lock(startupWarningMutex);
                        startupWarningText = std::move(text);
                    }
                    PostMessageW(window, msgStartupWarning, 0, 0);
                }
            }
            if (openPanel && !quitting) {
                if (waitHost) waitForServiceHost(5000);
                if (!quitting) panel();
            }
            if (SUCCEEDED(hr)) CoUninitialize();
        });
    } else if (!serviceMode && openPanel) {
        panel();
    }
    MSG msg{}; while (GetMessageW(&msg,nullptr,0,0) > 0) { TranslateMessage(&msg); DispatchMessageW(&msg); }
    quitting = true;
    if (stopEvent) SetEvent(stopEvent);
    if (serviceStartup.joinable()) serviceStartup.join();
    if (updatePoller.joinable()) updatePoller.join();
    if (bridge.joinable()) bridge.join();
    if (host.joinable()) host.join();
    if (stopEvent) {
        CloseHandle(stopEvent);
        stopEvent = nullptr;
    }
    CloseHandle(traySingle);
    if (hostSingle) CloseHandle(hostSingle);
    return result;
}
