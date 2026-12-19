// Browser acceptance checks with an explicit simulated API; no real provider or GitHub writes.
// Run: node scripts/check-agent-ui.mjs (requires Playwright and Chromium).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES].filter(Boolean) }));
const root = fileURLToPath(new URL('..', import.meta.url));
const artifacts = process.env.AICC_UI_ARTIFACT_DIR || await mkdtemp(path.join(tmpdir(), 'aicc-agent-ui-'));
await mkdir(artifacts, { recursive: true });
const fixtureToken = 'github_pat_browser_test_fixture_only';
const githubTarget = { repository: 'example/coding-project', branch: 'feature/agent-workflow' };
const capabilities = { github: true, localShell: false, runtime: 'cloudflare-worker', remoteChecks: 'github-actions', continuousTools: true };
let github = { connected: false, capabilities }, chatCount = 0;
const chats = new Map(), requests = [], bodies = [];
const settings = { providers: [{ id: 'fixture', name: 'Test model', type: 'openai', baseUrl: 'https://example.invalid/v1', model: 'test-model', models: ['test-model'], hasKey: true }], cur: 0, amode: 'local', sys: 'Test fixture' };
const json = (res, value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) {
      let body = ''; for await (const chunk of req) body += chunk;
      const input = body ? JSON.parse(body) : {};
      requests.push({ method: req.method, path: url.pathname, body: input });
      if (url.pathname === '/api/me') return json(res, { loggedIn: true, login: 'test-admin', admin: true });
      if (['/api/settings','/api/providers/reconcile'].includes(url.pathname)) return json(res, settings);
      if (url.pathname === '/api/meta/version') return json(res, { version: '1.57.0', name: 'AI Code Chat' });
      if (url.pathname === '/api/github/connect' || url.pathname === '/api/github/repository') {
        github = { connected: true, login: 'example', repository: input.repository, branch: input.branch || 'main', defaultBranch: 'main', permissions: { pull: true, push: true }, verifiedAt: Date.now(), capabilities };
        return json(res, github);
      }
      if (url.pathname === '/api/github') { if (req.method === 'DELETE') github = { connected: false, capabilities }; return json(res, github); }
      if (url.pathname === '/api/github/repositories') return json(res, { repositories: [{ full_name: githubTarget.repository, default_branch: 'main' }], pagination: null });
      if (url.pathname === '/api/github/branches') return json(res, { branches: [{ name: githubTarget.branch }, { name: 'main', protected: true }] });
      if (url.pathname === '/api/projects') return json(res, { projects: [] });
      if (url.pathname === '/api/local/status') return json(res, { files: [] });
      if (url.pathname === '/api/chats') return json(res, [...chats.values()].map(chat => ({ id: chat.id, title: chat.title, updated: chat.updated })));
      if (url.pathname.startsWith('/api/chats/')) {
        const id = url.pathname.split('/').at(-1);
        if (req.method === 'PUT') { chats.set(id, input); return json(res, { ok: true }); }
        return json(res, chats.get(id) || {});
      }
      if (url.pathname === '/api/chat') {
        bodies.push(input); chatCount++;
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
        const emit = event => res.write(JSON.stringify(event) + '\n');
        emit({ activity: 'preparing_context', detail: `${githubTarget.repository} · ${githubTarget.branch}` });
        emit({ meter: { attempted: 1, completed: 1, failed: 0, cancelled: 0, unknown: 0, retries: 0 } });
        if (chatCount === 1) {
          emit({ t: 'กำลังตรวจ Repository และ Branch ที่เลือก ก่อนแก้ไขไฟล์ที่เกี่ยวข้อง\n\n' });
          emit({ tool: { id: 'read', name: 'github_read_file', sum: 'src/app.js · feature/agent-workflow' } });
          emit({ res: { id: 'read', ok: true, out: 'Read src/app.js at verified branch HEAD.' } });
          emit({ t: 'พบจุดที่ต้องแก้แล้ว กำลังบันทึก Commit และตรวจผลจาก GitHub Actions\n\n' });
          emit({ tool: { id: 'commit', name: 'github_commit_files', sum: 'src/app.js · improve agent feedback' } });
          emit({ res: { id: 'commit', ok: true, out: 'Commit created: example-commit', changes: [{ path: 'src/app.js', kind: 'modified', additions: 2, deletions: 1, patch: '--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1,2 @@\n-oldStatus();\n+renderActivity();\n+showToolResult();' }] } });
          emit({ tool: { id: 'checks', name: 'github_request', sum: 'GET /repos/example/coding-project/actions/runs' } });
          emit({ toolProgress: { id: 'checks', output: 'Reading check results…\n', stream: 'stdout' } });
          emit({ res: { id: 'checks', ok: false, out: 'Workflow reported a failing test. Inspect the job log before proceeding.' } });
          emit({ tool: { id: 'uncertain', name: 'github_request', sum: 'POST /repos/example/coding-project/pulls' } });
          emit({ res: { id: 'uncertain', ok: false, status: 'unknown', out: 'Network disconnected after request was sent. Verify the pull request before retrying.' } });
          emit({ error: 'ยังยืนยันผล Pull request ไม่ได้ ตรวจสถานะบน GitHub ก่อนทำซ้ำ' });
          return res.end();
        }
        emit({ t: 'กำลังตรวจสอบผลการทำงานเดิมใน Repository และ Branch เดิม\n\n' });
        emit({ tool: { id: 'pending', name: 'github_request', sum: 'GET /repos/example/coding-project/pulls' } });
        const heartbeat = setInterval(() => emit({ ping: true }), 1000);
        res.on('close', () => clearInterval(heartbeat));
        return;
      }
      if (url.pathname === '/api/models') return json(res, { models: ['test-model'] });
      if (url.pathname === '/api/prompts') return json(res, []);
      if (url.pathname === '/api/studio/items') return json(res, { items: [], threads: [] });
      return json(res, {});
    }
    const route = url.pathname === '/admin/coding' || url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.resolve(root, 'public', '.' + route);
    if (!file.startsWith(path.join(root, 'public') + path.sep)) { res.writeHead(403); return res.end(); }
    const content = await readFile(file);
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': mime }); res.end(content);
  } catch (error) { json(res, { error: error.message }, 500); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, ...(process.env.AICC_CHROMIUM_PATH ? { executablePath: process.env.AICC_CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); process.stderr.write(`Browser error: ${error.message}\n`); });
  await page.goto(`${origin}/admin/coding`);
  await page.locator('#projectPaneBtn').click();
  await page.locator('[data-repository]').fill('https://github.com/example/coding-project.git');
  await page.locator('[data-branch]').fill(githubTarget.branch);
  await page.locator('[data-token]').fill(fixtureToken);
  await page.locator('[data-connect]').click();
  try { await page.waitForFunction(() => document.querySelector('[data-message]')?.textContent.includes('พร้อมทำงาน'), null, { timeout: 10000 }); }
  catch (error) { process.stderr.write(`Connect status: ${await page.locator('[data-message]').innerText()}\nAPI calls: ${requests.map(request => request.method + ' ' + request.path).join(', ')}\n`); throw error; }
  assert.equal(await page.locator('[data-token]').inputValue(), '');
  assert.match(await page.locator('#workspaceTarget').innerText(), /example\/coding-project/);
  assert.match(await page.locator('[data-capabilities]').innerText(), /ไม่มี Terminal/);
  const storage = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  assert.ok(!storage.includes(fixtureToken), 'token must never enter browser storage');
  await page.locator('#msg').fill('ปรับปรุงงาน GitHub และแสดงความคืบหน้าให้ชัดเจน');
  await page.locator('#send').click();
  await page.locator('.tool.unknown').waitFor();
  await page.waitForFunction(() => document.querySelector('#send')?.textContent === 'ส่ง');
  assert.deepEqual(bodies[0].github, githubTarget);
  assert.equal(bodies[0].projectId, null);
  assert.equal(await page.locator('.tool.err').count(), 1);
  assert.equal(await page.locator('.tool.unknown').count(), 1);
  assert.equal(await page.locator('.tool-spin').count(), 0);
  assert.equal((await page.locator('#log').innerText()).split('กำลังตรวจ Repository และ Branch ที่เลือก').length - 1, 1);
  assert.ok(!requests.some(request => request.path === '/api/local/export'), 'GitHub work must not export an unrelated ZIP');
  await page.locator('[data-repository]').fill('other/unrelated'); // Unapplied field must never redirect Resume.
  await page.locator('#msg').fill('ต่อ');
  await page.locator('#send').click();
  await page.locator('.tool.run').waitFor();
  assert.deepEqual(bodies[1].github, githubTarget);
  assert.equal(bodies[1].projectId, null);
  assert.deepEqual(requests.filter(request => request.path === '/api/github/repository').at(-1).body, githubTarget);
  await page.locator('#send').click();
  await page.locator('.tool.cancelled').waitFor();
  await page.waitForFunction(() => document.querySelector('#send')?.textContent === 'ส่ง');
  const lastStored = [...chats.values()].at(-1);
  assert.deepEqual(lastStored.github, githubTarget);
  assert.ok(!JSON.stringify(lastStored).includes(fixtureToken), 'token must never enter saved chat');
  await page.reload();
  await page.locator('.tool.cancelled').waitFor();
  assert.match(await page.locator('#workspaceTarget').innerText(), /feature\/agent-workflow/);
  assert.equal(await page.locator('.tool-spin').count(), 0);
  for (const [name, width, height] of [['desktop',1440,1000],['tablet',820,1180],['mobile',390,844]]) {
    await page.setViewportSize({ width, height });
    await page.locator('.tool.unknown').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(artifacts, `agent-${name}-checks.png`), animations: 'disabled' });
    await page.locator('#log').evaluate(element => { element.scrollTop = element.scrollHeight; });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: no horizontal page overflow`);
    const composer = await page.locator('#in').boundingBox();
    assert.ok(composer && composer.y + composer.height <= height + 1, `${name}: composer stays reachable`);
    await page.screenshot({ path: path.join(artifacts, `agent-${name}.png`), animations: 'disabled' });
    if (name !== 'desktop') {
      await page.locator('#workspaceTarget button').click();
      await page.locator('[data-repository]').waitFor({ state: 'visible' });
      await page.waitForFunction(() => document.querySelector('#codingNav').getBoundingClientRect().left >= -1);
      await page.screenshot({ path: path.join(artifacts, `github-${name}.png`), animations: 'disabled' });
      await page.locator('#codingNavClose').click();
    }
  }
  assert.deepEqual(errors, [], 'browser must have no runtime errors');
  process.stdout.write(`Browser acceptance passed: GitHub connect, token handling, source binding, streamed tool states, exact-target resume, persisted reopen, and 390/820/1440 px layouts. Simulated APIs only. Screenshots: ${artifacts}\n`);
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
