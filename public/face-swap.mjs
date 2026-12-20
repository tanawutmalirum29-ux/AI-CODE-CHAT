/** @param {string} id */
function $(id) {
  const el=document.getElementById(id);
  if (!el) throw Error('Missing editor element '+id);
  return el;
}
/** @param {string} id */
const field = id => /** @type {HTMLInputElement} */ ($(id));
/** @param {string} id */
const select = id => /** @type {HTMLSelectElement} */ ($(id));
/** @param {string} id */
const dialogById = id => /** @type {HTMLDialogElement} */ ($(id));
/** @param {string} id */
const buttonById = id => /** @type {HTMLButtonElement} */ ($(id));
const lock = /** @type {Window & {AdminLock?:{leaving:boolean,locked:()=>boolean,enable:()=>boolean}}} */ (window).AdminLock;
const api = '/api/face-swap';
const imageTypes = 'image/jpeg,image/png,image/webp';
const videoTypes = 'video/mp4,video/webm,video/quicktime,.mov';
/** @type {Record<string,string>} */
const stages = {
  queued:'อยู่ในคิว', checking:'ตรวจทรัพยากร', preparing:'เตรียมวิดีโอ', detecting:'กำลังค้นหาใบหน้า',
  analysing:'ตรวจสื่อและเตรียมโมเดล', processing:'สลับใบหน้า', verifying:'ตรวจผลลัพธ์',
  completed:'สำเร็จ', failed:'ไม่สำเร็จ', cancelling:'กำลังยกเลิก', cancelled:'ยกเลิกแล้ว'
};
/** @type {Record<string,string>} */
const errors = {
  worker_offline:'เครื่องคลาวด์ออฟไลน์ เปิดเครื่องแล้วเชื่อมต่ออีกครั้ง', worker_timeout:'เครื่องคลาวด์ตอบช้า โปรดตรวจรายการงานก่อนส่งซ้ำ',
  consent_required:'กรุณายืนยันสิทธิ์ก่อนส่งสื่อ', invalid_image:'เปิดภาพไม่ได้ โปรดใช้ JPG, PNG หรือ WebP ที่มีความกว้างและสูงอย่างน้อย 96 พิกเซล',
  invalid_video:'อ่านวิดีโอไม่ได้ โปรดตรวจไฟล์และตัวเข้ารหัส', invalid_range:'ตรวจเวลาเริ่มและสิ้นสุดอีกครั้ง',
  source_identity:'แต่ละภาพต้นทางต้องเห็นใบหน้าเดียวและเป็นคนเดียวกัน', face_not_found:'ไม่พบใบหน้าที่ชัดเจน หรือตรวจพบเกิน 12 คน ลองเลือกภาพหรือเฟรมอื่น',
  content_rejected:'สื่อไม่ผ่านการตรวจเนื้อหา', facefusion_rejected:'FaceFusion ปฏิเสธสื่อหรือประมวลผลไม่สำเร็จ',
  insufficient_vram:'หน่วยความจำ GPU ไม่พอ', insufficient_ram:'RAM บนเซิร์ฟเวอร์ไม่พอ', insufficient_disk:'พื้นที่บนเซิร์ฟเวอร์ไม่พอ ลองเลือกช่วงสั้นลง',
  out_of_memory:'หน่วยความจำไม่พอ ลองลดคุณภาพ', av_validation_failed:'ภาพหรือเสียงไม่ตรงกับช่วงที่เลือก จึงระงับผลลัพธ์นี้',
  invalid_connection:'ตรวจ URL และคีย์ให้ตรงกับ RunPod พอร์ต 8001 หรือ Sites ที่ได้รับอนุญาต', invalid_key:'API Key ไม่ถูกต้องหรือถูกยกเลิก',
  pod_unavailable:'เชื่อมต่อไม่ได้ ตรวจ URL และสถานะเซิร์ฟเวอร์', wrong_model:'โปรดใช้ HyperSwap รุ่นที่รองรับภาพและวิดีโอ',
  not_connected:'เชื่อมต่อ HyperSwap ก่อน', connection_changed:'การเชื่อมต่อเปลี่ยนไป กรุณาโหลดหน้าใหม่',
  upload_limit:'เกินขนาดหรือจำนวนไฟล์ที่รับได้', upload_conflict:'อัปโหลดไม่ครบ ลองส่งใหม่', queue_full:'คิวเต็ม ลองอีกครั้งภายหลัง',
  not_found:'ไม่พบไฟล์หรืองาน อาจหมดอายุแล้ว กรุณาเลือกไฟล์ใหม่', busy:'กรุณารอหรือยกเลิกงานก่อนลบ',
  video_limits:'เกินขีดจำกัดของเซิร์ฟเวอร์ ใช้คลิปยาวไม่เกิน 5 นาที และ 1–60 FPS',
  gpu_unavailable:'ตรวจสอบ GPU ไม่ได้', timeout:'งานใช้เวลานานเกินกำหนด', detection_failed:'ตรวจใบหน้าไม่สำเร็จ',
  processing_failed:'ประมวลผลไม่สำเร็จ', duration_mismatch:'ความยาววิดีโอไม่ตรงกับต้นฉบับ',
  model_check:'ตรวจโมเดลไม่ผ่าน โปรดตรวจการติดตั้งบนเซิร์ฟเวอร์'
};
/**
 * @typedef {{id:string,kind:string,status:string,stage:string,video:boolean,created:number,
 *   error?:string,frames?:number,total?:number,progress?:number,eta?:number}} Job
 * @typedef {Job & {frame:number,faces:{thumbnail:string}[],media?:{duration:number,fps:number}}} Detection
 * @typedef {{model:string,provider:string,resolutions:number[],chunk_size:number,resources:{vram_mib?:number}}} Capabilities
 * @typedef {()=>void|Promise<void>} Action
 */
/** @type {{url?:string,connection?:string}} */
let config = {};
/** @type {Capabilities|null} */
let caps = null;
/** @type {string|null} */
let active = null;
/** @type {number|null} */
let selection = null;
/** @type {Detection|null} */
let detection = null;
/** @type {ReturnType<typeof setTimeout>|undefined} */
let timer;
/** @type {AbortController|null} */
let uploading = null;
let video = false, busy = false, result = '', targetUrl = '';
/** @type {WeakMap<File,{id:string,time:number}>} */
let uploaded = new WeakMap();
const temporary = new Set();
/** @param {Job} job */
const activeJob = job => !['completed','failed','cancelled'].includes(job.status);
/** @param {string} key */
const problem = key => errors[key] || 'ไม่สำเร็จ กรุณาตรวจการเชื่อมต่อแล้วลองอีกครั้ง';
/** @param {string} text */
function notice(text, error=false) {
  $('notice').textContent = text;
  $('notice').classList.toggle('error',error);
}
/** @param {Blob} file */
function local(file) {
  const url = URL.createObjectURL(file);
  temporary.add(url);
  return url;
}
/** @param {string} url */
function free(url) {
  if (temporary.delete(url)) URL.revokeObjectURL(url);
}
/** @param {string} path @param {string} [method] @param {object} [data] @param {AbortSignal} [signal] */
async function request(path,method='GET',data,signal) {
  const binary = data instanceof Blob;
  /** @type {Record<string,string>} */
  const headers = {};
  if (config.connection) headers['x-swap-connection'] = config.connection;
  if (data) headers['content-type'] = binary ? 'application/octet-stream' : 'application/json';
  const response = await fetch(api+path,{method,cache:'no-store',signal,headers,
    body: binary ? data : data ? JSON.stringify(data) : undefined});
  if (response.status === 401) location.replace('/admin?workspace=face-swap');
  const reply = await response.json().catch(()=>null);
  if (!response.ok || !reply) throw Error(problem(reply?.error));
  return reply;
}
/** @param {string} title @param {string} description */
function confirmDelete(title,description) {
  const dialog = dialogById('confirm');
  $('question').textContent = title;
  $('explain').textContent = description;
  dialog.returnValue = 'no';
  dialog.showModal();
  return new Promise(resolve=>{dialog.onclose=()=>resolve(dialog.returnValue==='yes');});
}
/** @param {string} id */
function files(id) {
  const list=field(id).files;
  if (!list) throw Error('Missing file input '+id);
  return list;
}
/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : problem('processing_failed');
}
function controls() {
  const blocked = busy || !!active;
  for (const id of ['imageMode','videoMode','replace','clear','connect']) buttonById(id).disabled=blocked;
  for (const id of ['source','target','consent']) field(id).disabled=blocked;
  buttonById('find').disabled = blocked || !caps || !field('consent').checked || !files('target').length || !files('source').length;
  buttonById('swap').disabled = blocked || !caps || !field('consent').checked || !detection || selection === null;
  buttonById('preview').disabled = buttonById('swap').disabled;
  buttonById('replace').hidden = !targetUrl;
  $('choices').hidden = !detection;
  $('timeline').hidden = !video || !targetUrl;
  buttonById('preview').hidden = $('resolutionLabel').hidden = !video;
  buttonById('find').textContent = detection ? 'ค้นหาอีกครั้ง' : 'ค้นหาใบหน้า';
  $('connection').textContent = caps ? 'เชื่อมต่อแล้ว' : config.connection ? 'ตรวจการเชื่อมต่อ' : 'เชื่อมต่อ HyperSwap';
  $('dot').classList.toggle('online',!!caps);
}
/** @param {Action} action */
async function perform(action) {
  if (busy) return;
  busy=true;
  controls();
  try {await action();}
  catch(error) {notice(error instanceof Error && error.name==='AbortError' ? 'หยุดอัปโหลดแล้ว' : errorText(error),true);}
  finally {busy=false; controls();}
}
function showMedia(after=false, isVideo=video) {
  const url=after ? result : targetUrl;
  const viewer=$('viewer');
  viewer.replaceChildren();
  viewer.hidden=!url;
  $('targetBox').hidden=!!url;
  $('compare').hidden=!(result && targetUrl);
  buttonById('before').setAttribute('aria-pressed', String(!after));
  buttonById('after').setAttribute('aria-pressed', String(after));
  $('targetTitle').textContent=after ? 'ผลลัพธ์ · AI FACE SWAP' : video ? 'วิดีโอเป้าหมาย' : 'ภาพเป้าหมาย';
  if (!url) return;
  const media=document.createElement(isVideo ? 'video':'img');
  if (media instanceof HTMLVideoElement) {
    media.controls=true;
    media.playsInline=true;
    media.preload='metadata';
    if (!after) media.onloadedmetadata=()=>{
      if (!field('end').value && Number.isFinite(media.duration)) field('end').value=media.duration.toFixed(2);
    };
  } else media.alt=after ? 'ผลลัพธ์สลับใบหน้า AI' : 'ภาพก่อนสลับใบหน้า';
  media.onerror=()=>notice('เบราว์เซอร์นี้เปิดไฟล์ไม่ได้ ลองแปลงเป็น MP4 H.264 หรือดาวน์โหลดไฟล์ผลลัพธ์',true);
  media.src=url;
  viewer.append(media);
}
function resetTarget() {
  if (files('target')[0]) uploaded.delete(files('target')[0]);
  field('target').value='';
  free(targetUrl);
  targetUrl=result='';
  field('start').value='0'; field('end').value='';
  detection=selection=null;
  $('faces').replaceChildren();
  showMedia(); controls();
}
/** @param {boolean} next */
function mode(next) {
  if (video===next) return;
  video=next;
  field('target').accept=video ? videoTypes:imageTypes;
  $('targetLabel').textContent=video ? 'เลือกวิดีโอเป้าหมาย':'เลือกภาพที่ต้องการสลับใบหน้า';
  $('formats').textContent=video ? 'MP4, MOV, WebM · ไม่เกิน 256 MB หรือ 5 นาที':'JPG, PNG, WebP · ไม่เกิน 8 MB';
  buttonById('videoMode').setAttribute('aria-pressed',String(video));
  buttonById('imageMode').setAttribute('aria-pressed',String(!video));
  resetTarget();
}
buttonById('imageMode').onclick=()=>mode(false);
buttonById('videoMode').onclick=()=>mode(true);
buttonById('replace').onclick=()=>field('target').click();
buttonById('before').onclick=()=>showMedia();
buttonById('after').onclick=()=>showMedia(true);
field('source').onchange=()=>{
  for (const img of $('portraits').querySelectorAll('img')) free(img.src);
  $('portraits').replaceChildren();
  const list=files('source');
  if (list.length>4 || [...list].some(f=>f.size>8388608 || !imageTypes.split(',').includes(f.type))) {
    field('source').value='';
    notice('เลือกภาพต้นทาง 1–4 ภาพ ขนาดไม่เกินภาพละ 8 MB',true);
  }
  for (const file of list) {
    const img=new Image();
    img.src=local(file); img.alt='ต้นทาง';
    $('portraits').append(img);
  }
  $('count').textContent=list.length+' / 4';
  $('sourceLabel').textContent=list.length ? 'เปลี่ยนภาพต้นทาง':'เลือกภาพต้นทาง';
  detection=selection=null; result='';
  showMedia(); controls();
};
field('target').onchange=()=>{
  const file=files('target')[0];
  if (!file || !file.size || file.size>(video?268435456:8388608)) {
    resetTarget(); notice(problem('upload_limit'),true); return;
  }
  free(targetUrl); targetUrl=local(file); result='';
  detection=selection=null;
  field('start').value='0'; field('end').value='';
  showMedia(); controls();
};
field('consent').onchange=controls;
/** @param {number|null} position */
function pick(position) {
  selection=position;
  for (const [i,b] of [...$('faces').children].entries()) b.setAttribute('aria-pressed',String(position===i));
  controls();
}
/** @param {Detection} job */
function showFaces(job) {
  detection=job;
  $('faces').replaceChildren();
  for (const [i, face] of job.faces.entries()) {
    const button=document.createElement('button'), img=new Image();
    img.src='data:image/jpeg;base64,'+face.thumbnail;
    img.alt='คนที่ '+(i+1);
    button.onclick=()=>pick(i);
    button.append(img); $('faces').append(button);
  }
  $('reference').textContent=job.media ? 'เฟรมอ้างอิงที่ '+job.frame+' · '+(job.frame/job.media.fps).toFixed(2)+' วินาที' : '';
  if (job.media && Number(field('end').value)>job.media.duration) field('end').value=job.media.duration.toFixed(2);
  pick(job.faces.length===1 ? 0:null);
  notice(selection===null ? 'เลือกใบหน้าที่ต้องการเปลี่ยน':'เลือกใบหน้าให้แล้ว ปรับคุณภาพหรือเริ่มสลับได้เลย');
}
/** @param {File} file @param {boolean} isVideo */
async function upload(file,isVideo) {
  const previous=uploaded.get(file);
  if (previous && Date.now()-previous.time<25*60*1000) return previous.id;
  if (!uploading || !caps) throw Error(problem('not_connected'));
  const signal=uploading.signal;
  const {id}=await request('/uploads','POST',{type:isVideo?'video':'image',size:file.size,consent:true},signal);
  let offset=0;
  while (offset<file.size) {
    const next=Math.min(file.size,offset+Math.min(caps.chunk_size,4194304));
    notice('กำลังส่ง'+(isVideo?'วิดีโอ':'ภาพ')+' · '+Math.floor(100*offset/file.size)+'%');
    const reply=await request('/uploads/'+id+'?offset='+offset,'PUT',file.slice(offset,next),signal);
    if (reply.offset!==next) throw Error(problem('upload_conflict'));
    offset=next;
  }
  uploaded.set(file,{id,time:Date.now()});
  return id;
}
/** @param {Job} job */
function track(job) {
  active=job.id; notice(stages[job.stage]); controls(); void refreshJobs();
}
buttonById('find').onclick=()=>perform(async()=>{
  if (result && buttonById('after').getAttribute('aria-pressed')==='true') showMedia();
  const time=$('viewer').querySelector('video')?.currentTime || 0;
  $('viewer').querySelector('video')?.pause();
  detection=selection=null; controls();
  const sources=[];
  uploading=new AbortController();
  buttonById('abort').hidden=false;
  try {
    for (const file of files('source')) sources.push(await upload(file,false));
    const target=await upload(files('target')[0],video);
    if (!field('consent').checked) throw Error(problem('consent_required'));
    track(await request('/detect','POST',{sources,target,time,consent:true}));
  } finally {uploading=null; buttonById('abort').hidden=true;}
});
buttonById('abort').onclick=()=>uploading?.abort();
/** @param {boolean} short */
function swap(short) {
  return perform(async()=>{
    if (!detection || selection===null) return;
    const body={consent:field('consent').checked,detection:detection.id,position:selection,
      quality:select('quality').value,enhance:field('enhance').checked};
    if (video) {
      if (!detection.media) throw Error(problem('invalid_video'));
      const start=Number(field('start').value), end=Number(field('end').value) || detection.media.duration;
      if (start<0 || start>=end || end>detection.media.duration+.02) throw Error(problem('invalid_range'));
      Object.assign(body,{start,end:short?Math.min(end,start+3):end,resolution:Number(select('resolution').value)});
    }
    track(await request(video?'/videos/face-swap':'/images/face-swap','POST',body));
  });
}
buttonById('preview').onclick=()=>swap(true);
buttonById('swap').onclick=()=>swap(false);
/** @param {Job} job */
function describe(job) {
  const title=job.kind==='detect'?'ค้นหาใบหน้า':job.video?'วิดีโอ':'ภาพ';
  let message=title+' · '+(stages[job.stage]||'กำลังตรวจสถานะ');
  if (job.stage==='processing' && job.total) message+=' · '+job.frames+'/'+job.total+' เฟรม ('+job.progress+'%) · เหลือประมาณ '+job.eta+' วินาที';
  if (job.error) message+=' · '+problem(job.error);
  return message;
}
/** @param {Job} job */
function view(job, current=false) {
  if (!current) {resetTarget();mode(job.video);}
  result=api+'/jobs/'+job.id+'/result';
  showMedia(true,job.video);
  $('viewer').scrollIntoView({block:'nearest'});
}
/** @param {Job} job */
function jobRow(job) {
  const row=document.createElement('div'), label=document.createElement('p');
  row.className='row job'; label.textContent=new Date(job.created*1000).toLocaleTimeString('th-TH')+' · '+describe(job);
  if (job.error) label.className='error';
  row.append(label);
  const path='/jobs/'+job.id;
  /** @param {string} text @param {Action} action */
  function button(text,action) {
    const b=document.createElement('button'); b.textContent=text;
    b.onclick=()=>perform(action); row.append(b);
  }
  if (activeJob(job)) {
    button('ยกเลิกงาน',async()=>{await request(path+'/cancel','POST'); await refreshJobs();});
    if (job.stage==='processing' && job.total) {
      const bar=document.createElement('progress');
      bar.max=job.total;bar.value=job.frames ?? 0;bar.setAttribute('aria-label','จำนวนเฟรมที่ทำเสร็จ');row.append(bar);
    }
  } else {
    if (job.status==='completed' && job.kind==='swap') {
      if (!active) button('ดูผล',()=>view(job,result===api+path+'/result'));
      const download=document.createElement('a');
      download.className='button';download.href=api+path+'/result?download=1';
      download.download='AI-Face-Swap.'+(job.video?'mp4':'png');download.textContent='ดาวน์โหลด';row.append(download);
    }
    button('ลบ',async()=>{
      if (!await confirmDelete('ลบงานนี้จากเซิร์ฟเวอร์?', 'ไฟล์ผลลัพธ์ของงานนี้จะถูกลบถาวร')) return;
      await request(path,'DELETE');
      if (result===api+path+'/result') {result='';showMedia();}
      await refreshJobs();
    });
  }
  return row;
}
let revision=0;
async function refreshJobs() {
  const current=++revision;
  clearTimeout(timer);
  try {
    /** @type {{jobs:Job[]}} */
    const data=await request('/jobs');
    if (current!==revision || lock?.leaving) return;
    const jobs=data.jobs.filter(j=>j.kind!=='detect'||j.status!=='completed');
    $('history').hidden=!jobs.length;
    let job=data.jobs.find(j=>j.id===active);
    if (job?.kind==='detect' && job.status==='completed') {
      job=await request('/jobs/'+job.id);
      if (current!==revision || lock?.leaving) return;
    }
    if (job && activeJob(job)) notice(describe(job));
    else if (active) {
      active=null;
      if (job?.status==='completed') {
        if (job.kind==='detect') showFaces(/** @type {Detection} */ (job));
        else {view(job,true);notice('เสร็จแล้ว · ตรวจสอบผลลัพธ์ก่อนดาวน์โหลด');}
      } else notice(job ? describe(job):problem('not_found'),true);
    }
    controls();
    $('jobs').replaceChildren(...jobs.map(jobRow));
    if (jobs.some(activeJob)) timer=setTimeout(refreshJobs,2000);
  } catch(error) {
    if (current!==revision) return;
    notice(errorText(error),true);
    if (active) timer=setTimeout(refreshJobs,5000);
  }
}
buttonById('refresh').onclick=refreshJobs;
buttonById('clear').onclick=()=>perform(async()=>{
  if (!await confirmDelete('ลบต้นฉบับทั้งหมดในเซสชันนี้?', 'ลบไฟล์ที่เลือกและข้อมูลตรวจใบหน้าบนเซิร์ฟเวอร์ ผลลัพธ์ที่เสร็จแล้วจะยังอยู่')) return;
  if (config.connection) await request('/uploads','DELETE');
  resetTarget();field('source').value='';field('source').dispatchEvent(new Event('change'));
  field('consent').checked=false;notice('ลบต้นฉบับแล้ว');
});
async function connect() {
  caps=null;controls();
  if (!config.connection) {notice('เชื่อมต่อ HyperSwap เพื่อเริ่มค้นหาใบหน้า');return;}
  caps=await request('/capabilities');
  if (!caps) throw Error(problem('wrong_model'));
  select('resolution').replaceChildren(new Option('เท่าต้นฉบับ','0'));
  for (const height of caps.resolutions) select('resolution').add(new Option(height+'p',String(height)));
  $('limits').textContent='ไม่ขยายเกินต้นฉบับ · '+caps.provider.toUpperCase()+
    (caps.resources.vram_mib ? ' · VRAM ว่าง '+Math.floor(caps.resources.vram_mib/1024)+' GB':'');
  notice('เชื่อมต่อแล้ว · '+caps.model);
  controls();await refreshJobs();
}
buttonById('connect').onclick=()=>{
  $('configError').textContent='';field('url').value=config.url||'';
  buttonById('forget').hidden=!config.connection;
  dialogById('settings').showModal();
};
buttonById('scan').onclick=async()=>{
  const {scanPod}=await import('./pod-qr.mjs');
  await scanPod(async paired=>{
    if (paired.role==='hyperswap') {
      config=await request('/config');
      changed();
    } else {
      $('configError').textContent='เชื่อมบริการอื่นแล้ว หากต้องการสลับใบหน้า ให้ใช้ QR ของ HyperSwap';
    }
  });
};
buttonById('close').onclick=()=>dialogById('settings').close();
dialogById('settings').onclose=()=>{field('key').value='';field('siteFile').value='';};
field('siteFile').onchange=async()=>{
  const file=files('siteFile')[0];
  if (!file) return;
  field('siteFile').value='';
  field('key').value='';
  $('configError').textContent='';
  try {
    if (file.size>4096) throw Error();
    const text=await file.text();
    const url=/^HYPERSWAP_BASE_URL=(https:\/\/[a-z0-9-]+\.workspace-\d+\.chatgpt\.site\/v1)$/m.exec(text)?.[1];
    const key=/^HYPERSWAP_API_KEY=(hs1\.[\w-]{32,180}\.sk-[\w-]{29,160})$/m.exec(text)?.[1];
    if (!url || !key) throw Error();
    if (!dialogById('settings').open) return;
    field('url').value=url;
    field('key').value=key;
  } catch {
    $('configError').textContent='อ่านไฟล์ไม่ได้ กรุณาเลือก HyperSwap.env ที่ดาวน์โหลดจากเครื่องคลาวด์';
  }
};
function changed() {
  revision++;clearTimeout(timer);uploaded=new WeakMap();active=detection=selection=null;
  result='';$('history').hidden=true;$('jobs').replaceChildren();$('faces').replaceChildren();
  field('consent').checked=false;
  showMedia();dialogById('settings').close();
  void perform(connect);
}
$('setup').onsubmit=async e=>{
  e.preventDefault();buttonById('save').disabled=buttonById('forget').disabled=true;
  try {config=await request('/config','PUT',{url:field('url').value,key:field('key').value});changed();}
  catch(error) {$('configError').textContent=errorText(error);}
  finally {field('key').value='';buttonById('save').disabled=buttonById('forget').disabled=false;}
};
buttonById('forget').onclick=async()=>{
  if (!await confirmDelete('ลบการเชื่อมต่อ?', 'เว็บจะลบคีย์ที่บันทึกไว้ ไฟล์บนเซิร์ฟเวอร์จะยังอยู่จนหมดอายุ')) return;
  try {await request('/config','DELETE');config={};changed();}
  catch(error) {$('configError').textContent=errorText(error);}
};
async function init() {
  const me=await fetch('/api/me',{cache:'no-store'}).then(r=>r.json());
  if (me.role!=='admin'||!me.loggedIn||!lock||lock.locked()) {location.replace('/admin?workspace=face-swap');return;}
  if (!lock.enable()) return;
  const main=document.querySelector('main');
  if (!main) throw Error('Missing editor');
  $('boot').hidden=true;main.hidden=false;
  controls();
  await perform(async()=>{config=await request('/config');await connect();});
}
init().catch(()=>{$('boot').textContent='ตรวจสอบสิทธิ์ไม่สำเร็จ กรุณาลองใหม่';});
