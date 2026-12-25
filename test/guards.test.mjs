import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp, isPrivateHost, assertPublic, shouldRetry, prepHistory, compactAgentHistory, messageChars, looksUnfinished, claimsWorkWithoutTools, dropKey, dropAllKeys, dropProvider, normalizeModelRates, normalizeCreditBudget, normalizeProviderCreditSettings } from '../src/runtime/guards.js';

test('private IP / host detection', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '172.20.0.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1'])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1']) assert.equal(isPrivateIp(ip), false, ip);
  for (const h of ['localhost', 'db.internal', 'x.local', '127.0.0.1', '[::1]']) assert.equal(isPrivateHost(h), true, h);
  assert.equal(isPrivateHost('api.openai.com'), false);
});
test('DNS ชี้เข้า IP ภายในถูกบล็อก', async () => {
  const lookup = async h => (h === 'evil.example' ? [{ address: '127.0.0.1' }] : [{ address: '8.8.8.8' }]);
  await assert.rejects(() => assertPublic('https://evil.example/v1', false, lookup));
  await assertPublic('https://good.example/v1', false, lookup);
  await assertPublic('https://evil.example/v1', true, lookup); // ALLOW_PRIVATE
});
test('retry: quota/billing ไม่ retry แต่ 429/503 retry', () => {
  for (const m of ['You exceeded your current quota, please check your plan and billing', 'Your credit balance is too low', 'insufficient_quota', 'insufficient credits', 'no credits left', 'HTTP 401', 'API key not valid'])
    assert.equal(shouldRetry(m), false, m);
  for (const m of ['HTTP 429', 'model is overloaded', 'HTTP 503', 'fetch failed', 'high demand'])
    assert.equal(shouldRetry(m), true, m);
  assert.equal(shouldRetry('max_tokens: 500 is invalid'), false);
});
test('do not replay a definitive model input rejection even with an upstream 500',()=>{
  for (const message of ['image input is not supported - hint: provide the mmproj HTTP 500',
    'unsupported type video_url HTTP 500','model does not support multimodal content HTTP 503',
    'request exceeds the available context size HTTP 500']) {
    assert.equal(shouldRetry(message),false,message);
  }
  assert.equal(shouldRetry('image generation temporarily overloaded HTTP 503'),true);
});

test('prepHistory: เก็บประวัติและรูปทั้งหมดตามเดิม; trim เฉพาะเมื่อมี Provider context error แล้วส่งเพดานเข้ามา', () => {
  const img = [{ mime: 'image/png', data: 'AAAA' }];
  const ms = [{ role: 'user', text: 'a', images: img }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c', images: img }];
  const r = prepHistory(ms);
  assert.equal(r.messages[0].images.length, 1); assert.equal(r.messages[2].images.length, 1);
  assert.equal(r.messages.length, 3); assert.equal(r.trimmed, 0);
  const big = [{ role: 'user', text: 'x'.repeat(500) }, { role: 'assistant', text: 'y'.repeat(500) }, { role: 'user', text: 'z'.repeat(500) }, { role: 'assistant', text: 'w'.repeat(500) }, { role: 'user', text: 'last' }];
  const t = prepHistory(big, 1200);
  assert.equal(t.messages[0].role, 'user'); assert.equal(t.messages.at(-1).text, 'last'); assert.ok(t.trimmed > 0);
  assert.throws(() => prepHistory([]));
});

test('ลบคีย์/ลบรายการ/ลบทั้งหมด', () => {
  const st = { cur: 1, sys: 'S', providers: [{ id: 'a', name: 'A', apiKey: 'k1' }, { id: 'b', name: 'B', apiKey: 'k2' }, { id: 'c', name: 'C', apiKey: '' }] };
  const k = dropKey(st, 'b'); assert.equal(k.providers[1].apiKey, ''); assert.equal(k.providers[0].apiKey, 'k1'); assert.equal(k.providers.length, 3); assert.equal(st.providers[1].apiKey, 'k2'); // ไม่แก้ของเดิม
  assert.equal(dropKey(st, 'zzz'), null);
  assert.ok(dropAllKeys(st).providers.every(p => !p.apiKey)); assert.equal(dropAllKeys(st).sys, 'S');
  assert.equal(dropProvider(st, 'a').cur, 0);            // ลบตัวก่อนหน้า cur → cur เลื่อนตาม ยังชี้ตัวเดิม (B)
  assert.equal(dropProvider(st, 'b').cur, 1);            // ลบตัวที่ใช้อยู่ → ชี้ตัวถัดไป
  assert.equal(dropProvider({ cur: 2, providers: st.providers }, 'c').cur, 1); // ลบตัวสุดท้าย → ไม่เกินช่วง
  assert.equal(dropProvider({ cur: 0, providers: [st.providers[0]] }, 'a').providers.length, 0);
  assert.equal(dropProvider(st, 'zzz'), null);
});

test('looksUnfinished: จับกรณีวางโค้ด/แนะนำแล้วหยุด แต่ไม่จับสรุปปกติ', () => {
  assert.ok(looksUnfinished('demo/src/math.js\n<<<<\n  a\n====\n  b\n>>>>'));
  assert.ok(looksUnfinished('⚠ ใน server.js ควรอัปเดต endpoint /sum ให้แปลงค่าเป็น Number()'));
  assert.ok(looksUnfinished('ยังไม่ได้แก้ไฟล์ text.js'));
  assert.ok(looksUnfinished('You should update the config.'));
  assert.ok(!looksUnfinished('เสร็จแล้ว แก้ math.js และ text.js npm test ผ่านทั้ง 6 เคส'));
  assert.ok(!looksUnfinished(''));
  assert.ok(!looksUnfinished(null));
});


test('prepHistory: คิดขนาด tool calls และ tool results ไม่ใช่แค่ text', () => {
  const plain = { role: 'assistant', text: 'x' };
  const withToolPayload = { role: 'tool', results: [{ id: 'r1', content: 'x'.repeat(5000) }] };
  assert.ok(messageChars(withToolPayload) > messageChars(plain) + 4000);
  const history = [
    { role: 'user', text: 'คำถามเก่า' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read', input: { path: 'a.js' } }] },
    { role: 'tool', results: [{ id: 'c1', content: 'ผลเก่า'.repeat(1000) }] },
    { role: 'assistant', text: 'คำตอบเก่า' },
    { role: 'user', text: 'คำถามล่าสุด' }
  ];
  const result = prepHistory(history, 900);
  assert.equal(result.messages[0].text, 'คำถามล่าสุด');
  assert.equal(result.messages.some(m => m.role === 'tool'), false, 'ต้องตัดเป็น turn ไม่ทิ้ง tool result โดด ๆ');
  assert.ok(result.trimmed > 0);
});

test('compactAgentHistory: ยุบ tool interaction เก่า แต่เก็บรอบล่าสุดให้ protocol ถูกต้อง', () => {
  const history = [
    { role: 'user', text: 'แก้โปรเจกต์' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'local_read', input: { path: 'a.js' } }] },
    { role: 'tool', results: [{ id: 'c1', content: 'x'.repeat(12000) }] },
    { role: 'assistant', text: 'วิเคราะห์แล้ว' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c2', name: 'local_write_files', input: { files: [{ path: 'a.js', content: 'ok' }] } }] },
    { role: 'tool', results: [{ id: 'c2', content: 'เขียนสำเร็จ'.repeat(1500) }] }
  ];
  const result = compactAgentHistory(history, 2500);
  assert.equal(result.messages.filter(m => m.role === 'assistant' && m.toolCalls?.length).length, 1);
  assert.equal(result.messages.at(-2).toolCalls[0].id, 'c2');
  assert.equal(result.messages.at(-1).results[0].id, 'c2');
  assert.match(result.messages[1].text, /สรุปผลเครื่องมือรอบก่อน/);
  assert.ok(result.messages.at(-1).results[0].content.length < 12000);
  assert.ok(result.compacted > 0);
});

test('compactAgentHistory: ตัด turn เก่าเป็นช่วงและรักษา prompt ล่าสุด', () => {
  const history = [
    { role: 'user', text: 'คำถามเก่า'.repeat(100) },
    { role: 'assistant', text: 'คำตอบเก่า'.repeat(100) },
    { role: 'user', text: 'คำถามล่าสุด' },
    { role: 'assistant', text: 'คำตอบล่าสุด' },
    { role: 'user', text: 'internal nudge', internal: true }
  ];
  const result = compactAgentHistory(history, 700);
  assert.ok(!result.messages.some(m => m.text?.includes('คำถามเก่า')));
  assert.ok(result.messages.some(m => m.text === 'คำถามล่าสุด'));
  assert.ok(result.messages.some(m => m.internal && m.text === 'internal nudge'));
  assert.ok(result.trimmed > 0);
});


test('normalizeModelRates: accepts only explicit non-negative finite rates', () => {
  assert.deepEqual(normalizeModelRates({
    'haiku-5.5': 0.21, 'sonnet-5.5': '4.23', 'free-model': 0,
    empty: '', nullish: null, bad: 'not-a-number', negative: -1, huge: 1000001, object: {}
  }), { 'haiku-5.5': 0.21, 'sonnet-5.5': 4.23, 'free-model': 0 });
  assert.deepEqual(normalizeModelRates(null), {});
  assert.deepEqual(normalizeModelRates([]), {});
});

test('normalizeCreditBudget: rejects empty, non-finite, negative and excessive values', () => {
  assert.equal(normalizeCreditBudget(25.5), 25.5);
  assert.equal(normalizeCreditBudget('12'), 12);
  for (const x of ['', null, undefined, 'abc', -1, 100000001, Infinity]) assert.equal(normalizeCreditBudget(x), 0);
});

test('provider credit settings: keeps rates for new/same endpoint, resets on endpoint change', () => {
  const input = { modelRates: { haiku: 0.21 }, creditBudget: 5 };
  assert.deepEqual(normalizeProviderCreditSettings({ isNew: true, ...input }), input);
  assert.deepEqual(normalizeProviderCreditSettings({ sameEndpoint: true, ...input }), input);
  assert.deepEqual(normalizeProviderCreditSettings({ sameEndpoint: false, ...input }), { modelRates: {}, creditBudget: 0 });
});

test('server.js: ไม่มีคำสั่ง NUDGE ที่บังคับ Agent ให้เรียก Tool แบบตายตัว', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\bNUDGE\b|toolCallTotal|looksUnfinished/);
});

test('claimsWorkWithoutTools: จับคำประกาศว่าเริ่ม/เสร็จ แต่ไม่จับคำตอบปกติ', () => {
  assert.ok(claimsWorkWithoutTools('เริ่มดำเนินการแก้ไขไฟล์ทั้งหมดครับ'));
  assert.ok(claimsWorkWithoutTools('ผมได้ดำเนินการแก้ไขบั๊กครบถ้วนแล้ว'));
  assert.ok(!claimsWorkWithoutTools('ไฟล์นี้ทำหน้าที่คำนวณราคา'));
});

test('server.js: ไม่มี heuristic nudge ที่เปลี่ยนคำตอบของโมเดลเมื่อยังไม่เรียก tool', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /toolCallTotal|looksUnfinished|claimsWorkWithoutTools|NUDGE/);
});
