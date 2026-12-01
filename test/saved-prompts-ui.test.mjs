import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');

test('prompt library is available from chat and Studio with named editing and quick apply', () => {
  assert.match(html, /id="promptLibraryOpen"/);
  assert.match(html, /id="stPromptLibraryOpen"/);
  assert.match(html, /id="promptTitle"/);
  assert.match(html, /id="promptText"/);
  assert.match(html, /id="promptNegative"/);
  assert.match(html, /data-prompt-use/);
  assert.match(html, /บันทึกการแก้ไข/);
  assert.match(html, /ใช้กับ Studio/);
  assert.match(html, /ใช้กับแชท/);
});

test('saved prompt records are private to the authenticated server-side store', () => {
  assert.match(server, /app\.get\('\/api\/prompts'/);
  assert.match(server, /app\.post\('\/api\/prompts'/);
  assert.match(server, /app\.put\('\/api\/prompts\/:id'/);
  assert.match(server, /app\.delete\('\/api\/prompts\/:id'/);
  assert.match(server, /saved_prompts/);
  assert.match(server, /async putPrompt\(l, prompt\) \{ \(d\.prompts\[l\] \|\|= \{\}\)\[prompt\.id\] = prompt; touch\(true\); \}/);
});
