import { compareVersions } from './update-release.js';

// Mail cannot enroll a device, switch repositories or create a publisher key.
// A new feature is usable only after the Host actually mounted compatible bytes.
export async function checkMailVersion({running,installed,config,updates,signal}) {
  const unavailable = {ok:false,status:'mail_update_unavailable'};
  try {
    const v=running(), onDisk=await installed();
    if(signal.aborted || typeof v!=='string' || v!==onDisk) return unavailable;
    const source=config();
    const result=(status)=>compareVersions(v,'1.7.0')>=0 ? {ok:true,version:v,status} : {ok:false,status:'mail_update_required'};
    if(source.mode==='off') return result('local-compatible');
    if(source.mode==='publish') {
      // Publishing is independently managed; a chat command must not sign/upload.
      return result('publisher');
    }
    if(source.mode!=='follow') return unavailable;
    // Reuses exactly the background updater, including key pin, compatibility
    // and live-revision checks. No differently configured fallback or installer.
    const state=await updates.check();
    if(signal.aborted || config()!==source || running()!==v || await installed()!==v) return unavailable;
    if(state?.phase!=='current' || state.version!==v) return unavailable;
    return result('current');
  } catch {return unavailable;}
}
