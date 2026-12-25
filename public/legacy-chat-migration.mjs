// Never remove or overwrite the old IndexedDB. Verify each individual
// server receipt before writing its local migration marker.
const receiptId=id=>'legacy-import-v2:'+id;
export function openLegacyDatabase(idb=globalThis.indexedDB) {
  return new Promise((resolve,reject)=>{
    const req=idb.open('aicc');
    req.onupgradeneeded=()=>{
      const db=req.result;
      if(!db.objectStoreNames.contains('chats'))db.createObjectStore('chats',{keyPath:'id'});
      if(!db.objectStoreNames.contains('meta'))db.createObjectStore('meta',{keyPath:'id'});
    };
    let blocked=false;
    req.onblocked=()=>{blocked=true;reject(Error('ฐานข้อมูลแชทเก่าถูกเปิดค้างในแท็บอื่น'));};
    req.onerror=()=>reject(req.error||Error('เปิดฐานข้อมูลแชทเก่าไม่ได้'));
    req.onsuccess=()=>{if(blocked)req.result.close();else resolve(req.result);};
  });
}
function transact(db,store,method,...args){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(store,method==='put'?'readwrite':'readonly');
    const req=tx.objectStore(store)[method](...args);
    tx.oncomplete=()=>resolve(req.result);
    tx.onabort=()=>reject(tx.error||Error('อ่าน/เขียนฐานข้อมูลแชทเก่าไม่สำเร็จ'));
    tx.onerror=()=>reject(tx.error||Error('อ่าน/เขียนฐานข้อมูลแชทเก่าไม่สำเร็จ'));
  });
}
export function legacySnapshot(row){
  if(!row || typeof row.id!=='string'||!/^[\w-]{1,64}$/.test(row.id)||
      !Array.isArray(row.history)||!Array.isArray(row.view)||
      (row.runs!=null&&!Array.isArray(row.runs)))throw Error('ข้อมูลแชทเก่าไม่ครบ');
  return {id:row.id,title:row.title,updated:Number(row.updated)||1,history:row.history,view:row.view,runs:row.runs||[],expectedRevision:0};
}
async function fingerprint(snapshot){
  if(!globalThis.crypto?.subtle)return null;
  const hash=await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(snapshot)));
  return Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
}
export async function migrateLegacyChats({api,verifyOnly=false,onFailure=()=>{},idb=globalThis.indexedDB}){
  const db=await openLegacyDatabase(idb);
  let total=0,verified=0,failed=0;const fingerprints=new Map();
  try{
    const keys=await transact(db,'chats','getAllKeys');total=keys.length;
    for(const key of keys){
      let row,snapshot;
      try{
        row=await transact(db,'chats','get',key);
        snapshot=legacySnapshot(row);
        const sourceFingerprint=await fingerprint(snapshot),id=receiptId(snapshot.id);fingerprints.set(key,sourceFingerprint);
        const existing=await transact(db,'meta','get',id);
        if(sourceFingerprint&&existing?.sourceFingerprint===sourceFingerprint&&/^[a-f0-9]{64}$/.test(existing.digest)){verified++;continue;}
        const path='chats/'+encodeURIComponent(snapshot.id);
        const sent=await api(path,{method:'PUT',body:JSON.stringify({...snapshot,legacyMigration:true,legacyVerifyOnly:verifyOnly})});
        if(!sent.ok||!Number.isSafeInteger(sent.revision)||!/^[a-f0-9]{64}$/.test(sent.legacyImportDigest||''))throw Error('เซิร์ฟเวอร์ยังไม่ยืนยันการนำเข้า');
        const stored=await api(path,{cache:'no-store'});
        if(stored.id!==snapshot.id||stored.legacyImportDigest!==sent.legacyImportDigest||stored.revision<sent.revision)throw Error('อ่านข้อมูลกลับมายืนยันการนำเข้าไม่ได้');
        await transact(db,'meta','put',{id,sourceFingerprint,digest:sent.legacyImportDigest,verifiedAt:Date.now()});
        verified++;
      }catch(error){
        failed++;
        // Source still exists; failure to save a separate draft must not
        // prevent checking the remaining records.
        try{await onFailure(snapshot||row,error);}catch{}
      }
    }
    // Detect inserts/updates by another old tab during the migration. Never
    // declare complete based on a stale key listing.
    const latestKeys=await transact(db,'chats','getAllKeys');
    let stable=JSON.stringify(latestKeys)===JSON.stringify(keys);
    if(stable&&failed===0)for(const key of latestKeys){
      const before=fingerprints.get(key);
      if(before && await fingerprint(legacySnapshot(await transact(db,'chats','get',key)))!==before){stable=false;break;}
    }
    return {total,verified,failed,complete:stable&&total===verified&&failed===0};
  }finally{db.close();}
}
