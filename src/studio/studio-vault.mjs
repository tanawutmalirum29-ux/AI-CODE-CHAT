import fs from 'node:fs';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isWorker, scopedMap, workerVaultImport } from '../runtime/worker-runtime.mjs';
import { STUDIO_LIMITS, MEDIA_EXT, sniffMedia } from '../../public/studio-utils.mjs';

const MiB = 1024 * 1024;
const types = new Set([...Object.keys(MEDIA_EXT), 'video/quicktime']);
const clip = (value, max) => String(value ?? '').slice(0, max);
export class StudioError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
export function createVault({store, media, fetchImpl, service, imageVaultToken, imageVaultUrl, ID_RE, MEDIA_MIMES}) {
  const uuid = value => {
    if (typeof value !== 'string' || !ID_RE.test(value)) throw new StudioError('รหัสไฟล์หรืออัลบั้มไม่ถูกต้อง',400);
    return value;
  };
  // Vault credentials never leave this server. The Worker is the quota authority.
  function vaultEndpoint() {
    if (service) return {endpoint:new URL('https://image-vault.internal')};
    const token = String(imageVaultToken || '').trim();
    let endpoint;
    try {
      endpoint = new URL(imageVaultUrl || '');
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/' || !token) throw new Error();
    } catch { throw new StudioError('ยังไม่ได้ตั้งค่า IMAGE_VAULT_URL หรือ IMAGE_VAULT_TOKEN ให้ถูกต้อง', 503); }
    return {endpoint, token};
  }
  const vaultOwner = login => crypto.createHash('sha256').update(String(login)).digest('hex').slice(0,32);
  async function vaultJson(response, maxBytes = 2 * 1024 * 1024) {
    if (Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel().catch(()=>{});
      throw new StudioError('ข้อมูลตอบกลับจากคลังภาพใหญ่เกินกำหนด', 502);
    }
    const chunks=[]; let size=0;
    try {
      if (!response.body) throw new Error('empty');
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new Error('oversized');
        chunks.push(Buffer.from(chunk));
      }
      return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));
    } catch { throw new StudioError('ข้อมูลตอบกลับจากคลังภาพไม่ถูกต้องหรือใหญ่เกินกำหนด',502); }
  }
  const userPath = login => '/internal/v1/users/' + vaultOwner(login);
  const filePath = (login,id) => userPath(login) + '/images/' + uuid(id);
  async function vaultGet(pathname, {method='GET',headers={},body,signal,stream=false,timeoutMs} = {}) {
    const {endpoint,token}=vaultEndpoint();
    const target = new URL(pathname,endpoint);
    if (target.origin !== endpoint.origin || !target.pathname.startsWith('/internal/v1/')) throw new StudioError('ปลายทางคลังภาพไม่ถูกต้อง',502);
    const timeout=AbortSignal.timeout(timeoutMs ?? (stream ? 20*60_000 : 45_000));
    const deadline=signal ? AbortSignal.any([signal,timeout]) : timeout;
    const request=service ? (url,init)=>service.fetch(url,init) : fetchImpl;
    const options={method,body,redirect:'error',cache:'no-store',signal:deadline,
      headers:service ? headers : {...headers,Authorization:'Bearer '+token}};
    // Retry reads once before consuming bytes, never a mutation, auth failure,
    // missing cover or an application conflict. Share one deadline across attempts.
    const retry=method==='GET' && !target.pathname.endsWith('/thumbnail');
    let response, unavailable;
    for(let attempt=0;attempt<2;attempt++){
      try{
        response=await request(target.href,options);
      }catch{
        if(deadline.aborted || !retry || attempt)break;
      }
      if(response?.ok || (stream && response?.status===416))return response;
      if (response?.status===503) {
        // Only expose known storage failures. A proxy body can include URLs,
        // identifiers or HTML and must never be forwarded to the browser.
        const detail = await vaultJson(response,4096).catch(()=>null);
        unavailable = new Map([
          ['R2 bucket binding is missing','Image Vault ยังไม่ได้เชื่อมพื้นที่ R2 (IMAGE_BUCKET)'],
          ['Storage quota binding is missing; writes disabled','Image Vault ยังไม่ได้เชื่อมระบบตรวจพื้นที่ (VAULT_QUOTA)'],
          ['ไม่สามารถตรวจสอบหรือบันทึกพื้นที่คลังได้','Image Vault ตรวจสอบหรือบันทึกโควตาพื้นที่ไม่ได้']
        ]).get(detail?.error);
        if (unavailable) break;
      } else await response?.body?.cancel().catch(()=>{});
      if(!retry || attempt || (response && ![408,429,500,502,503,504,522,524].includes(response.status)))break;
      const hint=response?.headers.get('retry-after');
      const ms=hint ? (/^\d+$/.test(hint) ? Number(hint)*1000 : Date.parse(hint)-Date.now()) : 300;
      if(!Number.isFinite(ms) || ms>3000)break;
      await delay(Math.max(200,ms)+Math.floor(Math.random()*150),undefined,{signal:deadline}).catch(()=>{});
      if(deadline.aborted)break;
      response=undefined;
    }
    if(signal?.aborted)throw new StudioError('ยกเลิกการรับไฟล์แล้ว',499);
    if(timeout.aborted || [408,504,522,524].includes(response?.status))throw new StudioError('คลังภาพตอบช้าเกินกำหนด กรุณาลองใหม่',504);
    if(!response)throw new StudioError('ติดต่อคลังภาพไม่ได้ กรุณาลองใหม่',502);
    const errors = {401:'คลังภาพปฏิเสธ token',403:'คลังภาพปฏิเสธสิทธิ์',404:'ไม่พบไฟล์ อัลบั้ม หรือ API กรุณาตรวจรุ่น Worker',
      409:'ข้อมูลไฟล์ขัดแย้งกัน กรุณาลองใหม่',413:'ไฟล์มีขนาดเกินกำหนด',415:'ไม่รองรับชนิดไฟล์',
      429:'ส่งคำขอไปยังคลังภาพถี่เกินไป กรุณารอแล้วลองใหม่',503:unavailable || 'บริการคลังภาพไม่พร้อมใช้งานชั่วคราว',507:'พื้นที่ Cloud เต็มหรือไม่พอ'};
    const error=new StudioError(errors[response.status] || 'การเชื่อมต่อคลังภาพล้มเหลว', [404,409,413,415,429,503,507].includes(response.status) ? response.status : 502);
    if(response.status===429)error.retryAfter=response.headers.get('retry-after') || '2';
    throw error;
  }
  async function vaultStorage() {
    const response=await vaultGet('/internal/v1/storage');
    const j=await vaultJson(response,16*1024);
    if (!j || !['usedBytes','limitBytes','remainingBytes'].every(k=>Number.isSafeInteger(j[k]) && j[k]>=0) || j.remainingBytes!==Math.max(0,j.limitBytes-j.usedBytes)) throw new StudioError('ข้อมูลพื้นที่คลังภาพไม่ถูกต้อง',502);
    return {usedBytes:j.usedBytes,limitBytes:j.limitBytes,remainingBytes:j.remainingBytes};
  }
  function archiveStatus(login) {
    const entry=store.load(login);
    return Object.fromEntries([...entry.state.uploads,...entry.state.items.flatMap(i=>i.outputs||[])].filter(m=>m.vault?.archivedAt).map(m=>[m.id,m.vault]));
  }
  const cursorOf = c => typeof c === 'string' && c.length <= 4096 && c ? c : null;
  async function vaultAlbums(login,cursor) {
    const query = new URLSearchParams();
    if (cursorOf(cursor)) query.set('cursor',cursor);
    const j = await vaultJson(await vaultGet(userPath(login)+'/albums?'+query));
    if (!Array.isArray(j?.items) || j.items.length>100) throw new StudioError('รายการอัลบั้มไม่ถูกต้อง',502);
    return {items:j.items.filter(a=>ID_RE.test(a?.id)).map(a=>({id:a.id,name:clip(a.name,80)})),cursor:cursorOf(j.cursor)};
  }
  async function createAlbum(login,name) {
    if (typeof name!=='string' || !name.trim() || name.length>80) throw new StudioError('ตั้งชื่ออัลบั้ม 1–80 ตัวอักษร',400);
    const j = await vaultJson(await vaultGet(userPath(login)+'/albums',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name})}));
    return {id:uuid(j?.id),name:clip(j.name,80)};
  }
  async function vaultList(login,cursor='',album='') {
    const q = new URLSearchParams({limit:'50',media:'all'});
    if (cursorOf(cursor)) q.set('cursor',cursor);
    const path = userPath(login)+(album ? '/albums/'+uuid(album) : '')+'/images?'+q;
    const j = await vaultJson(await vaultGet(path));
    if (!Array.isArray(j?.items) || j.items.length>50) throw new StudioError('รายการคลังภาพไม่ถูกต้อง',502);
    const items = j.items.filter(m=>m && typeof m.id==='string' && ID_RE.test(m.id) && types.has(m.mime)
      && Number.isSafeInteger(m.sizeBytes) && m.sizeBytes>0).map(m=>({
        id:m.id, mime:m.mime, name:clip(m.name,180), sizeBytes:m.sizeBytes,
        createdAt:Number(m.createdAt)||0, width:Number(m.width)||0, height:Number(m.height)||0, duration:Number(m.duration)||0
      }));
    return {items, cursor:cursorOf(j.cursor), maxImportBytes:isWorker ? 24*MiB : STUDIO_LIMITS.maxSwapVideoBytes};
  }
  async function vaultPreview(login,id,range,signal) {
    if (range && (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range) || range.length>64)) throw new StudioError('ช่วงไบต์ไม่ถูกต้อง',416);
    const response = await vaultGet(filePath(login,id)+'/file',{headers:range?{range}:{},stream:true,signal});
    const mime = response.headers.get('content-type')?.split(';')[0];
    if (response.status!==416 && (!types.has(mime) || !response.body || ![200,206].includes(response.status))) {
      await response.body?.cancel().catch(()=>{});
      throw new StudioError('ไม่รองรับชนิดไฟล์นี้',415);
    }
    return response;
  }
  async function vaultThumbnail(login, id) {
    if (!ID_RE.test(id)) throw new StudioError('ID ไม่ถูกต้อง', 400);
    const response = await vaultGet(`/internal/v1/users/${vaultOwner(login)}/images/${id}/thumbnail`);
    const limit = 512 * 1024;
    if (response.headers.get('content-type')?.split(';')[0] !== 'image/webp' ||
        Number(response.headers.get('content-length')) > limit || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new StudioError('ภาพย่อไม่ถูกต้อง', 502);
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw new StudioError('ภาพย่อใหญ่เกินกำหนด', 502);
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, size);
    if (sniffMedia(bytes) !== 'image/webp') throw new StudioError('ภาพย่อไม่ถูกต้อง', 502);
    return bytes;
  }
  // Read only from the signed-in owner's private prefix. An aborted copy never enters Studio history.
  async function readOriginal(login,id,{slot,signal,progress,remaining},write) {
    const response = await vaultGet(filePath(login,id)+'/file',{stream:true,signal,timeoutMs:isWorker?60_000:undefined});
    const mime = response.headers.get('content-type')?.split(';')[0];
    const allowed = MEDIA_MIMES;
    const total = Number(response.headers.get('content-length') || 0);
    const limit = Math.min(remaining ?? Infinity, isWorker ? 24*MiB : Infinity,
      mime?.startsWith('video/') ? STUDIO_LIMITS.maxSwapVideoBytes : STUDIO_LIMITS.maxAdminUploadBytes);
    if (!allowed.has(mime) || total>limit || !Number.isSafeInteger(total) || total<0 || response.status!==200 || !response.body) {
      await response.body?.cancel().catch(()=>{});
      if (total>limit) throw new StudioError('ไฟล์มีขนาดเกินกำหนด '+Math.floor(limit/MiB)+' MiB',413);
      throw new StudioError('ชนิดไฟล์ไม่รองรับในช่องนี้',415);
    }
    let size = 0, prefix = Buffer.alloc(0);
    try {
      for await (const chunk of response.body) {
        signal?.throwIfAborted();
        size += chunk.byteLength;
        if (size>limit) throw new StudioError('ไฟล์มีขนาดเกินกำหนด',413);
        if (prefix.length<32) prefix=Buffer.concat([prefix,Buffer.from(chunk.subarray(0,32-prefix.length))]);
        await write(chunk,mime);
        if (total) progress?.(size,total);
      }
    } catch (e) {
      if (e instanceof StudioError) throw e;
      throw new StudioError('การส่งไฟล์หยุดลง กรุณาลองใหม่',502);
    }
    if (total && size!==total) throw new StudioError('ได้รับข้อมูลไม่ครบ กรุณาลองใหม่',502);
    if (!size || sniffMedia(prefix)!==mime) throw new StudioError('ข้อมูลจริงไม่ตรงกับชนิดไฟล์',415);
    return {mime,size,revision:response.headers.get('etag') || ''};
  }
  async function vaultChatImages(login,messages,signal) {
    let remaining = (isWorker ? 8 : 24)*MiB, count = 0;
    for (const message of messages) {
      if (!Array.isArray(message?.images)) continue;
      for (const image of message.images) {
        if (!image || message.role!=='user' || ++count>STUDIO_LIMITS.maxRefs)
          throw new StudioError('ไฟล์แนบในข้อความไม่ถูกต้องหรือเกินจำนวนที่กำหนด',400);
        if (!image.vaultId) {
          if (!MEDIA_MIMES.has(image.mime) || typeof image.data!=='string' || !image.data ||
              !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) || image.data.length%4)
            throw new StudioError('ไฟล์แนบไม่ครบหรือชนิดไฟล์ไม่ถูกต้อง กรุณาแนบไฟล์อีกครั้ง',415);
          const decodedSize=image.data.length/4*3-(image.data.endsWith('==')?2:image.data.endsWith('=')?1:0);
          remaining-=decodedSize;
          if (remaining<0) throw new StudioError('ขนาดไฟล์แนบรวมเกินกำหนด',413);
          const prefix=Buffer.from(image.data.slice(0,44),'base64');
          if (sniffMedia(prefix)!==image.mime) throw new StudioError('ข้อมูลจริงไม่ตรงกับชนิดไฟล์',415);
          continue;
        }
        const parts = [];
        const {mime,size} = await readOriginal(login,image.vaultId,{slot:'chat',signal,remaining},b=>parts.push(b));
        remaining -= size;
        image.mime = mime;
        image.data = Buffer.concat(parts,size).toString('base64');
        delete image.vaultId;
      }
    }
  }
  async function vaultImport(login,id,slot='reference',signal,progress) {
    if (!['reference','mask','face','target'].includes(slot)) throw new StudioError('ช่องแนบไฟล์ไม่ถูกต้อง',400);
    uuid(id);
    const verify=async previous=>{
      if(!MEDIA_MIMES.has(previous.mime))return false;
      const info=await vaultJson(await vaultGet(filePath(login,id)+'/info',{signal}));
      return info.id===id && info.etag===previous.vaultRevision && info.mime===previous.mime && info.sizeBytes===previous.size;
    };
    if(isWorker){
      return workerVaultImport(login,id,MEDIA_EXT,async()=>{
        const chunks=[];
        const data=await readOriginal(login,id,{slot,signal,progress},chunk=>chunks.push(chunk));
        return {...data,bytes:Buffer.concat(chunks,data.size)};
      },verify,signal);
    }
    const entry = store.load(login), localId = crypto.randomUUID();
    const previous=entry.state.uploads.findLast(u=>u.vaultSource===id && u.vaultRevision && !u.isPublic && !u.isPublicUpload);
    if (previous && await verify(previous)) {
      const {id:local,mime,size,name}=previous;
      if(fs.statSync(store.mediaFile(entry,local,mime),{throwIfNoEntry:false})?.size===size)return {id:local,mime,size,name};
    }
    fs.mkdirSync(entry.dir,{recursive:true,mode:0o700});
    let handle, file;
    try {
      const {mime,size,revision} = await readOriginal(login,id,{slot,signal,progress},async (chunk,type)=>{
        if (!handle) {
          file = store.mediaFile(entry,localId,type);
          handle = await fs.promises.open(file,'wx',0o600);
        }
        let offset = 0;
        while (offset < chunk.byteLength) {
          const written = await handle.write(chunk,offset,chunk.byteLength-offset);
          if (!written.bytesWritten) throw new StudioError('เขียนไฟล์ไม่สำเร็จ',507);
          offset += written.bytesWritten;
        }
      });
      await handle.close();
      signal?.throwIfAborted();
      const saved = {id:localId,mime,size,name:'cloud-'+id+'.'+MEDIA_EXT[mime]};
      entry.state.uploads.push({...saved,createdAt:Date.now(),vaultSource:id,vaultRevision:revision});
      try { store.persist(entry); }
      catch (error) { entry.state.uploads=entry.state.uploads.filter(u=>u.id!==localId); throw error; }
      return saved;
    } catch (error) {
      if (handle) { await handle.close().catch(()=>{}); await fs.promises.unlink(file).catch(()=>{}); }
      throw error;
    }
  }
  // A single upload can be reused for concurrent requests targeting different albums.
  const archivesInFlight = scopedMap();
  async function archive(login,id,album='',signal,progress) {
    if (!ID_RE.test(id)) throw new StudioError('ไม่พบภาพ',404);
    if (album) uuid(album);
    const key = login+':'+id;
    let work = archivesInFlight.get(key);
    if (!work) {
      work = archiveMedia(login,id,signal,progress);
      archivesInFlight.set(key,work);
    }
    let saved;
    try { saved=await work; }
    finally { if (archivesInFlight.get(key)===work) archivesInFlight.delete(key); }
    if (album) {
      try {
        const result = await vaultJson(await vaultGet(userPath(login)+'/albums/'+album+'/images/'+uuid(saved.remoteId),{method:'PUT',signal}));
        if (result?.ok!==true) throw new Error();
      } catch { throw new StudioError('มีไฟล์ในคลังแล้ว แต่เพิ่มเข้าอัลบั้มไม่สำเร็จ กรุณาลองใหม่',502); }
    }
    const entry=store.load(login);
    const output=entry.state.items.flatMap(i=>i.outputs||[]).find(o=>o.id===id);
    if (output?.vaultError) { delete output.vaultError; store.persist(entry); }
    return saved;
  }
  async function largeVideo(login,id,handle,meta,signal,progress) {
    const path = filePath(login,id)+'/multipart?action=';
    const headers = {'x-image-meta':Buffer.from(JSON.stringify(meta)).toString('base64url')};
    const send = async (action,body) => vaultJson(await vaultGet(path+action,{
      method:'POST', headers:body ? {...headers,'content-length':String(body.length)} : headers,
      body, signal
    }),16*1024);
    let state = await send('status');
    const chunk = 16*MiB, count = Math.ceil(meta.size/chunk);
    if (state?.chunkSize!==chunk || !Number.isInteger(state.next) || state.next<0 || state.next>count) {
      throw new StudioError('เริ่มส่งวิดีโอไม่ได้ ตรวจสอบชื่อไฟล์ซ้ำหรือรุ่น Worker',409);
    }
    for (let i=state.next; i<count; i++) {
      signal?.throwIfAborted();
      const bytes = await readChunk(handle,i*chunk,Math.min(chunk,meta.size-i*chunk));
      state = await send('part&index='+i,bytes);
      if (state.next!==i+1) throw new StudioError('ยืนยันส่วนของวิดีโอไม่ได้ กรุณาลองใหม่',502);
      progress?.(i*chunk+bytes.length,meta.size);
    }
    if (!state.completed) state=await send('finish');
    if (!state.completed || state.id!==id) throw new StudioError('ยืนยันการบันทึกวิดีโอไม่ได้',502);
    return vaultJson(await vaultGet(filePath(login,id)+'/info',{signal}));
  }
  async function readChunk(handle,position,size) {
    const bytes=Buffer.alloc(size);
    for (let offset=0;offset<size;) {
      const {bytesRead}=await handle.read(bytes,offset,size-offset,position+offset);
      if (!bytesRead) throw new StudioError('ไฟล์เปลี่ยนระหว่างอ่าน กรุณาลองใหม่',409);
      offset+=bytesRead;
    }
    return bytes;
  }
  async function archiveMedia(login,id,signal,progress) {
    const m=await media(login,id);
    if (!m || m.isPublic) throw new StudioError('ไม่พบภาพของบัญชีนี้',404);
    if (!Object.hasOwn(MEDIA_EXT,m.mime)) throw new StudioError('ชนิดไฟล์นี้ไม่รองรับในคลังภาพ',415);
    const entry=store.load(login);
    const item=entry.state.items.find(i=>(i.outputs||[]).some(o=>o.id===id));
    const record=entry.state.uploads.find(u=>u.id===id) || item?.outputs.find(o=>o.id===id);
    const createdAt=Number(record?.createdAt || item?.finishedAt || item?.createdAt);
    if (!record || !Number.isSafeInteger(createdAt) || createdAt<=0) throw new StudioError('ไม่พบเวลาสร้างไฟล์เดิม',422);
    const meta={name:clip(record.name || 'studio-'+id+'.'+MEDIA_EXT[m.mime],180),createdAt};
    const handle = await fs.promises.open(m.file,'r');
    try {
      const {size} = await handle.stat();
      if (!Number.isSafeInteger(size) || size<1) throw new StudioError('ไฟล์ไม่ถูกต้อง',422);
      const video=m.mime.startsWith('video/');
      if (size>(video?300:50)*MiB) throw new StudioError('ไฟล์ใหญ่เกิน '+(video?300:50)+' MiB',413);
      if (sniffMedia(await readChunk(handle,0,Math.min(size,32)))!==m.mime) throw new StudioError('ชนิดไฟล์ไม่ตรงกับข้อมูล Studio',415);
      let saved;
      // Selecting a Vault file never writes back to its original ID.
      if (record.vaultSource || record.vault?.archivedAt) {
        const remoteId=record.vaultSource || id;
        try {
          const info=await vaultJson(await vaultGet(filePath(login,remoteId)+'/info',{signal}));
          const unchanged=record.vaultSource ? info.etag===record.vaultRevision : info.createdAt===createdAt;
          if (unchanged && info.id===remoteId && info.mime===m.mime && info.sizeBytes===size) {
            return {ok:true,id,remoteId,sizeBytes:size,archivedAt:record.vault?.archivedAt};
          }
        } catch (e) {
          if (e.status!==404) throw e;
        }
      }
      if (size>50*MiB) {
        const now=Math.floor(Date.now()/1000);
        if (!record.multipartExpiry || record.multipartExpiry<=now+10) {
          record.multipartExpiry=now+6*3600;
          store.persist(entry);
        }
        saved=await largeVideo(login,id,handle,{...meta,exp:record.multipartExpiry,mime:m.mime,size},signal,progress);
      } else {
        const bytes=await readChunk(handle,0,size);
        const response=await vaultGet(filePath(login,id),{method:'PUT',signal,body:bytes,headers:{
          'Content-Type':m.mime,'x-image-meta':Buffer.from(JSON.stringify(meta)).toString('base64url')
        }});
        if (response.status!==201) throw new StudioError('คลังภาพไม่ได้ยืนยันการบันทึก',502);
        saved=await vaultJson(response,16*1024);
      }
      if (saved?.id!==id || saved?.sizeBytes!==size || (await handle.stat()).size!==size) {
        throw new StudioError('คลังภาพยืนยัน ID หรือขนาดไฟล์ไม่ตรง กรุณาลองใหม่',502);
      }
      delete record.multipartExpiry;
      record.vault={archivedAt:Number(saved.archivedAt)||Date.now(),sizeBytes:size};
      store.persist(entry);
      return {ok:true,id,remoteId:id,...record.vault};
    } finally { await handle.close().catch(()=>{}); }
  }
  return {archive,archiveStatus,vaultStorage,vaultList,vaultAlbums,createAlbum,vaultThumbnail,vaultPreview,vaultImport,vaultChatImages};
}
