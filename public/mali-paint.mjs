import {isDuoProvider,isPhukanProvider} from './share-profiles.mjs';
import {editFocus, composeFocus, forgetFocus} from './duo-focus.mjs';
import {publicImage} from './runpod-share-ui.mjs';
import {STUDIO_LIMITS} from './studio-utils.mjs';
import {localFile, localPreview, rememberPreview, uploadMedia} from './studio-upload.mjs';

const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const shared='runpod/share/jobs';
const stages=new Map([
  ['pending','รอ Pod รับงาน'],['running','Pod รับงานแล้ว'],['queued','รอคิว GPU'],
  ['planning','มะลิกำลังอ่านคำขอ'],['expanding','มะลิกำลังเตรียมพรอมป์'],
  ['releasing','มะลิส่งคำสั่งให้พู่กันแล้ว กำลังพักมะลิและคืนหน่วยความจำ'],
  ['loading_model','มะลิกำลังรอภาพ พู่กันกำลังเตรียมวาด'],['encoding','พู่กันกำลังอ่านพรอมป์'],
  ['processing','พู่กันกำลังวาดภาพให้มะลิ'],['decoding','พู่กันกำลังแปลงผลเป็นภาพ'],
  ['saving','พู่กันกำลังบันทึกภาพ'],['reviewing','พู่กันวาดเสร็จแล้ว กำลังปลุกมะลิให้ดูภาพและตอบกลับ'],
  ['cleanup_pending','กำลังรอ GPU หยุดงานเดิม'],['receiving','กำลังรับภาพจาก Pod'],
  ['reconnecting','การเชื่อมต่อสะดุด กำลังติดตามงานเดิมอีกครั้ง'],
  ['storing','กำลังเก็บภาพใน Studio']
]);
const el=id=>document.getElementById(id);
function endpoint(source) {
  if(!source) return shared;
  if(typeof source!=='string' || !/^[\w-]{1,100}$/.test(source)) throw Error('ตรวจการเชื่อมต่อ Pod อีกครั้ง');
  return 'studio/duo/'+source;
}

export function paintTarget() {
  const [profile,source]=el('paintSource').value.split(':');
  const mode=el('paintMode').value;
  return {profile,source,direct:profile==='image',mode,localized:profile==='duo' && ['focus','manual'].includes(mode),review:el('paintReview').checked && !['chat','prompt'].includes(mode)};
}

export function paintButton() {
  const {direct,mode,localized}=paintTarget();
  return localized ? (mode==='manual'?'ระบาย Mask':'ให้มะลิเลือกจุด') :
    direct || mode==='direct' ? 'ส่งให้พู่กัน' : 'ส่งให้มะลิ';
}

export async function showPaintTarget(api) {
  const {profile,source,direct,mode,localized}=paintTarget();
  el('paintOptions').hidden=direct;
  el('paintReview').parentElement.hidden=['chat','prompt'].includes(mode);
  const title=direct || mode==='direct'?'พู่กัน':['chat','prompt'].includes(mode)?'มะลิ':'มะลิ + พู่กัน';
  el('paintTitle').textContent=title;
  el('msg').placeholder=direct?'บอกพู่กันว่าอยากให้วาดหรือแก้ตรงไหน…':'บอกมะลิว่าอยากให้วาดหรือแก้ตรงไหน…';
  el('send').textContent=paintButton();
  if(localized) el('msg').placeholder='บอกจุดที่ต้องการแก้ เช่น เปลี่ยนสีหมวกเป็นสีเขียว…';
  if(!direct && mode==='prompt') el('msg').placeholder='บอกมะลิว่าอยากได้พรอมป์แบบไหน…';
  if(!direct && mode==='chat') el('msg').placeholder='พิมพ์ข้อความถึงมะลิ…';
  const status=el('paintAvailability');
  if(source) {
    status.textContent='ใช้ Pod ที่จับคู่ไว้ส่วนตัว';
    return;
  }
  status.textContent='กำลังตรวจ GPU ที่แชร์…';
  const selected=el('paintSource').value;
  try {
    const {workers}=await api('runpod/share',{cache:'no-store'});
    if(selected!==el('paintSource').value) return;
    const matching=workers.filter(w=>w.profile===profile && (direct || w.maliTurn) && (!localized || w.duoFocus));
    const ready=matching.filter(w=>!w.busy);
    if(ready.length) status.textContent=direct && !ready.some(w=>w.imageEdit) ?
      'พู่กันพร้อมรับข้อความ หากต้องการแนบภาพให้จับคู่ด้วย QR' : 'GPU ที่แชร์พร้อมใช้งาน '+ready.length+' เครื่อง';
    else if(matching.length) status.textContent='GPU ที่แชร์กำลังทำงานอยู่';
    else if(!direct && workers.some(w=>w.profile==='image'))
      status.textContent='พบพู่กันเดี่ยว เลือกพู่กันเพื่อวาดทันที หรือเปิดชุด duo เพื่อให้มะลิช่วย';
    else status.textContent='ยังไม่พบ GPU ที่แชร์สำหรับโหมดนี้ เปิดชุด '+profile+' รุ่นล่าสุด หรือจับคู่ด้วย QR';
  } catch {
    if(selected===el('paintSource').value) status.textContent='ตรวจสถานะ GPU ที่แชร์ไม่ได้';
  }
}

export function setPaintMode(enabled,providers,current,profile='duo') {
  const panel=el('paintPanel'), button=el('paintToggle'), text=el('msg');
  if(enabled) {
    const source=el('paintSource');
    source.replaceChildren();
    for(const [kind,title,supports] of [['duo','มะลิ + พู่กัน',isDuoProvider],['image','พู่กัน',isPhukanProvider]]) {
      const group=document.createElement('optgroup');
      group.label=title;
      const saved=providers.filter(supports);
      for(const p of saved) group.append(new Option(title+' · '+p.name,kind+':'+p.id));
      group.append(new Option(title+' · GPU ที่แชร์',kind+':'));
      source.append(group);
      if(kind===profile) source.value=kind+':'+((saved.includes(current)?current:saved[0])?.id || '');
    }
    if(panel.hidden) text.dataset.chatPlaceholder=text.placeholder;
  } else if(!panel.hidden) text.placeholder=text.dataset.chatPlaceholder;
  el('attach').querySelector('span').textContent=enabled?'แนบภาพ':'แนบไฟล์';
  el('attach').setAttribute('aria-label',enabled?'แนบภาพอ้างอิง':'แนบไฟล์บริบท');
  el('file').multiple=!enabled;
  el('file').accept=enabled?'image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif':'';
  button.setAttribute('aria-pressed',String(enabled));
  el('in').classList.toggle('painting',enabled);
  panel.hidden=!enabled;
  if(!enabled) el('send').textContent='ส่ง';
}

async function referenceBlob(image) {
  const invalid=()=>Error('เปิดภาพอ้างอิงไม่ได้ กรุณาแนบภาพใหม่ ยังไม่ได้ส่งงานให้พู่กัน');
  const limit=STUDIO_LIMITS.maxUploadBytes;
  let blob;
  if(image.vaultId) {
    if(!uuid.test(image.vaultId)) throw invalid();
    const response=await fetch('/api/studio/vault/'+image.vaultId+'/file',
      {mode:'same-origin',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(60000)});
    if(response.status!==200 || Number(response.headers.get('content-length'))>limit) {
      await response.body?.cancel();
      throw invalid();
    }
    blob=await response.blob();
  } else {
    if(!image.data || image.data.length>Math.ceil(limit/3)*4) throw invalid();
    const bytes=Uint8Array.fromBase64 ? Uint8Array.fromBase64(image.data) : Uint8Array.from(atob(image.data),c=>c.charCodeAt(0));
    blob=new Blob([bytes],{type:image.mime});
  }
  if(!blob.size || blob.size>limit || !/^image\/(jpeg|png|webp)$/.test(blob.type)) throw invalid();
  return blob;
}

function dataUrl(blob) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result);
    reader.onerror=()=>reject(Error('อ่านภาพอ้างอิงไม่ได้'));
    reader.readAsDataURL(blob);
  });
}

export async function submitPaint(api,source,prompt,image,direct=false,options) {
  const body=source ? {prompt,key:crypto.randomUUID()} :
    {prompt,kind:'image',profile:direct?'image':'duo',allowExternal:true};
  if(!direct) {
    body.maliTurn=true;
    if(options && (options.mode!=='auto' || !options.review)) Object.assign(body,options);
  }
  else if(source) body.phukanOnly=true;
  const blob=image instanceof Blob ? image : image && await referenceBlob(image);
  if(blob) {
    body.useReference=true;
    body.images=[!source ? await publicImage(blob) :
      !image.data ? await dataUrl(blob) : 'data:'+blob.type+';base64,'+image.data];
  }
  const send=()=>api(endpoint(source),{method:'POST',body:JSON.stringify(body)});
  let job;
  try { job=await send(); }
  catch(error) {
    if(!source || !(error instanceof TypeError || error.providerStatus>=500)) throw error;
    job=await send(); // the same private Pod, owner, key and input bytes
  }
  if(!uuid.test(job.id)) throw Error('ยืนยันหมายเลขงานไม่ได้ ตรวจ Pod ก่อนส่งซ้ำ');
  if(blob && !(image instanceof Blob) && !image.mediaId && !image.vaultId) rememberPreview('duo-input-'+job.id,blob);
  return {source,id:job.id,stage:'pending',...(direct && {direct:true}),...(body.mode && {mode:body.mode,review:body.review})};
}

export async function submitFocus(api,{source,prompt,reference,mode,review,signal,current}) {
  const original=await referenceBlob(reference);
  const selection=await editFocus({original,prompt,shared:!source,signal,
    plan:mode==='focus' ? async (preview,planning)=>{
      if(!current()) throw Error('ภาพหรือแชทเปลี่ยน');
      const job=await submitPaint(api,source,prompt,preview,false,{mode:'focus',review:false});
      try {
        await followPaint(api,job,planning,()=>{});
        return job.reply;
      } finally {
        if(!job.reply && !job.failed) void cancelPaint(api,job).catch(()=>{});
      }
    } : null});
  if(!selection) return;
  const {key,patch,mask,instruction}=selection;
  try {
    if(!current() || signal.aborted) throw Error('ภาพหรือแชทเปลี่ยน กรุณาเลือกพื้นที่ใหม่');
    const job=await submitPaint(api,source,instruction,patch,false,{mode:'inpaint',review,mask,fictionalAdultOnly:true});
    job.focusKey=key;
    if(!reference.mediaId && !reference.vaultId) rememberPreview('duo-input-'+job.id,original);
    return job;
  } catch(error) { await forgetFocus(key); throw error; }
}

const previewKey=p=>p.mode==='inpaint' ? 'duo-full-'+p.focusKey : 'duo-'+p.id;

export function canResumePaint(p) {
  return uuid.test(p?.id) && !p.failed && !p.mediaId && !p.reply;
}

function element(tag,text) {
  const node=document.createElement(tag);
  node.textContent=text;
  return node;
}

// Pod output is untrusted. Keep it out of HTML, Markdown and the coding agent's context.
export function renderPaint(node,p,onResume,active=false) {
  const media=uuid.test(p.mediaId) ? '/api/studio/media/'+p.mediaId : '';
  const preview=media || (uuid.test(p.id) && localPreview(previewKey(p)));
  const card=element('section','');
  card.className='paint-card';
  card.append(element('strong',(p.direct || p.mode==='direct')?'พู่กัน':'มะลิ'));
  if(p.reply) {
    card.append(element('p',p.reply));
    node.replaceChildren(card);
    return;
  }
  if(preview) {
    const image=new Image();
    image.src=preview;
    image.alt='ภาพที่พู่กันสร้าง';
    image.onerror=()=>image.replaceWith(element('span','เปิดไฟล์ภาพไม่ได้ ตรวจคลัง Studio'));
    const download=element('a','ดาวน์โหลดภาพ');
    download.href=media ? media+'?download=1' : preview;
    download.download='phukan.png';
    card.append(image,download);
  }
  if(p.report) card.append(element('p',p.report));
  else if(preview && !p.direct && p.review!==false) card.append(element('p','พู่กันวาดภาพเสร็จแล้ว แต่มะลิตรวจภาพไม่สำเร็จ'));
  if(p.expanded) {
    const details=element('details','');
    details.append(element('summary','พรอมป์ที่มะลิส่งให้พู่กัน'),element('p',p.expanded));
    card.append(details);
  }
  if(active || p.error || !preview) {
    const stage=(p.direct || p.mode==='direct') && ['loading_model','processing'].includes(p.stage) ? 'พู่กันกำลังวาดภาพ' : stages.get(p.stage);
    const status=element('span',p.error || (active ? stage || 'กำลังตรวจสถานะงาน' : 'พักการรอผลไว้'));
    status.setAttribute('role','status');
    if(active) status.className='paint-busy';
    card.append(status);
  }
  if(!active && canResumePaint(p)) {
    const resume=element('button',preview?'ลองบันทึกอีกครั้ง':'ติดตามงานเดิม');
    resume.type='button';
    resume.className='g';
    resume.onclick=()=>onResume(p);
    card.append(resume);
  }
  if(!active && canResumePaint(p) && (p.source || p.mode)) {
    const cancel=element('button','ยกเลิกงานบน Pod');
    cancel.type='button';
    cancel.className='danger';
    cancel.onclick=()=>onResume(p,true);
    card.append(cancel);
  }
  node.replaceChildren(card);
}

export async function cancelPaint(api,p) {
  if(!canResumePaint(p)) return;
  const info=await api(endpoint(p.source)+'/'+p.id,{method:'DELETE'});
  if(info.status==='done') return;
  if(['cancelled','failed'].includes(info.status)) {
    p.failed=true;
    p.error=info.message || (info.status==='cancelled'?'ยกเลิกงานบน Pod แล้ว':'งานไม่สำเร็จ ตรวจสถานะ Pod');
  } else p.stage='cleanup_pending';
}

function wait(ms,signal) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{signal.removeEventListener('abort',stop);resolve();},ms);
    function stop() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort',stop,{once:true});
  });
}

export async function followPaint(api,p,signal,refresh) {
  if(!canResumePaint(p)) return;
  const path=endpoint(p.source)+'/'+p.id;
  const cacheKey=previewKey(p);
  if(p.mode==='inpaint' && !uuid.test(p.focusKey)) throw Error('ไม่พบต้นฉบับสำหรับวางผลเฉพาะจุด');
  let blob=localFile(cacheKey);
  delete p.error;
  refresh();
  // Recover short network interruptions with reads of the same job. Never repeat a POST.
  async function read(operation) {
    for(let retries=0;;retries++) {
      signal.throwIfAborted();
      try { return await operation(); }
      catch(error) {
        const status=error.providerStatus;
        if(signal.aborted || retries>=4 || !(error instanceof TypeError || status===408 || status===429 || status>=500))
          throw error;
        p.stage='reconnecting';
        refresh();
        await wait(1500 * 2**retries,signal);
      }
    }
  }
  for(let attempts=0;!blob;attempts++) {
    const info=await read(()=>api(path+'?info=1',{signal,cache:'no-store'}));
    if(info.status==='cancelled') { p.failed=true; throw Error('ยกเลิกงานแล้ว'); }
    if(info.status==='failed') {
      p.failed=true;
      throw Error(info.message || 'งานสร้างภาพไม่สำเร็จ ตรวจคิวและบันทึกของ Pod');
    }
    if(info.status==='done') {
      if(typeof info.reply==='string' && info.reply.trim()) {
        if(p.mode==='inpaint') throw Error('พู่กันไม่ได้ส่งภาพครอปกลับมา');
        p.reply=info.reply;
        delete p.stage;
        return;
      }
      if(p.mode==='focus') throw Error('ไม่ได้รับพื้นที่แก้ไขจากมะลิ');
      p.report=info.report;
      p.expanded=info.expanded;
      p.stage='receiving';
      refresh();
      blob=await read(async()=>{
        const response=await fetch('/api/'+path+(p.source?'/content':''),{signal,cache:'no-store'});
        if(!response.ok) throw Object.assign(Error('รับไฟล์ภาพไม่ได้ ลองติดตามงานเดิมอีกครั้ง'),{providerStatus:response.status});
        return response.blob();
      });
      if(!/^image\/(png|webp|jpeg)$/.test(blob.type) || !blob.size || blob.size>8*1024*1024)
        throw Error('รูปแบบไฟล์ภาพจาก Pod ไม่ถูกต้อง');
      if(p.mode==='inpaint') blob=await composeFocus(p.focusKey,blob);
      else {
        const bitmap=await createImageBitmap(blob);
        bitmap.close();
      }
      rememberPreview(cacheKey,blob);
      break;
    }
    p.stage=info.stage || info.status;
    refresh();
    if(attempts>=900) throw Error('รอผลนานเกินกำหนด กดติดตามงานเดิมเพื่อตรวจอีกครั้ง');
    await wait(attempts<12?1800:3500,signal);
  }
  p.stage='storing';
  refresh();
  try {
    const saved=await uploadMedia(blob,{name:'phukan-'+p.id+'.'+blob.type.split('/')[1],slot:'reference'});
    if(!uuid.test(saved.id)) throw Error();
    p.mediaId=saved.id;
    delete p.stage;
  } catch {
    p.error='เก็บภาพใน Studio ไม่สำเร็จ กรุณาดาวน์โหลดภาพก่อนออกจากหน้านี้';
  }
}
