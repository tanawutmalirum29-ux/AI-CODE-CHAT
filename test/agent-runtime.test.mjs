import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequestMeter, withMeteredRetry, safeRequestError } from '../agent-runtime.js';

const transient = message => /429|500|502|503|504|overload|tempor/i.test(String(message));
const httpFailure = (status, message = `HTTP ${status} temporary provider failure`) => Object.assign(new Error(message), { status, phase: 'http_response', code: `HTTP_${status}` });

test('meter: นับ API attempts, completed, failures และ retry ตรงจำนวนจริง', async () => {
  const meter = createRequestMeter();
  const events = [];
  let count = 0;
  const result = await withMeteredRetry(async () => {
    count++;
    if (count < 3) throw httpFailure(503, 'HTTP 503 unavailable');
    return { ok: true };
  }, { meter, maxRequests: 5, retryDelaysMs: [0, 0], shouldRetry: transient, send: event => events.push(event) });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(meter, { attempted: 3, completed: 1, failed: 2, cancelled: 0, unknown: 0, retries: 2 });
  assert.equal(events.filter(e => e.meter?.attempted).length, 6, 'ส่งสถานะก่อนและหลังแต่ละความพยายาม/ผลลัพธ์');
});

test('meter: ไม่ retry หลังส่งเนื้อหาบางส่วน ป้องกันข้อความซ้ำ', async () => {
  const meter = createRequestMeter();
  let count = 0;
  let failure;
  try {
    await withMeteredRetry(async send => {
      count++;
      send({ t: 'ข้อความบางส่วน' });
      throw Object.assign(new Error('HTTP 503 after partial output'), { phase: 'stream_event', status: 503 });
    }, { meter, maxRequests: 5, retryDelaysMs: [0, 0], shouldRetry: transient });
  } catch (error) { failure = error; }
  assert.match(failure.message, /HTTP 503/);
  assert.equal(failure.partialText, 'ข้อความบางส่วน');
  assert.equal(failure.partialToolCall, false);
  assert.equal(count, 1);
  assert.deepEqual(meter, { attempted: 1, completed: 0, failed: 1, cancelled: 0, unknown: 0, retries: 0 });
});

test('meter: ไม่ retry เมื่อเครดิตหมดหรือสิทธิ์ไม่พอ', async () => {
  for (const message of ['insufficient_quota', 'HTTP 401 Unauthorized', 'credit balance too low']) {
    const meter = createRequestMeter();
    let count = 0;
    await assert.rejects(() => withMeteredRetry(async () => { count++; throw new Error(message); }, {
      meter, maxRequests: 5, retryDelaysMs: [0, 0], shouldRetry: transient
    }), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(count, 1, message);
    assert.equal(meter.attempted, 1);
    assert.equal(meter.retries, 0);
  }
});

test('meter: ไม่หยุดที่เพดาน Request/Retry แบบเดิม และ retry ต่อจน Provider กลับมาทำงาน', async () => {
  const meter = createRequestMeter();
  let count = 0;
  const result = await withMeteredRetry(async () => {
    count++;
    if (count <= 9) throw httpFailure(429, 'HTTP 429 rate limit');
    return { ok: true };
  }, { meter, maxRequests: 2, maxRetries: 1, retryDelaysMs: [0], shouldRetry: transient });
  assert.deepEqual(result, { ok: true });
  assert.equal(count, 10, 'ไม่มีเพดาน request/retry ภายใน Agent');
  assert.deepEqual(meter, { attempted: 10, completed: 1, failed: 9, cancelled: 0, unknown: 0, retries: 9 });
});

test('meter: Tool-call stream ที่เริ่มแล้วจะไม่ retry แม้ยังไม่มีข้อความ', async () => {
  const meter = createRequestMeter();
  let count = 0;
  await assert.rejects(() => withMeteredRetry(async send => {
    count++;
    send({ streamed: true }); // สัญญาณภายในจาก partial tool-call ของ provider
    throw new Error('HTTP 503 after partial tool call');
  }, { meter, maxRequests: 4, retryDelaysMs: [0, 0], shouldRetry: transient }), /HTTP 503/);
  assert.equal(count, 1);
  assert.deepEqual(meter, { attempted: 1, completed: 0, failed: 0, cancelled: 0, unknown: 1, retries: 0 });
});

// ---------- Agent tools: model-controlled capability selection ----------
import { lastUserText, selectTools, describeToolCall, summarizeManifestChanges, canAutoFinish, MODEL_AUTONOMY_NOTE } from '../agent-runtime.js';

test('Agent tools: โมเดลได้รับเครื่องมือทั้งหมด ไม่ซ่อนตามการเดาเจตนาหรือ preload', () => {
  const names = ['local_tree', 'local_read', 'local_read_many', 'local_search', 'local_write_files', 'project_versions', 'project_file', 'project_diff', 'project_memory_read', 'project_memory_append', 'project_chat_history', 'project_restore_version'];
  const tools = names.map(name => ({ name }));
  assert.equal(selectTools(tools, { userText: 'เพิ่มระบบคูปอง', preloadComplete: true }), tools);
  assert.equal(selectTools(tools, { userText: 'อ่านไฟล์', preloadComplete: false }), tools);
  assert.equal(selectTools(tools, { userText: 'แก้บั๊ก', preloadComplete: true, hasMemory: true }), tools);
  assert.deepEqual(tools.map(tool => tool.name), names);
});

test('Agent autonomy note: ไม่มีคำสั่งบังคับ batch, จำนวน tool หรือ workflow ตายตัว', () => {
  assert.match(MODEL_AUTONOMY_NOTE, /You decide which tools to call/);
  assert.match(MODEL_AUTONOMY_NOTE, /no required one-call batch/);
  assert.match(MODEL_AUTONOMY_NOTE, /no required one-call batch, fixed phase sequence/);
  assert.match(MODEL_AUTONOMY_NOTE, /how many calls are appropriate/i);
});

test('Tool summary: รับมือ nested files ที่ไม่ใช่ array โดยไม่ทำให้ Agent ล้ม', () => {
  assert.equal(describeToolCall({ name: 'local_write_files', input: { files: { path: 'bad.js' } } }), '');
  assert.equal(describeToolCall({ name: 'local_read_many', input: { files: { path: 'bad.js' } } }), '');
  assert.equal(describeToolCall({ name: 'local_write_files', input: { files: [{ path: 'src/a.js' }, null, { delete: true }] } }), '+src/a.js, +(ไม่มี path), −(ไม่มี path)');
  assert.equal(describeToolCall({ name: 'local_read_many', input: { files: [{ path: 'src/a.js' }, {}] } }), 'src/a.js, (ไม่มี path)');
});

test('Agent change report: คำนวณไฟล์เพิ่ม แก้ ลบ และ test/spec จาก manifest โดยไม่เรียก Model API', () => {
  const before = [
    { path: 'src/a.js', sha256: 'a' },
    { path: 'test/a.test.js', sha256: 'old-test' },
    { path: 'docs/old.md', sha256: 'old' }
  ];
  const after = [
    { path: 'src/a.js', sha256: 'b' },
    { path: 'test/a.test.js', sha256: 'old-test' },
    { path: 'docs/new.md', sha256: 'new' }
  ];
  assert.deepEqual(summarizeManifestChanges(before, after), {
    added: ['docs/new.md'], modified: ['src/a.js'], deleted: ['docs/old.md'],
    testChanges: [], total: 3
  });
});

test('v1.27: lastUserText ข้ามข้อความ internal และ tool', () => {
  const ms = [{ role: 'user', text: 'งานแรก' }, { role: 'assistant', text: 'ok' }, { role: 'user', text: 'nudge', internal: true }, { role: 'tool', results: [] }];
  assert.equal(lastUserText(ms), 'งานแรก');
  assert.equal(lastUserText([]), '');
});

test('v1.27: canAutoFinish ต้อง done=true, เขียนอย่างเดียว, ไม่มี then_run, ไม่มี error/✗', () => {
  const call = (input, extra = {}) => ({ id: 'a', name: 'local_write_files', input, ...extra });
  const ok = [{ id: 'a', content: 'เขียน a.js\n✓ a.js', isError: false }];
  assert.equal(canAutoFinish([call({ files: [], done: true })], ok), true);
  assert.equal(canAutoFinish([call({ files: [] })], ok), false);
  assert.equal(canAutoFinish([call({ files: [], done: true, then_run: 'npm test' })], ok), false);
  assert.equal(canAutoFinish([call({ files: [], done: true })], [{ id: 'a', content: '✗ a.js: syntax', isError: false }]), false);
  assert.equal(canAutoFinish([call({ files: [], done: true })], [{ id: 'a', content: 'ERROR: x', isError: true }]), false);
  assert.equal(canAutoFinish([{ id: 'b', name: 'local_read', input: { done: true } }], ok), false);
  assert.equal(canAutoFinish([call({ files: [], done: true }, { bad: true })], ok), false);
  assert.equal(canAutoFinish([], []), false);
});

import { stripRunOptions, RUN_DISABLED_NOTE } from '../agent-runtime.js';

test('stripRunOptions: ซ่อน then_run/timeout_sec เมื่อ local_run ปิด', () => {
  const tools = [{ name: 'local_write_files', schema: { properties: { files: {}, then_run: {}, timeout_sec: {}, done: {} } } }, { name: 'local_read', schema: { properties: { path: {} } } }];
  const off = stripRunOptions(tools, false);
  assert.deepEqual(Object.keys(off[0].schema.properties), ['files', 'done']);
  assert.equal(off[1], tools[1]);
  assert.equal(stripRunOptions(tools, true), tools);
  assert.ok(tools[0].schema.properties.then_run, 'ไม่แก้ object เดิม');
  assert.match(RUN_DISABLED_NOTE, /ปิด local_run/);
  assert.match(RUN_DISABLED_NOTE, /กี่ครั้ง/);
});


test('meter: เมื่อ Provider รับคำขอ HTTP 200 แล้วแต่ stream ล้ม ไม่ส่ง Request ซ้ำอัตโนมัติ', async () => {
  const meter = createRequestMeter();
  const events = [];
  let count = 0;
  await assert.rejects(() => withMeteredRetry(async send => {
    count++;
    send({ accepted: true });
    throw Object.assign(new Error('ERR_INCOMPLETE_STREAM'), { code: 'ERR_INCOMPLETE_STREAM', phase: 'stream_eof' });
  }, { meter, retryDelaysMs: [0], shouldRetry: () => true, send: event => events.push(event) }), /ERR_INCOMPLETE_STREAM/);
  assert.equal(count, 1, 'ต้องไม่ยิง Request ซ้ำหลัง Provider ตอบรับคำขอแล้ว');
  assert.deepEqual(meter, { attempted: 1, completed: 0, failed: 0, cancelled: 0, unknown: 1, retries: 0 });
  const failure = events.find(event => event.requestFailure)?.requestFailure;
  assert.equal(failure.outcome, 'unknown');
  assert.equal(failure.providerAccepted, true);
  assert.equal(failure.partialOutputReceived, false);
  assert.equal(failure.retryable, false);
});

test('meter: การยกเลิกระหว่าง Request แสดงผลลัพธ์ API เป็น unknown ไม่เดาว่า Provider ยกเลิกทัน', async () => {
  const meter = createRequestMeter();
  const controller = new AbortController();
  const events = [];
  await assert.rejects(() => withMeteredRetry(async send => {
    send({ accepted: true });
    controller.abort();
    const error = new Error('aborted'); error.name = 'AbortError'; throw error;
  }, { meter, signal: controller.signal, send: event => events.push(event) }), /aborted/);
  assert.deepEqual(meter, { attempted: 1, completed: 0, failed: 0, cancelled: 0, unknown: 1, retries: 0 });
  assert.equal(events.find(event => event.requestFailure)?.requestFailure.cancelled, true);
});

test('safeRequestError: เก็บรหัส/ระยะข้อผิดพลาดและปกปิดคีย์', () => {
  const detail = safeRequestError(Object.assign(new Error('HTTP 502 upstream token=secret-value-123'), {
    status: 502, code: 'HTTP_502', providerCode: 'overloaded_error', requestId: 'req_123-abc', phase: 'http_response'
  }));
  assert.equal(detail.status, 502);
  assert.equal(detail.code, 'HTTP_502');
  assert.equal(detail.phase, 'http_response');
  assert.equal(detail.providerCode, 'overloaded_error');
  assert.equal(detail.requestId, 'req_123-abc');
  assert.match(detail.message, /token=\[REDACTED\]/);
  assert.ok(!detail.message.includes('secret-value-123'));
});


test('server injects autonomous agent policy and exposes the complete tool catalog', () => {
  const source = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(source, /MODEL_AUTONOMY_NOTE/);
  assert.match(source, /const allTools = mode === 'off' \? null : \[\.\.\.localTools, \.\.\.\(ctx\.github \? GITHUB_TOOLS : \[\]\)\]/);
  assert.match(source, /LOCAL_TOOLS\.filter\(t => t\.name !== 'local_run' \|\| localRunEnabled\)/);
  assert.doesNotMatch(source, /BATCH_EXECUTION_NOTE|ONE local_write_files call|MAX_BLOCK_REPAIRS|chooseAgentStyle/);
  assert.match(source, /const describe = describeToolCall/);
});


test('canAutoFinish: successful combined test/build then_run avoids a summary-only Model API Request', () => {
  const call = { id: 'write-1', name: 'local_write_files', input: { files: [{ path: 'src/a.js' }], then_run: 'npm test && npm run build', done: true } };
  const result = [{ id: 'write-1', content: 'บันทึกการเปลี่ยนแปลง 1 รายการแล้ว\n[exit code 0 · 12.4s · cwd=workspace]\nTests: 34 passed', isError: false }];
  assert.equal(canAutoFinish([call], result), true);
});

test('canAutoFinish: failed tests/build must return to the model for correction', () => {
  const call = { id: 'write-1', name: 'local_write_files', input: { files: [{ path: 'src/a.js' }], then_run: 'npm test', done: true } };
  assert.equal(canAutoFinish([call], [{ id: 'write-1', content: '[exit code 1 · 3s · cwd=workspace]\nnot ok 1 - regression', isError: false }]), false);
});

test('canAutoFinish: then_run without explicit exit code cannot be auto-finished', () => {
  const call = { id: 'write-1', name: 'local_write_files', input: { files: [{ path: 'src/a.js' }], then_run: 'npm test', done: true } };
  assert.equal(canAutoFinish([call], [{ id: 'write-1', content: '[then_run ไม่ทำงาน: ระบบนี้ปิด local_run]', isError: false }]), false);
});



test('meter: ambiguous fetch/network errors become unknown and are never retried', async () => {
  for (const error of [new TypeError('fetch failed'), Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), new Error('Load failed')]) {
    const meter = createRequestMeter();
    let attempts = 0;
    const events = [];
    await assert.rejects(() => withMeteredRetry(async () => { attempts++; throw error; }, {
      meter, retryDelaysMs: [0], shouldRetry: () => true, send: event => events.push(event)
    }));
    assert.equal(attempts, 1, 'ไม่ส่งซ้ำเมื่อผลการรับคำขอไม่แน่ชัด');
    assert.equal(meter.unknown, 1);
    assert.equal(meter.failed, 0);
    assert.equal(events.find(event => event.requestFailure)?.requestFailure?.outcome, 'unknown');
  }
});

test('meter: explicit Provider HTTP 503 before stream remains retryable', async () => {
  const meter = createRequestMeter();
  let attempts = 0;
  const result = await withMeteredRetry(async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('HTTP 503 unavailable'), { phase: 'http_response', status: 503 });
    return { ok: true };
  }, { meter, retryDelaysMs: [0], shouldRetry: transient });
  assert.deepEqual(result, { ok: true });
  assert.equal(attempts, 2);
  assert.equal(meter.failed, 1);
  assert.equal(meter.unknown, 0);
  assert.equal(meter.completed, 1);
});


test('beforeAttempt hook is awaited before Provider call and runs before every retry attempt', async () => {
  const order=[]; let calls=0;
  await withMeteredRetry(async()=>{order.push('provider');calls++;if(calls===1)throw Object.assign(new Error('HTTP 503'),{phase:'http_response',status:503,code:'HTTP_503'});return 'ok';},{
    retryDelaysMs:[0],shouldRetry:transient,beforeAttempt:async({nextAttempt})=>{await Promise.resolve();order.push(`claim-${nextAttempt}`);}
  });
  assert.deepEqual(order,['claim-1','provider','claim-2','provider']);
});

test('beforeAttempt failure prevents Model API attempt entirely', async () => {
  const meter=createRequestMeter(); let calls=0;
  await assert.rejects(()=>withMeteredRetry(async()=>{calls++;return 'unexpected';},{meter,beforeAttempt:async()=>{throw new Error('Resume claim unavailable');}}),/Resume claim unavailable/);
  assert.equal(calls,0);
  assert.equal(meter.attempted,0);
});


test('meter: ambiguous connection/stream failures are unknown and never retried from message text', async () => {
  for (const error of [
    Object.assign(new Error('Service temporarily unavailable'), { phase: 'connection' }),
    Object.assign(new Error('socket closed'), { phase: 'stream_body' }),
    Object.assign(new Error('Provider stream stalled'), { phase: 'stream_idle_timeout', code: 'ERR_PROVIDER_STREAM_STALLED' })
  ]) {
    const meter = createRequestMeter();
    let attempts = 0;
    await assert.rejects(() => withMeteredRetry(async () => { attempts++; throw error; }, {
      meter, retryDelaysMs: [0], shouldRetry: transient
    }));
    assert.equal(attempts, 1);
    assert.equal(meter.unknown, 1);
    assert.equal(meter.retries, 0);
  }
});

test('meter: automatic retry requires an explicit retryable HTTP response status', async () => {
  const meter = createRequestMeter();
  let attempts = 0;
  await assert.rejects(() => withMeteredRetry(async () => {
    attempts++;
    throw new Error('Service temporarily unavailable');
  }, { meter, retryDelaysMs: [0], shouldRetry: transient }));
  assert.equal(attempts, 1);
  assert.equal(meter.retries, 0);
  assert.equal(meter.unknown, 0, 'non-transport application errors without acknowledgement stay failed, not guessed billable');
  assert.equal(meter.failed, 1);
});


test('meter: retries explicit transient Provider 5xx errors reported inside an accepted stream', async () => {
  const meter = createRequestMeter();
  let attempts = 0;
  const result = await withMeteredRetry(async send => {
    attempts++;
    send({ accepted: true });
    send({ streamed: true, activity: 'reasoning' });
    if (attempts === 1) throw Object.assign(new Error('Service temporarily unavailable'), { phase: 'stream_event', status: 502, code: 'server_error' });
    return { ok: true };
  }, { meter, retryDelaysMs: [0], shouldRetry: transient });
  assert.deepEqual(result, { ok: true });
  assert.equal(attempts, 2);
  assert.deepEqual(meter, { attempted: 2, completed: 1, failed: 1, cancelled: 0, unknown: 0, retries: 1 });
});
