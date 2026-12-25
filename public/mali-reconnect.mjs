// A reconnect only reads an accepted text job. Agent runs and other providers
// retain the normal interruption and explicit resume policy.
async function* lines(response) {
  if (!response?.body?.getReader) throw Error('เซิร์ฟเวอร์ไม่ส่ง Stream');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', {fatal:true});
  let buffer = '';
  try {
    for (;;) {
      const {done,value} = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, {stream:true});
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0,i).trim();
        buffer = buffer.slice(i + 1);
        if (line) {
          const event = JSON.parse(line);
          if (!event || typeof event !== 'object' || Array.isArray(event)) throw new SyntaxError('ข้อมูล Stream ไม่ถูกต้อง');
          yield event;
        }
      }
      if (done) {
        if (buffer.trim()) throw Object.assign(Error('Stream ถูกตัดกลางข้อมูล'), {code:'ERR_INCOMPLETE_STREAM',phase:'client_incomplete_stream'});
        return;
      }
    }
  } finally {
    try { await reader.cancel(); } catch {}
    reader.releaseLock();
  }
}

export async function* chatEvents(initial, providerId, runId, signal, request = fetch) {
  let job, cursor = 0, done = false, meter, response = initial;
  const path = () => '/api/chat/mali/' + [providerId,runId,job,cursor].map(encodeURIComponent).join('/');
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt) {
          response = await request(path(),{signal,cache:'no-store',redirect:'error'});
          if (!response.ok) throw Error('เชื่อมต่องานมะลิไม่ได้');
        }
        for await (const event of lines(response)) {
          if (event.maliJob && providerId && runId) {
            if (job && job !== event.maliJob) throw new SyntaxError('หมายเลขงาน Stream เปลี่ยนโดยไม่คาดคิด');
            if (!job) { job = event.maliJob; cursor = 0; }
          }
          if (event.meter) meter = event.meter;
          if (job && Number.isSafeInteger(event.maliCursor)) {
            if (event.maliCursor <= cursor) continue;
            cursor = event.maliCursor;
          }
          if (event.done || event.error) done = true;
          if (event.done && event.reconnected && meter && meter.completed < meter.attempted) {
            meter = {...meter,completed:meter.completed+1};
            yield {meter};
          }
          yield event;
          if (done) return;
        }
        if (!job || done) return;
      } catch (error) {
        if (done) return;
        if (!job || signal.aborted || error instanceof SyntaxError) throw error;
      }
      signal.throwIfAborted();
      if (attempt >= 8) throw Error('การเชื่อมต่อกับมะลิขาดนานเกินไป');
      yield {activity:'waiting_model',detail:'กำลังติดตามงานมะลิเดิม ไม่ส่งคำขอซ้ำ'};
      await new Promise(resolve=>{
        const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
        const timer=setTimeout(finish,Math.min(8000,500 * 2 ** attempt));
        signal.addEventListener('abort',finish,{once:true});
      });
      signal.throwIfAborted();
    }
  } finally {
    if (job && !done && signal.aborted) {
      // Explicit Stop reaches llama.cpp. If offline, the Pod also expires the lease.
      try { await request(path(),{method:'DELETE',keepalive:true,redirect:'error',signal:AbortSignal.timeout(9000)}); }
      catch {}
    }
  }
}
