import {isDuoProvider} from './share-profiles.mjs';
import {localFile, localPreview, rememberPreview, uploadMedia} from './studio-upload.mjs';

const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const shared='runpod/share/jobs';
const stages=new Map([
  ['pending','รอ Pod รับงาน'],['running','Pod รับงานแล้ว'],['queued','รอคิว GPU'],
  ['expanding','มะลิกำลังตีความและขยายคำสั่ง'],['releasing','กำลังพักมะลิและตรวจ VRAM'],
  ['loading_model','กำลังเตรียมพู่กัน'],['encoding','พู่กันกำลังอ่านพรอมป์'],
  ['processing','พู่กันกำลังสร้างภาพ'],['decoding','พู่กันกำลังแปลงผลเป็นภาพ'],
  ['saving','กำลังบันทึกภาพบน Pod'],['reviewing','กำลังปลุกมะลิเพื่อตรวจภาพและเขียนรายงาน'],
  ['cleanup_pending','กำลังรอ GPU หยุดงานเดิม'],['receiving','กำลังรับภาพจาก Pod'],
  ['storing','กำลังเก็บภาพใน Studio']
]);
const el=id=>document.getElementById(id);
function endpoint(source) {
  if(!source) return shared;
  if(typeof source!=='string' || !/^[\w-]{1,100}$/.test(source)) throw Error('ตรวจการเชื่อมต่อ Pod อีกครั้ง');
  return 'studio/duo/'+source;
}

export function setPaintMode(enabled,providers,current) {
  const panel=el('paintPanel'), button=el('paintToggle'), text=el('msg');
  if(enabled) {
    const saved=providers.filter(isDuoProvider), source=el('paintSource');
    source.replaceChildren(...saved.map(p=>new Option('Pod ของฉัน · '+p.name,p.id)),new Option('GPU ที่แชร์ · อัตโนมัติ',''));
    if(saved.includes(current)) source.value=current.id;
    if(panel.hidden) text.dataset.chatPlaceholder=text.placeholder;
    text.placeholder='บรรยายภาพ เช่น สวนมะลิยามเช้า ภาพสีน้ำ แสงอุ่นลอดผ่านใบไม้';
  } else if(!panel.hidden) text.placeholder=text.dataset.chatPlaceholder;
  button.setAttribute('aria-pressed',String(enabled));
  el('in').classList.toggle('painting',enabled);
  panel.hidden=!enabled;
  el('send').textContent=enabled?'สร้างภาพ':'ส่ง';
}

export async function submitPaint(api,source,prompt) {
  const body=source ? {prompt,key:crypto.randomUUID()} :
    {prompt,kind:'image',profile:'duo',allowExternal:true};
  const job=await api(endpoint(source),{method:'POST',body:JSON.stringify(body)});
  if(!uuid.test(job.id)) throw Error('ยืนยันหมายเลขงานไม่ได้ ตรวจ Pod ก่อนส่งซ้ำ');
  return {source,id:job.id,stage:'pending'};
}

export function canResumePaint(p) {
  return uuid.test(p?.id) && !p.failed && !p.mediaId;
}

function element(tag,text) {
  const node=document.createElement(tag);
  node.textContent=text;
  return node;
}

// Pod output is untrusted. Keep it out of HTML, Markdown and the coding agent's context.
export function renderPaint(node,p,onResume,active=false) {
  const media=uuid.test(p.mediaId) ? '/api/studio/media/'+p.mediaId : '';
  const preview=media || (uuid.test(p.id) && localPreview('duo-'+p.id));
  const card=element('section','');
  card.className='paint-card';
  card.append(element('strong','มะลิ + พู่กัน'));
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
  else if(preview) card.append(element('p','พู่กันสร้างภาพแล้ว แต่ไม่ได้รับรายงานตรวจภาพจากมะลิ'));
  if(p.expanded) {
    const details=element('details','');
    details.append(element('summary','พรอมป์ที่มะลิส่งให้พู่กัน'),element('p',p.expanded));
    card.append(details);
  }
  if(active || p.error || !preview) {
    const status=element('span',p.error || (active ? stages.get(p.stage) || 'กำลังตรวจสถานะงาน' : 'พักการรอผลไว้'));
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
  node.replaceChildren(card);
}

export async function followPaint(api,p,signal,refresh) {
  if(!canResumePaint(p)) return;
  const path=endpoint(p.source)+'/'+p.id;
  const cacheKey='duo-'+p.id;
  let blob=localFile(cacheKey);
  delete p.error;
  refresh();
  for(let attempts=0;!blob;attempts++) {
    signal.throwIfAborted();
    const info=await api(path+'?info=1',{signal,cache:'no-store'});
    if(info.status==='failed') {
      p.failed=true;
      throw Error(info.message || 'งานสร้างภาพไม่สำเร็จ ตรวจคิวและบันทึกของ Pod');
    }
    if(info.status==='done') {
      p.report=info.report;
      p.expanded=info.expanded;
      p.stage='receiving';
      refresh();
      const response=await fetch('/api/'+path+(p.source?'/content':''),{signal,cache:'no-store'});
      if(!response.ok) throw Error('รับไฟล์ภาพไม่ได้ ลองติดตามงานเดิมอีกครั้ง');
      blob=await response.blob();
      if(!/^image\/(png|webp|jpeg)$/.test(blob.type) || !blob.size || blob.size>8*1024*1024)
        throw Error('รูปแบบไฟล์ภาพจาก Pod ไม่ถูกต้อง');
      const bitmap=await createImageBitmap(blob);
      bitmap.close();
      rememberPreview(cacheKey,blob);
      break;
    }
    p.stage=info.stage || info.status;
    refresh();
    if(attempts>=900) throw Error('รอผลนานเกินกำหนด กดติดตามงานเดิมเพื่อตรวจอีกครั้ง');
    await new Promise(resolve=>setTimeout(resolve,attempts<12?1800:3500));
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
