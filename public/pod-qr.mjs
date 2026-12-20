// Only load the decoder after the admin opens the scanner. Frames stay on this device.
/** @typedef {(pixels:Uint8ClampedArray,w:number,h:number,options:{inversionAttempts:string})=>{data:string}|null} Decoder */
const browser = /** @type {Window & {jsQR?:Decoder}} */ (window);
/** @type {Promise<unknown>|null|undefined} */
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
  if (!browser.jsQR) {loading=null; throw Error('QR decoder unavailable');}
  return browser.jsQR;
}

/** @param {CanvasImageSource} source @param {number} width @param {number} height @param {Decoder} decode @param {number} limit */
function read(source,width,height,decode,limit) {
  if (!width || !height) return '';
  const scale=Math.min(1,limit/Math.max(width,height));
  const canvas=document.createElement('canvas');
  canvas.width=Math.round(width*scale);
  canvas.height=Math.round(height*scale);
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  if (!ctx) throw Error('Canvas unavailable');
  ctx.drawImage(source,0,0,canvas.width,canvas.height);
  const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
  return decode(pixels.data,canvas.width,canvas.height,{inversionAttempts:'dontInvert'})?.data || '';
}

/** @param {(result:{role:string})=>void|Promise<void>} onPaired */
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
    <div class="pod-top"><span>RUNPOD</span><button type="button" data-close aria-label="ปิด">×</button></div>
    <h2 id="podTitle">สแกนเพื่อเชื่อมต่อ</h2>
    <p data-note>เปิดภาพใน /workspace ของ Pod เช่น RunPod-8001.png แล้วเล็งกล้องไปที่ QR</p>
    <div class="pod-lens"><video muted playsinline></video>
      <div class="pod-frame"></div><span aria-hidden="true">⌗</span></div>
    <p role="status" aria-live="polite"></p>
    <div class="pod-actions"><button type="button" data-camera>เปิดกล้อง</button>
      <button type="button" data-file>เลือกภาพ QR</button>
      <input type="file" hidden accept="image/png,image/jpeg,image/webp"></div>
    <small>ใช้ QR ของคุณเท่านั้น · ใช้ได้ครั้งเดียวใน 10 นาที<br>อ่านภาพบนอุปกรณ์นี้เท่านั้น</small>`;
  document.body.append(dialog);
  /** @param {string} selector */
  function get(selector) {
    const element=dialog.querySelector(selector);
    if (!element) throw Error('Missing scanner element '+selector);
    return element;
  }
  const video=/** @type {HTMLVideoElement} */ (get('video'));
  const file=/** @type {HTMLInputElement} */ (get('input'));
  const status=get('[role=status]');
  /** @param {string} selector */
  const button=selector=>/** @type {HTMLButtonElement} */ (get(selector));
  const camera=button('[data-camera]'), choose=button('[data-file]'), close=button('[data-close]');
  /** @type {MediaStream|undefined} */
  let stream;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  let epoch=0, sending=false;
  function stop() {
    ++epoch;
    clearTimeout(timer);
    stream?.getTracks().forEach(t=>t.stop());
    video.srcObject=null;
    dialog.classList.remove('live');
  }
  /** @param {string} message */
  function report(message,error=false) {
    status.textContent=message;
    status.classList.toggle('bad',error);
  }
  /** @param {string} code */
  async function pair(code) {
    if (!dialog.open || sending) return;
    if (!/^AICC1:[a-z0-9-]{5,56}:[1-9]\d{0,4}:[A-Za-z0-9_-]{43}$/.test(code)) {
      report('ไม่พบรหัส RunPod ลองใช้ภาพ PNG จากตัวติดตั้ง',true);
      return;
    }
    stop();
    sending=close.disabled=camera.disabled=choose.disabled=true;
    const [,pod,port]=code.split(':');
    report('กำลังตรวจ '+pod+' · พอร์ต '+port+'…');
    let result;
    try {
      const r=await fetch('/api/runpod/pair',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({code}),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(50000)});
      const body=await r.json();
      if (!r.ok) {
        report((body.error || 'เชื่อมต่อไม่สำเร็จ')+' · สร้างใหม่ด้วย bash /workspace/runpod/new-qr-'+port+'.sh',true);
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
    get('[data-note]').textContent=pod+' · พอร์ต '+port;
    report([result.model,result.image,result.video].filter((m,i,a)=>m && a.indexOf(m)===i).join(' · '));
    get('.pod-actions').replaceChildren();
    const done=document.createElement('button');
    done.type='button'; done.textContent='เสร็จแล้ว'; done.onclick=()=>dialog.close();
    if (result.role==='hyperswap' && !location.pathname.startsWith('/admin/face-swap')) {
      const open=document.createElement('button');
      open.type='button'; open.textContent='เปิดสลับใบหน้า';
      open.onclick=()=>location.assign('/admin/face-swap');
      get('.pod-actions').append(open);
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
        if (code.startsWith('AICC1:') && code.split(':').length===4) {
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
    const f=file.files?.[0];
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
