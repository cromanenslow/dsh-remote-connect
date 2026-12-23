// Optional offline acceptance test using the two signed assets. Only an
// isolated linked copy is changed; no live DSH profile or GitHub account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../lib/portable-export.js';
import { MAC_ENTRY, validateBundle } from '../lib/public-bundle.js';
import { PUBLIC_REPOSITORY, SIGNED_NAME, ZIP_NAME, verifyPublicZip } from '../lib/public-release.js';
import { gatherSource } from '../lib/screen-source.js';
import { announceLiveRevision } from '../lib/update-install.js';

const assets = process.env.DSH_PUBLIC_TEST_ASSETS;
const inventory = 'lib/screen-assets.js';
test('public channel upgrades the entire linked tree, or restores it on HMR failure', {
  skip: !assets && 'set DSH_PUBLIC_TEST_ASSETS to a directory with the signed release pair', timeout: 90000,
}, async t => {
  const files = await gatherSource(assets, [ZIP_NAME, SIGNED_NAME]);
  const bytes = files.get(SIGNED_NAME), zip = files.get(ZIP_NAME);
  const version = JSON.parse(bytes).description.version;
  const installedVersion = version + '-rc.1';
  const {full} = verifyPublicZip({bytes, zip, version, installedVersion});
  const tmp = await realpath(os.tmpdir());
  const work = await mkdtemp(path.join(tmp, 'dsh-full-upgrade-'));
  t.after(async () => {
    assert.equal(await realpath(work), work);
    assert.equal(path.dirname(work), tmp);
    assert.match(path.basename(work), /^dsh-full-upgrade-[a-zA-Z0-9]+$/);
    await rm(work, {recursive:true, force:true, maxRetries:3});
  });
  const meta = JSON.parse(full.get('package.json'));
  const old = new Map(full);
  old.set('package.json', Buffer.from(JSON.stringify({...meta, version:installedVersion})));
  old.set('README.md', Buffer.from('Old fixture\n'));
  const src = full.get(inventory).toString();
  const prefix = src.slice(0, src.indexOf('{'));
  const spec = JSON.parse(src.slice(prefix.length, -3));
  for (const name of ['package.json','README.md']) spec.bundle[name] = digest(old.get(name));
  old.set(inventory, Buffer.from(prefix + JSON.stringify(spec,null,2) + ');\n'));
  validateBundle(old);
  const responses = new Map([...files].map(([n,b]) => [`https://github.com/${PUBLIC_REPOSITORY}/releases/download/v${version}/${n}`, b]));
  responses.set(`https://api.github.com/repos/${PUBLIC_REPOSITORY}/releases/latest`, JSON.stringify({
    tag_name:'v'+version, draft:false, prerelease:false,
    assets:[...files].map(([name,b])=>({name, size:b.length, state:'uploaded'})),
  }));
  for (const scenario of ['success','rollback','local-edit']) {
    const dir = path.join(work,scenario), root = path.join(dir,'package');
    for (const [n,b] of old) {
      const file = path.join(root,n);
      await mkdir(path.dirname(file),{recursive:true});
      await writeFile(file,b,{flag:'wx',mode:n===MAC_ENTRY ? 0o755 : 0o644});
    }
    const {createUpdateChannel,normalizeUpdateConfig} = await import(pathToFileURL(path.join(root,'lib/update-channel.js')));
    let config = normalizeUpdateConfig({mode:'publish',transport:'github',repository:'example/restricted'});
    let hmrCalls=0, downloads=0, requests=0, credentials=0, busy=true;
    let stop = announceLiveRevision(root,installedVersion);
    const hmr = {runExclusive:fn=>fn(), async reconcileProfile(ids) {
      assert.deepEqual(ids,['dsh-cross-sync']);
      const next = JSON.parse(await readFile(path.join(root,'package.json'))).version;
      assert.equal(next,++hmrCalls===1 ? version : installedVersion);
      stop(); stop = announceLiveRevision(root,next);
      if (scenario==='rollback' && hmrCalls===1) throw Error('Simulated activation failure');
      return {pending:[],warnings:[]};
    }};
    const channel = createUpdateChannel({dir, packageDir:root, getConfig:()=>config, getHmr:()=>hmr,
      getRuntimeVersion:async ()=>'0.3.0-rc.4', canInstall:()=>!busy,
      getGithubToken:()=>{credentials++; throw Error('Unexpected credential access');},
      githubRequest:async (url,o)=>{
        requests++; assert.equal(o.method,'GET'); assert.equal(o.credentials,'omit');
        assert.equal(new Headers(o.headers).has('Authorization'),false);
        assert(responses.has(url)); if (url.endsWith(ZIP_NAME)) downloads++;
        return new Response(responses.get(url));
      }});
    assert.equal((await channel.check()).phase,'paused');
    assert.equal(requests,0);
    config = normalizeUpdateConfig({mode:'follow',transport:'github-public'});
    assert.equal((await channel.check()).phase,'available');
    assert.equal(downloads,0);
    busy=false;
    if (scenario==='local-edit') await writeFile(path.join(root,'personal.txt'),'do not replace',{flag:'wx'});
    const result=await channel.check();
    assert.equal(result.phase,scenario==='success'?'applied':'error',result.detail);
    assert.equal(hmrCalls,scenario==='success'?1:scenario==='rollback'?2:0);
    assert.equal(channel.isApplying(),false);
    const expected=scenario==='success'?full:old;
    const installed=await gatherSource(root,[...expected.keys()]);
    for (const [n,b] of installed) assert(b.equals(expected.get(n)),n);
    assert(!(await readdir(root)).includes('.signed-update.lock'));
    if (scenario==='success') {
      if (process.platform!=='win32') assert((await stat(path.join(root,MAC_ENTRY))).mode & 0o111);
      const backup=(await readdir(dir)).find(n=>n.startsWith('.dsh-cross-sync-backup-'));
      assert.equal(JSON.parse(await readFile(path.join(dir,backup,'previous/package.json'))).version,installedVersion);
      assert.equal((await channel.check()).phase,'current');
    } else if (scenario==='rollback') {
      assert.match((await channel.check()).detail,/failed previously/);
      assert.equal(hmrCalls,2);
    } else assert.equal(await readFile(path.join(root,'personal.txt'),'utf8'),'do not replace');
    assert.equal(downloads,1);
    assert.equal(credentials,0);
    stop();
  }
});
