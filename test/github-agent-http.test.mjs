import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createGithubClient } from '../src/agent/github-agent.mjs';

// These are explicitly fake GitHub/model fixtures. No real repository is changed.
test('authenticated GitHub agent works without a ZIP and preserves its repository across chat storage', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'github-agent-http-'));
  const token = 'github_pat_TEST_FIXTURE_ONLY_12345678901234567890';
  const head = 'a'.repeat(40), calls = [], providerBodies = [], geminiBodies = [];
  let modelStep = 0;
  const nativeFetch = globalThis.fetch;
  const repo = { full_name: 'fixture/project', default_branch: 'main', private: true, permissions: { pull: true, push: true }, html_url: 'https://github.com/fixture/project' };
  const fixture = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : null;
    const url = new URL(req.url, 'http://fixture');
    calls.push({ method: req.method, path: url.pathname, body });
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/user') return res.end(JSON.stringify({ login: 'fixture', id: 1 }));
    if (url.pathname === '/repos/fixture/project') return res.end(JSON.stringify(repo));
    if (url.pathname === '/repos/fixture/project/branches/main') return res.end(JSON.stringify({ name: 'main', commit: { sha: head } }));
    if (url.pathname === '/repos/fixture/project/contents/README.md') return res.end(JSON.stringify({ type: 'file', path: 'README.md', sha: 'b'.repeat(40), size: 17, encoding: 'base64', content: Buffer.from('# Fixture project\n').toString('base64') }));
    if (url.pathname === '/repos/fixture/project/issues' && req.method === 'POST') { res.statusCode = 201; return res.end(JSON.stringify({ number: 11, title: body.title, html_url: 'https://github.com/fixture/project/issues/11' })); }
    if (url.pathname === '/repos/fixture/project/issues' && req.method === 'GET') return res.end(JSON.stringify([]));
    if (url.pathname === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake-coding-model' }] }));
    if (url.pathname === '/v1/chat/completions') {
      providerBodies.push(body);
      const commandRun = body.messages.some(message => String(message.content || '').includes('shell-fixture'));
      const step = modelStep++;
      let tool;
      if (commandRun && step === 0) tool = { name: 'local_run', arguments: JSON.stringify({ command: "printf 'working\\n'; printf 'failed test\\n' >&2; exit 7" }) };
      if (!commandRun && step === 0) tool = { name: 'github_read_file', arguments: JSON.stringify({ path: 'README.md' }) };
      if (!commandRun && step === 1) tool = { name: 'github_request', arguments: JSON.stringify({ method: 'POST', path: 'issues', body: { title: 'Verified task', body: 'Read the README first.' } }) };
      // Some compatible providers omit IDs: each new round still needs a
      // unique activity/checkpoint ID while deltas share their call index.
      const delta = tool ? { content: 'กำลังตรวจงาน\n', tool_calls: [{ index: 0, type: 'function', function: tool }] } : { content: commandRun ? 'Command failed with exit 7.' : 'Created https://github.com/fixture/project/issues/11' };
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: null }] }) + '\n\n');
      res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    if (url.pathname === '/v1beta/models/fake-coding-model:streamGenerateContent') {
      geminiBodies.push(body);
      const step = modelStep++;
      const parts = step === 0 ? [{ functionCall: { name: 'github_request', args: { path: 'issues', query: JSON.stringify({ state: 'open', per_page: 10 }) } } }]
        : step === 1 ? [{ functionCall: { name: 'github_request', args: { method: 'POST', path: 'issues', body: JSON.stringify({ title: 'Gemini issue', body: 'Verified structured tool arguments.' }) } } }]
        : [{ text: 'GitHub task complete.' }];
      res.setHeader('Content-Type', 'text/event-stream');
      return res.end('data: ' + JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }] }) + '\n\n');
    }
    res.statusCode = 404; res.end(JSON.stringify({ message: 'Unknown fixture route ' + url.pathname }));
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const fixtureBase = `http://127.0.0.1:${fixture.address().port}`;
  globalThis.fetch = (input, options) => {
    const url = String(input);
    return nativeFetch(url.startsWith('https://api.github.com/') ? fixtureBase + url.slice('https://api.github.com'.length) : input, options);
  };
  Object.assign(process.env, { NODE_ENV: 'test', STORAGE_DRIVER: 'file', DATA_DIR: directory, LOCAL_WORKSPACE_DIR: path.join(directory, 'workspaces'),
    SESSION_SECRET: 'test-session-secret-'.repeat(4), DATA_KEY: '', ADMIN_PASSWORD: 'github-http-fixture-password', APP_PASSWORD: '',
    ALLOW_PRIVATE_URLS: '1', LOCAL_RUN_ENABLED: '1', GITHUB_TOKEN: '', NVIDIA_API_KEY: '', RUNPOD_IMAGE_API_KEY: '' });
  const { app, runAgent } = await import('../server.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    globalThis.fetch = nativeFetch;
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => fixture.close(resolve))]);
    await rm(directory, { recursive: true, force: true });
  });
  let cookie = '';
  const request = (url, method = 'GET', body) => nativeFetch(base + url, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal((await request('/api/github')).status, 401);
  assert.equal((await request('/api/github/connect', 'POST', { token })).status, 401);
  const login = await request('/api/auth/admin/login', 'POST', { password: process.env.ADMIN_PASSWORD });
  assert.equal(login.status, 200); cookie = login.headers.get('set-cookie').split(';')[0];
  const connection = await request('/api/github/connect', 'POST', { token, repository: 'https://github.com/fixture/project.git', branch: 'main' });
  assert.equal(connection.status, 200, await connection.clone().text());
  const connectionData = await connection.json();
  assert.equal(connectionData.repository, repo.full_name); assert.equal(connectionData.connected, true);
  assert.equal(JSON.stringify(connectionData).includes(token), false);

  const provider = { id: 'fixture-model', type: 'openai', name: 'Fake model', baseUrl: fixtureBase + '/v1', model: 'fake-coding-model', apiKey: 'fake-provider-key' };
  const saved = await request('/api/settings', 'PUT', { providers: [provider], cur: 0, sys: '', amode: 'local' });
  assert.equal(saved.status, 200); assert.equal((await saved.json()).github.connected, true, 'Provider settings preserve GitHub connection');
  const github = { repository: repo.full_name, branch: 'main' };
  const chat = await request('/api/chat', 'POST', { provider, messages: [{ role: 'user', text: 'Read the README then create an issue for the verified task.' }], agent: 'local', github, runId: 'github-http-fixture-run' });
  const chatText = await chat.text();
  assert.equal(chat.status, 200, chatText);
  const events = chatText.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.some(event => event.error), false, chatText);
  assert.equal(events.filter(event => event.res?.ok).length, 2, chatText);
  const compatibleIds = events.filter(event => event.tool).map(event => event.tool.id);
  assert.equal(new Set(compatibleIds).size, 2, 'Fallback tool IDs remain unique across compatible-provider rounds');
  assert.equal(events.find(event => event.done)?.githubMutations, 1);
  assert.equal(events.find(event => event.done)?.wrote, false, 'Remote mutations must not trigger a local ZIP export');
  assert.equal(calls.filter(call => call.method === 'POST' && call.path.endsWith('/issues')).length, 1);
  assert.ok(providerBodies[0].tools.some(tool => tool.function.name === 'github_commit_files'));
  assert.ok(providerBodies[0].tools.every(tool => tool.function.name.startsWith('github_')));
  assert.equal(JSON.stringify(providerBodies).includes(token), false, 'No GitHub credential reaches the model');
  assert.equal(chatText.includes(token), false);
  assert.ok(providerBodies[1].messages.some(message => message.role === 'tool' && message.content.includes('Fixture project')));

  const chatId = 'a'.repeat(32);
  const putChat = await request('/api/chats/' + chatId, 'PUT', { title: 'GitHub task', history: [], view: [], github, runs: [{ id: 'gh-run', agentMode: 'local', github, status: 'interrupted' }] });
  assert.equal(putChat.status, 200, await putChat.clone().text());
  const restored = await (await request('/api/chats/' + chatId)).json();
  assert.deepEqual(restored.github, github); assert.deepEqual(restored.runs[0].github, github);

  // Exercise the real runner-to-SSE wiring, not just the runner helper.
  modelStep = 0;
  const commandEvents = [];
  await runAgent({ p: { type: 'openai', base: fixtureBase + '/v1', model: 'fake-coding-model', key: 'fake-provider-key' }, system: '',
    messages: [{ role: 'user', text: 'shell-fixture' }], mode: 'local', ctx: { login: 'fixture-shell', workspaceLogin: 'fixture-shell' },
    signal: new AbortController().signal, send: event => commandEvents.push(event) });
  const commandResult = commandEvents.find(event => event.res)?.res;
  assert.equal(commandResult?.ok, false); assert.equal(commandResult.exitCode, 7); assert.equal(commandResult.status, 'failed');
  assert.ok(commandEvents.some(event => event.toolProgress?.output.includes('working')));
  assert.ok(commandEvents.some(event => event.toolProgress?.stream === 'stderr'));

  // Gemini advertises free-form JSON request fields as strings. Exercise the
  // actual schema converter, stream parser, and tool dispatcher together.
  modelStep = 0;
  const geminiEvents = [];
  await runAgent({ p: { type: 'gemini', base: fixtureBase + '/v1beta', model: 'fake-coding-model', key: 'fake-provider-key' }, system: '',
    messages: [{ role: 'user', text: 'List open issues and create the requested issue.' }], mode: 'local',
    ctx: { login: 'fixture-gemini', github: { client: createGithubClient({ token }), repository: repo.full_name, branch: 'main' } },
    signal: new AbortController().signal, send: event => geminiEvents.push(event) });
  const declaration = geminiBodies[0].tools[0].functionDeclarations.find(tool => tool.name === 'github_request');
  assert.equal(declaration.parameters.properties.body.type, 'string');
  assert.equal(declaration.parameters.properties.query.type, 'string');
  assert.equal(geminiEvents.filter(event => event.res?.ok).length, 2, JSON.stringify(geminiEvents));
  const toolIds = geminiEvents.filter(event => event.tool).map(event => event.tool.id);
  assert.equal(new Set(toolIds).size, toolIds.length, 'Tool IDs remain unique across Gemini rounds');
  assert.equal(calls.find(call => call.body?.title === 'Gemini issue')?.body.body, 'Verified structured tool arguments.');
  assert.equal(JSON.stringify(geminiBodies).includes(token), false);

  await new Promise(resolve => setTimeout(resolve, 650));
  const database = await readFile(path.join(directory, 'db.json'), 'utf8');
  assert.equal(database.includes(token), false, 'Stored GitHub credentials are encrypted');
});
