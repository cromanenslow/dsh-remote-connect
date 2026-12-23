# DSH 内置屏幕组件 · Windows 11 x64

2026-12-23 修改自 [TailRemote](https://github.com/LewisOrton/tailremote) Windows 2.2.0。本次只在 macOS 做了源码核对，**没有提供已编译或签名的 Windows 程序**。未构建时仍可在浏览器中控制已开启共享的 Mac。

## 使用前确认

Windows 的授权范围不同于 Mac：目前只有本机启动确认，**没有逐台访问确认**。只允许在已用 Tailscale 访问控制严格限制 7443 的可信私网内使用。能连接该入口的节点可看屏幕、操作键鼠、传输文件及读写剪贴板；不能靠 DSH 配对来限制此权限。未核实策略不要启动。需 Tailscale 登录、MagicDNS、HTTPS 与 Serve。禁止 Funnel。

组件模式由插件在本机显式点按后启动，无命令行参数，前台弹窗默认拒绝，保留托盘，退出或关闭父管道结束。若已存在服务、托盘、另一主机或已启用局域直连，拒绝启动，不接管。不注册服务和登录启动，不接受直连配置。只监听 127.0.0.1:17581，私网由 Serve 转发 7443；退出后路由可能保留。Windows 查看页面使用独立标签页。

## 统一构建

准备 Node.js 24、Visual Studio 2022 C++ 桌面工作负载与 Windows SDK、CMake 3.24+、系统 tar.exe 和 Windows PowerShell。仅用普通用户权限。完整插件根目录运行：

```powershell
node .\screen\build.mjs "$env:USERPROFILE\dsh-build-new"
```

输出路径必须全新。输出目录下的 `dsh-cross-sync` 是含本平台运行时的完整插件目录。网页下载的对应源码在解压根目录运行 `node .\build.mjs "$env:USERPROFILE\dsh-screen-new"`，产物在 `native`。构建脚本 `build-windows.ps1` 只在新目录编译，不安装或启动。统一入口自动提供 `DSH_SCREEN_SOURCE`，其中包含两端源码、对应构建脚本和验证过的离线 Mbed TLS 3.6.4 源码依赖。不要自行拼接源码归档。

`source/windows/host/Main.cpp`、`Host.h` 与 `Host.cpp` 增加组件生命周期、状态与确认，移除双击默认开机启动；`source/web/index.html` 增加同源源码入口。上游的手动服务模式和安装器代码不作为插件启动入口。请在 Windows 上先测试拒绝、已有端口冲突、退出、父进程断开、已限制的私网访问和对应源码下载，再考虑实际使用。不要关闭系统安全防护。

源码依 AGPL-3.0 提供，见 `source/LICENSE` 与 `source/THIRD_PARTY_LICENSES.md`。分发时保留许可证、校验清单和供网络用户下载的 `Web/DSH-source.zip`。
