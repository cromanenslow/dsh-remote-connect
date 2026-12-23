import { execFile, spawn } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { constants, createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { portableBundle } from './portable-export.js';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const releases = 'https://pkgs.tailscale.com/stable/';
const loginUrl = /https:\/\/login\.tailscale\.com\/[^\s<>"'`]+/;
const idle = { active: false, action: null, progress: 0, detail: '', error: null };
const run = (file, args, options) => exec(file, args, { windowsHide: true, ...options });
const errorMessage = (error) => error instanceof Error ? error.message : String(error);
const isTailnetIPv4 = (ip) => typeof ip === 'string' && isIPv4(ip) && /^100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])\./.test(ip);
const ipv4 = (ips) => Array.isArray(ips) ? ips.find(isTailnetIPv4) ?? null : null;

// Relay is the peer's home region even when using a direct path. Only report
// an active path, and do not expose public IPs, relay endpoints, ports or VNIs.
function currentPath(peer) {
  if (peer.Active !== true) return;
  if (typeof peer.PeerRelay === 'string' && peer.PeerRelay) return { type: 'peer-relay' };
  if (typeof peer.CurAddr === 'string' && peer.CurAddr) return { type: 'direct' };
  if (typeof peer.Relay === 'string' && /^[a-z0-9-]{1,24}$/i.test(peer.Relay)) return { type: 'derp', region: peer.Relay.toUpperCase() };
}

// A stopped daemon still reports its last IP, network map and peer Online bits.
// None of these are evidence of a route from this machine.
export function statusFromCli(data) {
  const backend = data.BackendState;
  const ip = ipv4(data.Self?.TailscaleIPs) ?? ipv4(data.TailscaleIPs);
  const connected = backend === 'Running' && data.Self?.Online !== false && Boolean(ip);
  const authUrl = trustedLoginUrl(data.AuthURL);
  const state = connected ? 'connected' : backend === 'Stopped' ? 'installed_not_running'
    : backend === 'NeedsMachineAuth' ? 'needs_approval'
    : backend === 'NeedsLogin' || authUrl ? 'needs_login' : 'connecting';
  const onlinePeers = [];
  if (connected) for (const peer of Object.values(data.Peer ?? {})) {
    if (peer?.Online !== true) continue;
    const address = ipv4(peer.TailscaleIPs);
    if (!address) continue;
    const name = [peer.HostName, peer.DNSName].find(v => typeof v === 'string' && v) || address;
    // 条件展开只在 CLI 真有值时加键：旧数据/旧测试无 DNS/ID 时行结构不变，也不写 null。
    const dnsName = typeof peer.DNSName === 'string' ? peer.DNSName.trim().replace(/\.$/, '') : '';
    const nodeId = typeof peer.ID === 'string' ? peer.ID.trim() : '';
    const connection = currentPath(peer);
    onlinePeers.push({ name, os: typeof peer.OS === 'string' ? peer.OS : '', ip: address,
      ...(dnsName && { dnsName }), ...(nodeId && /^[A-Za-z0-9_-]{1,128}$/.test(nodeId) && { nodeId }),
      ...(connection && { connection }) });
  }
  return { state, connected, running: state !== 'installed_not_running', source: 'cli',
    authUrl, selfIp: connected ? ip : null,
    ...(connected && typeof data.Self?.ID === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(data.Self.ID) && {selfNodeId:data.Self.ID}),
    selfDnsName: connected && typeof data.Self?.DNSName === 'string' ? data.Self.DNSName.replace(/\.$/, '') || null : null,
    onlinePeers, onlinePeerIps: onlinePeers.map(peer => peer.ip) };
}

// A background DSH process may not have access to the macOS app's local API.
// Verify the tunnel by its adapter (not by CGNAT IPv4 alone) in that case.
function tunnelAddress(interfaces) {
  for (const [name, rows] of Object.entries(interfaces)) {
    if (!rows?.length) continue;
    const ip = ipv4(rows.filter(row => !row.internal).map(row => row.address));
    if (ip && (/tailscale/i.test(name) || (/^utun\d+$/.test(name) && rows.some(row => /^fd7a:115c:a1e0:/i.test(row.address))))) return ip;
  }
  return null;
}

export function hasTailscaleTunnel() {
  try { return Boolean(tunnelAddress(os.networkInterfaces())); }
  catch { return false; } // A transient OS enumeration error must not crash the timer.
}

async function accessible(file, mode) {
  try { await access(file, mode); return true; } catch { return false; }
}

async function firstAccessible(candidates) {
  for (const file of candidates) if (await accessible(file)) return file;
  return null;
}

async function findCli(candidates) {
  for (const file of candidates) {
    if (path.isAbsolute(file)) {
      if (await accessible(file)) return file;
    } else {
      try { await run(file, ['version'], { timeout: 1200 }); return file; } catch {}
    }
  }
  return null;
}

function launch(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// Avoid cmd.exe expansion of URL query parameters and user profile paths.
function powershell(script, values, options) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    ...options, env: { ...process.env, ...values },
  });
}

function openUrl(url) {
  if (process.platform === 'darwin') return launch('/usr/bin/open', [url]);
  if (process.platform === 'win32') {
    return powershell('$ErrorActionPreference = "Stop"; Start-Process -FilePath $env:DSH_TS_URL',
      { DSH_TS_URL: url }, { timeout: 5000 });
  }
  return launch('xdg-open', [url]);
}

function trustedLoginUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://login.tailscale.com' && !url.username && !url.password
        && url.pathname.startsWith('/')) return url.href;
  } catch {}
  return null;
}

async function releaseMetadata(signal) {
  const res = await fetch(`${releases}?mode=json`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: 'error',
  });
  if (!res.ok) throw new Error(`Tailscale release metadata: HTTP ${res.status}`);
  return res.json();
}

async function download(filename, target, signal, onProgress) {
  const res = await fetch(`${releases}${filename}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]), redirect: 'error',
  });
  if (!res.ok || !res.body) throw new Error(`Tailscale download: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length'));
  let received = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (total > 0) onProgress(Math.min(received / total, 1));
      callback(null, chunk);
    },
  });
  await pipeline(res.body, meter, createWriteStream(target, { flags: 'wx' }), { signal });
}

export function createTailscaleManager({ pluginRootDir, platform = process.platform, home = os.homedir() } = {}) {
  const macApps = ['/Applications/Tailscale.app', path.join(home, 'Applications', 'Tailscale.app')];
  const winDirs = ['C:\\Program Files\\Tailscale', 'C:\\Program Files (x86)\\Tailscale'];
  const appCandidates = platform === 'darwin' ? macApps : platform === 'win32'
    ? winDirs.map((dir) => path.join(dir, 'tailscale-ipn.exe')) : [];
  const cliCandidates = platform === 'darwin'
    ? [...macApps.map((dir) => path.join(dir, 'Contents/MacOS/Tailscale')),
        '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', 'tailscale']
    : platform === 'win32'
      ? [...winDirs.map((dir) => path.join(dir, 'tailscale.exe')), 'tailscale.exe', 'tailscale']
      : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', 'tailscale'];
  let task = { ...idle };
  let controller;

  async function getStatus() {
    const result = {
      state: 'not_installed', installed: false, running: false, connected: false,
      binPath: null, appPath: null, selfIp: null, selfDnsName: null, authUrl: null,
      onlinePeers: [], onlinePeerIps: [], source: null, task: { ...task },
    };
    try {
      [result.appPath, result.binPath] = await Promise.all([
        firstAccessible(appCandidates), findCli(cliCandidates),
      ]);
      if (!result.appPath && !result.binPath) return result;
      result.installed = true;
      result.state = 'installed_not_running';
      if (!result.binPath) return result;
      const { stdout } = await run(result.binPath, ['status', '--json'], {
        timeout: 3500, maxBuffer: 2 * 1024 * 1024,
        env: platform === 'darwin' ? { ...process.env, TAILSCALE_BE_CLI: '1' } : process.env,
      });
      const data = JSON.parse(stdout);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return result;
      if (data.BackendState) Object.assign(result, statusFromCli(data));
    } catch {
      // Fall back to a verified tunnel interface rather than asking users to
      // restart an app that is already connected. Peer discovery still needs CLI.
    } finally {
      if (result.source !== 'cli') {
        const ip = tunnelAddress(os.networkInterfaces());
        if (ip) Object.assign(result, { state: 'connected', installed: true, running: true, connected: true, selfIp: ip, source: 'interface' });
      }
      result.task = { ...task };
    }
    return result;
  }

  async function start() {
    try {
      if (platform === 'darwin') {
        const app = await firstAccessible(appCandidates);
        await run('/usr/bin/open', ['-a', app ?? 'Tailscale'], { timeout: 5000 });
      } else if (platform === 'win32') {
        await launch(await firstAccessible(appCandidates) ?? 'tailscale-ipn.exe', []);
      } else {
        const bin = await findCli(cliCandidates);
        if (!bin) return { ok: false, error: 'Install Tailscale and start tailscaled first.' };
        try { await run(bin, ['up'], { timeout: 2500 }); } catch (error) {
          return { ok: false, error: `Start tailscaled and run tailscale up in a terminal: ${errorMessage(error)}` };
        }
      }
      return { ok: true, message: 'Started Tailscale' };
    } catch (error) { return { ok: false, error: errorMessage(error) }; }
  }

  async function login() {
    try {
      let status = await getStatus();
      if (status.state === 'not_installed') return { ok: false, error: 'Tailscale is not installed yet' };
      if (status.state === 'installed_not_running') {
        await start();
        await delay(1200);
        status = await getStatus();
      }
      if (status.connected) return { ok: true, alreadyConnected: true, selfIp: status.selfIp };
      let authUrl = trustedLoginUrl(status.authUrl);
      if (authUrl) {
        await openUrl(authUrl);
        return { ok: true, authUrl };
      }
      if (status.binPath) {
        let output;
        try { output = await run(status.binPath, [platform === 'linux' ? 'up' : 'login'], { timeout: 2500 }); }
        catch (error) { output = error; }
        authUrl = trustedLoginUrl(`${output.stdout ?? ''}\n${output.stderr ?? ''}`.match(loginUrl)?.[0]);
      }
      if (authUrl) await openUrl(authUrl);
      else {
        const started = await start();
        if (!started.ok) return started;
      }
      return { ok: true, authUrl, launchedApp: !authUrl };
    } catch (error) { return { ok: false, error: errorMessage(error) }; }
  }

  function update(progress, detail) { Object.assign(task, { progress, detail }); }

  async function installMac(signal) {
    const filename = (await releaseMetadata(signal)).MacZips?.universal;
    if (typeof filename !== 'string' || !/^Tailscale-[0-9A-Za-z._-]+\.zip$/.test(filename)) {
      throw new Error('Invalid official macOS release filename');
    }
    const temp = await mkdtemp(path.join(os.tmpdir(), 'dsh-tailscale-'));
    try {
      const archive = path.join(temp, filename);
      const extractDir = path.join(temp, 'extract');
      const source = path.join(extractDir, 'Tailscale.app');
      const detail = 'Downloading Tailscale...';
      update(10, detail);
      await download(filename, archive, signal, (ratio) => update(10 + Math.floor(ratio * 68), detail));
      if ((await stat(archive)).size <= 1024 * 1024) throw new Error('Tailscale ZIP is too small');
      update(82, 'Extracting Tailscale.app...');
      await run('/usr/bin/ditto', ['-xk', archive, extractDir], { signal, timeout: 120_000 });
      if (!(await stat(source)).isDirectory()) throw new Error('Tailscale.app was not found in the archive');
      const targetDir = await accessible('/Applications', constants.W_OK)
        ? '/Applications' : path.join(home, 'Applications');
      await mkdir(targetDir, { recursive: true });
      const target = path.join(targetDir, 'Tailscale.app');
      if (!await accessible(target)) {
        // Stage on the destination filesystem before publishing the app bundle.
        const staging = await mkdtemp(path.join(targetDir, '.dsh-tailscale-'));
        try {
          const stagedApp = path.join(staging, 'Tailscale.app');
          await run('/usr/bin/ditto', [source, stagedApp], { signal, timeout: 120_000 });
          signal.throwIfAborted();
          if (!await accessible(target)) await rename(stagedApp, target);
        } finally { await rm(staging, { recursive: true, force: true }); }
      }
      update(94, 'Launching Tailscale...');
      await run('/usr/bin/open', ['-a', target], { signal, timeout: 5000 });
      return 'Installed and launched Tailscale';
    } finally { await rm(temp, { recursive: true, force: true }); }
  }

  async function installWindows(signal) {
    let installed = false;
    try {
      await run('winget', ['--version'], { signal, timeout: 5000 });
      update(35, 'Installing Tailscale via winget...');
      await run('winget', ['install', '--id', 'Tailscale.Tailscale', '-e', '--source', 'winget',
        '--accept-package-agreements', '--accept-source-agreements'], { signal, timeout: 600_000 });
      installed = true;
    } catch { signal.throwIfAborted(); }
    if (!installed) {
      const meta = await releaseMetadata(signal);
      const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'x86' : 'amd64';
      const filename = meta.MSIs?.[arch] ?? meta.Exes?.[0];
      if (typeof filename !== 'string' || !/^tailscale-setup-[0-9A-Za-z._-]+\.(msi|exe)$/.test(filename)) {
        throw new Error('Invalid official Windows release filename');
      }
      const temp = await mkdtemp(path.join(os.tmpdir(), 'dsh-tailscale-'));
      try {
        const installer = path.join(temp, filename);
        const detail = 'Downloading Tailscale installer...';
        update(15, detail);
        await download(filename, installer, signal, (ratio) => update(15 + Math.floor(ratio * 70), detail));
        update(90, 'Complete the Tailscale installer to continue...');
        // Wait for the installer before deleting it; invoke it without a cmd shell.
        const options = { signal, timeout: 600_000 };
        if (filename.endsWith('.msi')) {
          try { await run('msiexec.exe', ['/i', installer], options); }
          catch (error) { if (error.code !== 3010) throw error; }
        } else {
          await powershell('$ErrorActionPreference = "Stop"; $p = Start-Process -FilePath $env:DSH_TS_INSTALLER -PassThru -Wait; exit $p.ExitCode',
            { DSH_TS_INSTALLER: installer }, options);
        }
      } finally { await rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
    }
    signal.throwIfAborted();
    update(94, 'Launching Tailscale...');
    const started = await start();
    return started.ok ? 'Installed and launched Tailscale' : 'Installed Tailscale; open it from the Start menu.';
  }

  function install() {
    if (task.active) return { ok: true, alreadyRunning: true, task: { ...task } };
    task = { active: true, action: 'install', progress: 5, detail: 'Fetching official Tailscale release...', error: null };
    controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        let detail;
        if (platform === 'darwin') detail = await installMac(signal);
        else if (platform === 'win32') detail = await installWindows(signal);
        else {
          try { await openUrl('https://tailscale.com/download'); } catch {}
          detail = 'Install Tailscale for your OS from https://tailscale.com/download';
        }
        signal.throwIfAborted();
        task = { ...idle, progress: 100, detail };
      } catch (error) {
        task = { ...idle, action: 'install', error: signal.aborted ? 'Tailscale installation cancelled' : errorMessage(error) };
      } finally { controller = undefined; }
    })();
    return { ok: true, task: { ...task } };
  }

  async function exportBundle() {
    if (typeof pluginRootDir !== 'string' || !pluginRootDir) throw new Error('Plugin root is required');
    const source = path.resolve(pluginRootDir);
    if (!(await stat(path.join(source, 'package.json'))).isFile()) throw new Error('Plugin package.json is missing');
    const desktop = path.join(home, 'Desktop');
    const folder = await realpath(await stat(desktop).then((info) => info.isDirectory(), () => false) ? desktop : home);
    let zipPath = path.join(folder, 'dsh-cross-sync.zip');
    const bytes = await portableBundle(source);
    const temp = await mkdtemp(path.join(folder, '.dsh-cross-sync-'));
    try {
      const zip = path.join(temp, 'bundle.zip');
      await writeFile(zip, bytes, { flag:'wx', mode:0o600 });
      for (let i=2;;i++) {
        try { await copyFile(zip,zipPath,constants.COPYFILE_EXCL); break; }
        catch (e) { if (e.code!=='EEXIST' || i>100) throw e; zipPath=path.join(folder,`dsh-cross-sync-${i}.zip`); }
      }
    } finally {
      if (path.dirname(temp)===folder && path.basename(temp).startsWith('.dsh-cross-sync-') && await realpath(temp)===temp) {
        await rm(temp, {recursive:true,force:true});
      }
    }
    try {
      if (platform === 'darwin') await launch('/usr/bin/open', ['-R', zipPath]);
      else if (platform === 'win32') await launch('explorer.exe', [`/select,${zipPath}`]);
    } catch {}
    return { ok: true, zipPath, hasScreen:true };
  }

  return {
    getStatus, async getOnlinePeerIps() { return (await getStatus()).onlinePeerIps; },
    install, start, login, exportBundle, dispose() { controller?.abort(); },
  };
}
