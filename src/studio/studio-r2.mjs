// The StudioVault service is the only R2 principal. The gallery and Studio
// share one quota, but never share mutable objects, names or access policies.
import { createHash } from 'node:crypto';
import { MEDIA_EXT, sniffMedia } from '../../public/studio-utils.mjs';

export class MediaStorageError extends Error {
  constructor(message,status=503){super(message);this.status=status;}
}
const problem=(code,message,status=503,retryable=false)=>
  Object.assign(new MediaStorageError(message,status),{code,retryable});
const corrupt=()=>problem('STUDIO_R2_INTEGRITY','ตรวจสอบความถูกต้องของไฟล์ Studio ไม่ผ่าน ข้อมูลเดิมยังอยู่ครบ',502);
const hash=value=>createHash('sha256').update(value).digest('hex');
const mimeByExt=new Map(Object.entries(MEDIA_EXT).map(([type,ext])=>[ext,type]));
const mediaPath=/^(?:studio\/([a-f0-9]{32})|manga\/([a-f0-9]{32})\/projects\/[0-9a-f-]{36}\/media)\/[0-9a-f-]{36}\.(png|webp|jpg|mp4|webm)$/;
const maxFileBytes=50*1024*1024;
function mediaType(owner,path){
  const match=mediaPath.exec(path);
  if(!match || (match[1] || match[2])!==owner)throw corrupt();
  return mimeByExt.get(match[3]);
}

export const mediaSchema=`create table if not exists cf_studio_r2_files(
  owner text not null, path text not null, sha256 text not null, size int not null check(size>0),
  primary key(owner,path)
);
create table if not exists cf_studio_r2_cleanup(
  owner text not null,path text not null,sha256 text not null,size int not null check(size>0),
  primary key(owner,path,sha256)
)`;

async function request(service,owner,row,method,bytes){
  const mime=mediaType(owner,row.path);
  if(!/^[a-f0-9]{64}$/.test(row.sha256)||!Number.isSafeInteger(row.size)||row.size<=0||row.size>maxFileBytes)throw corrupt();
  if(!service?.fetch)throw problem('STUDIO_R2_BINDING','ยังไม่ได้เชื่อม IMAGE_VAULT กับพื้นที่ R2');
  const url='https://image-vault.internal/internal/v1/studio-media/'+owner+'/'+hash(row.path)+'/'+row.sha256;
  let response;
  try{
    response=await service.fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(45000),
      ...(bytes?{body:bytes,headers:{'content-type':mime,'x-studio-size':String(row.size)}}:{})});
  }catch{throw problem('STUDIO_R2_CONNECTION','เชื่อมต่อพื้นที่ R2 ไม่สำเร็จ',503,true);}
  if(!response.ok){
    const status=response.status;
    await response.body?.cancel().catch(()=>{});
    if(status===507)throw problem('STUDIO_R2_FULL','พื้นที่ R2 ใน Image Vault ไม่เพียงพอ ข้อมูลเดิมยังอยู่ครบ',507);
    if(status===413)throw problem('STUDIO_R2_TOO_LARGE','ไฟล์ใหญ่เกินที่ R2 รับได้ในคำขอเดียว',413);
    if(status===409 || status===415 || status===422)throw corrupt();
    if(status===404 && method==='GET')throw problem('STUDIO_R2_MISSING','ไม่พบไฟล์ที่บันทึกใน R2',502);
    if([401,403,404].includes(status))throw problem('STUDIO_R2_BINDING','ตรวจสิทธิ์ Service Binding และรุ่นของ image-save');
    throw problem('STUDIO_R2_UNAVAILABLE','พื้นที่ R2 ไม่พร้อมใช้งาน (HTTP '+status+')',503,true);
  }
  return response;
}

async function remoteBytes(service,owner,row){
  const r=await request(service,owner,row,'GET');
  if(r.status!==200 || r.headers.get('content-type')!==mediaType(owner,row.path) ||
    r.headers.get('x-studio-sha256')!==row.sha256 || Number(r.headers.get('content-length'))!==row.size){
    await r.body?.cancel().catch(()=>{});
    throw corrupt();
  }
  const data=Buffer.from(await r.arrayBuffer());
  if(data.length!==row.size || hash(data)!==row.sha256)throw corrupt();
  return data;
}

// Existing paths are immutable. A retry can link the exact same bytes only.
// Never publish a pointer before the service confirms the R2 checksum and size.
export async function saveR2(client,service,owner,path,data,{verify=false}={}){
  if(data.length>maxFileBytes)throw problem('STUDIO_R2_TOO_LARGE','ไฟล์มีขนาดเกิน 50 MiB',413);
  if(sniffMedia(data)!==mediaType(owner,path))throw corrupt();
  const row={path,size:data.length,sha256:hash(data)};
  const r=await request(service,owner,row,'PUT',data);
  const receipt=await r.json().catch(()=>null);
  if(receipt?.sha256!==row.sha256 || receipt.size!==row.size)throw corrupt();
  if(verify && !(await remoteBytes(service,owner,row)).equals(data))throw corrupt();
  const result=await client.query(`insert into cf_studio_r2_files(owner,path,sha256,size) values($1,$2,$3,$4)
    on conflict(owner,path) do update set size=excluded.size
    where cf_studio_r2_files.sha256=excluded.sha256 and cf_studio_r2_files.size=excluded.size returning size`,
    [owner,path,row.sha256,row.size]);
  if(result.rowCount!==1)throw corrupt();
  return row;
}

export async function readStoredMedia(client,service,owner,path,budget=Infinity){
  mediaType(owner,path);
  const record=(await client.query('select path,size,sha256 from cf_studio_r2_files where owner=$1 and path=$2',[owner,path])).rows[0];
  const tooLarge=()=>problem('STUDIO_INPUT_LIMIT','ไฟล์ที่ใช้พร้อมกันในคำขอนี้เกิน 32 MiB กรุณาลดขนาดหรือจำนวนภาพ',413);
  let failure;
  if(record){
    if(record.size>budget)throw tooLarge();
    try{return await remoteBytes(service,owner,record);}
    catch(error){failure=error;}
  }
  // Only verified original bytes may stand in for an unavailable R2 copy.
  const old=(await client.query('select data from cf_original_media_files where owner=$1 and path=$2 and octet_length(data)<=$3',[owner,path,maxFileBytes])).rows[0]?.data;
  if(!old || (record && (hash(old)!==record.sha256 || old.length!==record.size))){
    if(failure)throw failure;
    return null;
  }
  if(old.length>budget)throw tooLarge();
  if(sniffMedia(old)!==mediaType(owner,path))throw corrupt();
  if(failure)console.warn('STUDIO_R2_ORIGINAL_FALLBACK');
  return old;
}

// Deletions originate in the authenticated Studio lifecycle, never by listing
// a partial temp directory. Commit the logical removal before removing bytes.
export async function unlinkR2(client,owner,paths){
  if(!paths.size)return [];
  for(const path of paths)mediaType(owner,path);
  const values=[owner,[...paths]];
  const result=await client.query(`with originals as (
      delete from cf_original_media_files where owner=$1 and path=any($2::text[])
    ), removed as (
      delete from cf_studio_r2_files where owner=$1 and path=any($2::text[]) returning owner,path,sha256,size
    ) insert into cf_studio_r2_cleanup(owner,path,sha256,size)
       select owner,path,sha256,size from removed on conflict do nothing returning path,sha256,size`,values);
  return result.rows;
}
export async function deleteUnlinked(service,owner,rows){
  // Start only after commit. Bound concurrent binding calls on large threads.
  const remaining=rows.values(),completed=[];
  async function cleanup(){
    for(const row of remaining){
      try{
        const response=await request(service,owner,row,'DELETE');
        await response.body?.cancel();completed.push(row);
      }catch{console.warn('STUDIO_R2_CLEANUP_PENDING');}
    }
  }
  await Promise.all(Array.from({length:Math.min(3,rows.length)},cleanup));
  return completed;
}

// Run under the owner's media lock after the unlink transaction commits.
// If a path has been linked again, leave its bytes alone. The queue survives
// network errors, process shutdown and failed acknowledgement of a DELETE.
export async function drainR2Cleanup(client,service,owner){
  const {rows}=await client.query(`select c.path,c.sha256,c.size from cf_studio_r2_cleanup c
    where c.owner=$1 and not exists(select 1 from cf_studio_r2_files f where f.owner=c.owner and f.path=c.path and f.sha256=c.sha256)
    order by c.path limit 32`,[owner]);
  const completed=await deleteUnlinked(service,owner,rows);
  for(const row of completed)await client.query('delete from cf_studio_r2_cleanup where owner=$1 and path=$2 and sha256=$3',[owner,row.path,row.sha256]);
  // A relinked identical object is live and must not be deleted.
  await client.query(`delete from cf_studio_r2_cleanup c where c.owner=$1
    and exists(select 1 from cf_studio_r2_files f where f.owner=c.owner and f.path=c.path and f.sha256=c.sha256)`,[owner]);
}

// A bounded, owner-scoped backfill. Locking is provided by the caller. The old
// table is read-only here, including history JSON and all original media bytes.
export async function inspectStorage(client,service,owner,action,offset=0){
  const original=(await client.query(`select path,octet_length(data) as size from cf_original_media_files
    where owner=$1 and path not like '%.json' order by path`,[owner])).rows;
  const files=original.filter(r=>mediaPath.test(r.path));
  const remote=(await client.query('select path,size,sha256 from cf_studio_r2_files where owner=$1 order by path',[owner])).rows;
  const index=new Map(remote.map(r=>[r.path,r]));
  const pending=files.filter(r=>!index.has(r.path));
  let processed=0,bytes=0;
  const targets=action==='migrate'?pending:action==='verify'?remote.slice(offset):[];
  for(const file of targets){
    if(processed>=6 || (processed && bytes+file.size>6*1024*1024))break;
    if(action==='migrate'){
      const data=await readStoredMedia(client,service,owner,file.path);
      if(!data || data.length!==file.size)throw corrupt();
      const link=await saveR2(client,service,owner,file.path,data,{verify:true});
      index.set(file.path,link);
    }else{
      await remoteBytes(service,owner,file);
    }
    processed++;
    bytes+=file.size;
  }
  return {storage:'r2',originalFiles:files.length,unrecognizedFiles:original.length-files.length,
    originalBytes:files.reduce((sum,f)=>sum+f.size,0),r2Files:index.size,
    r2Bytes:[...index.values()].reduce((sum,f)=>sum+f.size,0),
    remaining:files.filter(r=>!index.has(r.path)).length,processed,bytes,
    next:action==='verify' && offset+processed<remote.length?offset+processed:null};
}
