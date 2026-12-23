import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createSignedRelease, verifySignedRelease, generateReleaseKeyPair, releaseKeyFingerprint, compareVersions,
  supportsDshVersion, MAX_RELEASE_WIRE_BYTES } from './update-release.js';
import { installVerifiedRelease } from './update-install.js';
import { normalizeGithubRepository, publishGithubRelease, readGithubRelease } from './update-github.js';
import { signEnrollmentOffer } from './plugin-enrollment.js';
import { signDisplay } from './session-devices.js';
import { PUBLIC_KEY, PUBLIC_REPOSITORY, readPublicOffer } from './public-release.js';
import { screenAssets } from './screen-assets.js';

export const UPDATE_INTERVAL_MS = 60_000;
export const emptyUpdateConfig = () => ({ mode: 'off', transport: 'peer', repository: '', sourcePeerId: '', publicKey: '' });
export function normalizeUpdateConfig(value) {
  if (!value || typeof value !== 'object' || !['off', 'publish', 'follow'].includes(value.mode)) throw new Error('Invalid plugin update mode');
  if (value.mode === 'off') return emptyUpdateConfig();
  const transport = value.transport ?? 'peer';
  if (transport === 'github-public') {
    if (value.mode !== 'follow' || value.sourcePeerId || (value.repository && value.repository !== PUBLIC_REPOSITORY)
        || (value.publicKey && value.publicKey !== PUBLIC_KEY) || value.token) throw new Error('The public channel is read-only and uses a fixed signer');
    return { ...emptyUpdateConfig(), mode:'follow', transport, repository:PUBLIC_REPOSITORY, publicKey:PUBLIC_KEY };
  }
  if (!['peer', 'github'].includes(transport)) throw new Error('Invalid plugin update transport');
  const repository = transport === 'github' ? normalizeGithubRepository(value.repository) : '';
  const config = { ...emptyUpdateConfig(), mode: value.mode, transport, repository };
  if (value.mode !== 'follow') return value.confirmPublish === true ? { ...config, confirmPublish:true } : config;
  if ((transport === 'peer' && (typeof value.sourcePeerId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.sourcePeerId)))
    || typeof value.publicKey !== 'string' || value.publicKey.length > 128) throw new Error('Select a paired publisher and enter its signing public key');
  releaseKeyFingerprint(value.publicKey);
  return { ...config, sourcePeerId: transport === 'peer' ? value.sourcePeerId : '', publicKey: value.publicKey };
}

export const isGithubUpdateToken = token => typeof token === 'string' && /^github_pat_[A-Za-z0-9_]{25,250}$/.test(token);
export const githubUpdateCredentialKey = (repository, role) => {
  if (!['publish', 'follow'].includes(role)) throw new Error('Invalid GitHub credential role');
  const repoId = createHash('sha256').update(normalizeGithubRepository(repository)).digest('hex');
  return `dsh-cross-sync/github-${role}-${repoId}`;
};

async function readJSON(file, maxBytes) {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid update state file');
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
}

async function atomicJSON(file, data, exclusive = false) {
  const temp = path.join(path.dirname(file), `.update-${randomUUID()}.tmp`);
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(data)); await handle.sync(); }
    finally { await handle.close(); }
    if (exclusive) await fs.link(temp, file);
    else await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(err => { if (err.code !== 'ENOENT') throw err; }); }
}

export async function readLocalDshVersion() {
  // Resolve the running CLI's installation, not some other dsh on PATH.
  const cli = process.argv[1] && await fs.realpath(process.argv[1]).catch(() => null);
  for (const candidate of [process.env.DSH_INSTALL_DIR, cli && path.dirname(cli)]) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    let directory = candidate;
    for (let depth = 0; depth < 9; depth++) {
      const manifest = await readJSON(path.join(directory, 'package.json'), 1024 * 1024).catch(() => null);
      if (manifest?.name === '@deepseek-ai/dsh' && typeof manifest.version === 'string') return manifest.version;
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  return null;
}

export function createUpdateChannel({ dir, packageDir, getConfig, getPeers, getHmr, readOffer, getRuntimeVersion = readLocalDshVersion,
  getRunningVersion, getGithubToken, githubRequest, canInstall = () => true, install = installVerifiedRelease, signal }) {
  let running, published, githubPublished, installedVersion = '', pending = false;
  let state = { phase: 'idle' };
  const keyFile = path.join(dir, 'package-update-signing-key.json');
  const releaseFile = path.join(dir, 'package-update-latest.json');
  const rejectedFile = path.join(dir, 'package-update-rejected.json');
  const check = () => {
    if (running) return running;
    running = execute().catch(err => {
      if (!signal?.aborted) state = { ...state, phase: 'error', detail: String(err?.message || err).slice(0, 350) };
      return state;
    }).finally(() => { running = undefined; pending = false; });
    return running;
  };

  async function execute() {
    signal?.throwIfAborted();
    const config = getConfig();
    if (config.mode === 'off') {
      published = undefined;
      githubPublished = undefined;
      return state = { phase: 'idle' };
    }
    const metadata = await readJSON(path.join(packageDir, 'package.json'), 256 * 1024);
    installedVersion = metadata?.version;
    if (typeof installedVersion !== 'string') throw new Error('Cannot read the installed plugin version');
    if (getRunningVersion && getRunningVersion() !== installedVersion) throw new Error('The local plugin version has not loaded yet');
    if (config.mode === 'publish') {
      // A manual replacement must not turn a locally tested workstation
      // into an unattended distributor of the first public build.
      if (screenAssets.bundle && !config.confirmPublish) {
        published = githubPublished = undefined;
        return state = { phase:'paused', version:installedVersion };
      }
      let key = await readJSON(keyFile, 4096);
      // A workstation can test a local build without replacing the signed
      // artifact, contacting GitHub, or changing the user's publisher policy.
      if (/\+local(?:\.|$)/.test(installedVersion)) {
        githubPublished = undefined;
        published = undefined;
        const saved = key && await readJSON(releaseFile, MAX_RELEASE_WIRE_BYTES);
        if (saved) {
          verifySignedRelease(saved, { publicKey: key.publicKey, installedVersion: '0.0.0-0' });
          published = { release: saved };
        }
        return state = { phase: 'local', version: installedVersion,
          ...(key && { publicKey: key.publicKey, fingerprint: releaseKeyFingerprint(key.publicKey) }) };
      }
      if (!key) {
        const pair = generateReleaseKeyPair();
        try { await atomicJSON(keyFile, pair, true); key = pair; }
        catch (err) { if (err.code !== 'EEXIST') throw err; key = await readJSON(keyFile, 4096); }
      }
      const fingerprint = releaseKeyFingerprint(key.publicKey);
      const saved = published?.release ?? await readJSON(releaseFile, MAX_RELEASE_WIRE_BYTES);
      if (saved) verifySignedRelease(saved, { publicKey: key.publicKey, installedVersion: '0.0.0-0' });
      if (saved && compareVersions(saved.manifest.version, installedVersion) > 0) throw new Error('Publisher version is older than its last signed release');
      if (!saved || compareVersions(saved.manifest.version, installedVersion) < 0) {
        // Only a locally mounted version bump publishes. Never sign a package
        // supplied by a peer; never replace signed bytes under the same version.
        const bridge023 = installedVersion === '1.7.1' && metadata.engines?.dsh === '^0.2.3-alpha.3 || 0.3.0-alpha.1';
        const candidate = await createSignedRelease({ packageDir, privateKey: key.privateKey, bridge023 });
        verifySignedRelease(candidate, { publicKey: key.publicKey, installedVersion: '0.0.0-0' });
        if (candidate.manifest.version !== installedVersion) throw new Error('Publisher version changed while the release was being built');
        signal?.throwIfAborted();
        if (getConfig().mode !== 'publish') return state;
        await atomicJSON(releaseFile, candidate);
        published = { release: candidate };
      } else published = { release: saved };
      state = { phase: 'publishing', version: installedVersion, availableVersion: published.release.manifest.version, publicKey: key.publicKey, fingerprint };
      if (config.transport === 'github') {
        const token = await getGithubToken?.(config.repository, 'publish');
        if (!isGithubUpdateToken(token)) throw new Error('Add this repository’s local GitHub publishing credential in Sync settings');
        const uploadKey = `${config.repository.toLowerCase()}:${installedVersion}:${published.release.signature}`;
        if (getConfig().mode !== 'publish' || getConfig().repository !== config.repository) return state;
        if (githubPublished !== uploadKey) {
          await publishGithubRelease({ repository: config.repository, token, release: published.release, signal, request: githubRequest });
          githubPublished = uploadKey;
        }
        state = { ...state, phase: 'published' };
      }
      return state;
    }

    published = undefined;
    const fingerprint = releaseKeyFingerprint(config.publicKey);
    state = { phase: 'checking', version: installedVersion, fingerprint };
    const stillFollowing = () => {
      const next = getConfig();
      return next.mode === 'follow' && next.transport === config.transport && next.repository === config.repository
        && next.sourcePeerId === config.sourcePeerId && next.publicKey === config.publicKey && canInstall();
    };
    const mayDownload = async manifest => {
      const target = manifest.version;
      state = { ...state, phase:'available', availableVersion:target };
      const runtimeVersion = await getRuntimeVersion();
      if (!runtimeVersion || !supportsDshVersion(manifest.engines.dsh, runtimeVersion)) throw new Error('The signed release is not compatible with the running DSH version');
      const rejected = await readJSON(rejectedFile, 4096);
      if (rejected?.version === target && rejected?.fingerprint === fingerprint) throw new Error('This release failed previously and was not retried automatically. Waiting for a newer version.');
      return stillFollowing();
    };
    let reply, verified;
    if (config.transport === 'github-public') {
      if (config.publicKey !== PUBLIC_KEY || config.repository !== PUBLIC_REPOSITORY) throw new Error('Public update source mismatch');
      verified = await readPublicOffer({ installedVersion, signal, request:githubRequest, mayDownload });
      if (verified?.deferred) return state;
    } else if (config.transport === 'github') {
      const token = await getGithubToken?.(config.repository, 'follow');
      if (!isGithubUpdateToken(token)) throw new Error('Add this repository’s local read-only GitHub credential in Sync settings');
      reply = await readGithubRelease({ repository: config.repository, token, installedVersion, signal, request: githubRequest });
    } else {
      const peer = getPeers().find(row => row.id === config.sourcePeerId && row.enabled && row.deviceId);
      if (!peer) throw new Error('The trusted publisher is no longer an enabled paired device');
      reply = await readOffer(peer, installedVersion);
    }
    signal?.throwIfAborted();
    if (reply?.unavailableVersion) {
      state = { ...state, availableVersion: reply.unavailableVersion };
      throw new Error('The new GitHub version has no downloadable signed package. The installed version was not changed.');
    }
    if (reply?.release) verified = verifySignedRelease(reply.release, { publicKey: config.publicKey, installedVersion });
    if (!verified) return state = { ...state, phase: 'current' };
    const target = verified.manifest.version;
    if (!verified.full && !await mayDownload(verified.manifest)) return state;
    signal?.throwIfAborted();
    if (!stillFollowing()) return state;
    pending = true;
    state = { ...state, phase: 'applying' };
    try {
      const result = await install({ packageDir, verified, installedVersion, hmr: getHmr(), signal });
      return state = { ...state, phase: result.status, version: result.version };
    } catch (err) {
      if ((!signal?.aborted || err?.name !== 'AbortError') && (!verified.full || err.activationFailed)) {
        await atomicJSON(rejectedFile, { version: target, fingerprint });
      }
      throw err;
    }
  }

  return {
    async attestDisplay(packet) {
      const config = getConfig();
      if (config.mode!=='publish') return;
      const key = await readJSON(keyFile,4096);
      if (!key || signal?.aborted || getConfig()!==config) return;
      return signDisplay(packet,key.privateKey);
    },
    async attestEnrollment({ repository, deviceId, receiverDeviceId, challenge, bundles }) {
      const config = getConfig();
      if (config.mode !== 'publish' || config.transport !== 'github' || config.repository !== repository) return null;
      const key = await readJSON(keyFile, 4096);
      if (!key || getConfig() !== config || signal?.aborted) return null;
      return signEnrollmentOffer({ repository, deviceId, receiverDeviceId, challenge, bundles }, key.privateKey);
    },
    check,
    isApplying: () => pending,
    state: () => getConfig().mode === 'off' ? { mode: 'off', phase: 'idle', version: getRunningVersion?.() || installedVersion }
      : ({ ...state, mode: getConfig().mode, transport: getConfig().transport, version: state.version || installedVersion }),
    offer(version) {
      if (getConfig().mode !== 'publish' || getConfig().transport !== 'peer' || !published) return { release: null };
      if (compareVersions(published.release.manifest.version, version) <= 0) return { release: null };
      return { release: published.release };
    },
  };
}
