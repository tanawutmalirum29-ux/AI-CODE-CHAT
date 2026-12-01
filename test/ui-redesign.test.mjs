import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => readFile(path.join(root, file), 'utf8');

test('Coding workspace loads the real responsive workspace redesign stylesheet', async () => {
  const html = await read('public/index.html');
  const css = await read('public/coding-workspace.css');
  assert.match(html, /href="\/coding-workspace\.css"/);
  assert.match(html, /id="mobileWorkspaceTabs"/);
  assert.match(css, /@media\s*\(max-width:\s*1100px\)/);
  assert.match(css, /body\.open\s*>\s*aside\s*\{\s*transform:\s*translateX\(0\)/);
  assert.match(css, /#mobileWorkspaceTabs\s*\{\s*display:\s*flex/);
});

test('Workspace view controls update an explicit view state and preserve the file drawer flow', async () => {
  const html = await read('public/index.html');
  assert.match(html, /document\.body\.dataset\.workspaceView\s*=\s*view/);
  assert.match(html, /\$\('#mobileFilesView'\)\.onclick\s*=\s*\(\)\s*=>\s*\{/);
  assert.match(html, /\$\('#mobileChangesView'\)\.onclick\s*=\s*\(\)\s*=>\s*\{/);
});

test('Public and admin Studio share the new task-first layout stylesheet', async () => {
  const html = await read('public/home.html');
  const css = await read('public/ui-refresh.css');
  assert.match(html, /href="\/ui-refresh\.css"/);
  assert.match(css, /\.left\s*\{\s*display:\s*contents/);
  assert.match(css, /\.gallery-panel\s*\{[^}]*grid-row:\s*1\s*\/\s*span\s*2/s);
  assert.match(css, /@media\s*\(max-width:\s*450px\)/);
  assert.match(css, /\.generate\s*\{[^}]*width:\s*100%/s);
});

test('Admin control center uses a drawer on tablet widths, not a permanent side rail', async () => {
  const html = await read('public/admin.html');
  const css = await read('public/admin.css');
  assert.match(html, /id="adminNavToggle"/);
  assert.match(css, /@media\s*\(max-width:\s*1000px\)/);
  assert.match(css, /#dashboard\.nav-open\s+#adminNav\s*\{\s*transform:\s*translateX\(0\)/);
});
