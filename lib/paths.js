import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const resolveDshHome = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
export const resolveAgentsHome = () => process.env.AGENTS_HOME || path.join(os.homedir(), '.agents');
export const resolveSyncStateDir = () => path.join(resolveDshHome(), 'state', 'dsh-cross-sync');

const encodeUnit = (ch) => /^[A-Za-z0-9._-]$/.test(ch)
  ? ch : `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;

export function encodeSegment(raw) {
  if (typeof raw !== 'string' || !raw) throw new TypeError('Empty path segment');
  if (raw === '.' || raw === '..') return '~002E'.repeat(raw.length);
  return raw.split('').map(encodeUnit).join(''); // DSH encodes UTF-16 units, not code points.
}

export function projectKey(cwd) {
  if (typeof cwd !== 'string' || !cwd) throw new TypeError('Empty project path');
  const readable = cwd.replace(/[/\\:]+/g, '-').split('').map(encodeUnit).join('');
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

export const isWindowsStylePath = (value) => typeof value === 'string'
  && (/^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\'));
export const isAbsoluteLocalPath = (value, platform = process.platform) => typeof value === 'string'
  && !value.includes('\0') && (platform === 'win32' ? isWindowsStylePath(value) : value.startsWith('/'));
export const pathBaseNameAnyOS = (p) => typeof p === 'string' ? (p.split(/[/\\]+/).filter(Boolean).at(-1) ?? '') : '';

export function normalizeComparePath(p) {
  const normalized = (typeof p === 'string' ? p : '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export const isValidRelativePosixPath = (rel) => typeof rel === 'string' && rel.length > 0
  && !/[\\\0]/.test(rel) && !rel.startsWith('/') && !rel.split('/').some((s) => s === '.' || s === '..');
export const toPosixRelPath = (rel) => rel.replace(/\\/g, '/');
export const fromPosixRelPath = (rel) => rel.split('/').join(path.sep);

export function resolveWorkspaceKey(cwd, workspaceMappings = [], workspaces = []) {
  const samePath = (p) => typeof cwd === 'string' && !!cwd && typeof p === 'string' && !!p
    && normalizeComparePath(p) === normalizeComparePath(cwd);
  const mapping = workspaceMappings.find((m) => samePath(m?.localPath));
  if (mapping) return { key: mapping.key, matchedBy: 'mapping' };
  const basename = pathBaseNameAnyOS(cwd).toLowerCase();
  if (basename === 'default-workspace' || workspaces.some((ws) => ws?.isDefault && samePath(ws.path))) {
    return { key: 'default-workspace', matchedBy: 'default' };
  }
  return { key: basename || 'default-workspace', matchedBy: 'basename' };
}

export function resolveLocalWorkspaceCwd(workspaceKey, originalCwd, workspaceMappings = [], workspaces = [],
  fallbackCwd = path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace')) {
  const mapping = workspaceMappings.find((m) => m?.key === workspaceKey && isAbsoluteLocalPath(m.localPath));
  if (mapping) return { cwd: mapping.localPath, matchedBy: 'mapping' };
  if (isAbsoluteLocalPath(originalCwd)) {
    const ws = workspaces.find((item) => normalizeComparePath(item?.path) === normalizeComparePath(originalCwd));
    if (ws || existsSync(originalCwd)) return { cwd: ws?.path || originalCwd, matchedBy: 'exact' };
  }
  const key = typeof workspaceKey === 'string' ? workspaceKey.toLowerCase() : '';
  const ws = key && workspaces.find((item) => isAbsoluteLocalPath(item?.path)
    && (key === item.title?.toLowerCase() || key === pathBaseNameAnyOS(item.path).toLowerCase()));
  return ws ? { cwd: ws.path, matchedBy: 'basename' } : { cwd: fallbackCwd, matchedBy: 'fallback' };
}

export function getLocalNetworkAddresses(port) {
  const result = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const { family, internal, address } of addresses ?? []) {
      if ((family !== 'IPv4' && family !== 4) || internal || address.startsWith('169.254.')) continue;
      const [a, b] = address.split('.').map(Number);
      if (a === 198 && (b === 18 || b === 19)) continue; // Exclude proxy fake-IP TUN ranges (RFC 2544)
      const kind = /tailscale/i.test(name) || (a === 100 && b >= 64 && b <= 127) ? 'tailscale' : 'lan';
      result.push({ kind, address, interface: name, url: `http://${address}:${port}` });
    }
  }
  return result.sort((a, b) => Number(b.kind === 'tailscale') - Number(a.kind === 'tailscale'));
}
