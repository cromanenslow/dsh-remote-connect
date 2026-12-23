import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { compareVersions, isAllowedReleasePath } from './update-release.js';
import { checkedInstallation, MAC_APP, MAC_ENTRY, validateBundle } from './public-bundle.js';

const liveKey = Symbol.for('@local/dsh-cross-sync/live-revision/v1');
const live = globalThis[liveKey] ??= new Map();
export function announceLiveRevision(packageDir, version) {
  const revision = { version };
  live.set(packageDir, revision);
  return () => { if (live.get(packageDir) === revision) live.delete(packageDir); };
}

const entryId = 'dsh-cross-sync';
const notFound = (err) => err?.code === 'ENOENT';
const maybeStat = (file) => fs.lstat(file).catch(err => { if (!notFound(err)) throw err; });
const read = (filename) => fs.readFile(filename).catch(err => { if (!notFound(err)) throw err; });
const readManifest = async dir => JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
const wantedName = '@local/dsh-cross-sync';
const run = promisify(execFile);

async function writeDurable(filename, bytes, mode = 0o600) {
  const handle = await fs.open(filename, 'wx', mode);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
}

async function replace(filename, bytes, mode) {
  const staged = path.join(path.dirname(filename), `.cross-sync-update-${randomUUID()}.tmp`);
  try {
    await writeDurable(staged, bytes, mode);
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(staged, filename); break; }
      catch (err) {
        if (process.platform !== 'win32' || !['EBUSY', 'EACCES', 'EPERM'].includes(err.code) || attempt >= 5) throw err;
        await sleep((attempt + 1) * 50);
      }
    }
  }
  finally { await fs.unlink(staged).catch(err => { if (!notFound(err)) throw err; }); }
}

async function safetyCheck(root, parent, filename) {
  if (await fs.realpath(root) !== root || await fs.realpath(parent) !== parent) throw new Error('Linked plugin path changed during update');
  const existing = await maybeStat(filename);
  if (existing && !existing.isFile()) throw new Error('Plugin update refused an irregular file');
  return existing;
}

function assertReconciled(outcome) {
  if (!outcome || outcome.restartReason || outcome.pending?.length || outcome.warnings?.length) {
    throw new Error('DSH could not safely hot-reload the signed update');
  }
}

async function waitForRevision(root, version, previous) {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const observed = live.get(root);
    if (observed && observed !== previous && observed.version === version) return;
    await sleep(80);
  }
  throw new Error(`DSH did not report the active sync plugin version ${version}`);
}

async function preflight(stage, files, signal, complete = false) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS;
  for (const [relative, bytes] of files) {
    const script = relative.endsWith('.js') && !relative.startsWith('screen/');
    if (!complete && !script && relative !== 'package.json') continue;
    signal?.throwIfAborted();
    const target = path.join(stage, ...relative.split('/'));
    if (!target.startsWith(stage + path.sep)) throw new Error('Invalid staged path');
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeDurable(target, bytes, relative === MAC_ENTRY || relative.endsWith('.sh') ? 0o700 : 0o600);
    if (script) {
      try { await run(process.execPath, ['--check', target], { env, timeout: 7000, signal, windowsHide: true, maxBuffer: 16 * 1024 }); }
      catch (err) { signal?.throwIfAborted(); throw new Error(`Invalid or unsupported JavaScript in signed release: ${relative}`, { cause: err }); }
    }
  }
}

async function withPackageLock(root, operation) {
  const file = path.join(root, '.signed-update.lock');
  const owner = Buffer.from(randomUUID());
  try { await writeDurable(file, owner); }
  catch (err) { if (err.code === 'EEXIST') throw new Error('Another update is using this linked plugin directory'); throw err; }
  try { return await operation(owner); }
  finally {
    if ((await maybeStat(root))?.isDirectory() && await fs.realpath(root) === root && (await maybeStat(file))?.isFile() && (await read(file))?.equals(owner)) await fs.unlink(file);
  }
}

// Public releases are complete, immutable directories. Never overlay a signed
// core on top of old native files. Stage on the same volume and move the lock
// with the candidate; preserve the old tree as a private recovery copy.
async function installComplete({root, owner, current, verified, hmr, signal, waitForLive, previous}) {
  const {full, manifest, files} = verified;
  if (compareVersions(manifest.version,current.version) <= 0 || !(full instanceof Map)
      || [...files].some(([name, bytes]) => !full.get(name)?.equals(bytes))) throw new Error('Unexpected complete release');
  const {cdhash} = validateBundle(full);
  const before = await checkedInstallation(root, owner);
  const backup = await fs.mkdtemp(path.join(path.dirname(root), '.dsh-cross-sync-backup-'));
  await fs.chmod(backup, 0o700);
  const staged = path.join(backup, 'candidate'), original = path.join(backup, 'previous');
  await fs.mkdir(staged, {mode:0o700});
  await preflight(staged, full, signal, true);
  await writeDurable(path.join(staged, '.signed-update.lock'), owner);
  await checkedInstallation(staged, owner, full);
  if (process.platform === 'darwin') {
    const options = {env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}, timeout:15000, maxBuffer:128*1024, signal};
    const app = path.join(staged, MAC_APP);
    await run('/usr/bin/codesign', ['--verify','--strict',app], options);
    const {stderr} = await run('/usr/bin/codesign', ['--display','--verbose=4',app], options);
    if (!/^Identifier=local\.dsh\.tailremote$/m.test(stderr) || /^CDHash=([a-f0-9]{40})$/m.exec(stderr)?.[1] !== cdhash) {
      throw new Error('Unexpected screen component signature');
    }
  }
  await writeDurable(path.join(backup, 'recovery.json'), Buffer.from(JSON.stringify({from:current.version, to:manifest.version, original:'previous'})));
  await checkedInstallation(root, owner, before);
  signal?.throwIfAborted();
  await fs.rename(root, original);
  let swapped = false;
  try {
    await fs.rename(staged, root);
    swapped = true;
    await checkedInstallation(root, owner, full);
    assertReconciled(await hmr.reconcileProfile([entryId]));
    await waitForLive(root, manifest.version, previous);
  } catch (error) {
    try {
      if (swapped) {
        await checkedInstallation(root, owner, full);
        await fs.rename(root, staged);
      }
      if (await maybeStat(root)) throw new Error('The linked plugin path is no longer free');
      await fs.rename(original, root);
      if (swapped) {
        const prior = live.get(root);
        assertReconciled(await hmr.reconcileProfile([entryId]));
        if (live.get(root)?.version !== current.version) await waitForLive(root, current.version, prior);
      }
    } catch (rollback) {
      throw Object.assign(new AggregateError([error,rollback], 'Complete update needs local recovery from the adjacent backup'), {activationFailed:true});
    }
    throw Object.assign(new Error('Complete plugin update failed; the previous directory was restored', {cause:error}), {activationFailed:swapped});
  }
  // A stale lock in a backup must not trigger a rollback of a live, healthy update.
  const oldLock = path.join(original, '.signed-update.lock');
  try {
    if (await fs.realpath(original) === original && (await maybeStat(oldLock))?.isFile() && (await read(oldLock))?.equals(owner)) await fs.unlink(oldLock);
  } catch { /* the recovery copy remains intact */ }
  return {status:'applied', version:manifest.version};
}

// Called only with a release already verified against the locally trusted key.
// The package lives in its existing linked directory. Keep successful backups
// outside that directory; never replace the profile or package-store metadata.
export async function installVerifiedRelease({ packageDir, verified, installedVersion, hmr, signal, waitForLive = waitForRevision }) {
  if (typeof hmr?.runExclusive !== 'function' || typeof hmr?.reconcileProfile !== 'function') throw new Error('This DSH profile cannot live-update linked plugins');
  const root = await fs.realpath(packageDir);
  const { manifest, files } = verified;
  if (manifest.name !== wantedName || !(files instanceof Map) || !files.has('package.json') || !files.has('index.js') || [...files.keys()].some(name => !isAllowedReleasePath(name))) throw new Error('Unexpected update contents');
  const previous = live.get(root);
  signal?.throwIfAborted();
  return withPackageLock(root, owner => hmr.runExclusive(async () => {
    signal?.throwIfAborted();
    const current = await readManifest(root);
    if (current.name !== wantedName || current.version !== installedVersion) throw new Error('The local plugin changed before the update started');
    // This patch defines a single managed bundle entry. Do not accept a
    // release that also rewires unrelated parts of the profile.
    const patch = files.get('cordis.patch.yml');
    if (!patch || !patch.equals(await fs.readFile(path.join(root, 'cordis.patch.yml')))) throw new Error('The release changes the plugin registration; a normal installer update is required');
    if (verified.full) return installComplete({root, owner, current, verified, hmr, signal, waitForLive, previous});
    const originals = new Map();
    for (const [relative, bytes] of files) {
      const filename = path.join(root, ...relative.split('/'));
      const stat = await safetyCheck(root, path.dirname(filename), filename);
      const original = await read(filename);
      if (original?.equals(bytes)) continue;
      originals.set(relative, { filename, original, bytes, mode: stat && (stat.mode & 0o777) });
    }
    const backupDir = await fs.mkdtemp(path.join(path.dirname(root), '.dsh-cross-sync-backup-'));
    await fs.chmod(backupDir, 0o700);
    await preflight(path.join(backupDir, 'verified-release'), files, signal);
    for (const [relative, { original }] of originals) if (original) {
      const file = path.join(backupDir, ...relative.split('/'));
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeDurable(file, original);
    }
    await writeDurable(path.join(backupDir, 'recovery.json'), Buffer.from(JSON.stringify({
      from: installedVersion, to: manifest.version, newFiles: [...originals].filter(([, row]) => !row.original).map(([name]) => name),
    })));
    const changed = [];
    try {
      // Commit the version declaration last so a restart before publication
      // cannot announce a version that has not been completely written.
      const ordered = [...originals].sort(([a], [b]) => Number(a === 'package.json') - Number(b === 'package.json'));
      for (const [, row] of ordered) {
        await safetyCheck(root, path.dirname(row.filename), row.filename);
        const observed = await read(row.filename);
        if (row.original ? !observed?.equals(row.original) : observed) throw new Error('A local plugin file changed during update');
        await replace(row.filename, row.bytes, row.mode);
        changed.push(row);
      }
      assertReconciled(await hmr.reconcileProfile([entryId]));
      await waitForLive(root, manifest.version, previous);
      return { status: 'applied', version: manifest.version };
    } catch (updateError) {
      try {
        for (const row of changed.reverse()) {
          await safetyCheck(root, path.dirname(row.filename), row.filename);
          if (!(await read(row.filename))?.equals(row.bytes)) throw new Error('A local edit prevented automatic rollback');
          if (row.original) await replace(row.filename, row.original, row.mode);
          else await fs.unlink(row.filename);
        }
        if (changed.length) {
          const before = live.get(root);
          assertReconciled(await hmr.reconcileProfile([entryId]));
          // If the failed release never unloaded the previous instance, it
          // already provides the rollback health proof.
          if (live.get(root)?.version !== current.version) await waitForLive(root, current.version, before);
        }
      } catch (rollbackError) {
        throw new AggregateError([updateError, rollbackError], 'Plugin update failed and rollback needs local attention');
      }
      throw new Error('Signed plugin update failed; the previous version was restored', { cause: updateError });
    }
  }));
}
