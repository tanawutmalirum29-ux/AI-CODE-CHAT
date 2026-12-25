import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { getAppVersionInfo } from '../src/runtime/app-version.js';

test('runtime version is read from the deployed package.json', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const info = getAppVersionInfo();
  assert.equal(info.name, pkg.name);
  assert.equal(info.version, pkg.version);
  assert.match(info.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(info.buildId === null || /^[a-zA-Z0-9._-]{1,12}$/.test(info.buildId));
});

test('runtime version endpoint is implemented as a no-cache public metadata route', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /app\.get\(['"]\/api\/meta\/version['"]/);
  assert.match(server, /Cache-Control['"]:\s*'no-store, no-cache, must-revalidate, proxy-revalidate'/);
  assert.match(server, /getAppVersionInfo\(\)/);
});

test('static UI version matches package version and displays a server-check badge', async () => {
  const [pkg, html] = await Promise.all([
    readFile(new URL('../package.json', import.meta.url), 'utf8').then(JSON.parse),
    readFile(new URL('../public/index.html', import.meta.url), 'utf8')
  ]);
  assert.match(html, new RegExp(`<meta\\s+name=\"app-version\"\\s+content=\"${pkg.version.replaceAll('.', '\\.')}\">`));
  assert.match(html, /id=\"appVersion\"/);
  assert.match(html, /api\/meta\/version/);
});
