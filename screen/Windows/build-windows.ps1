<#
.SYNOPSIS
    在 Windows 11 全新机器上，仅从本目录源码离线编译可见便携包。
.DESCRIPTION
    本脚本只做四件事：检查本机编译工具、校验离线依赖包完整性、调用源码内既有构建流程编译、把产物复制到 dist 目录并生成校验清单。
    本脚本不会安装或启动任何程序，不会添加系统服务，不会写入登录启动项，不会修改防火墙或网络设置，不会联网获取依赖。
    构建在普通用户窗口中完成，不需要管理员权限；构建结束后是否运行产物，完全由使用者自行决定。

    DSH 组件集成（2026-12-23）：由插件统一构建入口提供对应源码和离线依赖。
    Main.cpp 在组件模式下要求本机确认、父管道和实例检查；Host.h/Host.cpp 上报就绪状态并关闭直连。
    不默认写入开机启动项；源码获取方式和授权范围见 README.md。

    目录布局（均为相对本脚本位置的路径）：
      build-windows.ps1            本脚本
      source\                      Windows 私版源码树（含许可证、原生主机、托盘面板、Web 客户端）
      <OutputDir>\                 构建产物（默认脚本旁 dist\；用 -OutputDir 指定新建绝对目录时输出到该处；已存在且非空时拒绝覆盖，绝不删除既有输出）
      离线加密库 mbedtls-3.6.4.tar.bz2 来源（二选一，脚本只校验不获取、不联网）：
        ① 环境变量 $env:DSH_SCREEN_SOURCE 指向的临时绝对 .zip 内含同名条目时，脚本解出并校验 SHA-256；
        ② 旧布局固定相对路径 ..\Mac\tailrtc\vendor\mbedtls-3.6.4.tar.bz2（相对本脚本目录）。
      AGPL 对应源码归档（构建时复制为 <OutputDir>\Web\DSH-source.zip；最终选用哪个以 BUILD-INFO.txt 为准）优先级：
        ① 环境变量 $env:DSH_SCREEN_SOURCE 指向的 zip 本身；
        ② 旧布局固定字面 ..\..\TailRemote-source.zip（相对 source 目录，即解压根目录旁的 TailRemote-source.zip）；
        ③ 两者都没有时，脚本把本脚本旁 source\ 树压缩生成到工作目录后使用——不要求预先往源码旁边放 zip，解压后的 Windows 树单独也能构建。
      说明：DSH_SCREEN_SOURCE 已设置但不是绝对路径、不存在或不是 .zip 时脚本直接停止（不静默回退），请由父流程重新生成临时绝对 zip，或取消该变量改用②旧布局。

    新机器前提（请先自检，脚本会逐项检查并给出中文提示，缺失时停止而不是自动安装）：
      1. Windows 11 x64，且已安装新版 Windows SDK。
      2. Visual Studio 2022 生成工具或完整版，含“使用 C++ 的桌面开发”工作负载（MSVC v143 x64 工具集）。
      3. CMake 3.24 或更高版本（系统 PATH 中，或 VS 自带的 CMake 均可）。
      4. Windows 11 自带的 tar.exe（系统根目录 System32 下）。
      5. PowerShell 5.1 或 PowerShell 7 均可；路径含空格时脚本以字面路径方式调用各工具。
      6. 离线加密库包就位（二选一）：$env:DSH_SCREEN_SOURCE 指向的 zip 内含条目 mbedtls-3.6.4.tar.bz2；或旧布局固定相对路径 ..\Mac\tailrtc\vendor\mbedtls-3.6.4.tar.bz2（相对本脚本目录）。
      7. 对应源码归档：$env:DSH_SCREEN_SOURCE 指向的 zip 本身，或旧布局 ..\..\TailRemote-source.zip（相对 source 目录）；两者都没有时脚本由 source\ 树现压缩生成，不再要求预置（见上优先级③）。
.PARAMETER Architecture
    目标架构。项目上游仅提供 x64 构建，此参数只接受 x64。
.PARAMETER Version
    写入产物的版本号，格式为三段数字版本号。默认 2.2.0（DSH 安全版）。
.PARAMETER WorkDir
    中间构建目录。默认在当前用户本地应用数据目录下新建 TailRemotePortableBuild。
.PARAMETER OutputDir
    便携包输出目录。默认是本脚本旁的 dist 目录；输出到指定新绝对目录时用 -OutputDir 传入尚未创建的绝对路径（例如 C:\build\screen-out），脚本会创建它；目录已存在且非空时脚本拒绝继续（不删除、不覆盖），请自行移走旧产物或改用新的空目录。
.PARAMETER Tests
    打开时额外编译并运行源码自带单元测试（默认关闭；测试属于源码原生的隔离单元测试）。
.EXAMPLE
    在本目录的 PowerShell 中运行：
        .\build-windows.ps1
    指定版本号：
        .\build-windows.ps1 -Version 2.2.0
    DSH 插件父流程集成（先由父流程生成临时绝对 zip 并设置环境变量，再指定新输出绝对目录）：
        $env:DSH_SCREEN_SOURCE = 'C:\Temp\dsh-screen-source.zip'
        .\build-windows.ps1 -OutputDir 'C:\build\screen-out-new'
#>
[CmdletBinding()]
param(
    [ValidateSet('x64')][string]$Architecture = 'x64',
    [ValidatePattern('^[vV]?[0-9]+\.[0-9]+\.[0-9]+.*$')][string]$Version = '2.2.0',
    [string]$WorkDir = '',
    [string]$OutputDir = '',
    [switch]$Tests
)
$ErrorActionPreference = 'Stop'

function Stop-Build {
    param([string]$Message)
    throw "构建已停止：$Message"
}

function Resolve-FullPath {
    param([string]$Path)
    if ([IO.Path]::IsPathRooted($Path)) {
        return [IO.Path]::GetFullPath($Path)
    }
    return [IO.Path]::GetFullPath((Join-Path (Get-Location).Path $Path))
}

function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}

if (-not $PSScriptRoot) {
    Stop-Build '无法确定脚本所在目录。请用脚本文件方式运行，例如在本目录执行 .\build-windows.ps1，不要以粘贴命令片段方式运行。'
}
$PortableRoot = [IO.Path]::GetFullPath($PSScriptRoot)
$SourceRoot = Join-Path $PortableRoot 'source'
$WindowsSourceDir = Join-Path $SourceRoot 'windows'
$MbedBuildScript = Join-Path $SourceRoot 'tailrtc\scripts\build_mbedtls_min.ps1'
if (-not (Test-Path -LiteralPath (Join-Path $WindowsSourceDir 'CMakeLists.txt'))) {
    Stop-Build "在 $SourceRoot 下未找到 windows\CMakeLists.txt。请确认 source 目录完整（应含 windows、tailrtc、shared、web 与许可证文件）。"
}
if (-not (Test-Path -LiteralPath $MbedBuildScript)) {
    Stop-Build "在 $SourceRoot 下未找到 tailrtc\scripts\build_mbedtls_min.ps1。请确认 source 目录完整。"
}

if (-not $WorkDir) {
    if ($env:LOCALAPPDATA) {
        $WorkDir = Join-Path $env:LOCALAPPDATA 'TailRemotePortableBuild'
    } elseif ($env:TEMP) {
        $WorkDir = Join-Path $env:TEMP 'TailRemotePortableBuild'
    } else {
        Stop-Build '无法确定当前用户本地目录。请传入 -WorkDir 指定一个当前用户可写目录。'
    }
}
$WorkDir = Resolve-FullPath $WorkDir
if (-not $OutputDir) {
    $OutputDir = Join-Path $PortableRoot 'dist'
}
$OutputDir = Resolve-FullPath $OutputDir

# 安全版（2026-12-23）：拒绝覆盖既有输出——输出目录已存在且非空时立即停止，本脚本绝不删除任何既有文件。
if ((Test-Path -LiteralPath $OutputDir) -and (Get-ChildItem -LiteralPath $OutputDir -Force -ErrorAction SilentlyContinue | Select-Object -First 1)) {
    Stop-Build "输出目录已存在且非空，拒绝删除或覆盖既有输出：$OutputDir。请自行移走旧产物，或改用 -OutputDir 指定新的空目录后重试。"
}

# ---------- 第一步：检查编译工具（只检查，不安装任何东西） ----------

# Visual Studio 2022 定位器（官方自带，用于只读查询安装位置）
$pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
if (-not $pf86) { $pf86 = $env:ProgramFiles }
$vswhereExe = ''
if ($pf86) {
    $candidate = Join-Path $pf86 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $candidate) { $vswhereExe = $candidate }
}
if (-not $vswhereExe) {
    Stop-Build '未找到 Visual Studio 安装定位器。请先安装 Visual Studio 2022 生成工具（勾选“使用 C++ 的桌面开发”工作负载），然后重新运行本脚本。本脚本不会替你安装上述工具。'
}
$vsPath = (& $vswhereExe -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1)
if ($LASTEXITCODE -ne 0 -or -not $vsPath -or -not ($vsPath.Trim())) {
    Stop-Build '未检测到含 C++ x64 工具集的 Visual Studio 2022。请在 Visual Studio 安装器中确认已勾选“使用 C++ 的桌面开发”工作负载（含 MSVC v143 与 Windows SDK），然后重新运行。'
}
$vsPath = $vsPath.Trim()
$vcvars64 = Join-Path $vsPath 'VC\Auxiliary\Build\vcvars64.bat'
if (-not (Test-Path -LiteralPath $vcvars64)) {
    Stop-Build "在 $vsPath 下未找到 C++ 构建环境脚本。请修复 Visual Studio 安装（补齐 C++ 工作负载）后重试。"
}

# Windows SDK
$kitsInclude = ''
if ($pf86) {
    $kitsRoot = Join-Path $pf86 'Windows Kits\10\Include'
    if (Test-Path -LiteralPath $kitsRoot) {
        $sdkDir = Get-ChildItem -LiteralPath $kitsRoot -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($sdkDir) { $kitsInclude = $sdkDir.FullName }
    }
}
if (-not $kitsInclude) {
    Stop-Build '未检测到 Windows SDK。请通过 Visual Studio 安装器安装 Windows 11 SDK（或较新的 Windows 10 SDK），然后重新运行。'
}

# CMake：优先系统 PATH，其次 Visual Studio 自带版本
$cmakeExe = ''
$cmakeCmd = Get-Command 'cmake' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($cmakeCmd -and $cmakeCmd.Source) { $cmakeExe = $cmakeCmd.Source }
if (-not $cmakeExe) {
    $bundled = Join-Path $vsPath 'Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe'
    if (Test-Path -LiteralPath $bundled) { $cmakeExe = $bundled }
}
if (-not $cmakeExe) {
    Stop-Build '未找到 CMake。请安装 CMake 3.24 或更高版本（安装时可勾选加入 PATH），或补齐 Visual Studio 的 C++ 工作负载后重新运行。'
}
$cmakeVersionLine = (& $cmakeExe --version | Select-Object -First 1)
if ($LASTEXITCODE -ne 0 -or -not $cmakeVersionLine) {
    Stop-Build '无法运行 CMake。请确认 CMake 安装完整后重试。'
}
$cmakeVersionMatch = [regex]::Match($cmakeVersionLine, '(\d+\.\d+(?:\.\d+)?)')
if (-not $cmakeVersionMatch.Success) {
    Stop-Build "无法识别 CMake 版本：$cmakeVersionLine。请确认 CMake 安装完整后重试。"
}
if ([version]$cmakeVersionMatch.Groups[1].Value -lt [version]'3.24') {
    Stop-Build "CMake 版本不足：$cmakeVersionLine。本项目需要 CMake 3.24 或更高版本，请升级后重试。"
}
$ctestExe = Join-Path (Split-Path $cmakeExe -Parent) 'ctest.exe'
if (-not (Test-Path -LiteralPath $ctestExe)) {
    $ctestExe = ''
    if ($Tests) { Stop-Build '未在 CMake 同目录找到 ctest，无法运行单元测试。请升级 CMake 后重试，或去掉 -Tests 参数重新构建。' }
}

# 系统自带解包工具
$tarExe = ''
$tarCmd = Get-Command 'tar.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($tarCmd -and $tarCmd.Source) { $tarExe = $tarCmd.Source }
if (-not $tarExe -and $env:SystemRoot) {
    $sysTar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (Test-Path -LiteralPath $sysTar) { $tarExe = $sysTar }
}
if (-not $tarExe) {
    Stop-Build '未找到系统自带 tar.exe（Windows 11 默认包含）。请确认系统组件完整后重试。'
}

# ---------- 第二步：离线依赖的完整性校验（期望值取自源码内既有脚本） ----------

$mbedScriptText = Get-Content -Raw -LiteralPath $MbedBuildScript
$mbedVersionMatch = [regex]::Match($mbedScriptText, "`$mbedVersion\s*=\s*'([^']+)'")
$mbedShaMatch = [regex]::Match($mbedScriptText, "`$mbedSha256\s*=\s*'([0-9a-fA-F]{64})'")
if (-not $mbedVersionMatch.Success -or -not $mbedShaMatch.Success) {
    Stop-Build '无法从源码内既有构建脚本读取依赖版本号与期望校验值，已停止。请确认 source\tailrtc\scripts\build_mbedtls_min.ps1 未被改动。'
}
$mbedVersion = $mbedVersionMatch.Groups[1].Value
$expectedSha256 = $mbedShaMatch.Groups[1].Value.ToLowerInvariant()
$tarballName = "mbedtls-$mbedVersion.tar.bz2"

# 离线依赖与对应源码归档的解析（DSH 组件集成 2026-12-23；旧布局仍接受）：
#   可选环境变量 $env:DSH_SCREEN_SOURCE（父流程生成的临时绝对 .zip）优先：
#     1) zip 内含名为 mbedtls-<版本>.tar.bz2 的条目（任意层级，以叶子名为准）时解出到工作缓存并按 SHA-256 校验；
#     2) 该 zip 本身作为 AGPL 对应源码归档，复制为 <OutputDir>\Web\DSH-source.zip。
#   未设该变量、或 zip 内无加密库条目时，加密库仍取旧布局固定相对路径 ..\Mac\tailrtc\vendor\<文件名>（相对本脚本目录）。
#   对应源码归档仍取旧布局固定字面 ..\..\TailRemote-source.zip（相对 source 目录）；两者都没有时把本脚本旁 source\ 树压缩生成到工作目录使用，不要求预先往源码旁放 zip，解压后的 Windows 树单独也能构建。
#   本脚本全程不联网；加密库无论来自 zip 条目还是旧文件都必须通过源码内既有脚本给定的 SHA-256，否则停止。
#   真实缓存与构建参数不变：-CacheDir <WorkDir>\mbedtls-cache、-InstallDir <WorkDir>\mbedtls-min、-Architecture x64；
#   既有脚本按 CacheDir 的父目录（即 WorkDir）推导源码与两次构建目录，安装结果落在 <WorkDir>\mbedtls-min 的 lib 与 include 下。
$dshSourceZip = ''
if ($env:DSH_SCREEN_SOURCE) {
    $dshSourceZip = [string]$env:DSH_SCREEN_SOURCE
    if (-not [IO.Path]::IsPathRooted($dshSourceZip)) {
        Stop-Build "环境变量 DSH_SCREEN_SOURCE 必须是绝对路径，当前值：$dshSourceZip。请由父流程生成临时绝对的 .zip 路径后重试（或取消该环境变量改用旧布局）。"
    }
    if (-not (Test-Path -LiteralPath $dshSourceZip -PathType Leaf) -or ((Get-Item -LiteralPath $dshSourceZip).Length -le 0) -or (-not $dshSourceZip.EndsWith('.zip', [StringComparison]::OrdinalIgnoreCase))) {
        Stop-Build "环境变量 DSH_SCREEN_SOURCE 指向的 .zip 不存在、为空或不是 .zip 文件：$dshSourceZip。请由父流程重新生成后重试。"
    }
    $dshSourceZip = [IO.Path]::GetFullPath($dshSourceZip)
}

$MbedCacheDir = Join-Path $WorkDir 'mbedtls-cache'
$MbedInstallDir = Join-Path $WorkDir 'mbedtls-min'
New-Item -ItemType Directory -Force -Path $MbedCacheDir | Out-Null
$cacheTarball = Join-Path $MbedCacheDir $tarballName

$vendorTarball = Join-Path (Join-Path (Join-Path (Split-Path $PortableRoot -Parent) 'Mac') 'tailrtc\vendor') $tarballName
$dshZipHasTarball = $false
if ($dshSourceZip) {
    try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue } catch { }
    try { Add-Type -AssemblyName System.IO.Compression.ZipFile -ErrorAction SilentlyContinue } catch { }
    $zipReader = $null
    try {
        $zipReader = [System.IO.Compression.ZipFile]::OpenRead($dshSourceZip)
        foreach ($zipEntry in $zipReader.Entries) {
            $zipEntryPath = $zipEntry.FullName -replace '\\', '/'
            $zipEntryLeaf = $zipEntryPath.Substring($zipEntryPath.LastIndexOf('/') + 1)
            if ($zipEntryLeaf -eq $tarballName) { $dshZipHasTarball = $true; break }
        }
    } catch {
        Stop-Build "无法打开环境变量 DSH_SCREEN_SOURCE 指向的 zip（$dshSourceZip）：$($_.Exception.Message)。请由父流程重新生成有效的 .zip 后重试。"
    } finally {
        if ($zipReader) { $zipReader.Dispose() }
    }
}
if ($dshZipHasTarball) {
    $zipReader = $null
    try {
        $zipReader = [System.IO.Compression.ZipFile]::OpenRead($dshSourceZip)
        $tarballEntry = $null
        foreach ($zipEntry in $zipReader.Entries) {
            $zipEntryPath = $zipEntry.FullName -replace '\\', '/'
            $zipEntryLeaf = $zipEntryPath.Substring($zipEntryPath.LastIndexOf('/') + 1)
            if ($zipEntryLeaf -eq $tarballName) { $tarballEntry = $zipEntry; break }
        }
        if (-not $tarballEntry) { Stop-Build "环境 zip 内未找到条目 $tarballName：$dshSourceZip。请由父流程重新生成后重试。" }
        $inStream = $tarballEntry.Open()
        try {
            $outStream = [IO.File]::Create($cacheTarball)
            try { $inStream.CopyTo($outStream) } finally { $outStream.Dispose() }
        } finally { $inStream.Dispose() }
    } catch {
        Stop-Build "从环境 zip 解出 $tarballName 失败（$dshSourceZip）：$($_.Exception.Message)。请由父流程重新生成有效的 .zip 后重试。"
    } finally {
        if ($zipReader) { $zipReader.Dispose() }
    }
    $actualSha256 = Get-Sha256 $cacheTarball
    if ($actualSha256 -ne $expectedSha256) {
        Stop-Build "环境 zip 内加密库完整性校验失败（期望 $expectedSha256，实际 $actualSha256）。请不要使用该 zip；请由父流程重新生成含官方发布的 $tarballName 的 zip 后重试；源码内既有脚本的校验规则保持不变。"
    }
    Write-Host "依赖校验通过：环境 zip（DSH_SCREEN_SOURCE）内条目 $tarballName（SHA-256 与源码内期望值一致），已解出到工作缓存，将离线编译。"
} elseif (Test-Path -LiteralPath $vendorTarball) {
    if ((Get-Item -LiteralPath $vendorTarball).Length -le 0) {
        Stop-Build "离线依赖包为空文件：$vendorTarball。请重新取得官方发布的 $tarballName 后重试。"
    }
    $actualSha256 = Get-Sha256 $vendorTarball
    if ($actualSha256 -ne $expectedSha256) {
        Stop-Build "离线依赖包完整性校验失败（期望 $expectedSha256，实际 $actualSha256）。请不要使用该文件，请从可信来源重新取得官方发布的 $tarballName 并重试；也可改用环境变量 DSH_SCREEN_SOURCE 指向含该条目的 zip。源码内既有脚本的校验规则保持不变。"
    }
    if (-not (Test-Path -LiteralPath $cacheTarball) -or ((Get-Sha256 $cacheTarball) -ne $expectedSha256)) {
        Copy-Item -LiteralPath $vendorTarball -Destination $cacheTarball -Force
    }
    Write-Host "依赖校验通过：$tarballName（旧布局固定位置，SHA-256 与源码内期望值一致），将离线编译。"
} else {
    Stop-Build "缺少离线加密库包。本脚本不会联网获取依赖，请二选一后重试：①旧布局：把官方发布的 $tarballName 放到 ..\Mac\tailrtc\vendor\$tarballName（相对本脚本目录，解析后：$vendorTarball）；②设置环境变量 DSH_SCREEN_SOURCE 指向父流程生成的临时绝对 .zip，且 zip 内含条目 $tarballName（脚本会解出并校验 SHA-256）。"
}

# 对应源码归档来源（最终复制为 <OutputDir>\Web\DSH-source.zip）：DSH_SCREEN_SOURCE 的 zip > 旧布局固定位置 > 由 source\ 树现压缩生成。
$oldSourceArchive = Join-Path (Split-Path (Split-Path $SourceRoot -Parent) -Parent) 'TailRemote-source.zip'
if ($dshSourceZip) {
    $sourceArchive = $dshSourceZip
    $sourceArchiveOrigin = '环境变量 DSH_SCREEN_SOURCE 指向的 zip'
} elseif (Test-Path -LiteralPath $oldSourceArchive) {
    if ((Get-Item -LiteralPath $oldSourceArchive).Length -le 0) {
        Stop-Build "对应源码归档为空文件：$oldSourceArchive。请确认固定字面路径 ..\..\TailRemote-source.zip（相对 source 目录）下放的是完整归档后重试。"
    }
    $sourceArchive = $oldSourceArchive
    $sourceArchiveOrigin = '旧布局固定位置 ..\..\TailRemote-source.zip（相对 source 目录）'
} else {
    $generatedSourceZip = Join-Path $WorkDir 'DSH-source.generated.zip'
    if (Test-Path -LiteralPath $generatedSourceZip) { Remove-Item -LiteralPath $generatedSourceZip -Force }
    Compress-Archive -Path (Join-Path $SourceRoot '*') -DestinationPath $generatedSourceZip -ErrorAction Stop
    if (-not (Test-Path -LiteralPath $generatedSourceZip) -or ((Get-Item -LiteralPath $generatedSourceZip).Length -le 0)) {
        Stop-Build "由 source 目录生成对应源码归档失败：$generatedSourceZip。请查看上方输出定位原因后重试。"
    }
    $sourceArchive = $generatedSourceZip
    $sourceArchiveOrigin = '构建时由本脚本旁 source 目录压缩生成（未使用预置 zip）'
}
Write-Host "工具检查通过：CMake $cmakeVersionLine；Windows SDK：$kitsInclude。"
Write-Host "对应源码归档来源：$sourceArchiveOrigin -> $sourceArchive"

# 调用源码内既有脚本：它会再次核对校验值、解包并编译极简加密库（缓存中已放好校验通过的文件，全程离线）
$env:TAILRTC_MBEDTLS_PREFIX = $MbedInstallDir
& $MbedBuildScript -Architecture $Architecture -InstallDir $MbedInstallDir -CacheDir $MbedCacheDir | Out-Host
foreach ($required in @(
    (Join-Path $MbedInstallDir 'lib\mbedtls.lib'),
    (Join-Path $MbedInstallDir 'lib\mbedtls_srv.lib'),
    (Join-Path $MbedInstallDir 'lib\mbedx509.lib'),
    (Join-Path $MbedInstallDir 'lib\mbedcrypto.lib'),
    (Join-Path $MbedInstallDir 'include\mbedtls\build_info.h')
)) {
    if (-not (Test-Path -LiteralPath $required)) {
        Stop-Build "加密库编译未生成预期文件：$required。请查看上方输出定位原因后重试。"
    }
}

# ---------- 第三步：编译 Windows 主程序（只编译，不运行产物） ----------

$BuildDir = Join-Path $WorkDir "build-$Architecture"
$testValue = 'OFF'
if ($Tests) { $testValue = 'ON' }
$configArgs = @(
    '-S', $WindowsSourceDir,
    '-B', $BuildDir,
    '-A', $Architecture,
    "-DTAILREMOTE_BUILD_TESTS=$testValue",
    '-DTAILREMOTE_HTTP_TESTS=OFF',
    "-DTAILREMOTE_VERSION=$Version"
)
& $cmakeExe @configArgs | Out-Host
if ($LASTEXITCODE -ne 0) { Stop-Build 'CMake 配置失败。请查看上方输出定位原因（常见为缺 C++ 工具集或 SDK）。' }
& $cmakeExe '--build' $BuildDir '--config' 'Release' '--parallel' | Out-Host
if ($LASTEXITCODE -ne 0) { Stop-Build '编译失败。请查看上方输出定位原因后重试。' }

if ($Tests) {
    & $ctestExe '--test-dir' $BuildDir '-C' 'Release' '--output-on-failure' | Out-Host
    if ($LASTEXITCODE -ne 0) { Stop-Build '单元测试未通过。便携包尚未生成，请先修复失败项后重试。' }
    Write-Host '单元测试全部通过。'
}

# ---------- 第四步：组装用户可见便携包（只复制文件，不启动、不安装） ----------

$ReleaseDir = Join-Path $BuildDir 'Release'
$mainExe = Join-Path $ReleaseDir 'TailRemote.exe'
$cliExe = Join-Path $ReleaseDir 'tailremote.com'
$webDir = Join-Path $ReleaseDir 'Web'
if (-not (Test-Path -LiteralPath $mainExe)) { Stop-Build "未生成主程序：$mainExe。编译结果不完整，已停止组包。" }
if (-not (Test-Path -LiteralPath $cliExe)) { Stop-Build "未生成命令行程序：$cliExe。编译结果不完整，已停止组包。" }
if (-not (Test-Path -LiteralPath (Join-Path $webDir 'index.html'))) { Stop-Build '未生成 Web 客户端目录（缺少 index.html）。编译结果不完整，已停止组包。' }

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
# 安全版（2026-12-23）：输出目录在开头已校验为空；这里只新建并复制，绝不删除任何既有输出（无清理逻辑）。

Copy-Item -LiteralPath $mainExe -Destination (Join-Path $OutputDir 'TailRemote.exe') -Force
Copy-Item -LiteralPath $cliExe -Destination (Join-Path $OutputDir 'tailremote.com') -Force
Copy-Item -LiteralPath $webDir -Destination (Join-Path $OutputDir 'Web') -Recurse -Force
# AGPL 对应源码归档：复制为 Web 静态根内的同源文件 DSH-source.zip，供界面下载链接使用（固定来源见上方字面路径说明）。
Copy-Item -LiteralPath $sourceArchive -Destination (Join-Path (Join-Path $OutputDir 'Web') 'DSH-source.zip') -Force
foreach ($doc in @('LICENSE', 'THIRD_PARTY_LICENSES.md')) {
    Copy-Item -LiteralPath (Join-Path $SourceRoot $doc) -Destination (Join-Path $OutputDir $doc) -Force
}

$buildInfo = @(
    'TailRemote Windows 可见便携包（本地源码构建）',
    "构建时间：$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss zzz'))",
    "产品版本：$Version",
    "目标架构：$Architecture",
    "构建工具：$cmakeVersionLine",
    "加密库：mbedtls $mbedVersion（离线包 SHA-256：$actualSha256）",
    '安全版标记：2026-12-23 · 出处 TailRemote-DSH Windows 安全版任务（构建脚本、Web 链接与 Main.cpp 启动确认）',
    'DSH 组件集成标记：2026-12-23 · 环境变量 DSH_SCREEN_SOURCE 优先、旧布局兼容、无预置 zip 时由 source 树现压缩生成',
    "对应源码归档：Web\DSH-source.zip（来源：$sourceArchiveOrigin）",
    '说明：本包由 build-windows.ps1 从 source 源码离线编译生成；未生成安装程序；未执行安装、启动或任何系统设置修改。',
    '运行前请阅读屏幕源码 Windows/README.md 的使用前确认，并核对同目录 SHA256SUMS.txt。'
)
Set-Content -LiteralPath (Join-Path $OutputDir 'BUILD-INFO.txt') -Value $buildInfo -Encoding UTF8

$sumLines = @()
$packageFiles = Get-ChildItem -LiteralPath $OutputDir -Recurse -File | Where-Object { $_.Name -ne 'SHA256SUMS.txt' } | Sort-Object FullName
foreach ($file in $packageFiles) {
    $relative = $file.FullName.Substring($OutputDir.Length).TrimStart([IO.Path]::DirectorySeparatorChar)
    $relative = $relative -replace '\\', '/'
    $sumLines += "$((Get-Sha256 $file.FullName))  $relative"
}
Set-Content -LiteralPath (Join-Path $OutputDir 'SHA256SUMS.txt') -Value ($sumLines -join "`n") -Encoding UTF8

Write-Host ''
Write-Host '构建完成。便携包位于：'
Write-Host "  $OutputDir"
Write-Host '包内包含：TailRemote.exe、tailremote.com、Web 目录（含 DSH-source.zip 对应源码归档）、许可证文件、BUILD-INFO.txt 与 SHA256SUMS.txt。'
Write-Host '本脚本到此结束：没有安装、没有启动、没有添加服务、没有改动网络。'
Write-Host '请先核对 Windows/README.md 中的访问控制要求，再在本机 DSH 中决定是否启动。'
