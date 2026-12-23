import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveDshHome, resolveAgentsHome, isValidRelativePosixPath } from './paths.js';

const limit = 10 * 1024 * 1024;
const ignored = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.git', 'node_modules']);
// Never treat machine credentials or transfer scratch files as skill assets.
const ignoredName = (name) => ignored.has(name.toLowerCase())
  || /^(?:\.env(?:\.|$)|\.credentials\.|\.npmrc$|\.netrc$|\.pypirc$|\.ssh$|\.gnupg$|\.aws$|\.dsh-sync-)|\.(?:pem|key|p12|pfx)$/i.test(name);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const lstat = (p) => fs.lstat(p).catch((e) => { if (e.code !== 'ENOENT') throw e; });
const inside = (root, target) => {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

// Reject Windows aliases and alternate data streams even on macOS so paths are portable.
export const isSkillPath = relPath => isValidRelativePosixPath(relPath) && !relPath.split('/').some((part) => !part || ignoredName(part)
  || /[<>:"|?*\x00-\x1f]|[ .]$|^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));

function skillPath({ dshHome = resolveDshHome(), agentsHome = resolveAgentsHome(), root, relPath }) {
  if (root !== 'dsh' && root !== 'agents') throw new TypeError('Unknown skills root');
  if (!isSkillPath(relPath)) throw new TypeError('Invalid skill path');
  const base = path.resolve(root === 'dsh' ? dshHome : agentsHome, 'skills');
  return { base, target: path.join(base, ...relPath.split('/')), key: `${root}:${relPath}` };
}

export async function scanLocalSkills(options = {}) {
  const { dshHome = resolveDshHome(), agentsHome = resolveAgentsHome(), includeSymlinks = false } = options;
  const files = [], skippedSymlinks = [];
  for (const [root, base] of [['dsh', path.join(dshHome, 'skills')], ['agents', path.join(agentsHome, 'skills')]]) {
    const baseInfo = await lstat(base);
    if (!baseInfo || (!baseInfo.isDirectory() && !baseInfo.isSymbolicLink())) continue;
    if (baseInfo.isSymbolicLink() && !includeSymlinks) {
      skippedSymlinks.push({ root, relPath: '', target: await fs.readlink(base) });
      continue;
    }
    const realBase = await fs.realpath(base);
    async function walk(dir, prefix, ancestors) {
      const realDir = await fs.realpath(dir);
      if (ancestors.has(realDir)) return; // Directory symlinks may form cycles.
      const next = new Set(ancestors).add(realDir);
      for (const name of (await fs.readdir(dir)).sort()) {
        if (ignoredName(name)) continue;
        const relPath = prefix ? `${prefix}/${name}` : name;
        let entry;
        try { entry = skillPath({ dshHome, agentsHome, root, relPath }); } catch { continue; }
        let info = await lstat(entry.target);
        if (!info) continue;
        if (info.isSymbolicLink()) {
          const real = await fs.realpath(entry.target).catch(() => undefined);
          if (!includeSymlinks || !real || !inside(realBase, real)) {
            skippedSymlinks.push({ root, relPath, target: await fs.readlink(entry.target) });
            continue;
          }
          info = await fs.stat(entry.target);
        }
        if (info.isDirectory()) await walk(entry.target, relPath, next);
        else if (info.isFile() && info.size <= limit) {
          const bytes = await fs.readFile(entry.target);
          if (bytes.length <= limit) files.push({ root, relPath, key: entry.key, size: bytes.length, mtimeMs: info.mtimeMs, sha256: hash(bytes) });
        }
      }
    }
    if ((await fs.stat(base)).isDirectory()) await walk(base, '', new Set());
  }
  return { files, skippedSymlinks };
}

export async function readSkillFile(options) {
  const { root, relPath, includeSymlinks = false } = options;
  const { base, target, key } = skillPath(options);
  if (!includeSymlinks) {
    let entry = base;
    for (const segment of ['', ...relPath.split('/')]) {
      if (segment) entry = path.join(entry, segment);
      if ((await lstat(entry))?.isSymbolicLink()) throw new Error('Skill path contains a symlink');
    }
  }
  const [realBase, realTarget] = await Promise.all([fs.realpath(base), fs.realpath(target)]);
  if (!inside(realBase, realTarget)) throw new Error('Skill path escapes its root');
  const info = await fs.stat(realTarget);
  if (!info.isFile() || info.size > limit) throw new Error('Unsupported skill file');
  const bytes = await fs.readFile(realTarget);
  if (bytes.length > limit) throw new Error('Skill file exceeds 10 MiB');
  return { root, relPath, key, mtimeMs: info.mtimeMs, size: bytes.length, sha256: hash(bytes), contentBase64: bytes.toString('base64') };
}

export async function writeSkillFile(options) {
  const { base, target, key } = skillPath(options);
  const { includeSymlinks = false, contentBase64, mtimeMs } = options;
  if (typeof contentBase64 !== 'string' || contentBase64.length > Math.ceil(limit / 3) * 4) throw new TypeError('Invalid skill content');
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== contentBase64) throw new TypeError('Invalid skill content');
  const skipped = { status: 'skipped-symlink', key };
  if ((await lstat(base))?.isSymbolicLink() && !includeSymlinks) return skipped;
  await fs.mkdir(base, { recursive: true });
  const realBase = await fs.realpath(base);
  let parent = realBase;
  const parts = options.relPath.split('/');
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    const info = await lstat(parent);
    if (info?.isSymbolicLink()) {
      const real = includeSymlinks && await fs.realpath(parent).catch(() => undefined);
      if (!real || !inside(realBase, real)) return skipped;
      parent = real;
    } else if (!info) await fs.mkdir(parent, { recursive: true });
  }
  const dest = path.join(parent, path.basename(target));
  const info = await lstat(dest);
  if (info?.isSymbolicLink() && !includeSymlinks) return skipped;
  if (info?.isFile() && info.size === bytes.length && hash(await fs.readFile(dest)) === hash(bytes)) {
    return { status: 'unchanged', key };
  }
  const tmp = path.join(parent, `.dsh-sync-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmp, bytes, { flag: 'wx' });
    if (Number.isFinite(mtimeMs) && mtimeMs >= 0) await fs.utimes(tmp, new Date(), mtimeMs / 1000);
    await fs.rename(tmp, dest); // Replaces a permitted final symlink, never dereferences it for writes.
  } finally { await fs.unlink(tmp).catch(() => {}); }
  return { status: 'written', key };
}
