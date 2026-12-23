import { test } from 'node:test';
import assert from 'node:assert/strict';
import {checkMailVersion} from '../lib/mail-version.js';

const fixture=(mode='follow')=>{
  let reads=0;const stored={mode};const controller=new AbortController();
  const deps={config:()=>stored,running:()=>'1.7.0',installed:async()=>'1.7.0',signal:controller.signal,
    updates:{check:async()=>{reads++;return {phase:'current',version:'1.7.0'};}}};
  return {deps,controller,check:()=>checkMailVersion(deps),reads:()=>reads};
};
test('trusted follow runs its real update check; disabled or publisher channels never enroll or publish on request',async()=>{
  for(const [mode,status] of [['follow','current'],['off','local-compatible'],['publish','publisher']]){
    const f=fixture(mode);assert.deepEqual(await f.check(),{ok:true,version:'1.7.0',status});assert.equal(f.reads(),Number(mode==='follow'));
  }
});
test('stale running code, update errors, unverified new versions and authority changes do not start rendezvous',async()=>{
  for(const change of [d=>d.installed=async()=>'1.8.0',d=>d.updates.check=async()=>({phase:'available',version:'1.7.0'}),d=>d.updates.check=async()=>{throw Error('offline');},d=>d.config=()=>({mode:'follow'}),d=>d.updates.check=async()=>({phase:'current',version:'1.6.0'})]){
    const f=fixture();change(f.deps);assert.deepEqual(await f.check(),{ok:false,status:'mail_update_unavailable'});
  }
  const old=fixture('off');old.deps.running=old.deps.installed=()=>'1.6.0';assert.deepEqual(await old.check(),{ok:false,status:'mail_update_required'});
  const aborted=fixture();aborted.controller.abort();assert.equal((await aborted.check()).ok,false);
});
