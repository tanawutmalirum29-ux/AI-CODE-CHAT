import test from 'node:test';
import assert from 'node:assert/strict';
import { createUnifiedDiff, describeFileChange, createImageActivityPreview } from '../src/agent/activity-diff.mjs';

test('unified diff shows exact additions and deletions with context', () => {
  const result = createUnifiedDiff('const a = 1;\nconst b = 2;\n', 'const a = 1;\nconst b = 3;\nconst c = 4;\n', 'src/app.js');
  assert.equal(result.changed, true);
  assert.equal(result.additions, 2);
  assert.equal(result.deletions, 1);
  assert.match(result.patch, /^--- a\/src\/app\.js/m);
  assert.match(result.patch, /^-const b = 2;$/m);
  assert.match(result.patch, /^\+const b = 3;$/m);
  assert.match(result.patch, /^\+const c = 4;$/m);
});

test('unified diff represents an empty file as zero lines', () => {
  const result = createUnifiedDiff('', 'one\ntwo', 'new.txt');
  assert.equal(result.additions, 2);
  assert.equal(result.deletions, 0);
  assert.match(result.patch, /^@@ -1,0 \+1,2 @@$/m);
  assert.doesNotMatch(result.patch, /^-$/m);
});

test('unified diff returns no patch when bytes decode to identical text', () => {
  const result = createUnifiedDiff('same\ntext', 'same\ntext', 'same.txt');
  assert.equal(result.changed, false);
  assert.equal(result.patch, '');
  assert.equal(result.additions, 0);
  assert.equal(result.deletions, 0);
});

test('file change summaries distinguish binary and text changes', () => {
  assert.match(describeFileChange({ kind: 'modified', additions: 3, deletions: 2 }), /\+3.*−2/);
  assert.match(describeFileChange({ kind: 'added', binary: true, afterBytes: 120 }), /ไฟล์ไบนารี/);
});


test('activity image preview accepts bounded raster writes but rejects non-image and SVG payloads', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4n8AAAAASUVORK5CYII=', 'base64');
  assert.deepEqual(createImageActivityPreview('art.png', png), { mime: 'image/png', base64: png.toString('base64') });
  assert.equal(createImageActivityPreview('art.svg', png), null);
  assert.equal(createImageActivityPreview('art.png', Buffer.from('<svg onload=bad>')), null);
  assert.equal(createImageActivityPreview('art.png', png, 1), null);
  assert.equal(createImageActivityPreview('art.png', Buffer.concat([png, Buffer.alloc(100000)])), null);
});
