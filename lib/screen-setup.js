import { lstat, realpath } from 'node:fs/promises';
import { execFile, spawn as launch } from 'node:child_process';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { screenAssets } from './screen-assets.js';
import { checkedFiles, correspondingSource } from './portable-export.js';

const denied = (message, statusCode = 409) => Object.assign(new Error(message), {statusCode,screenSafe:true});
const stat = p => lstat(p).catch(e => { if(e.code!=='ENOENT') throw e; return null; });
const bin = {
  'darwin-arm64':'runtime/darwin-arm64/TailRemote DSH.app/Contents/MacOS/TailRemote',
  'win32-x64':'runtime/win32-x64/TailRemote.exe',
};
const macOptions = { timeout:15_000, maxBuffer:128*1024, env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin'} };
export function localScreenRequest(req, write = false) {
  const h = req.headers ?? {};
  if (!['127.0.0.1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)
      || !/^127\.0\.0\.1(?::\d{1,5})?$/.test(h.host ?? '')
      || Object.keys(h).some(k => /^(?:forwarded|x-forwarded-.*|tailscale-.*|x-real-ip)$/i.test(k))) return false;
  return !write || (req.method === 'POST' && h.origin === `http://${h.host}` && h['sec-fetch-site'] === 'same-origin');
}

// Connect without transmitting a request. Never stop or reuse another process.
function loopbackFree() {
  return new Promise(resolve => {
    const socket=createConnection({host:'127.0.0.1',port:17581});
    const done=ok=>{socket.destroy();resolve(ok);};
    socket.once('connect',()=>done(false)).once('error',e=>done(e.code==='ECONNREFUSED'));
    socket.setTimeout(1200,()=>done(false));
  });
}

// The component receives no DSH credentials, agent environment, or caller paths.
function componentEnv(platform, home) {
  const env={DSH_SCREEN_COMPONENT:'1'};
  if (platform==='darwin') return {...env,HOME:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'};
  for(const name of ['SystemRoot','WINDIR','USERPROFILE','LOCALAPPDATA','APPDATA','TEMP','TMP','ProgramFiles','ProgramW6432','ProgramFiles(x86)']) {
    if (process.env[name]) env[name]=process.env[name];
  }
  env.PATH=path.join(env.SystemRoot||'C:\\Windows','System32');
  return env;
}

// One visible helper belongs to one plugin instance. A closed parent pipe also
// stops it when the DSH process exits before the effect disposer can run.
export function createScreenSetup(root, {platform=process.platform,arch=process.arch,home=os.homedir(),
  systemApplications='/Applications',assets=screenAssets,run=promisify(execFile),spawn=launch,portAvailable=loopbackFree}={}) {
  const dir=path.join(root,'screen'), key=`${platform}-${arch}`;
  const spec=assets.runtime?.[key], entry=bin[key];
  const supported=Boolean(entry), executable=entry && path.join(dir,entry);
  let phase='idle', child=null, disposed=false, busy=false, permissions=null;
  const live=()=>{ if (disposed) throw denied('插件已卸载，请刷新。'); };
  async function existing() {
    if (platform!=='darwin') return null;
    for(const folder of [path.join(home,'Applications'),systemApplications]) {
      for(const name of ['TailRemote Private.app','TailRemote.app','TailRemote DSH.app']) {
        if(await stat(path.join(folder,name))) return 'external';
      }
    }
    return null;
  }
  async function status(local) {
    const normal=(await stat(dir))?.isDirectory() && await realpath(dir)===dir;
    const hasSource=Boolean(normal && assets.source?.['Mac/web/app.js'] && assets.source?.['README.md']
      && (await stat(path.join(dir,'Mac/web/app.js')))?.isFile() && (await stat(path.join(dir,'README.md')))?.isFile());
    const installed=local ? await existing() : null;
    const bundled=Boolean(supported && hasSource && spec && entry===spec.entry && spec.files?.[entry]
      && (await stat(executable))?.isFile() && await realpath(executable)===executable);
    const running=Boolean(child);
    const occupied=Boolean(local && installed && !running && bundled && !await portAvailable());
    return {ok:true,local,platform,supported,bundled,installed,occupied,hasSource,running,phase,
      ...(local && running && permissions && {permissions}),
      canStart:Boolean(local && !disposed && !running && bundled && !occupied)};
  }
  async function verify() {
    if(!spec || !entry || entry!==spec.entry || !spec.files?.[entry]) throw denied('当前平台尚未构建内置屏幕组件。');
    await checkedFiles(dir,assets.source);
    await checkedFiles(dir,spec.files);
    if (platform==='darwin') {
      const app=path.join(dir,'runtime/darwin-arm64/TailRemote DSH.app');
      if(!((await stat(executable))?.mode & 0o111)) throw denied('组件缺少执行权限，请用 macOS 归档实用工具重新解压或从源码重建。');
      await run('/usr/bin/codesign',['--verify','--strict',app],macOptions);
      const {stderr}=await run('/usr/bin/codesign',['--display','--verbose=4',app],macOptions);
      const hash=/^CDHash=([a-f0-9]{40})$/m.exec(stderr)?.[1];
      if(!hash || hash!==spec.cdhash || !/^Identifier=local\.dsh\.tailremote$/m.test(stderr)) throw denied('内置屏幕组件签名不匹配。');
    }
    if(await realpath(executable)!==executable) throw denied('屏幕组件路径已改变。');
  }
  function stop() {
    const p=child;
    if(!p || phase==='stopping') return;
    phase='stopping';
    p.stdin.end();
    // Kill only the ChildProcess that we created, never a PID from a file or a peer.
    const timer=setTimeout(()=>{ if(child===p) p.kill('SIGTERM'); },2000);
    // AppKit may be waiting in a native approval dialog and unable to handle
    // SIGTERM. A hung component must not keep sharing after the owner stops it.
    const deadline=setTimeout(()=>{ if(child===p && p.exitCode===null && p.signalCode===null) p.kill('SIGKILL'); },5000);
    timer.unref();deadline.unref();
    p.once('close',()=>{clearTimeout(timer);clearTimeout(deadline);});
  }
  async function start() {
    const info=await status(true);
    if(info.occupied || (info.canStart && !await portAvailable())) throw denied('已有屏幕服务运行中。请先在本机退出它，再启动内置共享。');
    if(!info.canStart) throw denied('屏幕组件已在运行，或当前平台缺少完整组件。');
    await verify();
    live();
    const p=spawn(executable,[],{cwd:path.dirname(executable),env:componentEnv(platform,home),stdio:['pipe','pipe','ignore'],shell:false,detached:false,windowsHide:false});
    child=p;phase='approval';permissions=null;
    let line='';
    p.stdin.on('error',()=>{});
    p.stdout.on('error',()=>{});
    p.stdout.on('data',data=>{
      if(child!==p || phase==='stopping') return;
      const lines=(line+String(data)).split('\n');line=lines.pop().slice(-80);
      for (const item of lines) {
        const marker=/^DSH_SCREEN:(approval|starting|ready|declined|error)\r?$/.exec(item);
        if(marker) phase=marker[1];
        const bits=/^DSH_SCREEN:permissions-([01])([01])\r?$/.exec(item);
        if(bits && platform==='darwin') permissions={screen:bits[1]==='1',control:bits[2]==='1'};
      }
    });
    const ended=(code,signal)=>{
      if(child!==p) return;
      child=null;
      if(phase==='stopping') phase='idle';
      else if(!['declined','error'].includes(phase)) phase=code===0 && !signal ? 'idle':'error';
    };
    p.once('exit',ended);p.once('close',ended);
    await new Promise((resolve,reject)=>{
      p.once('error',()=>{ if(!p.pid) ended(1);reject(denied('系统未能打开内置组件，请检查本地签名和系统权限。')); });
      p.once('spawn',resolve);
    });
    live();
  }
  async function action(body,local) {
    if(!local || !body || Object.keys(body).length!==2 || body.confirm!==true || !['start','stop','screen','control'].includes(body.action)) {
      throw denied('请在这台电脑的本地 DSH 中确认操作。',403);
    }
    live();
    if(busy) throw denied('屏幕组件正在处理，请稍后再试。');
    busy=true;
    try {
      if(body.action==='start') await start();
      else if(body.action==='stop') stop();
      else {
        if(!child || !child.stdin.writable || platform!=='darwin' || !permissions || permissions[body.action]!==false
          || !['ready','starting','error'].includes(phase)) throw denied('请先在本机启动共享并检查权限。');
        child.stdin.write(body.action==='screen' ? 'S' : 'C');
      }
      return await status(true);
    } catch(e) {
      if(e.screenSafe) throw e;
      throw denied('屏幕源码或内置组件校验失败。请用完整插件包或从源码重新构建。');
    } finally {busy=false;}
  }
  async function source() { return correspondingSource(dir,assets); }
  return {status,action,source,isBusy:()=>busy || Boolean(child),dispose(){disposed=true;stop();}};
}
