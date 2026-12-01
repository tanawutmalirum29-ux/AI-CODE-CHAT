import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const home = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');

test('Studio page (/ and /admin/studio) has per-item delete and clear-all buttons wired to the right API', () => {
  assert.match(home, /id="clearAll"/);
  assert.match(home, /dataset\.del = item\.id/);
  assert.match(home, /studioPath\('\/items\/' \+ encodeURIComponent\(id\)\), \{ method: 'DELETE' \}/);
  assert.match(home, /studioPath\('\/items'\), \{ method: 'DELETE' \}/);
  assert.match(home, /const studioPath = suffix => `\$\{state\.admin \? '\/api\/studio' : '\/api\/public\/studio'\}\$\{suffix\}`/);
  assert.match(home, /del\.disabled = item\.status === 'running'/);
});

test('confirmations use the CSS dialog (UIKit/askConfirm) instead of native confirm/prompt', async () => {
  const admin = await readFile(new URL('../public/admin.js', import.meta.url), 'utf8');
  const index = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const kit = await readFile(new URL('../public/ui-kit.js', import.meta.url), 'utf8');
  const native = /(?<![\w.])(?:window\.)?(?:confirm|alert|prompt)\(/;
  for (const [name, text] of [['home.html', home], ['admin.js', admin], ['index.html', index]]) assert.doesNotMatch(text, native, name);
  assert.match(home, /<script src="\/ui-kit\.js"><\/script>/);
  assert.match(kit, /window\.UIKit = \{ confirm: confirmDialog/);
  assert.match(kit, /\.uik-select/);
});
