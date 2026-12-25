// Store only requests that use a provider saved on the phone. Retry the same
// job UUID, including after a lost acknowledgement or a second tab opening.
function transaction(db, method, ...args) {
  return new Promise((resolve,reject) => {
    const tx = db.transaction('queue','readwrite');
    const request = tx.objectStore('queue')[method](...args);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}
async function send(path, body, headers = {}) {
  const response = await fetch('/api/' + path,{
    method:headers['x-job-snapshot'] ? 'PUT' : 'POST',
    headers:{'content-type':'application/json', ...headers},
    signal:AbortSignal.timeout(45000), body:JSON.stringify(body)
  });
  const data = await response.json().catch(()=>null);
  if (!response.ok || !data) throw Object.assign(Error(data?.error || 'รอเซิร์ฟเวอร์'),{status:response.status});
  return data;
}
export async function phoneQueue(owner, announce) {
  const db = await new Promise((resolve,reject) => {
    const req = indexedDB.open('aicc-' + owner,1);
    req.onupgradeneeded = () => req.result.createObjectStore('queue');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  let key = await transaction(db,'get','key');
  if (!key) {
    const fresh = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    await transaction(db,'add',fresh,'key').catch(()=>{});
    key = await transaction(db,'get','key');
  }
  const running = new Map();
  const ids = new Set();
  for(const id of (await transaction(db,'getAllKeys')).filter(id=>id!=='key')){const row=await transaction(db,'get',id);if(row&&!row.blocked)ids.add(id);}
  const remove = async id => { await transaction(db,'delete',id); ids.delete(id); };
  async function dispatch(id) {
    if (window.AdminLock.locked() || window.AdminLock.leaving) return;
    const row = await transaction(db,'get',id);
    if (!row || row.blocked) { ids.delete(id); return; }
    const decoded = await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv},key,row.data);
    const {snapshot,body} = JSON.parse(new TextDecoder().decode(decoded));
    const me = await fetch('/api/me',{cache:'no-store',signal:AbortSignal.timeout(10000)}).then(r=>r.json());
    if (me.selfHosted !== owner || window.AdminLock.locked()) return;
    const path = 'agent-jobs/'+encodeURIComponent(id)+'/';
    let job;
    try { job = await send(path+'status',{}); }
    catch (error) {
      if (error.status !== 404) throw error;
      await send('chats/'+encodeURIComponent(body.chatId),snapshot,{'x-job-snapshot':id});
      job = await send(path+'start',body);
    }
    if (job.id !== id) throw Error('ยังไม่ได้ยืนยันรหัสงาน');
    await remove(id);
    announce('เซิร์ฟเวอร์รับงานแล้ว');
    return job;
  }
  function attempt(id) {
    if (!running.has(id)) running.set(id,dispatch(id).catch(async error=>{
      if ([400,403,409,412,413,422].includes(error.status)) {
        // Permanent conflicts are not retried or discarded. Keep the encrypted original
        // for manual recovery, even if the server no longer has this chat.
        const row=await transaction(db,'get',id);
        if(row){await transaction(db,'put',{...row,blocked:true,reason:error.message},id);ids.delete(id);}
        announce('หยุดส่งงาน · '+error.message);
        throw error;
      }
      announce(navigator.onLine ? 'กำลังเชื่อมต่อใหม่ · คำสั่งเก็บในเครื่องนี้' : 'อินเทอร์เน็ตออฟไลน์ · คำสั่งเก็บในเครื่องนี้');
    }).finally(()=>running.delete(id)));
    return running.get(id);
  }
  async function retry() {
    for (const id of ids) await attempt(id).catch(()=>{});
  }
  window.addEventListener('online',retry);
  setInterval(retry,15000);
  retry();
  return {
    waiting:id=>ids.has(id),
    async drafts(){
      const result=[];
      for(const id of (await transaction(db,'getAllKeys')).filter(id=>id!=='key')){
        const row=await transaction(db,'get',id);if(!row?.blocked)continue;
        const decoded=await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv},key,row.data);
        const {snapshot}=JSON.parse(new TextDecoder().decode(decoded));
        result.push({draftId:'offline-'+id,reason:row.reason,snapshot});
      }
      return result;
    },
    async submit(id,snapshot,body) {
      if (body.provider.apiKey) throw Error('บันทึกคีย์ในเซิร์ฟเวอร์ก่อนเข้าคิว');
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = new TextEncoder().encode(JSON.stringify({snapshot,body}));
      const data = await crypto.subtle.encrypt({name:'AES-GCM',iv},key,bytes);
      await transaction(db,'add',{iv,data},id);
      ids.add(id);
      return attempt(id);
    }
  };
}
