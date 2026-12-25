import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerGithubRoutes, githubToken, verifyGithubTarget } from '../src/agent/github-settings.mjs';

const credential = 'fixture-opaque-github-credential-12345';

async function setup(t, { settings = {}, env = {}, client: overrides = {}, capabilities = {} } = {}) {
  let stored = structuredClone(settings);
  const calls = [], saved = [];
  const client = {
    async verifyConnection() { calls.push({ action: 'verify' }); return { account: { login: 'octocat' } }; },
    async repository(repository) {
      calls.push({ action: 'repository', repository });
      return { full_name: repository, default_branch: 'main', permissions: { pull: true, push: true } };
    },
    async request(method, endpoint, options) {
      calls.push({ action: 'request', method, endpoint, options });
      if (endpoint.endsWith('/branches')) return { data: [{ name: 'main', commit: { sha: 'abc123' }, protected: true }], pagination: { next: null } };
      return { data: { name: decodeURIComponent(endpoint.split('/').at(-1)), commit: { sha: 'abc123' } } };
    },
    async listRepositories(options) {
      calls.push({ action: 'listRepositories', options });
      return { data: [{ full_name: 'octocat/private-project', private: true, default_branch: 'main', permissions: { push: true }, irrelevant: 'not-public' }], pagination: { next: 2 } };
    },
    ...overrides
  };
  const app = express();
  app.use(express.json());
  // Authentication is provided by server.js; this harness exercises route behavior.
  app.use((req, res, next) => { req.login = 'shared'; next(); });
  registerGithubRoutes(app, {
    env, ...capabilities,
    loadSettings: async () => structuredClone(stored),
    saveSettings: async (login, value) => { assert.equal(login, 'shared'); stored = structuredClone(value); saved.push(structuredClone(value)); },
    clientFactory: options => { calls.push({ action: 'client', token: options.token }); return client; }
  });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    calls, saved,
    state: () => structuredClone(stored),
    setState: value => { stored = structuredClone(value); },
    async request(route, method = 'GET', body) {
      const response = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    }
  };
}

test('connect verifies account and selected branch, preserves settings, and never returns the credential', async t => {
  const original = { providers: [{ id: 'model', apiKey: 'provider-key' }], cur: 0, sys: 'project instructions', amode: 'auto' };
  const fixture = await setup(t, { settings: original, capabilities: { isWorker: true, localRunEnabled: false } });
  const response = await fixture.request('/api/github/connect', 'POST', { token: credential, repository: 'https://github.com/octocat/project.git', branch: 'feature/work' });
  assert.equal(response.status, 200);
  assert.equal(response.body.connected, true);
  assert.equal(response.body.login, 'octocat');
  assert.equal(response.body.repository, 'octocat/project');
  assert.equal(response.body.branch, 'feature/work');
  assert.equal(response.body.capabilities.runtime, 'cloudflare-worker');
  assert.equal(response.body.capabilities.localShell, false);
  assert.equal(fixture.state().github.token, credential);
  for (const name of Object.keys(original)) assert.deepEqual(fixture.state()[name], original[name]);
  assert.ok(fixture.calls.some(call => call.action === 'verify'));
  assert.ok(fixture.calls.some(call => call.endpoint === '/repos/octocat/project/branches/feature%2Fwork'));
  const status = await fixture.request('/api/github');
  assert.equal(status.body.connected, true);
  for (const body of [response.body, status.body]) {
    assert.ok(!JSON.stringify(body).includes(credential));
    assert.equal('token' in body, false);
    assert.equal('apiKey' in body, false);
  }
});

test('failed verification does not save credentials or return secrets in error metadata', async t => {
  const fixture = await setup(t, { settings: { sys: 'unchanged' }, client: {
    async verifyConnection() { throw Object.assign(new Error(`GitHub rejected ${credential}`), { status: 401, code: credential, outcome: credential }); }
  } });
  const response = await fixture.request('/api/github/connect', 'POST', { token: credential });
  assert.equal(response.status, 401);
  assert.equal(fixture.saved.length, 0);
  assert.deepEqual(fixture.state(), { sys: 'unchanged' });
  assert.ok(!JSON.stringify(response.body).includes(credential));
  assert.match(response.body.error, /REDACTED/);
});

test('invalid repository and branch names are rejected without replacing a working connection', async t => {
  const original = { github: { token: credential, repository: 'octocat/old', branch: 'main', login: 'octocat' } };
  const fixture = await setup(t, { settings: original });
  for (const repository of ['../project', 'https://evil.example/octocat/project', 'octocat/project/../../secret']) {
    const response = await fixture.request('/api/github/repository', 'PATCH', { repository });
    assert.equal(response.status, 400, repository);
  }
  for (const branch of ['../main', 'bad branch', 'feature^', 'topic/.hidden', '@']) {
    const response = await fixture.request('/api/github/repository', 'PATCH', { repository: 'octocat/project', branch });
    assert.equal(response.status, 400, branch);
  }
  assert.equal(fixture.saved.length, 0);
  assert.deepEqual(fixture.state(), original);
});

test('repository selection verifies accessibility and defaults to its actual default branch', async t => {
  const original = { providers: [{ id: 'kept' }], github: { token: credential, repository: 'octocat/old', branch: 'main', login: 'octocat' } };
  const fixture = await setup(t, { settings: original, client: {
    async repository(repository) {
      if (repository === 'octocat/inaccessible') throw Object.assign(new Error('Not Found'), { status: 404 });
      return { default_branch: 'develop', permissions: { pull: true, push: false } };
    }
  } });
  const missing = await fixture.request('/api/github/repository', 'PATCH', { repository: 'octocat/inaccessible' });
  assert.equal(missing.status, 404);
  assert.deepEqual(fixture.state(), original);
  const selected = await fixture.request('/api/github/repository', 'PATCH', { repository: 'octocat/next' });
  assert.equal(selected.status, 200);
  assert.equal(selected.body.branch, 'develop');
  assert.equal(selected.body.permissions.push, false);
  assert.equal(fixture.state().github.token, credential);
  assert.deepEqual(fixture.state().providers, original.providers);
});

test('repository and branch lists return pagination and useful metadata without credentials', async t => {
  const fixture = await setup(t, { settings: { github: { token: credential, repository: 'octocat/private-project', branch: 'main' } } });
  const repositories = await fixture.request('/api/github/repositories?page=2');
  assert.equal(repositories.status, 200);
  assert.deepEqual(repositories.body.repositories, [{ full_name: 'octocat/private-project', private: true, default_branch: 'main', permissions: { push: true } }]);
  assert.deepEqual(repositories.body.pagination, { next: 2 });
  assert.equal(fixture.calls.find(call => call.action === 'listRepositories').options.page, 2);
  const branches = await fixture.request('/api/github/branches');
  assert.equal(branches.status, 200);
  assert.deepEqual(branches.body.branches, [{ name: 'main', sha: 'abc123', protected: true }]);
  assert.ok(!JSON.stringify([repositories.body, branches.body]).includes(credential));
});

test('disconnect removes saved credentials and disables environment-token fallback', async t => {
  const env = { GITHUB_TOKEN: 'environment-fixture-credential' };
  const fixture = await setup(t, { settings: { sys: 'keep', github: { token: credential, repository: 'octocat/project' } }, env });
  const disconnected = await fixture.request('/api/github', 'DELETE');
  assert.equal(disconnected.status, 200);
  assert.equal(disconnected.body.connected, false);
  assert.equal(disconnected.body.source, null);
  assert.equal(githubToken(fixture.state(), env), '');
  assert.equal(fixture.state().sys, 'keep');
  assert.ok(!JSON.stringify(fixture.state()).includes(credential));
  const listed = await fixture.request('/api/github/repositories');
  assert.equal(listed.status, 409);
  assert.equal(fixture.calls.length, 0);
  assert.equal((await fixture.request('/api/github')).body.connected, false);
});

test('connecting preserves unrelated provider edits made during verification', async t => {
  let fixture;
  fixture = await setup(t, { settings: { providers: [{ id: 'before' }], sys: 'old' }, client: {
    async verifyConnection() { fixture.setState({ providers: [{ id: 'new-provider' }], sys: 'latest instructions' }); return { account: { login: 'octocat' } }; }
  } });
  const response = await fixture.request('/api/github/connect', 'POST', { token: credential });
  assert.equal(response.status, 200);
  assert.deepEqual(fixture.state().providers, [{ id: 'new-provider' }]);
  assert.equal(fixture.state().sys, 'latest instructions');
  assert.equal(fixture.state().github.token, credential);
});

test('disconnect during connection verification wins over stale connection completion', async t => {
  let fixture;
  fixture = await setup(t, { settings: { github: { token: credential } }, client: {
    async verifyConnection() {
      const disconnected = await fixture.request('/api/github', 'DELETE');
      assert.equal(disconnected.status, 200);
      return { account: { login: 'octocat' } };
    }
  } });
  const response = await fixture.request('/api/github/connect', 'POST', { token: credential });
  assert.equal(response.status, 409);
  assert.equal(githubToken(fixture.state()), '');
  assert.equal((await fixture.request('/api/github')).body.connected, false);
});

test('an explicitly empty repository connects on its default branch for the first commit', async t => {
  const fixture = await setup(t, { client: {
    async request(method, endpoint) {
      if (endpoint.endsWith('/branches/main')) throw Object.assign(new Error('Branch not found'), { status: 404 });
      if (endpoint.endsWith('/commits')) throw Object.assign(new Error('Git Repository is empty.'), { status: 409 });
      throw new Error('Unexpected API request');
    }
  } });
  const response = await fixture.request('/api/github/connect', 'POST', { token: credential, repository: 'octocat/empty' });
  assert.equal(response.status, 200);
  assert.equal(response.body.connected, true);
  assert.equal(response.body.empty, true);
  assert.equal(response.body.branch, 'main');
  assert.equal(response.body.defaultBranch, 'main');
  assert.equal(fixture.state().github.empty, true);
});

test('a missing branch in a populated repo is rejected and does not change saved selection', async t => {
  const original = { github: { token: credential, repository: 'octocat/project', branch: 'main' } };
  const fixture = await setup(t, { settings: original, client: {
    async request(method, endpoint) {
      if (endpoint.includes('/branches/')) throw Object.assign(new Error('Branch not found'), { status: 404 });
      if (endpoint.endsWith('/commits')) return { data: [{ sha: 'a'.repeat(40) }] };
      throw new Error('Unexpected API request');
    }
  } });
  const response = await fixture.request('/api/github/repository', 'PATCH', { repository: 'octocat/project', branch: 'missing' });
  assert.equal(response.status, 404);
  assert.deepEqual(fixture.state(), original);
});

test('empty target verification preserves metadata and never hides permission failures or custom branch mistakes', async () => {
  const metadata = { full_name: 'octocat/empty', default_branch: 'main', permissions: { push: true } };
  const client = {
    async repository() { return metadata; },
    async request(method, endpoint) {
      if (endpoint.includes('/branches/')) throw Object.assign(new Error('Branch not found'), { status: 404 });
      return { data: [] };
    }
  };
  const target = await verifyGithubTarget(client, 'octocat/empty');
  assert.equal(target.empty, true);
  assert.equal(target.metadata, metadata);
  await assert.rejects(verifyGithubTarget(client, 'octocat/empty', 'typo'), { status: 404 });
  client.request = async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); };
  await assert.rejects(verifyGithubTarget(client, 'octocat/empty'), { status: 403 });
});

test('connecting a different repository uses its default branch rather than the previous repository branch', async t => {
  const fixture = await setup(t, { settings: { github: { token: credential, repository: 'octocat/old', branch: 'old-feature' } } });
  const response = await fixture.request('/api/github/connect', 'POST', { repository: 'octocat/new' });
  assert.equal(response.status, 200);
  assert.equal(response.body.branch, 'main');
  assert.ok(fixture.calls.some(call => call.endpoint === '/repos/octocat/new/branches/main'));
  assert.ok(!fixture.calls.some(call => call.endpoint?.includes('old-feature')));
});
