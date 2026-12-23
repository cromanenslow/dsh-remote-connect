# NOTICE — 版权与许可声明

## 1. 许可总则

本仓库全面开源，允许合规商用：**本仓库自有代码统一以 GNU Affero General Public License v3.0-only（AGPL-3.0-only）授权**，见根目录 `LICENSE`（该文件为 `screen/LICENSE` 的拷贝，根目录、`screen/`、`screen/Mac/`、`screen/Windows/source/` 四处许可文本一致）。商用须遵守 AGPL-3.0 的全部条件，包括保留版权与许可文本、修改声明以及网络交互时的源码提供义务（见第 3 节）。软件按现状（AS IS）提供，不附任何担保。

上游代码、第三方组件与未打包的外部依赖保留各自的版权与许可。

## 2. 上游来源与修改说明

屏幕组件上游为 [TailRemote](https://github.com/LewisOrton/tailremote)（其纯 C 传输引擎 TailRTC 由 Lewis Orton 创建，见 `screen/Mac/tailrtc/README.md`）。**修改日期：2026-12-23**。本仓库基于 TailRemote 2.1.0（macOS）与 2.2.0（Windows）修改，macOS 应用标识改为 `local.dsh.tailremote`，保留上游 AGPL-3.0 与第三方许可声明（`screen/Mac/THIRD_PARTY_LICENSES.md`、`screen/Windows/source/THIRD_PARTY_LICENSES.md`）。

主要修改（详见 `screen/Mac/PORTABLE.md`、`screen/Windows/README.md`）：

- macOS：组件仅作为插件内可见的系统权限组件运行，不单独安装、不做登录启动、局域网直连、远程解锁或网络自更新；只监听回环口供本机转发，按 Tailscale 私网节点逐次授权，内嵌查看页限定同源访问，60 秒未回应视为拒绝。
- Windows：增加组件生命周期、状态与本机确认，移除双击默认开机启动，网页增加同源源码入口；上游手动服务模式与安装器代码不作为插件启动入口。本仓库不含已编译或签名的 Windows 程序，须在 Windows 上自行构建验收。
- 构建：离线构建校验 Mbed TLS 源码包哈希后编译，移除本机构建路径，内嵌对应源码下载文件。

## 3. 网络交互源码（AGPL-3.0 §13）

当修改后的程序通过网络向用户提供交互服务时，须向这些网络用户提供对应源码的获取入口。本项目落实方式：

- 插件「屏幕链接与源码」入口与屏幕网页均提供对应源码下载；构建产物内嵌 `DSH-source.zip`（由 `screen/build.mjs` 按 `screen/source-files.json` 固定清单生成，含双端源码、构建脚本与离线依赖校验），网络用户可从运行中的屏幕网页直接下载。
- 本源码仓为对应源码仓：https://github.com/cromanenslow/dsh-remote-connect ，首版发布标签 **v1.8.0**。

源码仓不携带预编译主机程序。发布 ZIP 包含 Apple Silicon 的 `.app` 组件、双端源码及内嵌的屏幕 `DSH-source.zip`。macOS 组件采用本机临时签名并经严格校验，但未经 Apple 公证，临时签名不能证明发布者身份；请仅从可信来源获取，若被系统拦截应从源码本机重建或由发布者正规签名，切勿关闭系统防护。

## 4. 已包含的第三方组件（路径与版权）

### 4.1 Mbed TLS 3.6.4（链接库）

- 许可：Apache-2.0 或 GPL-2.0-or-later（由使用者选择），官方来源 https://github.com/Mbed-TLS/mbedtls 。
- 仓库内仅在 `screen/Mac/tailrtc/vendor/mbedtls-3.6.4.tar.bz2` 附带官方 3.6.4 源码包（5,099,459 字节），SHA-256：

  `ec35b18a6c593cf98c3e30db8b98ff93e8940a8c4e690e66b41dfc011d678110`

  该哈希与 `screen/Mac/tailrtc/scripts/build_mbedtls_min.sh`、`screen/Windows/source/tailrtc/scripts/build_mbedtls_min.ps1` 中固定的校验值一致。统一构建在 Mac 和 Windows 上使用同一份随附源码；Windows 的独立上游脚本还可按同一哈希校验官方发布包。构建使用仓库内的最小配置头（`third_party/mbedtls_tailrtc_config.h`）与平台 ALT 头（`third_party/apple_alt/`、`third_party/cng_alt/`）。

### 4.2 Opus / RFC 6716（BSD-3-Clause，内嵌于 TailOpus）

`screen/Mac/shared/TailOpus.c`、`screen/Windows/source/shared/TailOpus.c` 包含源自 libopus 的 CELT 参考表及 RFC 6716 范围编码/比特分配算法，版权声明原文如下（同见 `THIRD_PARTY_LICENSES.md`）：

```text
Copyright 2001-2011 Xiph.Org, Skype Limited, Octasic,
                    Jean-Marc Valin, Timothy B. Terriberry,
                    CSIRO, Gregory Maxwell, Mark Borgerding,
                    Erik de Castro Lopo
```

再分发须保留上述版权声明、条件与免责声明；不得使用相关名称为衍生产品背书或推广。

### 4.3 RTCAudioDeviceSupport（BSD-3-Clause）

`screen/Mac/macos/Sources/RTCAudioDeviceSupport/` 附带其许可，版权声明原文如下：

```text
Copyright (c) 2011, The WebRTC project authors. All rights reserved.
```

再分发须保留版权声明、条件与免责声明；不得使用 Google 或贡献者名称为衍生产品背书或推广。

## 5. 未实际打包的第三方依赖

以下组件仅在源码中引用或按需可选，**未打包在发布产物内**，各自仍按其许可授权：

- **Virtual Display Driver**（Windows，MIT，https://github.com/VirtualDrivers/Virtual-Display-Driver）：仅当用户启用虚拟显示器时按需下载安装，仓库与发布包均不含其代码。
- 上游 Windows 查看页保留语言资源 CDN 地址；可选虚拟显示器驱动也可能使用上游镜像。离线构建不表示运行时不会连接网络。插件的公开更新只使用 GitHub Releases 和固定发行公钥，独立于这些上游资源。
- **WebRTC 框架**（`stasel/WebRTC`，BSD-3-Clause，https://github.com/stasel/WebRTC）：按 `THIRD_PARTY_LICENSES.md` 仅用于 macOS 测试（`MediaTransportTests` 参考接收端），发布版不打包。仓库内仅保留 `RTCAudioDeviceSupport` 的少量声明头、实现与 4.3 的许可文本，不含 WebRTC 框架二进制。

## 6. 商标界限

本声明及 AGPL-3.0 **不授予任何商标权**，也不构成任何背书。TailRemote、TailRTC、Tailscale、Mbed TLS、WebRTC、Opus 等名称及标识归各自权利人所有，商用宣传中不得暗示与上游或各权利人存在授权、合作或背书关系；如需使用商标，应另行取得权利人许可。

---

许可全文见 `LICENSE`；各平台第三方明细见 `screen/Mac/THIRD_PARTY_LICENSES.md` 与 `screen/Windows/source/THIRD_PARTY_LICENSES.md`。
