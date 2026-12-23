// Distribution and source downloads use explicit file lists, not directory walks.
// Never package local state, tools, logs or linked developer files by accident.
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { screenAssets } from './screen-assets.js';
import { gatherSource, zipSource } from './screen-source.js';

const modules = `change-sync chunk-transport desk-entry device-picker legacy-backoff mail-box
  mail-session mail-setup mail-tools mail-transport mail-version management-transport models-sync
  paths plugin-enrollment plugins-sync portable-export public-bundle public-download public-release public-zip
  quick-connect screen-assets screen-entry
  screen-inline screen-setup screen-source session-attachments session-chunks session-devices
  session-management sessions-sync skills-sync sync-engine tailnet-entry tailscale-helper
  update-channel update-github update-install update-release`;
export const coreNames = Object.freeze(['LICENSE', 'NOTICE.md', 'README.md', 'client.js', 'cordis.patch.yml', 'icon.svg', 'index.js', 'package.json',
  'locale/en.json', 'locale/zh.json', ...modules.split(/\s+/).map(name => `lib/${name}.js`)]);
export const digest = data => createHash('sha256').update(data).digest('hex');

export async function checkedFiles(dir, pins) {
  if (!pins || !Object.keys(pins).length || !(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) {
    throw new Error('屏幕模块目录缺失或指向了其他位置。');
  }
  const files = await gatherSource(dir, Object.keys(pins));
  for (const [name,data] of files) {
    if (digest(data) !== pins[name]) throw new Error('屏幕文件已变化，请用插件内的构建命令重新生成。');
  }
  if (files.size !== Object.keys(pins).length) throw new Error('屏幕模块不完整。');
  return files;
}

export function pluginZip(files) {
  return zipSource(new Map([...files].map(([name,data]) => ['dsh-cross-sync/'+name,data])));
}

export async function correspondingSource(dir, assets = screenAssets) {
  const files = await checkedFiles(dir, assets.source);
  if (assets.tools) {
    const tools = await checkedFiles(path.dirname(dir), {'lib/screen-source.js':assets.tools});
    files.set('source-tools.mjs',tools.get('lib/screen-source.js'));
  }
  return zipSource(files);
}

export async function portableBundle(source, assets = screenAssets) {
  const root = await realpath(source);
  const files = await gatherSource(root, coreNames);
  const dir = path.join(root,'screen');
  const present = await lstat(dir).then(() => true, e => { if(e.code==='ENOENT') return false; throw e; });
  // A core-only signature update must never masquerade as the complete product.
  if (!present || !assets?.source?.['Mac/web/app.js'] || !Object.keys(assets.runtime).length) throw new Error('本机只安装了同步核心。请使用带有屏幕源码的完整插件目录。');
  if (digest(files.get('lib/screen-source.js')) !== assets.tools) throw new Error('构建工具已改变，请用插件源码重新构建。');
  const pins = { ...assets.source };
  for (const spec of Object.values(assets.runtime)) Object.assign(pins, spec.files);
  for (const [name, data] of await checkedFiles(dir,pins)) files.set('screen/'+name,data);
  return pluginZip(files);
}
