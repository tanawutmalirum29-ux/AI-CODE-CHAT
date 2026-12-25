// Keep rejected snapshots separately, never replay them over a server chat.
// Encrypt with a non-exportable device key before writing to IndexedDB.
const KEY_ID = 'device-key';
function openDrafts() {
  return new Promise((resolve,reject)=>{
    const r=indexedDB.open('aicc-chat-conflicts',1);
    r.onupgradeneeded=()=>r.result.createObjectStore('drafts',{keyPath:'draftId'});
    r.onsuccess=()=>resolve(r.result);
    r.onerror=()=>reject(r.error);
  });
}
async function operation(method,...args) {
  const db=await openDrafts();
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('drafts',['put','add'].includes(method)?'readwrite':'readonly');
      const req=tx.objectStore('drafts')[method](...args);
      tx.oncomplete=()=>resolve(req.result);
      tx.onabort=()=>reject(tx.error);
      tx.onerror=()=>reject(tx.error);
    });
  } finally {db.close();}
}
async function keyOf(create=false) {
  let row=await operation('get',KEY_ID);
  if(!row&&create){
    const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    // Two tabs may initialize at the same time; only the winning key is used.
    await operation('add',{draftId:KEY_ID,key}).catch(()=>{});
    row=await operation('get',KEY_ID);
  }
  if(!row?.key&&create)throw Error('ไม่สามารถเก็บคีย์ฉบับร่างได้');
  return row?.key;
}
export async function saveConflictDraft(draft) {
  const key=await keyOf(true),iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(JSON.stringify(draft)));
  await operation('put',{draftId:draft.draftId,iv,data});
}
export async function loadConflictDrafts() {
  const rows=await operation('getAll'),key=await keyOf();
  if(!key)return [];
  const result=[];
  for(const row of rows)if(row.draftId!==KEY_ID){
    try{
      const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv},key,row.data);
      result.push(JSON.parse(new TextDecoder().decode(bytes)));
    }catch{/* preserve unreadable records without overwriting them */}
  }
  return result;
}
