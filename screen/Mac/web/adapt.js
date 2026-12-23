// Private viewer: use the usable stage, with native modes only on physical screens.
export function sizeFor(d, win, w, h, ratio=1) {
  if (!d || !(w>=320 && h>=200)) return null;
  const W=win?d.pixelWidth:d.width,H=win?d.pixelHeight:d.height;
  const dpi=!win && d.pixelWidth>=1.5*d.width;
  const want=w/h;
  if(d.isVirtual){
    const k=Math.min(3840/w,2160/h,Math.max(win?ratio:1,800/w,600/h));
    const width=Math.round(w*k/2)*2,height=Math.round(h*k/2)*2;
    return Math.abs(width-W)<4 && Math.abs(height-H)<4 ? null : {width,height,hiDPI:dpi};
  }
  const fill=(a,b)=>Math.min((a/b)/want,want/(a/b));
  const now=fill(W,H);
  let best=null,score=-Infinity;
  for(const mode of d.modes||[]){
    const [a,b,s]=Array.isArray(mode)?mode:[mode.width,mode.height,1];
    if(!a||!b||a<800||b<600||s!==(dpi?2:1)||a>3840||b>2160)continue;
    const value=fill(a,b);
    if(value<now+0.035)continue;
    const rank=value-0.025*Math.abs(Math.log((a*b)/(w*h*(win?ratio*ratio:1))));
    if(rank>score){best={width:a,height:b,hiDPI:dpi};score=rank}
  }
  return best;
}
export function adapt(stage,video,state,api,apply){
  let revision=0,timer,busy=false,again=false,last='',disabled=false;
  const choices=new Map();
  const later=()=>{revision++;clearTimeout(timer);timer=setTimeout(update,1100)};
  async function update(){
    if(busy){again=true;return}
    const {display:d,session:s,win,fit}=state();
    if(disabled || !d || !s?.id || !fit || document.hidden || video.readyState<2 || s.pc.connectionState!=='connected')return;
    const base='/api/displays/'+encodeURIComponent(d.id);
    const at=revision;
    const active=()=>state().session===s && state().display===d && state().fit &&
      s.pc.connectionState==='connected' && !document.hidden && !disabled;
    const stable=()=>active() && at===revision;
    busy=true;
    try{
      if(win&&!d.isVirtual&&!d.modes&&!choices.has(d.id))choices.set(d.id,await api(base+'/modes'));
      if(!stable())return;
      const next=sizeFor({...d,modes:d.modes||choices.get(d.id)},win,stage.clientWidth,stage.clientHeight,window.devicePixelRatio);
      if(!next){last='';return}
      const key=[s.id,d.id,next.width,next.height].join(':');
      if(last===key)return;
      // A mode change affects every viewer. Leave shared sessions alone.
      const status=await api('/api/status');
      if(!stable() || status.connections!==1 || video.readyState<2 ||
          (Array.isArray(status.sessions) && status.sessions.length>1))return;
      last=key;
      const result=await api(base+'/mode','POST',{...next,sessionID:s.id});
      if(active())apply(result);
    }catch{ /* Keep the complete original frame on unsupported modes. */ }
    finally{busy=false;if(again){again=false;later()}}
  }
  new ResizeObserver(later).observe(stage);
  video.addEventListener('playing',later);
  video.addEventListener('resize',later);
  document.addEventListener('visibilitychange',later);
  window.addEventListener('pagehide',()=>{disabled=true;clearTimeout(timer)});
  window.addEventListener('pageshow',()=>{disabled=false;later()});
}
