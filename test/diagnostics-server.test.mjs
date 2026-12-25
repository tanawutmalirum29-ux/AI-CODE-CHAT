import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [server, studio, html, appVersion] = await Promise.all([
  readFile(new URL('../server.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/studio/studio.js', import.meta.url), 'utf8'),
  readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
  readFile(new URL('../package.json', import.meta.url), 'utf8')
]);

test('Diagnostics AWS endpoints are behind the existing authenticated /api middleware and rate limited', () => {
  assert.match(server, /app\.use\('\/api',[\s\S]{0,500}readSession\(req\)/);
  assert.match(server, /app\.post\('\/api\/diagnostics\/report'/);
  assert.match(server, /app\.post\('\/api\/diagnostics\/self-test'/);
  assert.match(server, /diagnosticsThrottle\(req, res, 'report'\)/);
  assert.match(server, /diagnosticsThrottle\(req, res, 'self-test'\)/);
});

test('Provider report uses explicit serializer and omits secret tails and settings.system prompt', () => {
  assert.match(server, /safeProviderSummary/);
  assert.match(server, /hasKey: !!\(p\.apiKey/);
  assert.match(server, /providers, providerTests/);
  assert.doesNotMatch(server.slice(server.indexOf("app.post('/api/diagnostics/report'"), server.indexOf("app.post('/api/diagnostics/self-test'")), /settings\.sys|keyTail|apiKey:/);
});

test('RunPod diagnostic calls reuse assertPublic, HTTPS-only fetch redirect error, and Bearer auth', () => {
  assert.match(server, /await assertPublic\(url, ALLOW_PRIVATE\)/);
  assert.match(server, /redirect: 'error'/);
  assert.match(server, /diagnosticUrl\(p\.base, 'diagnostics'\)/);
  assert.match(server, /Authorization: `Bearer \$\{p\.key\}`/);
});

test('Studio prompts are opt-in and image files are metadata-only; no chat or project content is read', () => {
  assert.match(server, /includePrompts: req\.body\?\.options\?\.includePrompts === true/);
  assert.match(server, /includeMediaMetadata: req\.body\?\.options\?\.includeMediaMetadata === true/);
  assert.match(studio, /if \(includePrompts\)/);
  assert.match(studio, /if \(includeMediaMetadata\)/);
  const block = server.slice(server.indexOf("app.post('/api/diagnostics/report'"), server.indexOf("app.post('/api/diagnostics/self-test'"));
  assert.match(block, /'chat history'/);
  assert.match(block, /'project source\/code'/);
  assert.match(block, /'image pixels\/mask pixels'/);
  assert.doesNotMatch(block, /listChatsFull|getProject\(|workspace\.manifest|readFileSync\(/);
});

test('Diagnostics UI exposes self-test, report, copy, Markdown and JSON downloads', () => {
  for (const id of ['diagSelfTest','diagGenerate','diagCopy','diagMd','diagJson','diagIncludePrompts','diagIncludeMedia']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /buildDiagnosticsMarkdown/);
  assert.match(html, /browserDiagnostics\.snapshot\(\)/);
});

test('package version and browser app-version meta match and are >= 1.33.0', () => {
  const version = JSON.parse(appVersion).version;
  assert.match(version, /^1\.\d+\.\d+$/);
  const [major, minor, patch] = version.split('.').map(Number);
  assert.ok(major > 1 || minor > 33 || (minor === 33 && patch >= 0), `version ${version} must be >= 1.33.0`);
  const meta = /<meta name="app-version" content="([^"]+)">/.exec(html)?.[1];
  assert.equal(meta, version);
});

test('automatic findings include missing enabled checkpoint checks', () => {
  const source = server;
  assert.match(source, /ไม่พบ Checkpoint ของโมเดลที่เปิดใช้งาน/);
  assert.match(source, /ไม่มีโมเดลภาพใน config/);
});
