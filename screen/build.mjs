// DSH screen component, 2026-12-23. Offline build only: no install, launch or network setup.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const self = await realpath(path.dirname(fileURLToPath(import.meta.url)));
const root = path.dirname(self);
const key = `${process.platform}-${process.arch}`;
const mac = key === 'darwin-arm64';
if (!mac && key !== 'win32-x64') throw Error('Build the host on Apple Silicon or Windows x64.');
const arg = process.argv[2];
if (!arg || !path.isAbsolute(arg) || process.argv.length !== 3) throw Error('Usage: node screen/build.mjs <new absolute output directory>');
const out = path.join(await realpath(path.dirname(path.resolve(arg))),path.basename(path.resolve(arg)));
const relative = path.relative(self,out);
if (!relative || !(path.isAbsolute(relative) || relative.startsWith('..'+path.sep))) throw Error('Use a new directory outside screen/.');
const archiveOnly = await lstat(path.join(self,'source-tools.mjs')).then(() => true, e => { if(e.code==='ENOENT') return false; throw e; });
const {gatherSource,zipSource} = archiveOnly ? await import('./source-tools.mjs') : await import('../lib/screen-source.js');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pins = map => Object.fromEntries([...map].map(([p,data])=>[p,sha(data)]));
const bytes = (map, name) => { if(!map.has(name)) throw Error('Required file missing: '+name); return map.get(name); };
const names = JSON.parse(bytes(await gatherSource(self,['source-files.json']),'source-files.json'));
const files = await gatherSource(self,names);
if (!Buffer.from(JSON.stringify(names,null,2)+'\n').equals(bytes(files,'source-files.json'))) throw Error('Unexpected file list formatting.');
for (const p of ['build.mjs','LICENSE','README.md','Mac/build.sh','Mac/web/app.js','Windows/build-windows.ps1','Windows/source/web/index.html']) bytes(files,p);
const core = archiveOnly ? null : await gatherSource(root,(await import('../lib/portable-export.js')).coreNames);
const tools = archiveOnly ? bytes(await gatherSource(self,['source-tools.mjs']),'source-tools.mjs') : bytes(core,'lib/screen-source.js');
const sources = new Map(files);
sources.set('source-tools.mjs',tools);
const sourceArchive = zipSource(sources);
const embedded = path.join(out,'DSH-source.zip');
const snapshot = path.join(out,'input');
const stage = path.join(out,'native');
const app = 'TailRemote DSH.app';
const prefix = `runtime/${key}/`;
const execPath = mac ? `${app}/Contents/MacOS/TailRemote` : 'TailRemote.exe';
const web = mac ? `${app}/Contents/Resources/Web` : 'Web';
async function emit(dir,map) {
  for (const [p,data] of map) {
    const dest = path.join(dir,p);
    await mkdir(path.dirname(dest),{recursive:true});
    await writeFile(dest,data,{flag:'wx',mode:p.endsWith('.sh') || p.endsWith('/Contents/MacOS/TailRemote') ? 0o755 : 0o644});
  }
}
await mkdir(out,{mode:0o700}); // Never overwrite the checkout or an existing build.
await emit(snapshot,files); // Unlisted files cannot enter the compiler's input directory.
await writeFile(embedded,sourceArchive,{flag:'wx'});
const options = {cwd:snapshot,stdio:'inherit',env:{...process.env,DSH_SCREEN_SOURCE:embedded}};
let cdhash;
if (mac) {
  execFileSync('/bin/bash',[path.join(snapshot,'Mac/build.sh'),stage],options);
  const appDir = path.join(stage,app);
  execFileSync('/usr/bin/codesign',['--verify','--strict',appDir]);
  const {spawnSync} = await import('node:child_process');
  const info = spawnSync('/usr/bin/codesign',['--display','--verbose=4',appDir],{encoding:'utf8'});
  cdhash = /^CDHash=([0-9a-f]{40})$/m.exec(info.stderr)?.[1];
  if (info.status !== 0 || !cdhash || !/^Identifier=local\.dsh\.tailremote$/m.test(info.stderr)) throw Error('Unexpected signing identity.');
} else {
  const ps = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  execFileSync(ps,['-NoProfile','-NonInteractive','-File',path.join(snapshot,'Windows/build-windows.ps1'),
    '-WorkDir',path.join(out,'work'),'-OutputDir',stage],options);
}
// Enumerate only the fresh compiler output, never arbitrary files on the installed device.
async function artifacts(folder,base='') {
  const result=[];
  for (const item of await readdir(folder,{withFileTypes:true})) {
    const name = base+item.name;
    if (item.isDirectory()) result.push(...await artifacts(path.join(folder,item.name),name+'/'));
    else if (item.isFile()) result.push(name);
    else throw Error('Linked or special file in compiler output.');
  }
  return result.sort();
}
const built = await gatherSource(stage,mac ? await artifacts(path.join(stage,app),app+'/') : await artifacts(stage));
bytes(built,execPath);
if (!bytes(built,web+'/DSH-source.zip').equals(sourceArchive)) throw Error('Missing corresponding source.');
const native = new Map([...built].map(([p,data])=>[prefix+p,data]));
const spec = {source:pins(files),tools:sha(tools),runtime:{[key]:{entry:prefix+execPath,cdhash,files:pins(native)}}};
if (core) {
  const plugin = path.join(out,'dsh-cross-sync');
  // Record all other installed files so the updater can detect local edits.
  core.delete('lib/screen-assets.js');
  spec.bundle = pins(core);
  core.set('lib/screen-assets.js',Buffer.from('// Generated by screen/build.mjs from the reviewed inputs and signed or local runtime.\nexport const screenAssets = Object.freeze('+JSON.stringify(spec,null,2)+');\n'));
  const release = new Map(core);
  for (const [name,data] of [...files,...native]) release.set('screen/'+name,data);
  const zip = (await import('../lib/portable-export.js')).pluginZip(release);
  await emit(plugin,release);
  if(mac) execFileSync('/usr/bin/codesign',['--verify','--strict',path.join(plugin,'screen',prefix,app)]);
  await writeFile(path.join(out,'dsh-cross-sync.zip'),zip,{flag:'wx'});
  console.log('Complete plugin:',plugin,'ZIP SHA256:',sha(zip));
} else console.log('Rebuilt screen component:',stage);
