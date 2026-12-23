// Device files stay in this browser until the caller explicitly uploads or sends them.
const MiB = 1024 * 1024;
// A tab already has the bytes of its own uploads. Keep a bounded set of
// object URLs for previews/editing only, never as a persistent media store.
const previews = new Map();
let previewBytes = 0;
function forgetPreview(id) {
  const row = previews.get(id);
  if (!row) return;
  URL.revokeObjectURL(row.url);
  if (row.thumb) URL.revokeObjectURL(row.thumb);
  previews.delete(id);
  previewBytes -= row.size;
}
export function rememberPreview(id, file, thumbnail) {
  if (!id || !file?.size || file.size > 32 * MiB || !URL.createObjectURL) return;
  if (thumbnail && (thumbnail.size >= file.size || thumbnail.size + file.size > 32 * MiB)) thumbnail = null;
  const size = file.size + (thumbnail?.size || 0);
  forgetPreview(id);
  while (previews.size >= 24 || previewBytes + size > 32 * MiB) {
    forgetPreview(previews.keys().next().value);
  }
  previews.set(id, {url:URL.createObjectURL(file), file, size, thumb:thumbnail && URL.createObjectURL(thumbnail)});
  previewBytes += size;
}
export const localPreview = id => previews.get(id)?.url;
export const localThumbnail = id => previews.get(id)?.thumb || localPreview(id);
export const localFile = id => previews.get(id)?.file;
globalThis.addEventListener?.('pagehide', () => {
  for (const id of previews.keys()) forgetPreview(id);
});

export const isImageFile = f => /^image\//i.test(f.type) || /\.(png|jpe?g|webp|heic|heif)$/i.test(f.name);

export function canvasBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error('แปลงภาพไม่ได้ กรุณาลองไฟล์ JPEG หรือ PNG'));
  }, type, quality));
}

// Compress only a small display copy. Preserve the original file, colour
// profile, orientation and mask pixels for editing, archiving and generation.
export async function makeThumbnail(file) {
  if (!file.type.startsWith('image/') || file.size < 128 * 1024 || !globalThis.createImageBitmap) return;
  const bitmap = await createImageBitmap(file);
  try {
    const scale = 320 / Math.max(bitmap.width, bitmap.height);
    if (scale >= 1) return;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await canvasBlob(canvas, 'image/webp', 0.8);
  } finally { bitmap.close(); }
}

async function fromHeic(file) {
  // Safari can decode HEIC natively. Other browsers load the decoder from
  // this site on demand. Neither path relabels HEIF bytes as JPEG.
  const url = URL.createObjectURL(file);
  const img = new Image();
  try {
    img.src = url;
    try { await img.decode(); }
    catch {
      const { heicTo } = await import('/vendor/heic-to.mjs');
      return await heicTo({ blob:file, type:'image/jpeg', quality:0.94 });
    }
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, Math.sqrt(16_777_216 / (img.naturalWidth * img.naturalHeight)));
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    try { return await canvasBlob(canvas, 'image/jpeg', 0.94); }
    finally { canvas.width = canvas.height = 1; }
  } catch { throw new Error('แปลงภาพ HEIC/HEIF ไม่สำเร็จ กรุณาส่งออกเป็น JPEG แล้วลองใหม่'); }
  finally { URL.revokeObjectURL(url); }
}

export async function prepareImage(file, maxBytes, progress = () => {}) {
  if (!file?.size) throw new Error('ไฟล์ภาพว่างเปล่า');
  const limit = () => new Error('ภาพต้องมีขนาดไม่เกิน ' + Math.floor(maxBytes / MiB) + ' MiB');
  if (file.size > maxBytes) throw limit();
  progress('กำลังอ่านภาพ');
  const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  const sig = String.fromCharCode(...head);
  // Photos can export JPEG data with a .HEIC filename or an empty MIME.
  if (sig.startsWith('\x89PNG\r\n\x1a\n')) return file.slice(0, file.size, 'image/png');
  if (sig.startsWith('\xff\xd8\xff')) return file.slice(0, file.size, 'image/jpeg');
  if (sig.startsWith('RIFF') && sig.slice(8,12) === 'WEBP') return file.slice(0,file.size,'image/webp');
  if (sig.slice(4,8)==='ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1)/.test(sig.slice(8))) {
    progress('กำลังแปลง HEIC เป็น JPEG บนอุปกรณ์');
    const jpeg = await fromHeic(file);
    if (jpeg.size > maxBytes) throw limit();
    return jpeg;
  }
  throw new Error('อ่านชนิดภาพไม่ได้ รองรับ PNG, JPG, WebP และ HEIC/HEIF');
}

export const isVideoFile = file => /^video\//i.test(file.type) || /\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(file.name);

export async function prepareMedia(file, maxBytes, progress) {
  if (!isVideoFile(file)) return prepareImage(file,maxBytes,progress);
  if (!file.size || file.size>maxBytes) throw new Error('วิดีโอต้องมีขนาดไม่เกิน '+Math.floor(maxBytes/MiB)+' MiB');
  const head=String.fromCharCode(...new Uint8Array(await file.slice(0,16).arrayBuffer()));
  const mime=head.startsWith('\x1a\x45\xdf\xa3') ? 'video/webm'
    : head.slice(4,8)==='ftyp' && !/^(heic|heix|hevc|hevx|mif1|msf1|avif|avis|qt  )/.test(head.slice(8)) ? 'video/mp4' : '';
  if (!mime || (file.type && file.type!=='application/octet-stream' && file.type!==mime))
    throw new Error('ตรวจสอบชนิดวิดีโอไม่ได้ รองรับ MP4 และ WebM');
  return file.slice(0,file.size,mime);
}

export function imageName(file, blob) {
  return blob.type === 'image/jpeg' ? file.name.replace(/\.(heic|heif)$/i,'.jpg') : file.name;
}

export function uploadFailure(status, text, ray, retryAfter) {
  let data;
  try { data = JSON.parse(text); } catch { /* Cloudflare can return text or HTML */ }
  const edgeCode = /(?:error code:\s*|error\s+)(1101|1102|1010|1020)\b/i.exec(text)?.[1];
  const reason = {
    1101:'Cloudflare Worker เกิดข้อผิดพลาด',1102:'Cloudflare Worker ใช้ทรัพยากรเกินกำหนด',
    1010:'Cloudflare ปฏิเสธคำขอจากเบราว์เซอร์นี้',1020:'Cloudflare ปฏิเสธการเข้าถึง'
  }[edgeCode] || ({
    401:'เซสชันหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง',403:'ไม่มีสิทธิ์อัปโหลดภาพ',
    413:'ไฟล์เกินขนาดที่เซิร์ฟเวอร์รับได้',429:'อัปโหลดถี่เกินไป กรุณารอสักครู่',
    503:'บริการอัปโหลดไม่พร้อมและไม่ได้ส่งรายละเอียดกลับมา',504:'เซิร์ฟเวอร์ตอบช้าเกินกำหนด'
  })[status] || 'อัปโหลดภาพไม่สำเร็จ';
  const message = typeof data?.error === 'string' && data.error.trim() ? data.error.slice(0,350) : reason;
  const hint = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter)*1000 : Date.parse(retryAfter)-Date.now()) : 0;
  const temporary = status === 409 ? data?.code === 'STUDIO_MEDIA_BUSY' : [408,429,500,502,503,504,522,524].includes(status);
  return Object.assign(new Error(message + ' (HTTP ' + status + (edgeCode ? ' · '+edgeCode : '') +
    (ray && status>=500 ? ' · Ray '+ray : '') + ')'), {
    status, code:data?.code, hint, retryable:temporary && !edgeCode && !data?.configurationRequired && data?.retryable!==false
  });
}

function send(path, file, headers, progress) {
  return new Promise((resolve,reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST',path);
    xhr.timeout = 100_000;
    for (const [name,value] of Object.entries(headers)) xhr.setRequestHeader(name,value);
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.loaded < event.total)
        progress('กำลังอัปโหลด ' + Math.floor(100*event.loaded/event.total) + '%');
    };
    xhr.upload.onload = () => progress(path.includes('/public/') ? 'ส่งครบแล้ว กำลังตรวจและบันทึก' : 'ส่งครบแล้ว กำลังบันทึก');
    xhr.onerror = () => reject(Object.assign(new Error('การเชื่อมต่อขาดหายระหว่างอัปโหลด'),{retryable:true}));
    xhr.ontimeout = () => reject(Object.assign(new Error('หมดเวลารอการยืนยันอัปโหลด'),{retryable:true}));
    xhr.onabort = () => reject(new Error('ยกเลิกการอัปโหลดแล้ว'));
    xhr.onload = () => {
      if (xhr.status<200 || xhr.status>=300)
        return reject(uploadFailure(xhr.status,xhr.responseText,xhr.getResponseHeader('cf-ray'),xhr.getResponseHeader('retry-after')));
      let saved;
      try { saved = JSON.parse(xhr.responseText); } catch { /* verify below */ }
      if (!saved?.id || saved.mime!==file.type || saved.size!==file.size)
        return reject(new Error('เซิร์ฟเวอร์ไม่ได้ยืนยันชนิดและขนาดไฟล์ที่ส่ง'));
      resolve(saved);
    };
    xhr.send(file);
  });
}

// Reuse the same owner-scoped ID across ambiguous outcomes, including a lost
// response after commit. Never automatically retry generation or a rejection.
export async function uploadMedia(file, {name, slot='reference', isPublic=false, nsfwAllowed=false, progress=()=>{}}) {
  const path = isPublic ? '/api/public/studio/upload' : '/api/studio/upload';
  const thumbnail = makeThumbnail(file).catch(()=>null);
  const headers = {
    'Content-Type':file.type, 'X-Upload-Slot':slot, 'X-Upload-Name':encodeURIComponent(name),
    'X-Upload-Id': Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join(''),
    'X-Upload-Nsfw':nsfwAllowed ? '1' : '0'
  };
  for (let attempt=0; ; attempt++) {
    progress('กำลังอัปโหลด 0%');
    try {
      const row = await send(path,file,headers,progress);
      try { rememberPreview(row.id,file,await thumbnail); } catch { /* use the authorized media endpoint */ }
      return row;
    }
    catch (error) {
      const wait = Math.max(800 * 2**attempt, error.hint ?? 0);
      if (!error.retryable || attempt>=2 || !Number.isFinite(wait) || wait>8000) throw error;
      progress('ลองใหม่ ' + (attempt+1) + '/2 ใน ' + Math.ceil(wait/1000) + ' วินาที');
      await new Promise(resolve=>setTimeout(resolve,wait+Math.random()*150));
    }
  }
}
