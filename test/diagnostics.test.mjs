import test from 'node:test';
import assert from 'node:assert/strict';
import {
  redactDiagnosticText, diagnosticHost, createDiagnosticsCollector, safeProviderSummary,
  makeEnvStatus, sanitizeBrowserErrors, sanitizeRunpodDiagnostics, capDiagnosticObject, runpodEndpointInfo
} from '../src/runtime/diagnostics.js';

const key = 'custom-secret-value-123456789';

test('redactor removes known Provider and ENV values, token patterns, Bearer/JWT and URL query credentials', () => {
  const raw = `key=${key} sk-1234567890abcdef hf_1234567890abcdef rpa_1234567890abcdef kob_1234567890abcdef ghp_1234567890123456789012345 AIza123456789012345678901234 Bearer abc.def:ghi https://host.example/path?token=${key} https://user:pass@host.example`;
  const out = redactDiagnosticText(raw, [key]);
  for (const secret of [key, 'sk-1234567890abcdef', 'hf_1234567890abcdef', 'rpa_1234567890abcdef', 'kob_1234567890abcdef', 'ghp_1234567890123456789012345', 'AIza123456789012345678901234', 'abc.def:ghi', 'user:pass']) {
    assert.equal(out.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.match(out, /\[REDACTED\]/);
});

test('diagnostic ring stores redacted messages and is bounded to the latest 200 entries', () => {
  const c = createDiagnosticsCollector({ getSecrets: () => [key] });
  c.recordServerError({ route: '/api/test?token=oops', message: `failed ${key}` });
  assert.equal(c.serverErrors()[0].message.includes(key), false);
  assert.equal(c.serverErrors()[0].route.includes('?'), false);
  for (let i = 0; i < 205; i++) c.recordServerError({ route: `/r${i}`, message: `error ${i}` });
  assert.equal(c.serverErrors().length, 200);
  assert.equal(c.serverErrors()[0].route, '/r5');
});

test('Provider serializer returns host only and never keyTail, apiKey or base path/query', () => {
  const out = safeProviderSummary({ id: 'p1', name: `RunPod ${key}`, type: 'openai', baseUrl: 'https://pod-8000.proxy.runpod.net/v1/path?api_key=secret', model: `qwen-${key}`, models: ['a','b'], apiKey: key }, [key]);
  assert.equal(out.host, 'pod-8000.proxy.runpod.net');
  assert.equal(out.loadedModels, 2);
  assert.equal(out.hasKey, true);
  assert.equal(JSON.stringify(out).includes(key), false);
  assert.equal(JSON.stringify(out).includes('api_key'), false);
  assert.equal(Object.hasOwn(out, 'keyTail'), false);
  assert.equal(diagnosticHost('https://example.com/v1?token=secret'), 'example.com');
});

test('ENV report contains booleans only, never values', () => {
  const out = makeEnvStatus({ SESSION_SECRET: key, OPENAI_API_KEY: 'x', GITHUB_TOKEN: key, NODE_ENV: 'production' });
  assert.equal(out.SESSION_SECRET, true);
  assert.equal(out.OPENAI_API_KEY, true);
  assert.equal(out.NODE_ENV, true);
  assert.equal(out.GITHUB_TOKEN, true);
  assert.equal(makeEnvStatus({}).GITHUB_TOKEN, false);
  assert.equal(JSON.stringify(out).includes(key), false);
});

test('server and browser diagnostics redact every GitHub credential family including shortened payloads', async () => {
  const { redactBrowserText } = await import('../public/diagnostics-utils.mjs');
  for (const prefix of ['github_pat_', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_']) {
    for (const payload of ['Ab12_', 'Ab12_'.repeat(20)]) {
      const token = prefix + payload;
      for (const redact of [redactDiagnosticText, redactBrowserText]) assert.equal(redact(`before ${token} after`), 'before [REDACTED] after');
    }
  }
});

test('diagnostic head and tail limits do not expose a token fragment at a truncation boundary', () => {
  const token = 'github_pat_' + 'Payload9_'.repeat(7000);
  for (const options of [{ max: 20000 }, { max: 12000, tail: true }]) {
    assert.equal(redactDiagnosticText(`before ${token} after`, [], options), 'before [REDACTED] after');
  }
  const raw = 'x'.repeat(19990) + ' ' + key + ' end';
  assert.ok(!redactDiagnosticText(raw, [key], { max: 20000 }).includes(key.slice(0, 6)));
});

test('browser error serializer is allow-listed and redacts private query strings', () => {
  const out = sanitizeBrowserErrors([{ type: 'window.onerror', message: `oops ${key}`, source: 'https://site/app.js?token=secret', line: 44, stack: `Bearer ${key}`, unknownSecret: key }], [key]);
  assert.equal(out.length, 1);
  assert.equal(out[0].message.includes(key), false);
  assert.equal(out[0].source.includes('?'), false);
  assert.equal(JSON.stringify(out).includes('unknownSecret'), false);
});

test('RunPod report sanitizer ignores unlisted fields and redacts log contents', () => {
  const out = sanitizeRunpodDiagnostics({
    status: 'ok', versions: { python: '3.11', vllm: '0.32', apiKey: key },
    gpu: { available: true, name: 'RTX A6000', memoryFreeMiB: 12000, secret: key },
    comfy: { available: true, systemStats: { system: { pytorch_version: '2.8', apiKey: key, path: '/secret' }, devices: [{ name: 'GPU', vram_free: 10, secret: key }] },
      requiredNodes: [{ name: 'KSampler', available: true, path: '/secret' }], checkpoints: ['demo.safetensors'] },
    models: [{ id: 'demo', family: 'sdxl', enabled: false, checkpointExists: false, path: '/secret' }],
    queue: { totalSlots: 1, freeSlots: 1, apiKey: key }, logTails: { bridge: `Key=${key}`, evil: key }, secret: key
  }, 'bridge', [key]);
  const json = JSON.stringify(out);
  assert.equal(json.includes(key), false);
  assert.equal(json.includes('/secret'), false);
  assert.equal(json.includes('apiKey'), false);
  assert.equal(json.includes('evil'), false);
  assert.equal(out.comfy.requiredNodes[0].name, 'KSampler');
  assert.equal(out.queue.totalSlots, 1);
});

test('diagnostic payload is truncated below configured report byte limit', () => {
  const input = { browserErrors: Array.from({ length: 100 }, () => ({ message: 'x'.repeat(1000) })), serverErrors: [], recentStudioJobs: [],
    runpodServices: { bridge: { logTails: { bridge: 'x'.repeat(100000) } } }, app: { name: 'AI-CODE-CHAT' } };
  const out = capDiagnosticObject(input, 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 4096);
  assert.ok(out.truncated.length > 0);
});

test('browser pretty JSON report cap preserves valid JSON and reports truncation', async () => {
  const { enforceReportLimit, buildDiagnosticsJson } = await import('../public/diagnostics-utils.mjs');
  const input = { browserErrors: Array.from({ length: 80 }, () => ({ message: 'x'.repeat(2000) })), serverErrors: [], recentStudioJobs: [], runpodServices: { bridge: { diagnostics: { logTails: { bridge: 'z'.repeat(500000) } } } } };
  const limited = enforceReportLimit(input, 50000);
  const json = buildDiagnosticsJson(limited);
  assert.doesNotThrow(() => JSON.parse(json));
  assert.ok(Buffer.byteLength(json) <= 50000);
  assert.ok(limited.truncated.length > 0);
});

// ---- Phase 7 audit regressions ----
import { createSecretRegistry as _createSecretRegistry, sanitizeRunpodDiagnostics as _sanitizeRunpod, redactDiagnosticText as _redact } from '../src/runtime/diagnostics.js';

test('log tails keep the NEWEST lines, not the oldest', () => {
  const lines = Array.from({ length: 1500 }, (_, i) => `line-${String(i).padStart(4, '0')} some log text here`);
  const out = _sanitizeRunpod({ status: 'ok', logTails: { bridge: lines.join('\n') } }, 'gateway', []);
  const tail = out.logTails.bridge;
  assert.ok(tail.length <= 12000);
  assert.ok(tail.includes('line-1499'), 'newest line must survive');
  assert.ok(!tail.includes('line-0000'), 'oldest line must be dropped');
  assert.ok(tail.length > 5000, 'must keep far more than the old 2400-char head');
});

test('redactor does not backtrack exponentially on unterminated quotes', () => {
  for (const n of [40, 5000, 100000]) {
    const started = Date.now();
    _redact('content:"' + '\\'.repeat(n) + 'x');
    _redact('prompt=\'' + '\\'.repeat(n) + 'x');
    assert.ok(Date.now() - started < 500, `ReDoS with ${n} backslashes took ${Date.now() - started}ms`);
  }
});

test('redactor still masks quoted private fields and escaped quotes', () => {
  const out = _redact('{"prompt":"hello \\"secret\\" world","ok":1} and apiKey=abc123xyz');
  assert.ok(!out.includes('secret'));
  assert.ok(!out.includes('abc123xyz'));
  assert.ok(out.includes('"ok":1'));
});

test('secret registry accumulates across requests and ignores short values', () => {
  const reg = _createSecretRegistry(['envsecret-1234567']);
  reg.add(['userA-key-0123456789', '1', '']);
  reg.add(['userB-key-9876543210']);
  assert.ok(reg.values.includes('userA-key-0123456789'), 'userB request must not drop userA key');
  assert.ok(reg.values.includes('userB-key-9876543210'));
  assert.ok(!reg.values.includes('1'));
  const out = _redact('error echoed userA-key-0123456789 and 1 item', reg.values);
  assert.ok(!out.includes('userA-key'));
  assert.ok(out.includes('1 item'));
});

test('RunPod diagnostic endpoint parser recognizes multiple proxy ports', () => {
  for (const port of [3000, 8001, 8188, 9000]) assert.deepEqual(runpodEndpointInfo(`https://pod-${port}.proxy.runpod.net/v1`), { host: `pod-${port}.proxy.runpod.net`, port });
  assert.equal(runpodEndpointInfo('https://pod.proxy.runpod.net/v1')?.port, null);
  assert.equal(runpodEndpointInfo('https://pod-8001.proxy.runpod.net.attacker.test'), null);
});
