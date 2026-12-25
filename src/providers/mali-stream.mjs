// Private, authenticated RunPod chat only. A lost response is replayed from
// the next complete SSE frame, never by re-running the user's prompt.
const stages = new Map(Object.entries({
  queued:'มะลิรอคิว GPU', releasing:'กำลังคืนหน่วยความจำ', loading:'กำลังโหลดมะลิ',
  loaded:'โหลดมะลิเสร็จแล้ว', processing:'กำลังประมวลผลข้อความ', waiting_first:'กำลังรอคำตอบแรก',
  generating:'กำลังสร้างคำตอบ', stalled:'ตรวจพบงานค้าง', recovering:'กำลังกู้คืนโมเดล', ready:'มะลิพร้อมใช้งาน'
}));

export async function startMaliJob(provider, body, signal, send, readEvents, fetchPod = fetch) {
  const base = provider.base + '/chat/jobs';
  const headers = {Authorization: 'Bearer ' + provider.key, ...provider.jobHeaders};
  if (provider.maliOwner) headers['X-Bridge-Owner'] = provider.maliOwner;
  const key = provider.maliKey || crypto.randomUUID();
  const post = {method:'POST', headers:{...headers, 'Content-Type':'application/json', 'Idempotency-Key':key},
    body:JSON.stringify(body), redirect:'error'};
  let id = provider.resumeJob;
  for (let attempt = 0; !id; attempt++) {
    signal.throwIfAborted();
    try {
      const response = await fetchPod(base, {...post, signal:AbortSignal.any([signal, AbortSignal.timeout(20000)])});
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(Error('Pod ไม่รับงานมะลิ (HTTP ' + response.status + ')'), {status:response.status});
      }
      const row = await response.json();
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.id)) throw Error('หมายเลขงานไม่ถูกต้อง');
      id = row.id;
    } catch (error) {
      if (signal.aborted || attempt || error.status && error.status < 500) throw error;
    }
  }
  if (!provider.resumeJob) send({accepted:true, ...(provider.maliOwner && {maliJob:id})});
  const url = base + '/' + id;
  async function* events() {
    let cursor = provider.resumeCursor || 0, complete = false;
    try {
      for (let retries = 0; ; retries++) {
        signal.throwIfAborted();
        try {
          const response = await fetchPod(url + '/events/' + cursor, {headers, signal, redirect:'error', cache:'no-store'});
          if (!response.ok) {
            await response.body?.cancel();
            throw Object.assign(Error('อ่านงานมะลิไม่ได้ (HTTP ' + response.status + ')'), {status:response.status});
          }
          for await (const frame of readEvents(response, send)) {
            if (frame === '[DONE]') {
              complete = true;
              yield frame;
              return;
            }
            const payload = JSON.parse(frame); // Replay a truncated frame at the same cursor.
            if (['context','resizing'].includes(payload.aicc_stage)) {
              const n=payload.tokens;
              if (Number.isSafeInteger(n) && n>=4096 && n<=1048576) {
                if (payload.aicc_stage==='context') send({maliContext:n});
                else send({activity:'waiting_model',maliStage:'resizing',detail:'กำลังโหลดมะลิใหม่เพื่อใช้ Context '+n.toLocaleString('th-TH')+' โทเคน'});
              }
              continue;
            }
            if (payload.aicc_stage) {
              const detail = stages.get(payload.aicc_stage);
              if (detail) send({activity:'waiting_model', maliStage:payload.aicc_stage, detail});
              continue; // Control frames never advance a model cursor.
            }
            cursor++;
            yield provider.maliOwner ? JSON.stringify({...payload,aiccCursor:cursor}) : frame;
          }
          throw Error('การเชื่อมต่อกับมะลิสิ้นสุดก่อนรับผลครบ');
        } catch (error) {
          if (signal.aborted || retries >= 3 || error.status === 404 || error.code === 'ERR_PROVIDER_STREAM_STALLED') throw error;
          send({activity:'waiting_model', detail:'กำลังเชื่อมต่อกับงานมะลิเดิม…'});
          await new Promise(resolve => setTimeout(resolve, 350 * 2 ** retries));
        }
      }
    } finally {
      if (!complete && !(provider.maliOwner && signal.aborted)) {
        try {
          const reply = await fetchPod(url, {method:'DELETE', headers, signal:AbortSignal.timeout(6000), redirect:'error'});
          await reply.body?.cancel();
        } catch { /* The Pod's lease also cancels an abandoned job. */ }
      }
    }
  }
  return events();
}
