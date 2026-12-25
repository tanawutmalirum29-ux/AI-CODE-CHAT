import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [server, html] = await Promise.all([
  readFile(new URL('../server.js', import.meta.url), 'utf8'),
  readFile(new URL('../public/index.html', import.meta.url), 'utf8')
]);

function functionBlock(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing source marker: ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing end marker: ${end}`);
  return source.slice(from, to);
}

test('server export normalizer retains the full recorded Event list and bounded long diagnostics', () => {
  const normalizer = functionBlock(server, 'function normalizeStoredRuns(input)', '// สร้าง ZIP ฝั่งเซิร์ฟเวอร์');
  assert.match(normalizer, /\(Array\.isArray\(run\?\.events\) \? run\.events : \[\]\)\.map\(event/);
  assert.doesNotMatch(normalizer, /\.slice\s*\(\s*-100\s*\)/);
  assert.match(normalizer, /summary: boundedText\(event\.summary, 8000\)/);
  assert.match(normalizer, /output: boundedText\(event\.output, 20000\)/);
  assert.match(normalizer, /error: boundedText\(event\.error, 8000\)/);
  assert.match(normalizer, /reason: boundedText\(event\.reason, 8000\)/);
  assert.match(normalizer, /checkpointAt/);
  assert.match(normalizer, /partialOutput/);
});

test('chat persistence keeps attachment metadata and byte size but never stores image base64', () => {
  const route = functionBlock(server, "app.put('/api/chats/:id'", "app.patch('/api/chats/:id'");
  assert.match(route, /name: boundedText\(image\?\.name \|\| 'image', 200\)/);
  assert.match(route, /mime: boundedText\(image\?\.mime \|\| 'application\/octet-stream', 120\)/);
  assert.match(route, /sizeBytes: measuredSize \|\| \(Number\.isFinite\(previousSize\)/);
  assert.match(route, /payloadStored: false/);
  assert.doesNotMatch(route, /data:\s*image\?\.data/);
});

test('browser preserves image filename before server-side metadata-only persistence', () => {
  assert.match(html, /images: images\.map\(\(\{ name, mime, data, vaultId, sizeBytes \}\) => \(\{ name, mime, data, vaultId, sizeBytes \}\)\)/);
});

test('v1.28.1: stored Run events keep extra diagnostic fields with bounded, key-filtered values', () => {
  assert.match(server, /function storedEventExtras\(event\)/);
  assert.match(server, /\.\.\.storedEventExtras\(event\),\s*at: Number\(event\?\.at\)/);
  assert.match(server, /\[A-Za-z\]\[A-Za-z0-9_\]\{0,59\}/);
});

test('v1.28.1: Project Lock is confirmed immediately before writing and secret paths are blocked on write routes', () => {
  assert.match(server, /assertProjectLock\(\);\s*const writeResult = workspace\.write\(wk, a\.files, \{ blockSensitive: true, captureDiff: true \}\);\s*let out = writeResult\.message/);
  assert.match(server, /workspace\.write\(workspaceLogin\(req\.login,pid\), \[\{ path, content \}\], \{ blockSensitive: true \}\)/);
});

test('v1.28.1: host-capacity quotas and heavy-operation rate limit are wired into project routes', async () => {
  assert.match(server, /MAX_PROJECTS_PER_USER/);
  assert.match(server, /USER_VAULT_MAX_MB/);
  assert.match(server, /HEAVY_OPS_PER_MINUTE/);
  assert.match(server, /await assertProjectCountQuota\(req\.login\);\s*const now=Date\.now\(\), id=crypto\.randomUUID\(\)/);
  // The quota check is now inside the atomic store allocation rather than
  // an unlocked caller-side preflight. Both adapters must still reject it.
  const snapshotStore=await readFile(new URL('../src/context/project-snapshot-store.mjs',import.meta.url),'utf8');
  assert.match(server,/quotaLimit:QUOTA_EXEMPT_SNAPSHOT_REASONS\.has\(reason\)\?0:USER_VAULT_MAX_BYTES/);
  assert.match(snapshotStore,/function assertQuota[\s\S]*?status:413/);
  assert.match(snapshotStore,/saveFileSnapshot[\s\S]*?assertQuota\(candidate,used\)[\s\S]*?planSnapshot/);
  assert.match(snapshotStore,/savePgSnapshot[\s\S]*?pg_advisory_xact_lock[\s\S]*?assertQuota\(candidate,[\s\S]*?insert into project_versions/);
  assert.match(server, /Retry-After/);
});
