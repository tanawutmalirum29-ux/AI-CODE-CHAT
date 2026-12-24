import {shareProfiles,shareKinds} from './share-profiles.mjs';

const chatProgress = new Map(Object.entries({
  queued:'รอคิว GPU',releasing:'กำลังคืนหน่วยความจำ',loading:'กำลังโหลดมะลิ',loaded:'โหลดมะลิเสร็จแล้ว',
  processing:'กำลังประมวลผลข้อความ',waiting_first:'กำลังรอคำตอบแรก',generating:'กำลังสร้างคำตอบ',
  resizing:'กำลังเปลี่ยนขนาด Context',cleanup_pending:'กำลังคืนหน่วยความจำ',continuing:'กำลังเขียนต่อ',stalled:'ตรวจพบงานค้าง',recovering:'กำลังกู้คืนโมเดล',ready:'พร้อมใช้งาน'
}));

export function shareCommand(id,storage,context=8192) {
  if (!shareProfiles.has(id) || !['','global','network','local'].includes(storage)) throw Error('ตัวเลือกไม่ถูกต้อง');
  const mali=['duo','qwen4'].includes(id);
  if (mali && (!Number.isInteger(context) || context<4096 || context>1048576))
    throw Error('เลือกจำนวนโทเคน 4,096–1,048,576 ภายในขีดจำกัดโมเดลและ VRAM');
  if (id==='coder48' && ![8192,16384,32768].includes(context)) throw Error('Coder48 รองรับ 8K, 16K หรือ 32K');
  const arg=(mali||id==='coder48') && context!==8192 ? '--context='+context+' ' : '';
  return 'curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | '+
    'bash -s -- --share --qr --local '+arg+id;
}

export async function publicImage(file) {
  if (!file || !['image/jpeg','image/png','image/webp'].includes(file.type) || file.size>8*1024*1024)
    throw Error('เลือกภาพ JPG, PNG หรือ WebP ไม่เกิน 8 MB ต่อภาพ');
  // Only send new pixels, not filenames or original EXIF / GPS metadata.
  const image=await createImageBitmap(file);
  try {
    const canvas=document.createElement('canvas');
    const scale=Math.min(1,1280/Math.max(image.width,image.height));
    canvas.width=Math.max(1,Math.round(image.width*scale));
    canvas.height=Math.max(1,Math.round(image.height*scale));
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='white';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(image,0,0,canvas.width,canvas.height);
    const data=canvas.toDataURL('image/jpeg',0.85);
    if (data.length>1400000) throw Error('ไฟล์หลังย่อยังใหญ่เกินไป ลองเลือกภาพที่เล็กลง');
    return data;
  } finally { image.close(); }
}

export function mountSharedGPU(api) {
  const el=id=>document.getElementById('share'+id);
  const panel=document.getElementById('sharedGpu');
  const visible=()=>panel.open && !document.hidden && !window.AdminLock?.leaving &&
    location.hash==='#gpu' && document.getElementById('cfg').classList.contains('on');
  const path='runpod/share';
  let loading=false, running=false, url;
  for (const [value,[name]] of shareProfiles) el('Install').add(new Option(name,value));
  for (const [value,name] of shareKinds) el('Kind').add(new Option(name,value));
  el('Install').value='image';
  function updateCommand() {
    el('Reopen').hidden=el('Install').value!=='image';
    const mali=['duo','qwen4'].includes(el('Install').value);
    const next=el('Install').value==='coder48';
    for(const opt of el('Context').options) opt.disabled=next && !['8192','16384','32768'].includes(opt.value);
    if(next && el('Context').selectedOptions[0]?.disabled) el('Context').value='8192';
    const custom=el('Context').value==='custom';
    el('Context').parentElement.hidden=!mali&&!next;
    el('Tokens').parentElement.hidden=!mali || !custom;
    try {
      const n=custom ? el('Tokens').valueAsNumber : Number(el('Context').value);
      el('Command').value=shareCommand(el('Install').value,el('Storage').value,n);
      el('Copy').disabled=false;
    } catch (err) {
      el('Command').value=err.message;
      el('Copy').disabled=true;
    }
    el('Copy').textContent='คัดลอกคำสั่ง';
  }
  el('Install').onchange=el('Storage').onchange=el('Context').onchange=el('Tokens').oninput=updateCommand;
  updateCommand();
  for(const prefix of ['','Reopen']) {
    const button=el(prefix+'Copy'), command=el(prefix+'Command');
    button.onclick=async()=>{
      try { await navigator.clipboard.writeText(command.value); button.textContent='คัดลอกแล้ว'; }
      catch { command.select(); button.textContent='เลือกข้อความแล้ว กดคัดลอก'; }
    };
  }
  function fields() {
    const kind=el('Kind').value;
    el('Profile').replaceChildren(new Option('อัตโนมัติ · เครื่องว่าง',''));
    for (const [value,[label,...kinds]] of shareProfiles)
      if (kinds.includes(kind)) el('Profile').add(new Option(label,value));
    el('Prompt').hidden=kind==='swap';
    el('Prompt').required=kind!=='swap';
    el('First').hidden=!['vision','swap'].includes(kind);
    el('First').querySelector('span').textContent=kind==='swap'?'ใบหน้าต้นทาง':'ภาพที่ต้องการวิเคราะห์';
    el('Second').hidden=el('Faces').hidden=kind!=='swap';
    el('FaceConsent').required=kind==='swap';
    el('Image').value=el('Target').value='';
    el('FaceConsent').checked=el('Consent').checked=false;
  }
  el('Kind').onchange=fields;
  fields();
  el('Task').oninput=e=>{
    if (e.target!==el('Consent')) el('Consent').checked=false;
    if (e.target.type==='file') el('FaceConsent').checked=false;
  };
  async function refresh() {
    if (!visible() || loading) return;
    loading=true;
    try {
      const {workers}=await api(path);
      const list=el('Workers');
      el('Count').textContent=workers.length+' เครื่อง';
      list.textContent=workers.length?'':'ยังไม่มีเครื่องแชร์ เปิดดูคำสั่งด้านล่างเพื่อเริ่ม';
      for (const w of workers) {
        const row=document.createElement('div'), name=document.createElement('span'), button=document.createElement('button');
        row.className='share-peer';
        name.textContent=shareProfiles.get(w.profile)[0]+' · '+w.id.slice(0,8)+' · '+(w.busy?'กำลังทำงาน':'ว่าง')+' · '+w.ago+' วินาทีที่แล้ว';
        button.type='button';
        button.textContent='ตัดการเชื่อมต่อ';
        button.onclick=async()=>{
          if (!confirm('หยุดรับงานจากเครื่อง '+w.id.slice(0,8)+' และยุติการรอผลของเครื่องนี้หรือไม่')) return;
          try { await api(path+'/workers/'+encodeURIComponent(w.id),{method:'DELETE'}); await refresh(); }
          catch(e) { el('Progress').textContent=e.message; }
        };
        row.append(name,button);
        list.append(row);
      }
    } catch(e) { el('Count').textContent=''; el('Workers').textContent=e.message; }
    finally { loading=false; }
  }
  panel.ontoggle=el('Refresh').onclick=refresh;
  window.addEventListener('hashchange',refresh);
  document.addEventListener('visibilitychange',refresh);
  setInterval(refresh,15000);
  function clearResult() {
    el('Result').replaceChildren();
    if (url) URL.revokeObjectURL(url);
    url=null;
  }
  window.addEventListener('pagehide',clearResult);
  async function receive(id,kind) {
    const deadline=Date.now()+31*60000;
    while (Date.now()<deadline && !window.AdminLock?.leaving) {
      await new Promise(resolve=>setTimeout(resolve,3000));
      const res=await fetch('/api/'+path+'/jobs/'+encodeURIComponent(id),{cache:'no-store',redirect:'error'});
      const type=res.headers.get('content-type')?.split(';')[0];
      if (type==='application/json') {
        const json=await res.json();
        if (json.status==='cancelled') throw Error('ยกเลิกงานแล้ว');
        if (!res.ok || json.status==='failed') throw Error(json.error || 'งานไม่สำเร็จหรือเครื่องออกจากระบบ');
        el('Progress').textContent=json.status==='pending'?'รอเครื่องรับงาน':chatProgress.get(json.stage)||'กำลังประมวลผล';
        continue;
      }
      if (!res.ok) throw Error('ไม่สามารถรับผลจากเครื่องได้');
      if (type==='text/plain') el('Result').textContent=await res.text();
      else {
        const extension={'image/jpeg':'jpg','image/png':'png','image/webp':'webp','video/mp4':'mp4','video/webm':'webm'}[type];
        if (!extension) throw Error('ตรวจรูปแบบผลลัพธ์ไม่ผ่าน');
        const media=document.createElement(type.startsWith('image/')?'img':'video');
        url=URL.createObjectURL(await res.blob());
        media.src=url;
        media.controls=true;
        const link=document.createElement('a');
        link.download='shared-'+kind+'-'+id+'.'+extension;
        link.href=url;
        link.textContent='ดาวน์โหลดผลลัพธ์';
        el('Result').append(media,link);
      }
      return;
    }
    throw Error('หมดเวลารอผล');
  }
  el('Task').onsubmit=async e=>{
    e.preventDefault();
    if (running || !el('Consent').checked) return;
    const kind=el('Kind').value;
    const input={kind,profile:el('Profile').value,prompt:kind==='swap'?'':el('Prompt').value,
      images:[],allowExternal:true,faceConsent:el('FaceConsent').checked};
    const files=[el('Image').files[0],el('Target').files[0]];
    running=true;
    clearResult();
    el('Consent').checked=el('FaceConsent').checked=false;
    el('Send').disabled=true;
    el('Progress').textContent='เตรียมงาน';
    try {
      if (kind==='swap' || kind==='vision') input.images.push(await publicImage(files[0]));
      if (kind==='swap') input.images.push(await publicImage(files[1]));
      const job=await api(path+'/jobs',{method:'POST',body:JSON.stringify(input)});
      el('Progress').textContent='ส่งงานให้เครื่อง '+job.peer.slice(0,8)+' แล้ว';
      refresh();
      await receive(job.id,kind);
      el('Progress').textContent='ได้รับผลจาก '+shareProfiles.get(job.profile)[0]+' · '+job.peer.slice(0,8);
    } catch(error) { el('Progress').textContent=error.message; }
    finally { running=false; el('Send').disabled=false; refresh(); }
  };
}
