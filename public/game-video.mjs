// A signature alone cannot tell whether this browser can actually decode the
// video. Verify the first frame from the authenticated, persisted asset URL.
const running=new Map();
export function nextVideo(g) {
  for (const a of Object.values(g.assets)) {
    const v=a.versions.find(v=>v.playback==='pending');
    if (v) return {asset:a.id,version:v.version,hash:v.hash};
  }
}
export function checkVideo(pid,source) {
  const root='/api/games/'+encodeURIComponent(pid);
  const url=root+'/assets/'+encodeURIComponent(source.asset)+'/'+source.version;
  if (running.has(url)) return running.get(url);
  const promise=(async()=>{
    const video=document.createElement('video');
    video.preload='auto';video.muted=true;video.playsInline=true;
    const result=await new Promise(resolve=>{
      const done=value=>{
        clearTimeout(timer);video.onloadeddata=video.onerror=null;
        video.removeAttribute('src');video.load();resolve(value);
      };
      const timer=setTimeout(()=>done({decoded:false}),30000);
      video.onerror=()=>done({decoded:false});
      video.onloadeddata=()=>done({decoded:video.videoWidth>0 && video.videoHeight>0,
        width:video.videoWidth,height:video.videoHeight,seconds:Number.isFinite(video.duration)?video.duration:null});
      video.src=url;
    });
    const res=await fetch(root+'/playback',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...source,...result})});
    if (!res.ok) throw Error('บันทึกผลตรวจวิดีโอไม่ได้ กรุณาตรวจเวอร์ชัน');
    return result.decoded;
  })().finally(()=>running.delete(url));
  running.set(url,promise);
  return promise;
}

