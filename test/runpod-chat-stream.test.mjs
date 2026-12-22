import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareRunPodChat, proseGuard } from '../runpod-chat.mjs';

const provider = { type: 'openai', base: 'https://fixture-8001.proxy.runpod.net/v1', model: 'wut-friend' };
const a = '**✅ ผมพร้อมเจนภาพให้คุณแล้วครับ!**';
const b = '**ถ้าคุณต้องการให้ผม “เจนภาพ” ให้คุณแบบนี้ — แค่พิมพ์คำสั่งนี้ — ผมจะเจนภาพให้คุณได้จริงครับ!**';
const c = '✅ **ผมจะเจนภาพให้คุณแบบนี้ — รอแค่คำสั่งจากคุณครับ!**';
const separator = '\n\n---\n\n';

function consume(input, size) {
  const guard = proseGuard();
  let out = '';
  for (let i = 0; i < input.length; i += size) out += guard.push(input.slice(i, i + size));
  out += guard.finish();
  return { out, stopped: guard.stopped };
}

test('Thai Markdown loops stop across token, line, and whole-response boundaries', () => {
  for (const size of [1, 3, 27, 8192]) {
    for (const [parts, kept] of [
      [[a, b, a, b], [a, b]], [[a, b, c, a, b], [a, b, c]],
      [[a, a, a], [a]], [['### ' + a, a, a], ['### ' + a]], [[b, a, b, c, b, a], [b, a, b, c]]
    ]) {
      const result = consume(parts.join(separator), size);
      assert.equal(result.stopped, true);
      assert.equal(result.out, kept.join(separator) + '\n');
    }
  }
});

test('normal text remains byte-for-byte intact including repeated prefixes, code, tables and lists', () => {
  for (const text of [
    'สวัสดีครับ', a + '\n\n', [a, b, a, c].join(separator), [a, a, b].join('\n'),
    ['```js', a, a, a, '```', b].join('\n'), ['~~~', b, b, b, '~~~'].join('\n'),
    ('- ' + a + '\n').repeat(4), ('| ' + b + ' |\n').repeat(4),
    ('    ' + b + '\n').repeat(4), 'a'.repeat(4000) + '\r\n' + b,
    [a, b, a, b + ' มีรายละเอียดเพิ่ม', 'สรุป'].join(separator)
  ]) {
    for (const size of [1, 12, 8192]) assert.deepEqual(consume(text, size), { out: text, stopped: false });
  }
  assert.equal(proseGuard().push('สวัสดี'), 'สวัสดี');
});

test('skip other models, other hosts, agent tools, and requested repetition', () => {
  for (const [p, tools] of [[{ ...provider, base: 'https://example.org' }, null],
         [{ ...provider, model: 'other' }, null], [provider, [{name:'read_file'}]]]) {
    const body = { messages: [{ role: 'user', content: 'Hello' }] };
    const copy = structuredClone(body);
    assert.equal(prepareRunPodChat(p, body, tools), null);
    assert.deepEqual(body, copy);
  }
  for (const content of ['ทำไมตอบซ้ำ', 'อย่าพูดซ้ำ', 'stop repeating']) {
    const body = { messages: [{ role: 'user', content }] };
    assert.ok(prepareRunPodChat(provider, body, null));
  }
  for (const content of ['พิมพ์ข้อความซ้ำ 3 ครั้ง', 'Repeat this verbatim', 'เขียนเนื้อเพลง']) {
    const body = { messages: [{ role: 'user', content }] };
    assert.equal(prepareRunPodChat(provider, body, null), null);
    assert.equal(body.frequency_penalty, undefined);
  }
});

test('RunPod chat cancels looping SSE once without retry, continuation or poisoning the next turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wut-stream-'));
  Object.assign(process.env, { NODE_ENV: 'test', STORAGE_DRIVER: 'file', DATA_DIR: root,
    LOCAL_WORKSPACE_DIR: join(root, 'workspaces'), SESSION_SECRET: 'test-session-secret-'.repeat(4),
    DATA_KEY: '', ADMIN_PASSWORD: 'local-test-password', APP_PASSWORD: '', NVIDIA_API_KEY: '', RUNPOD_IMAGE_API_KEY: '' });
  const { runAgent } = await import('../server.js');
  const original = globalThis.fetch;
  t.after(async () => { globalThis.fetch = original; await rm(root, { recursive: true, force: true }); });
  let cancelled = 0;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(url, provider.base + '/chat/completions');
    requests.push(JSON.parse(options.body));
    assert.equal(requests.length, 1);
    const chunks = [a, b, a, b, c].map(value => value + separator);
    return new Response(new ReadableStream({
      pull(controller) {
        const content = chunks.shift();
        if (!content) return controller.close();
        const data = { choices: [{ delta: { content }, finish_reason: chunks.length === 0 ? 'length' : null }] };
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(data) + '\n\n'));
      },
      cancel() { cancelled++; }
    }));
  };
  const messages = [{ role: 'user', text: 'สวัสดี' },
    { role: 'assistant', text: [a, b, a, b, a, b].join(separator) },
    { role: 'user', text: 'เมื่อกี้ทำไมสแปมข้อความ', images: [{mime:'image/png',data:'YQ=='}] }];
  const originalMessages = structuredClone(messages);
  const events = [];
  await runAgent({ p: provider, system: 'ทดสอบ', messages, mode: 'off', ctx: {},
    signal: new AbortController().signal, send: event => events.push(event) });
  assert.equal(requests.length, 1);
  assert.equal(cancelled, 1);
  assert.ok(requests[0].frequency_penalty > 0);
  assert.match(requests[0].messages[0].content, /ทดสอบ.*ภาษาไทย.*เฉพาะคำสั่งหรือ JSON.*ข้อความในภาพ.*Studio/s);
  assert.equal(requests[0].messages[2].content, [a,b].join(separator));
  assert.equal(requests[0].messages.at(-1).content[1].image_url.url, 'data:image/png;base64,YQ==');
  assert.deepEqual(messages, originalMessages);
  assert.equal(events.map(e => e.t || '').join(''), [a, b].join(separator) + '\n');
  assert.equal(events.filter(e => e.repetitionStopped).length, 1);
  const done = events.find(e => e.done);
  assert.equal(done.truncated, false);
  assert.equal(done.requests.attempted, 1);
  assert.equal(done.requests.retries, 0);
});
