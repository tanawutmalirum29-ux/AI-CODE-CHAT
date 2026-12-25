import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHistoryArchive, normalizeRuns, redactText, zipStore } from '../src/context/history-export.mjs';
import { writeFile } from 'node:fs/promises';

function readStoredZip(bytes) {
  const files = new Map();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 4 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const size = view.getUint32(offset + 18, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = new TextDecoder().decode(bytes.slice(nameStart, nameStart + nameLength));
    files.set(name, bytes.slice(dataStart, dataStart + size));
    offset = dataStart + size;
  }
  return files;
}

test('redactText hides provider credentials and legacy access tokens', () => {
  const stripeFixture = 'sk_live_' + '0'.repeat(24);
  const source = `key=sk-ant-abcdefghijklmnopqrstuvwxyz123456 gh=ghp_abcdefghijklmnopqrstuvwxyz1234567890 Bearer abcdefghijklmnopqrstuvwxyz123456 OPENAI_API_KEY=${stripeFixture} AWS_SECRET_ACCESS_KEY=secretvalue123456`;
  const clean = redactText(source);
  assert.ok(!clean.includes('sk-ant-'));
  assert.ok(!clean.includes('ghp_'));
  assert.ok(!clean.includes('Bearer abcdef'));
  assert.ok(!clean.includes('sk_live_'));
  assert.match(clean, /OPENAI_API_KEY=\[REDACTED\]/);
  assert.ok(!clean.includes('secretvalue123456'));
});

test('normalizeRuns supports v1.18 legacy usage and empty chats', () => {
  const legacy = normalizeRuns({ updated: 1234, history: [{ role: 'assistant', usage: { model: 'm', attempted: 2, completed: 1, failed: 1, retries: 1, estimatedCredits: 0.42 } }] });
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].legacy, true);
  assert.equal(legacy[0].requestMeter.attempted, 2);
  assert.deepEqual(normalizeRuns({ history: [] }), []);
});


test('normalizeRuns merges legacy usage into a chat after new structured runs are added', () => {
  const runs = normalizeRuns({
    history: [
      { role: 'assistant', usage: { model: 'old-model', attempted: 3, completed: 3, failed: 0, retries: 0, estimatedCredits: 1.2 } },
      { role: 'assistant', usage: { model: 'new-model', attempted: 1, completed: 1, failed: 0, retries: 0, estimatedCredits: 0.2 } }
    ],
    runs: [{ id: 'run-new', model: 'new-model', requestMeter: { attempted: 1, completed: 1, failed: 0, retries: 0 }, estimatedCredits: 0.2 }]
  });
  assert.equal(runs.length, 2);
  assert.equal(runs[0].legacy, true);
  assert.equal(runs[1].id, 'run-new');
});

test('buildHistoryArchive includes readable Markdown and analytics tables', async () => {
  const zip = buildHistoryArchive([{
    id: 'chat-1', title: 'แก้บั๊กระบบ', updated: 1794800000000,
    history: [
      { role: 'user', text: 'ช่วยแก้บั๊ก' },
      { role: 'assistant', text: 'เสร็จแล้ว', usage: { attempted: 2, completed: 1, failed: 1, retries: 1, model: 'haiku', estimatedCredits: 0.42, creditRate: 0.21, tokens: { in: 20, out: 10 } } }
    ],
    view: [
      { r: 'u', text: 'ช่วยแก้บั๊ก' },
      { r: 'a', segs: [{ k: 't', text: 'เสร็จแล้ว' }, { k: 'tool', name: 'write_files', sum: 'แก้ไฟล์', st: 'ok', out: 'เขียนสำเร็จ' }] }
    ]
  }], { generatedAt: 1794800000000 });
  assert.ok(zip instanceof Uint8Array);
  assert.ok(zip.length > 500);
  await writeFile('/tmp/aicc-history-test.zip', zip);
});

test('zipStore rejects impossible item counts and returns zip signature', () => {
  assert.throws(() => zipStore(new Array(65536).fill({ path: 'x', content: '' })), /จำนวนไฟล์/);
  const zip = zipStore([{ path: 'hello.txt', content: 'hello' }]);
  assert.deepEqual([...zip.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
});




test('zipStore enforces a maximum archive size before allocating the final ZIP buffer', () => {
  assert.throws(() => zipStore([{ path: 'large.txt', content: '1234567890' }], new Date(), { maxBytes: 40 }), /เกิน 0 MB/);
  const zip = zipStore([{ path: 'small.txt', content: 'ok' }], new Date(), { maxBytes: 1024 });
  assert.ok(zip.length < 1024);
});

test('buildHistoryArchive respects the configured server-side size limit', () => {
  assert.throws(() => buildHistoryArchive([{ id: 'large', title: 'large', history: [{ role: 'user', text: 'x'.repeat(5000) }] }], { maxBytes: 300 }), /เกิน 0 MB/);
});


test('normalizeRuns preserves retry diagnostics needed to diagnose Provider stream failures', () => {
  const [run] = normalizeRuns({ runs: [{
    id: 'r1', model: 'minimax-m3.1-flash', requestMeter: { attempted: 1, failed: 1 },
    events: [{ type: 'api_request_error', at: 1234, attempt: 1,
      error: 'HTTP 502 upstream', code: 'HTTP_502', providerCode: 'overloaded_error', requestId: 'req_abc123', status: 502, phase: 'http_response',
      elapsedMs: 120000, retryable: false, providerAccepted: true, partialOutputReceived: false, cancelled: false }]
  }] });
  assert.equal(run.events[0].error, 'HTTP 502 upstream');
  assert.equal(run.events[0].code, 'HTTP_502');
  assert.equal(run.events[0].providerCode, 'overloaded_error');
  assert.equal(run.events[0].requestId, 'req_abc123');
  assert.equal(run.events[0].phase, 'http_response');
  assert.equal(run.events[0].elapsedMs, 120000);
  assert.equal(run.events[0].providerAccepted, true);
  assert.equal(run.events[0].retryable, false);
});

test('unknown Request outcomes survive normalization and appear in archive analytics', () => {
  const [run] = normalizeRuns({ runs: [{
    id: 'run-unknown-01', status: 'incomplete',
    requestMeter: { attempted: 2, completed: 1, failed: 0, cancelled: 0, unknown: 1, retries: 0 },
    events: [{ type: 'api_request_outcome_unknown', reason: 'Stream ended without a terminal event', outcome: 'unknown', requests: { attempted: 2, completed: 1, unknown: 1 } }]
  }] });
  assert.equal(run.requestMeter.unknown, 1);
  assert.equal(run.events[0].reason, 'Stream ended without a terminal event');
  assert.equal(run.events[0].outcome, 'unknown');
  const zip = buildHistoryArchive([{
    id: 'chat-unknown', title: 'Unknown outcome', updated: 1795000000000,
    history: [], runs: [run]
  }], { generatedAt: 1795000000000 });
  const archiveText = Buffer.from(zip).toString('utf8');
  assert.match(archiveText, /request_unknown/);
  assert.match(archiveText, /ไม่ทราบผล 1/);
  assert.match(archiveText, /Stream ended without a terminal event/);
});


test('Markdown keeps all history messages when view is only partially populated', () => {
  const zip = buildHistoryArchive([{
    id: 'partial-view', title: 'Partial view', history: [
      { role: 'user', text: 'User prompt one' },
      { role: 'assistant', text: 'Complete assistant answer from history' },
      { role: 'user', text: 'Second user prompt missing from view' },
      { role: 'assistant', text: 'Second assistant answer also missing from view' }
    ],
    view: [
      { r: 'u', text: 'User prompt one' },
      { r: 'a', text: 'Complete assistant answer from history', segs: [
        { k: 't', text: 'Complete assistant answer from history' },
        { k: 'tool', name: 'read_files', sum: 'Read source', st: 'ok', out: 'file content excerpt' }
      ] }
    ]
  }], { generatedAt: 1795000000000 });
  const files = readStoredZip(zip);
  const markdown = new TextDecoder().decode([...files.entries()].find(([name]) => name.startsWith('chats/') && name.endsWith('.md'))[1]);
  assert.match(markdown, /Second user prompt missing from view/);
  assert.match(markdown, /Second assistant answer also missing from view/);
  assert.match(markdown, /เครื่องมือ: read_files/);
  assert.match(markdown, /file content excerpt/);
});

test('view tool details are not attached to a different history message when an earlier view item is missing', () => {
  const zip = buildHistoryArchive([{
    id: 'misaligned-view', history: [
      { role: 'user', text: 'Earlier prompt absent from view' },
      { role: 'assistant', text: 'Later answer that matches view' }
    ],
    view: [{ r: 'a', text: 'Later answer that matches view', segs: [
      { k: 't', text: 'Later answer that matches view' },
      { k: 'tool', name: 'correct_tool', sum: 'belongs to later answer', st: 'ok' }
    ] }]
  }], { generatedAt: 1795000000000 });
  const files = readStoredZip(zip);
  const markdown = new TextDecoder().decode([...files.entries()].find(([name]) => name.startsWith('chats/') && name.endsWith('.md'))[1]);
  assert.match(markdown, /Earlier prompt absent from view/);
  assert.match(markdown, /Later answer that matches view/);
  assert.match(markdown, /เครื่องมือ: correct_tool/);
  const earlier = markdown.slice(markdown.indexOf('Earlier prompt absent from view'), markdown.indexOf('Later answer that matches view'));
  assert.doesNotMatch(earlier, /correct_tool/);
});

test('archive exports every recorded event and preserves long diagnostic payloads', () => {
  const events = Array.from({ length: 135 }, (_, index) => ({
    at: 1795000000000 + index, type: 'diagnostic_event', id: `event-${index}`,
    summary: index === 0 ? 'EARLY_EVENT_MUST_REMAIN' : `event summary ${index}`,
    output: index === 134 ? 'FULL_OUTPUT_'.repeat(300) : `output ${index}`,
    customDiagnostic: `custom-field-${index}`
  }));
  const zip = buildHistoryArchive([{
    id: 'all-events', title: 'All events', history: [], view: [],
    runs: [{ id: 'run-many-events', model: 'test-model', events }]
  }], { generatedAt: 1795000000000 });
  const files = readStoredZip(zip);
  const data = JSON.parse(new TextDecoder().decode(files.get('data/chats.json')));
  assert.equal(data.chats[0].runs[0].events.length, 135);
  assert.equal(data.chats[0].runs[0].events[0].summary, 'EARLY_EVENT_MUST_REMAIN');
  assert.equal(data.chats[0].runs[0].events[134].customDiagnostic, 'custom-field-134');
  assert.ok(data.chats[0].runs[0].events[134].output.length > 1200);
  const eventCsv = new TextDecoder().decode(files.get('data/events.csv'));
  assert.match(eventCsv, /EARLY_EVENT_MUST_REMAIN/);
  assert.match(eventCsv, /FULL_OUTPUT_/);
  const manifest = JSON.parse(new TextDecoder().decode(files.get('manifest.json')));
  assert.equal(manifest.counts.events, 135);
});

test('archive includes readable original image files and a verifiable manifest', () => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l8sAAAAASUVORK5CYII=';
  const zip = buildHistoryArchive([{
    id: 'image-chat', title: 'Image chat', history: [{
      role: 'user', text: 'What is in this image?',
      images: [{ name: 'tiny.png', mime: 'image/png', data: `data:image/png;base64,${pngBase64}` }]
    }], view: [{ r: 'u', text: 'What is in this image?' }]
  }], { generatedAt: 1795000000000 });
  const files = readStoredZip(zip);
  const imagePath = [...files.keys()].find(path => path.startsWith('attachments/'));
  assert.ok(imagePath);
  assert.deepEqual([...files.get(imagePath).slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const data = JSON.parse(new TextDecoder().decode(files.get('data/chats.json')));
  const image = data.chats[0].history[0].images[0];
  assert.equal(image.archivePath, imagePath);
  assert.equal(image.data, '[BINARY_OMITTED]');
  assert.equal(data.schemaVersion, 2);
  const manifest = JSON.parse(new TextDecoder().decode(files.get('manifest.json')));
  const listed = manifest.files.find(file => file.path === imagePath);
  assert.ok(listed);
  assert.equal(listed.bytes, files.get(imagePath).length);
  assert.match(listed.crc32, /^[0-9a-f]{8}$/);
  assert.equal(manifest.counts.attachments, 1);
  assert.equal(manifest.counts.messages, 1);
  assert.equal(manifest.counts.files, manifest.files.length);
  for (const entry of manifest.files) {
    const bytes = files.get(entry.path);
    assert.ok(bytes, `manifest path missing from archive: ${entry.path}`);
    assert.equal(entry.bytes, bytes.length);
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    assert.equal(entry.crc32, ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0'));
  }
});

test('archive records metadata-only images without pretending the original bytes are present', () => {
  const zip = buildHistoryArchive([{
    id: 'metadata-only-image', history: [{ role: 'user', text: 'รูปนี้' , images: [{ name: 'site-photo.jpg', mime: 'image/jpeg', sizeBytes: 98765, payloadStored: false }] }], view: []
  }], { generatedAt: 1795000000000 });
  const files = readStoredZip(zip);
  const data = JSON.parse(new TextDecoder().decode(files.get('data/chats.json')));
  const image = data.chats[0].history[0].images[0];
  assert.equal(image.name, 'site-photo.jpg');
  assert.equal(image.mime, 'image/jpeg');
  assert.equal(image.sizeBytes, 98765);
  assert.equal(image.archiveStatus, 'image-data-not-stored');
  assert.equal(image.data, '[BINARY_OMITTED]');
  assert.equal(JSON.parse(new TextDecoder().decode(files.get('manifest.json'))).counts.attachmentsSkipped, 1);
});

test('archive accepts raw base64 image payloads in addition to data URLs', () => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l8sAAAAASUVORK5CYII=';
  const zip = buildHistoryArchive([{
    id: 'raw-base64-image', history: [{ role: 'user', text: 'image', images: [{ name: 'raw.png', mime: 'image/png', data: pngBase64 }] }], view: []
  }], { generatedAt: 1795000000000 });
  const files = readStoredZip(zip);
  assert.ok([...files.keys()].some(path => path.startsWith('attachments/')));
});

test('archive preserves incomplete run checkpoint fields', () => {
  const zip = buildHistoryArchive([{ id: 'partial-run', history: [], view: [], runs: [{
    id: 'checkpoint-run', status: 'incomplete', lastProviderAt: 1795000000000,
    activityState: 'waiting', activityLabel: 'Provider stream', activityDetail: 'Waiting for terminal marker',
    partialOutput: 'partial response already received', events: []
  }] }], { generatedAt: 1795000000000 });
  const files = readStoredZip(zip);
  const data = JSON.parse(new TextDecoder().decode(files.get('data/chats.json')));
  const run = data.chats[0].runs[0];
  assert.equal(run.status, 'incomplete');
  assert.equal(run.activityDetail, 'Waiting for terminal marker');
  assert.equal(run.partialOutput, 'partial response already received');
  const runCsv = new TextDecoder().decode(files.get('data/runs.csv'));
  assert.match(runCsv, /partial response already received/);
});
