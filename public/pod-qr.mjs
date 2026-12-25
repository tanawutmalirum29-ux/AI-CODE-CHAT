import { modelLabel } from './runpod-profiles.mjs';
// Only load the decoder after the admin opens the scanner. Frames stay on this device.
const browser = /** @type {Window & {jsQR?:Function}} */ (window);
let loading;
async function decoder() {
  if (!browser.jsQR) {
    loading ||= new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src='/vendor/jsQR.js';
      script.onload=resolve;
      script.onerror=()=>{ loading=null; reject(new Error('โหลดตัวอ่าน QR ไม่สำเร็จ')); };
      document.head.append(script);
    });
    await loading;
  }
  return browser.jsQR;
}

function read(source,width,height,decode,limit) {
  if (!width || !height) return '';
  const scale=Math.min(1,limit/Math.max(width,height));
  const canvas=document.createElement('canvas');
  canvas.width=Math.round(width*scale);
  canvas.height=Math.round(height*scale);
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  ctx.drawImage(source,0,0,canvas.width,canvas.height);
  const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
  // Jupyter's light theme renders the compact Terminal QR white on black.
  return decode(pixels.data,canvas.width,canvas.height,{inversionAttempts:'attemptBoth'})?.data || '';
}

export async function scanPod(onPaired) {
  if (document.querySelector('#podScan')) return;
  if (!document.getElementById('podStyle')) {
    const link=document.createElement('link');
    link.id='podStyle'; link.href='/pod-qr.css'; link.rel='stylesheet';
    document.head.append(link);
  }
  const dialog=document.createElement('dialog');
  dialog.id='podScan';
  dialog.setAttribute('aria-labelledby','podTitle');
  dialog.innerHTML=`
    <div class="pod-top"><span>AI SERVER · RUNPOD</span><button type="button" data-close aria-label="ปิด">×</button></div>
    <h2 id="podTitle">สแกน QR เชื่อมต่อ AI</h2>
    <p data-note>สแกน QR จาก Terminal หรือเลือกภาพ AICC2.png หรือ RunPod-เลขพอร์ต.png จากแกลเลอรี</p>
    <div class="pod-lens"><video muted playsinline></video>
      <div class="pod-frame"></div><span aria-hidden="true">⌗</span></div>
    <p role="status" aria-live="polite"></p>
    <div class="pod-actions"><button type="button" data-camera>เปิดกล้อง</button>
      <button type="button" data-file>เลือกภาพ QR</button>
      <input type="file" hidden accept="image/png,image/jpeg,image/webp"></div>
    <small>ใช้ QR ของคุณเท่านั้น · ใช้ได้ครั้งเดียวใน 10 นาที<br>อ่านภาพบนอุปกรณ์นี้เท่านั้น</small>`;
  document.body.append(dialog);
  const get=s=>dialog.querySelector(s);
  const video=get('video'), status=get('[role=status]'), file=get('input');
  const camera=get('[data-camera]'), choose=get('[data-file]'), close=get('[data-close]');
  let stream, timer, epoch=0, sending=false;
  function stop() {
    ++epoch;
    clearTimeout(timer);
    stream?.getTracks().forEach(t=>t.stop());
    video.srcObject=null;
    dialog.classList.remove('live');
  }
  function report(message,error=false) {
    status.textContent=message;
    status.classList.toggle('bad',error);
  }
  async function pair(code) {
    if (!dialog.open || sending) return;
    const ai = /^AICC2:\d{10}:[\w-]{43}$/.test(code);
    if (!ai && !/^AICC1:[a-z0-9-]{5,56}:[1-9]\d{0,4}:[A-Za-z0-9_-]{43}$/.test(code)) {
      report(code ? 'ใช้ QR จับคู่ AICC1 หรือ AICC2 เท่านั้น ลิงก์เปิดเว็บไซต์ใช้จับคู่ไม่ได้' : 'อ่าน QR ไม่ได้ ลองเลือกไฟล์ PNG ต้นฉบับให้เห็นครบทั้งสี่มุม',true);
      return;
    }
    stop();
    sending=close.disabled=camera.disabled=choose.disabled=true;
    const [,pod,port]=code.split(':');
    report(ai ? 'กำลังยืนยัน AI Server และตรวจโมเดล…' : 'กำลังตรวจ '+pod+' · พอร์ต '+port+'…');
    let result;
    try {
      const r=await fetch(ai ? '/api/ai/pair' : '/api/runpod/pair',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({code}),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(50000)});
      const body=await r.json();
      if (!r.ok) {
        report((body.error || 'เชื่อมต่อไม่สำเร็จ')+(ai ? ' · สร้าง QR ใหม่ที่เครื่อง AI' : ' · สร้างใหม่ด้วยคำสั่ง Renew ใน Terminal หรือ bash /opt/aicc/runpod/new-qr-'+port+'.sh'),true);
        return;
      }
      result=body;
    } catch {
      report('ตรวจการเชื่อมต่อไม่ได้ ลองเปิดหน้าการเชื่อมต่ออีกครั้ง',true);
      return;
    } finally {
      sending=close.disabled=camera.disabled=choose.disabled=false;
    }
    if (result.image || result.video) {
      try { localStorage.setItem('studio.prov',JSON.stringify(result.id)); } catch { /* private browsing */ }
    }
    dialog.classList.add('paired');
    get('h2').textContent='เชื่อมต่อแล้ว';
    get('[data-note]').textContent=ai ? result.name : pod+' · พอร์ต '+port;
    report([result.model,result.image,result.video].filter((m,i,a)=>m && a.indexOf(m)===i).map(modelLabel).join(' · '));
    get('.pod-actions').replaceChildren();
    const done=document.createElement('button');
    done.type='button'; done.textContent='เสร็จแล้ว'; done.onclick=()=>dialog.close();
    if (ai) {
      done.textContent='เริ่มแชต';
      done.onclick=()=>{
        dialog.close();
        if (location.pathname.startsWith('/admin/coding')) location.hash='chat';
        else location.assign('/admin/coding#chat');
      };
    }
    get('.pod-actions').append(done);
    done.focus();
    try { await onPaired(result); } catch {report('บันทึกสำเร็จแล้ว รีเฟรชหน้านี้เพื่อดูการเชื่อมต่อ',true);}
  }
  async function openCamera() {
    stop();
    const id=epoch;
    if (!navigator.mediaDevices?.getUserMedia) {
      report('กล้องต้องใช้ HTTPS คุณเลือกไฟล์ภาพได้เลย');
      return;
    }
    report('กำลังเปิดกล้อง…');
    try {
      const device=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
      if (id!==epoch) {device.getTracks().forEach(t=>t.stop());return;}
      stream=device;
      video.srcObject=device;
      await video.play();
      const decode=await decoder();
      if (id!==epoch) return;
      dialog.classList.add('live');
      report('วาง QR ให้อยู่กลางภาพ');
      function tick() {
        if (id!==epoch) return;
        const code=read(video,video.videoWidth,video.videoHeight,decode,850);
        if (code) {
          void pair(code);
          if (sending) return;
        }
        timer=setTimeout(tick,220);
      }
      tick();
    } catch {
      if (id!==epoch) return;
      stop();
      report('เปิดกล้องไม่ได้ อนุญาตกล้องในเบราว์เซอร์ หรือเลือกภาพ QR');
    }
  }
  camera.onclick=openCamera;
  choose.onclick=()=>file.click();
  file.onchange=async()=>{
    const f=file.files[0];
    if (!f) return;
    file.value='';
    stop();
    const id=epoch;
    if (f.size>10*1024*1024 || !/^image\/(png|jpeg|webp)$/.test(f.type)) {
      report('เลือก PNG, JPG หรือ WebP ขนาดไม่เกิน 10 MB',true); return;
    }
    report('กำลังอ่านภาพ…');
    let bitmap;
    try {
      const decode=await decoder();
      bitmap=await createImageBitmap(f);
      if (id!==epoch) return;
      await pair(read(bitmap,bitmap.width,bitmap.height,decode,1600));
    } catch {report('อ่านรูปไม่สำเร็จ ลองใช้ PNG ต้นฉบับ',true);}
    finally {bitmap?.close();}
  };
  close.onclick=()=>dialog.close();
  dialog.oncancel=e=>{if(sending)e.preventDefault();};
  const hide=()=>{
    if (document.hidden && !sending && dialog.classList.contains('live')) {
      stop();
      report('กล้องหยุดแล้ว กดเปิดกล้องเพื่อสแกนต่อ');
    }
  };
  const leave=()=>stop();
  document.addEventListener('visibilitychange',hide);
  window.addEventListener('pagehide',leave);
  dialog.onclose=()=>{
    stop();
    document.removeEventListener('visibilitychange',hide);
    window.removeEventListener('pagehide',leave);
    dialog.remove();
  };
  dialog.showModal();
  await openCamera();
}
