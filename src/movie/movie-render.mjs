import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID,createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {shots,selected,outdated} from '../../public/movie-model.mjs';
import {assetBytes} from '../game/game-queue.mjs';
import {digest,conflict} from '../game/game-store.mjs';

const run=promisify(execFile);
const clock=n=>new Date(Math.round(n*1000)).toISOString().slice(11,23).replace('.',',');
const text=s=>s.replace(/[\r\n{}<>\\]/g,' ');
const folder=(env,l,p)=>path.resolve(env.DATA_DIR||'./data','movie-exports',digest(JSON.stringify([l,p])));
export const outputFile=(env,l,p,id)=>path.join(folder(env,l,p),id+'.mp4');
export function renderPlan(g,height,subs=true) {
  if (![240,360,480,720,1080,1440,2160].includes(height)) throw Error('ตรวจความละเอียด');
  const all=shots(g.movie);
  const clips=g.movie.timeline.filter(c=>c.include).map(c=>{
    const s=all.find(item=>item.id===c.shotId), video=selected(g.assets,'video-'+s.id);
    if (!video || outdated(g.assets,s.id)) throw Error('ต้องอนุมัติวิดีโอปัจจุบัน '+s.id);
    if (video.seconds && video.seconds+0.1<c.trim+s.seconds) throw Error('วิดีโอสั้นกว่าช่วงที่เลือก '+s.id);
    const tracks=[];
    function track(key,start,end,level) {
      const v=selected(g.assets,key);
      if (v && level) tracks.push({v,start,end,level});
    }
    for (const l of s.lines) {
      if (l.end>s.seconds || selected(g.assets,'voice-'+l.id)?.seconds>l.end-l.start+0.05) throw Error('ปรับเวลาบทพูด '+l.id);
      track('voice-'+l.id,l.start,l.end,c.voice);
    }
    for (const kind of ['music','sound']) track(kind+'-'+s.id,0,s.seconds,c[kind]);
    const lines=c.caption?[{text:c.caption,start:0,end:s.seconds}]:s.lines;
    const srt=subs?lines.filter(l=>l.text).map((l,i)=>[i+1,clock(l.start)+' --> '+clock(l.end),text(l.text),''].join('\n')).join('\n'):'';
    return {video,tracks,srt,trim:c.trim,seconds:s.seconds,fade:Math.min(c.fade,s.seconds/2)};
  });
  if (!clips.length) throw Error('เลือกอย่างน้อยหนึ่งช็อต');
  return {id:randomUUID(),height,clips,status:'queued',progress:0};
}

// Each segment has identical H.264/AAC parameters. FFmpeg sees only files
// materialized by hash into a fresh workspace. No user paths or shell input.
export async function render({store,env},l,p,task,progress) {
  const dest=folder(env,l,p);
  await fs.mkdir(dest,{recursive:true,mode:0o700});
  const cwd=await fs.mkdtemp(path.join(dest,'render-'));
  const ffmpeg=(...args)=>run('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-y',...args],
    {cwd,timeout:1800000,env:{PATH:process.env.PATH,HOME:cwd}}).catch(e=>{throw Error(e.code==='ENOENT'?'ไม่พบ FFmpeg':'FFmpeg ล้มเหลว '+String(e.stderr||e.code).slice(-260));});
  const input=(format,name)=>['-protocol_whitelist','file','-f',format,'-i',name];
  const h=task.height,w=2*Math.round(h*8/9);
  try {
    const list=[];
    let seconds=0;
    for (const [index,clip] of task.clips.entries()) {
      await fs.writeFile(path.join(cwd,'clip.mp4'),await assetBytes(store,l,p,clip.video));
      const args=['-ss',String(clip.trim),...input('mov','clip.mp4'),'-f','lavfi','-i','anullsrc=r=48000:cl=stereo'];
      const mix=[];
      for (const [k,{v,start,end,level}] of clip.tracks.entries()) {
        const name='sound'+k;
        await fs.writeFile(path.join(cwd,name),await assetBytes(store,l,p,v));
        args.push(...input(v.mime==='audio/mpeg'?'mp3':v.mime.split('/')[1],name));
        mix.push('['+(k+2)+':a]atrim=duration='+(end-start)+',asetpts=PTS-STARTPTS,volume='+level+',adelay='+Math.round(start*1000)+':all=1[a'+k+']');
      }
      const filters=['scale='+w+':'+h+':force_original_aspect_ratio=decrease','pad='+w+':'+h+':(ow-iw)/2:(oh-ih)/2','setsar=1','fps=24'];
      if (clip.fade) filters.push('fade=in:d='+clip.fade,'fade=out:st='+(clip.seconds-clip.fade)+':d='+clip.fade);
      if (clip.srt) {
        await fs.writeFile(path.join(cwd,'text.srt'),clip.srt);
        filters.push("subtitles=text.srt:force_style='FontName=Noto Sans Thai,FontSize=18,Outline=1,MarginV=18'");
      }
      const audio='[1:a]'+mix.map((_,k)=>'[a'+k+']').join('')+'amix=inputs='+(mix.length+1)+':normalize=0,alimiter=limit=0.97[audio]';
      const name='part'+index+'.mp4';
      await ffmpeg(...args,'-filter_complex',[...mix,audio].join(';'),'-map','0:v:0','-map','[audio]','-vf',filters.join(','),
        '-c:v','libx264','-threads','4','-preset','veryfast','-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-ac','2','-t',String(clip.seconds),name);
      list.push('file '+name); seconds+=clip.seconds;
      await progress(list.length/task.clips.length);
    }
    await fs.writeFile(path.join(cwd,'parts.txt'),list.join('\n'));
    await ffmpeg(...input('concat','parts.txt'),'-c','copy','-movflags','+faststart','final.mp4');
    const filename=outputFile(env,l,p,task.id);
    const hash=createHash('sha256');
    for await (const chunk of createReadStream(path.join(cwd,'final.mp4'))) hash.update(chunk);
    await fs.rename(path.join(cwd,'final.mp4'),filename);
    return {id:task.id,created:Date.now(),height:h,seconds,bytes:(await fs.stat(filename)).size,hash:hash.digest('hex')};
  } finally {await fs.rm(cwd,{force:true,recursive:true});}
}
export async function renderStep(deps,l,p) {
  const {store}=deps;
  const token=randomUUID();
  const next=await store.update(l,p,g=>{
    if (!g?.render || g.render.status==='failed' || g.render.until>Date.now()) return;
    Object.assign(g.render,{status:'running',until:Date.now()+3600000,token});
    return g;
  });
  if (!next) return;
  const update=fn=>store.update(l,p,g=>{
    if (g.render?.token!==token) throw conflict('มีผู้ส่งออกแล้ว');
    fn(g);return g;
  });
  try {
    const result=await render(deps,l,p,next.render,progress=>update(g=>Object.assign(g.render,{progress,until:Date.now()+3600000})));
    await update(g=>{g.exports.push(result);delete g.render;g.dirty=true;g.revision++;});
  } catch(e) {
    await update(g=>{g.render={status:'failed',error:deps.scrub(e.message)};});
  }
}
