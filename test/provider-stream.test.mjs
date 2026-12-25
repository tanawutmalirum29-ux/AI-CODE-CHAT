import test from 'node:test';
import assert from 'node:assert/strict';
import { sseData } from '../src/providers/provider-stream.mjs';

const bytes = value => new TextEncoder().encode(value);

function responseFrom(chunks, delays = []) {
  return new Response(new ReadableStream({
    start(controller) {
      chunks.forEach((chunk, index) => {
        const push = () => { try { controller.enqueue(bytes(chunk)); } catch {} };
        const wait = delays[index] || 0;
        if (wait) setTimeout(push, wait); else push();
      });
      const closeAt = Math.max(0, ...delays) + 5;
      setTimeout(() => { try { controller.close(); } catch {} }, closeAt);
    }
  }));
}

test('SSE parser assembles frames split across network chunks', async () => {
  const response = responseFrom(['da', 'ta: {"ok":', 'true}\n\n', 'data: [DONE]\n\n'], [0, 4, 8, 12]);
  const received = [];
  for await (const value of sseData(response, { warningAfterMs: 100, idleTimeoutMs: 500 })) received.push(value);
  assert.deepEqual(received, ['{"ok":true}', '[DONE]']);
});

test('SSE comments do not reset model-payload idle time and warning is emitted before timeout', async () => {
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes(': keep-alive\n\n'));
      const timer = setInterval(() => {
        try { controller.enqueue(bytes(': heartbeat\n\n')); } catch { clearInterval(timer); }
      }, 8);
    },
    cancel() {}
  }));
  const signals = [];
  await assert.rejects(async () => {
    for await (const _ of sseData(response, {
      warningAfterMs: 25, idleTimeoutMs: 70,
      onSilence: signal => signals.push(signal)
    })) {}
  }, error => error.code === 'ERR_PROVIDER_STREAM_STALLED' && error.phase === 'stream_idle_timeout');
  assert.ok(signals.some(signal => signal.state === 'warning'));
});


test('SSE comment and metadata fields split across chunks do not count as model payload', async () => {
  const response = new Response(new ReadableStream({
    start(controller) {
      const timer = setInterval(() => {
        try {
          controller.enqueue(bytes(':'));
          setTimeout(() => { try { controller.enqueue(bytes(' heartbeat\n')); } catch {} }, 2);
          setTimeout(() => { try { controller.enqueue(bytes('event:')) ; } catch {} }, 3);
          setTimeout(() => { try { controller.enqueue(bytes(' ping\n\n')); } catch {} }, 4);
        } catch { clearInterval(timer); }
      }, 9);
    },
    cancel() {}
  }));
  const signals = [];
  await assert.rejects(async () => {
    for await (const _ of sseData(response, {
      warningAfterMs: 25, idleTimeoutMs: 75,
      onSilence: signal => signals.push(signal)
    })) {}
  }, error => error.code === 'ERR_PROVIDER_STREAM_STALLED');
  assert.ok(signals.some(signal => signal.state === 'warning'));
});

test('SSE parser reports recovery when partial payload arrives after warning', async () => {
  const response = responseFrom([': keep-alive\n\n', 'data: ok\n\n'], [0, 45]);
  const signals = [];
  const received = [];
  for await (const value of sseData(response, {
    warningAfterMs: 20, idleTimeoutMs: 100,
    onSilence: signal => signals.push(signal)
  })) received.push(value);
  assert.deepEqual(received, ['ok']);
  assert.ok(signals.some(signal => signal.state === 'warning'));
  assert.ok(signals.some(signal => signal.state === 'resumed'));
});

function byteStream(text, size=1) {
  const raw = bytes(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i=0;i<raw.length;i+=size) controller.enqueue(raw.slice(i,i+size));
      controller.close();
    }
  }));
}
const collect = async iterable => { const frames=[]; for await(const frame of iterable) frames.push(frame); return frames; };

test('SSE assembles byte-split Thai UTF-8, split CRLF and multiline data',async()=>{
  const response = byteStream('event: message\r\ndata: {"text":\r\ndata: "สวัสดี"}\r\n\r\ndata: {"text":"ครับ"}\r\rdata: [DONE]\n\n');
  assert.deepEqual(await collect(sseData(response)),['{"text":\n"สวัสดี"}','{"text":"ครับ"}','[DONE]']);
});
test('SSE skips replayed explicit IDs but preserves identical anonymous tokens',async()=>{
  const frame = 'data: {"t":"ไทย"}\n\n';
  const response = byteStream('id: 1\n'+frame+'id: 1\n'+frame+'id: 2\n'+frame+frame+frame);
  assert.deepEqual(await collect(sseData(response)),Array(4).fill('{"t":"ไทย"}'));
});
test('SSE never dispatches an unterminated frame or unterminated terminal marker',async()=>{
  for(const tail of ['data: {"t":"ยัง', 'data: {"t":"ครบ"}\n', 'data: [DONE]', 'data: [DONE]\r\n']){
    const received=[];
    await assert.rejects(async()=>{for await(const frame of sseData(byteStream('data: {"ok":true}\n\n'+tail)))received.push(frame);},e=>e.code==='ERR_INCOMPLETE_STREAM');
    assert.deepEqual(received,['{"ok":true}']);
  }
});
test('SSE refuses invalid UTF-8 instead of replacing invalid bytes',async()=>{
  const raw=Uint8Array.from([...bytes('data: {"text":"'),0xe0,0xb8,...bytes('"}\n\n')]);
  const response=new Response(new ReadableStream({start(c){c.enqueue(raw);c.close();}}));
  await assert.rejects(collect(sseData(response)));
});
test('complete malformed JSON payload fails rather than being skipped',async()=>{
  const {parseProviderFrame}=await import('../src/providers/provider-stream.mjs');
  for(const frame of ['{"text":','null','[]','"done"']) assert.throws(()=>parseProviderFrame(frame),e=>e.code==='ERR_INCOMPLETE_STREAM');
  assert.deepEqual(parseProviderFrame('{"text":"สวัสดี"}'),{text:'สวัสดี'});
});
