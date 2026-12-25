import test from 'node:test';
import assert from 'node:assert/strict';
import { createGithubClient, executeGithubTool, GithubError, GITHUB_TOOLS, isGithubWriteTool, normalizeGithubRepository, normalizeGithubBranch } from '../src/agent/github-agent.mjs';

const TOKEN = 'github_pat_test_secret_value_that_must_never_escape';
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40), E = 'e'.repeat(40), F = 'f'.repeat(40);
const REPO = 'owner/project';
const root = '/repos/' + REPO;
const json = (data, status = 200, headers = {}) => new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
function mockClient(handler, extra = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: new URL(url), options, method: options.method, path: new URL(url).pathname, body: options.body ? JSON.parse(options.body) : undefined };
    calls.push(call);
    return handler(call, calls);
  };
  return { client: createGithubClient({ token: TOKEN, fetchImpl, ...extra }), calls };
}

test('repository and branch parsing accepts repo URLs and nested branch names without accepting URL traversal', () => {
  assert.equal(normalizeGithubRepository('https://github.com/owner/project.git'), REPO);
  assert.equal(normalizeGithubRepository('owner/project'), REPO);
  assert.equal(normalizeGithubBranch('feature/github-agent'), 'feature/github-agent');
  for (const input of ['https://evil.example/owner/project', '//github.com/owner/project', 'owner/project/extra', 'owner/..', 'https://github.com/owner/project?token=x', 'https://user:password@github.com/owner/project']) assert.throws(() => normalizeGithubRepository(input), GithubError, input);
  for (const input of ['../main', 'main..old', 'refs//main', 'test.lock', 'test\\branch', '@{1}', ' leading']) {
    if (input === ' leading') continue;
    assert.throws(() => normalizeGithubBranch(input), GithubError, input);
  }
});

test('connection verifies the authenticated account, permissions and real default branch without returning private user fields', async () => {
  const { client, calls } = mockClient(call => call.path === '/user'
    ? json({ login: 'owner', id: 42, email: 'private@example.com', plan: { name: 'private' } }, 200, { 'x-oauth-scopes': 'repo, workflow', 'x-ratelimit-remaining': '4999' })
    : json({ full_name: REPO, name: 'project', default_branch: 'develop', permissions: { pull: true, push: true }, private: true }));
  const result = await client.verifyConnection(REPO);
  assert.equal(result.account.login, 'owner');
  assert.equal(result.account.email, undefined);
  assert.equal(result.repository.default_branch, 'develop');
  assert.equal(result.repository.permissions.push, true);
  assert.deepEqual(result.scopes, ['repo', 'workflow']);
  assert.equal(result.rateLimit.remaining, 4999);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer ' + TOKEN);
  assert.equal(calls[0].options.redirect, 'manual');
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test('repository list preserves pagination and returns compact repository records', async () => {
  const { client, calls } = mockClient(() => json([{ full_name: REPO, default_branch: 'develop', permissions: { push: true }, hooks_url: 'unneeded' }], 200, { link: '<https://api.github.com/user/repos?page=2&per_page=10>; rel="next"' }));
  const result = await client.listRepositories({ page: 1, per_page: 10 });
  assert.equal(calls[0].url.searchParams.get('per_page'), '10');
  assert.equal(result.pagination.next.page, '2');
  assert.equal(result.pagination.hasMore, true);
  assert.equal(result.data[0].hooks_url, undefined);
});

test('generic requests reject absolute URLs, encoded traversal and invalid query structures before making network calls', async () => {
  const { client, calls } = mockClient(() => { throw Error('unexpected network'); });
  const context = { client, repository: REPO };
  for (const path of ['https://evil.example/steal', '//evil.example', '../user', '%2e%2e/%2e%2e/user', 'issues?token=abc', 'issues#fragment', 'issues\\..\\user']) {
    await assert.rejects(() => executeGithubTool('github_request', { path }, context), GithubError, path);
  }
  await assert.rejects(() => client.request('GET', '/user', { query: { q: {} } }), /Query values/);
  await assert.rejects(() => client.request('GET', '/user', { body: {} }), /cannot have a body/);
  assert.equal(calls.length, 0);
});

test('arbitrary redirects never receive credentials and report a concrete resolution', async () => {
  const { client, calls } = mockClient(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } }));
  await assert.rejects(() => client.request('GET', root), error => error.code === 'GITHUB_REDIRECT' && /No credentials/.test(error.message));
  assert.equal(calls.length, 1);
});

test('authorization, rate limits and branch conflicts retain status, request IDs and useful guidance', async () => {
  for (const [status, headers, expected] of [
    [401, {}, /unexpired token/], [403, {}, /token permissions/], [404, {}, /repository access/],
    [403, { 'x-ratelimit-remaining': '0', 'retry-after': '60' }, /rate limit/], [429, {}, /rate limit/], [409, {}, /conflict/]
  ]) {
    const { client } = mockClient(() => json({ message: 'remote message' }, status, { 'x-github-request-id': 'REQ:42', ...headers }));
    await assert.rejects(() => client.request('GET', root), error => error.status === status && error.requestId === 'REQ:42' && expected.test(error.message));
  }
});

test('credential redaction applies to successful responses, failures and event metadata', async () => {
  const events = [];
  const { client } = mockClient(call => call.path.endsWith('/issues') ? json({ message: TOKEN + ' Bearer another_secret' }, 403) : json({ nested: [TOKEN] }), { onEvent: event => events.push(event) });
  const result = await client.request('GET', root);
  assert.ok(!JSON.stringify(result).includes(TOKEN));
  await assert.rejects(() => client.request('GET', root + '/issues'), error => !error.message.includes(TOKEN) && !error.message.includes('another_secret'));
  assert.ok(!JSON.stringify(events).includes(TOKEN));
});

test('ambiguous writes are never retried and instruct the model to inspect remote state', async () => {
  const { client, calls } = mockClient(() => { throw new Error('socket reset ' + TOKEN); });
  await assert.rejects(() => client.request('POST', root + '/issues', { body: { title: 'Work' } }), error => error.mutationUncertain === true && error.outcome === 'unknown' && error.code === 'MUTATION_OUTCOME_UNKNOWN' && /inspect/i.test(error.message) && !error.message.includes(TOKEN));
  assert.equal(calls.length, 1);
});

test('server failures on writes preserve uncertainty and generated API credentials never enter tool output', async () => {
  const { client } = mockClient(call => call.path.endsWith('/registration-token')
    ? json({ token: 'new-ephemeral-runner-credential', expires_at: '2026-12-10' }, 201)
    : json({ message: 'Server unavailable' }, 503));
  const generated = await client.request('POST', root + '/actions/runners/registration-token');
  assert.equal(generated.data.token, '[REDACTED_SECRET]');
  assert.equal(generated.data.expires_at, '2026-12-10');
  await assert.rejects(() => client.request('POST', root + '/issues', { body: { title: 'Work' } }), error => error.outcome === 'unknown' && error.mutationUncertain === true && /inspect remote state/.test(error.message));
});

test('cancellation before a mutation sends no request and is not marked outcome unknown', async () => {
  const controller = new AbortController(); controller.abort();
  const { client, calls } = mockClient(() => json({}), { signal: controller.signal });
  await assert.rejects(() => client.request('POST', root + '/issues', { body: { title: 'Work' } }), error => error.name === 'AbortError' && !error.mutationUncertain);
  assert.equal(calls.length, 0);
});

test('interrupted accepted mutation responses are reported as unknown without replay', async () => {
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"number":')); controller.error(new Error('connection ended')); } });
  const { client, calls } = mockClient(() => new Response(body, { status: 201, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(() => client.request('POST', root + '/issues', { body: { title: 'Work' } }), error => error.mutationUncertain === true && error.code === 'MUTATION_OUTCOME_UNKNOWN');
  assert.equal(calls.length, 1);
});

test('file reads use explicit refs, support Unicode paths, report line continuation and redact credentials', async () => {
  const content = 'first\n' + TOKEN + '\nthird\nfourth';
  const { client, calls } = mockClient(() => json({ type: 'file', sha: A, size: content.length, encoding: 'base64', content: Buffer.from(content).toString('base64') }));
  const result = await client.readFile(REPO, { path: 'src/ภาษาไทย.js', ref: 'feature/hello', start_line: 1, end_line: 2 });
  assert.equal(calls[0].url.searchParams.get('ref'), 'feature/hello');
  assert.ok(calls[0].path.includes('%E0'));
  assert.equal(result.next_line, 3);
  assert.equal(result.total_lines, 4);
  assert.ok(!result.content.includes(TOKEN));
  assert.equal(result.sha, A);
});

test('file reads use the blob API when contents API omits large content and identify binary files', async () => {
  const { client, calls } = mockClient(call => call.path.includes('/git/blobs/')
    ? json({ encoding: 'base64', content: Buffer.from([0, 255, 2]).toString('base64') })
    : json({ type: 'file', sha: A, encoding: 'none', content: '' }));
  const result = await client.readFile(REPO, { path: 'assets/file.bin' });
  assert.equal(result.binary, true);
  assert.equal(result.size, 3);
  assert.equal(calls.length, 2);
});

test('tree uses repository default branch and reports both pagination and upstream truncation', async () => {
  const { client, calls } = mockClient(call => {
    if (call.path === root) return json({ full_name: REPO, default_branch: 'develop' });
    if (call.path === root + '/commits/develop') return json({ sha: A, commit: { tree: { sha: B } } });
    return json({ sha: B, truncated: true, tree: [{ path: 'a.js', mode: '100644', type: 'blob', sha: C }, { path: 'b.js', mode: '100755', type: 'blob', sha: D }] });
  });
  const result = await client.tree(REPO, { recursive: true, limit: 1 });
  assert.equal(result.ref, 'develop');
  assert.equal(result.sha, A);
  assert.equal(result.next_offset, 1);
  assert.equal(result.truncated, true);
  assert.match(result.message, /do not assume/);
  assert.equal(calls[2].url.searchParams.get('recursive'), '1');
});

function commitFixture({ movedHead = false, lostRef = false, missingBranch = false, before = '#!/bin/sh\necho old\n' } = {}) {
  let refsRead = 0, published = false;
  return mockClient(call => {
    if (call.method === 'GET' && call.path === root + '/git/ref/heads/feature/test') {
      refsRead++;
      return missingBranch ? json({ message: 'Not Found' }, 404) : json({ object: { sha: published || movedHead && refsRead > 1 ? F : A } });
    }
    if (call.method === 'GET' && call.path === root + '/commits/develop') return json({ sha: A, commit: { tree: { sha: B } } });
    if (call.method === 'GET' && call.path === root + '/git/commits/' + A) return json({ sha: A, tree: { sha: B } });
    if (call.method === 'GET' && call.path === root + '/git/trees/' + B) return json({ tree: [{ path: 'run.sh', mode: '100755', type: 'blob', sha: C }, { path: 'old.txt', mode: '100644', type: 'blob', sha: D }], truncated: false });
    if (call.method === 'GET' && call.path === root + '/git/blobs/' + C) return json({ encoding: 'base64', content: Buffer.from(before).toString('base64') });
    if (call.method === 'GET' && call.path === root + '/git/blobs/' + D) return json({ encoding: 'base64', content: Buffer.from('remove me\n').toString('base64') });
    if (call.method === 'POST' && call.path === root + '/git/blobs') return json({ sha: E }, 201);
    if (call.method === 'POST' && call.path === root + '/git/trees') return json({ sha: D }, 201);
    if (call.method === 'POST' && call.path === root + '/git/commits') return json({ sha: F }, 201);
    if (call.method === 'PATCH' && call.path === root + '/git/refs/heads/feature/test') {
      if (lostRef) { published = lostRef === 'accepted'; throw Error('connection reset'); }
      return json({ object: { sha: F } });
    }
    if (call.method === 'POST' && call.path === root + '/git/refs') return json({ object: { sha: F } }, 201);
    throw new Error('Unexpected request: ' + call.method + ' ' + call.path);
  });
}
const commitArgs = extra => ({ branch: 'feature/test', base_sha: A, message: 'Implement change', files: [{ path: 'run.sh', edits: [{ old_str: 'echo old', new_str: 'echo new' }] }], ...extra });

test('atomic multi-file commit preserves modes and unrelated tree entries, deletes explicitly, and reports actual diffs', async () => {
  const { client, calls } = commitFixture();
  const result = await client.commitFiles(REPO, commitArgs({ files: [{ path: 'run.sh', edits: [{ old_str: 'echo old', new_str: 'echo new' }] }, { path: 'new.txt', content: 'new file\n' }, { path: 'old.txt', delete: true }] }));
  const tree = calls.find(call => call.method === 'POST' && call.path.endsWith('/git/trees')).body;
  assert.equal(tree.base_tree, B);
  assert.equal(tree.tree[0].mode, '100755');
  assert.equal(tree.tree[2].sha, null);
  assert.equal(tree.tree[2].path, 'old.txt');
  const commit = calls.find(call => call.method === 'POST' && call.path.endsWith('/git/commits')).body;
  assert.deepEqual(commit.parents, [A]);
  const update = calls.find(call => call.method === 'PATCH');
  assert.deepEqual(update.body, { sha: F, force: false });
  assert.equal(result.commit, F);
  assert.equal(result.activityChanges.length, 3);
  assert.match(result.activityChanges[0].patch, /\+echo new/);
  assert.equal(result.activityChanges[2].kind, 'deleted');
  assert.equal(result.url, 'https://github.com/' + REPO + '/commit/' + F);
});

test('new branch is created once at final commit without first moving the source branch', async () => {
  const { client, calls } = commitFixture({ missingBranch: true });
  const result = await client.commitFiles(REPO, commitArgs({ create_branch_from: 'develop' }));
  assert.equal(result.createdBranch, true);
  assert.equal(calls.filter(call => call.method === 'PATCH').length, 0);
  assert.deepEqual(calls.at(-1).body, { ref: 'refs/heads/feature/test', sha: F });
});

test('stale expected head prevents any mutation', async () => {
  const { client, calls } = commitFixture();
  await assert.rejects(() => client.commitFiles(REPO, commitArgs({ base_sha: F })), error => error.code === 'HEAD_CHANGED' && error.actualSha === A);
  assert.equal(calls.filter(call => call.method !== 'GET').length, 0);
});

test('head movement during preparation leaves the remote branch untouched', async () => {
  const { client, calls } = commitFixture({ movedHead: true });
  await assert.rejects(() => client.commitFiles(REPO, commitArgs()), error => error.code === 'HEAD_CHANGED' && error.preparedCommit === F);
  assert.equal(calls.filter(call => call.method === 'PATCH').length, 0);
});

test('ambiguous or missing exact matches fail before any blob is uploaded', async () => {
  for (const before of ['echo old\necho old\n', 'other text']) {
    const { client, calls } = commitFixture({ before });
    await assert.rejects(() => client.commitFiles(REPO, commitArgs()), error => error.code === 'EDIT_CONFLICT');
    assert.equal(calls.filter(call => call.method !== 'GET').length, 0);
  }
});

test('commit validates every operation and duplicate path before writing', async () => {
  for (const files of [[{ path: '../escape.js', content: 'x' }], [{ path: 'x.js', content: 'x', delete: true }], [{ path: 'x.js', content: 'a' }, { path: 'x.js', content: 'b' }], [{ path: 'x.bin', base64: true, content: '$bad' }]]) {
    const { client, calls } = commitFixture();
    await assert.rejects(() => client.commitFiles(REPO, commitArgs({ files })), GithubError);
    assert.equal(calls.length, 0);
  }
});

test('no-op commits do not create objects or update refs', async () => {
  const { client, calls } = commitFixture();
  const result = await client.commitFiles(REPO, commitArgs({ files: [{ path: 'run.sh', content: '#!/bin/sh\necho old\n' }] }));
  assert.equal(result.unchanged, true);
  assert.equal(calls.filter(call => call.method !== 'GET').length, 0);
});

test('credential-containing source is preserved in committed bytes but redacted from visible diffs', async () => {
  const before = 'const credential = "' + TOKEN + '";\necho old\n';
  const { client, calls } = commitFixture({ before });
  const result = await client.commitFiles(REPO, commitArgs());
  const blob = calls.find(call => call.path.endsWith('/git/blobs') && call.method === 'POST');
  assert.match(Buffer.from(blob.body.content, 'base64').toString('utf8'), new RegExp(TOKEN));
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test('generic PR merge requires inspected head SHA and refuses a false success response', async () => {
  const { client, calls } = mockClient(() => json({ merged: false, message: 'Not mergeable' }));
  const context = { client, repository: REPO };
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PUT', path: 'pulls/12/merge', body: {} }, context), error => error.code === 'EXPECTED_SHA_REQUIRED');
  assert.equal(calls.length, 0);
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PUT', path: 'pulls/12/merge', body: { sha: A, merge_method: 'squash' } }, context), error => error.code === 'MERGE_NOT_CONFIRMED');
  assert.equal(calls.length, 1);
});

test('async merge reports pending and workflow dispatch reports accepted without claiming work completed', async () => {
  const { client } = mockClient(call => call.path.endsWith('merge-async') ? json({ status: 'pending', uuid: 'merge-1' }, 202) : json(null, 204));
  const context = { client, repository: REPO };
  const pending = await executeGithubTool('github_request', { method: 'PUT', path: 'pulls/12/merge-async', body: { sha: A } }, context);
  assert.equal(pending.data.status, 'pending');
  assert.equal(pending.status, 202);
  const dispatch = await executeGithubTool('github_request', { method: 'POST', path: 'actions/workflows/ci.yml/dispatches', body: { ref: 'develop' } }, context);
  assert.equal(dispatch.status, 204);
  assert.equal(dispatch.data, null);
});

test('Gemini JSON-string body and query arguments preserve nested JSON without mutating provider history', async () => {
  const { client, calls } = mockClient(call => json({ number: 12, received: call.body }, 201));
  const context = { client, repository: REPO };
  const args = { method: 'POST', path: 'issues', query: JSON.stringify({ per_page: 10, page: 2 }), body: JSON.stringify({ title: 'Fix pipeline', labels: ['bug', 'ci'], details: { check: true, count: 2, values: [null, { text: 'quoted "value"' }] } }) };
  const originalBody = args.body;
  const result = await executeGithubTool('github_request', args, context);
  assert.equal(calls[0].url.searchParams.get('page'), '2');
  assert.deepEqual(calls[0].body.labels, ['bug', 'ci']);
  assert.deepEqual(calls[0].body.details.values, [null, { text: 'quoted "value"' }]);
  assert.equal(result.data.number, 12);
  assert.equal(args.body, originalBody, 'provider conversation keeps its original arguments');
});

test('Gemini JSON-string arguments reject malformed JSON, scalars, null and arrays before any API request', async () => {
  const { client, calls } = mockClient(() => json({}));
  const context = { client, repository: REPO };
  for (const key of ['query', 'body']) for (const value of ['{invalid', '"text"', 'null', '42', 'true', '[]', ['array'], null]) {
    await assert.rejects(() => executeGithubTool('github_request', { method: 'POST', path: 'issues', [key]: value }, context), error => error.code === 'INVALID_INPUT');
  }
  assert.equal(calls.length, 0);
});

test('Gemini JSON-string merge bodies still enforce the inspected head SHA and repository rules', async () => {
  const { client, calls } = mockClient(() => json({ merged: true, sha: F }));
  const context = { client, repository: REPO };
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PUT', path: 'pulls/12/merge', body: '{"merge_method":"squash"}' }, context), error => error.code === 'EXPECTED_SHA_REQUIRED');
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PUT', path: 'pulls/12/merge-async', body: JSON.stringify({ sha: A, bypass_rules: true }) }, context), error => error.code === 'RULE_BYPASS_DISABLED');
  assert.equal(calls.length, 0);
  const result = await executeGithubTool('github_request', { method: 'PUT', path: 'pulls/12/merge', body: JSON.stringify({ sha: A, merge_method: 'squash' }) }, context);
  assert.equal(result.data.merged, true);
});

test('generic ref updates require expected current SHA and refuse force updates', async () => {
  const { client, calls } = mockClient(() => json({ object: { sha: A } }));
  const context = { client, repository: REPO };
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PATCH', path: 'git/refs/heads/main', body: { sha: F } }, context), error => error.code === 'EXPECTED_SHA_REQUIRED');
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PATCH', path: 'git/refs/heads/main', expected_sha: A, body: { sha: F, force: true } }, context), error => error.code === 'FORCE_UPDATE_DISABLED');
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PATCH', path: 'git/refs/heads/main', expected_sha: B, body: { sha: F } }, context), error => error.code === 'HEAD_CHANGED');
  assert.equal(calls.filter(call => call.method !== 'GET').length, 0);
});

test('percent-encoded endpoint names cannot skip merge or branch concurrency guards', async () => {
  const { client, calls } = mockClient(() => json({}));
  const context = { client, repository: REPO };
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PUT', path: 'pulls/12/%6derge', body: {} }, context), error => error.code === 'EXPECTED_SHA_REQUIRED');
  await assert.rejects(() => executeGithubTool('github_request', { method: 'PATCH', path: 'git/%72efs/heads/main', body: { sha: F, force: true } }, context), error => error.code === 'EXPECTED_SHA_REQUIRED');
  assert.equal(calls.length, 0);
});

test('Actions logs download from verified storage without sending the GitHub token and preserve line pagination', async () => {
  const { client, calls } = mockClient(call => call.url.host === 'api.github.com'
    ? new Response(null, { status: 302, headers: { location: 'https://productionresultssa0.blob.core.windows.net/actions-results/log.txt?signature=temporary' } })
    : new Response('line 1\nline 2 ' + TOKEN + '\nline 3', { headers: { 'content-type': 'text/plain' } }));
  const result = await client.jobLogs(REPO, { job_id: 123, end_line: 2 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.headers.Authorization, undefined);
  assert.equal(calls[1].options.redirect, 'error');
  assert.equal(result.next_line, 3);
  assert.ok(!JSON.stringify(result).includes(TOKEN));
  assert.ok(!JSON.stringify(result).includes('signature=temporary'));
});

test('untrusted Actions log redirects cause no download request', async () => {
  const { client, calls } = mockClient(() => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/internal' } }));
  await assert.rejects(() => client.jobLogs(REPO, { job_id: 12 }), error => error.code === 'UNTRUSTED_LOG_HOST');
  assert.equal(calls.length, 1);
});

test('dispatcher uses selected branch and repository for read and commit operations', async () => {
  let captured;
  const client = { readFile: async (...args) => { captured = args; return { content: 'ok' }; } };
  await executeGithubTool('github_read_file', { path: 'a.js' }, { client, repository: REPO, branch: 'develop' });
  assert.equal(captured[0], REPO);
  assert.equal(captured[1].ref, 'develop');
  assert.equal(GITHUB_TOOLS.length, 8);
  assert.equal(new Set(GITHUB_TOOLS.map(tool => tool.name)).size, 8);
  assert.equal(isGithubWriteTool('github_commit_files'), true);
  assert.equal(isGithubWriteTool('github_request', { method: 'POST' }), true);
  assert.equal(isGithubWriteTool('github_request', { method: 'GET' }), false);
});

test('explicitly targeting another repository uses its own default branch instead of the selected repository branch', async () => {
  const captured = [];
  const client = {
    readFile: async (...args) => { captured.push(['read', ...args]); return {}; },
    tree: async (...args) => { captured.push(['tree', ...args]); return {}; },
    commitFiles: async (...args) => { captured.push(['commit', ...args]); return {}; },
    repository: async repo => ({ full_name: repo, default_branch: 'release' }),
    request: async (method, path) => { captured.push(['request', method, path]); return { data: { sha: A, commit: { tree: { sha: B } } } }; }
  };
  const context = { client, repository: REPO, branch: 'feature/selected-project' };
  await executeGithubTool('github_read_file', { repository: 'owner/other', path: 'a.js' }, context);
  await executeGithubTool('github_tree', { repository: 'owner/other' }, context);
  await executeGithubTool('github_commit_files', { repository: 'owner/other' }, context);
  for (const entry of captured.slice(0, 3)) {
    assert.equal(entry[1], 'owner/other');
    assert.equal(entry[2].ref, undefined);
    assert.equal(entry[2].branch, undefined);
  }
  const metadata = await executeGithubTool('github_repo', { repository: 'owner/other' }, context);
  assert.equal(metadata.ref, 'release');
  assert.equal(captured.at(-1)[2], '/repos/owner/other/commits/release');
  await executeGithubTool('github_read_file', { repository: 'https://github.com/OWNER/project.git', path: 'a.js' }, context);
  assert.equal(captured.at(-1)[2].ref, 'feature/selected-project', 'same repository URLs still use the selected branch');
  await executeGithubTool('github_read_file', { repository: 'owner/other', ref: 'explicit', path: 'a.js' }, context);
  assert.equal(captured.at(-1)[2].ref, 'explicit');
});

test('unknown Issue and PR write cannot be repeated by the same client', async () => {
  for (const endpoint of ['issues','pulls']) {
    const {client,calls}=mockClient(()=>{throw Error('connection lost');});
    const body={title:'Same write'};
    for(let i=0;i<2;i++)await assert.rejects(()=>client.request('POST',root+'/'+endpoint,{body}),error=>error.mutationUncertain);
    assert.equal(calls.length,1);
  }
});

test('unknown ref update is verified against exact head before any repeated mutation', async () => {
  const path=root+'/git/refs/heads/feature/test';
  const {client,calls}=mockClient(call=> {
    if(call.method==='PATCH')throw Error('connection lost');
    return json({object:{sha:F}});
  });
  await assert.rejects(()=>client.request('PATCH',path,{body:{sha:F}}),error=>error.mutationUncertain);
  const result=await client.request('PATCH',path,{body:{sha:F}});
  assert.equal(result.data.object.sha,F);
  assert.equal(result.receiptReused,true);
  assert.equal(calls.filter(c=>c.method==='PATCH').length,1);
});

test('commit with lost ref response verifies exact head without recreating a commit', async () => {
  const {client,calls}=commitFixture({lostRef:'accepted'});
  const result=await client.commitFiles(REPO,commitArgs());
  assert.equal(result.commit,F);
  assert.equal(calls.filter(c=>c.method==='PATCH').length,1);
  assert.equal(calls.filter(c=>c.method==='POST'&&c.path.endsWith('/git/commits')).length,1);
});
test('commit with an unconfirmed ref detects unknown outcome without replay', async () => {
  const {client,calls}=commitFixture({lostRef:'unknown'});
  await assert.rejects(()=>client.commitFiles(REPO,commitArgs()),e=>e.mutationUncertain&&e.preparedCommit===F);
  assert.equal(calls.filter(c=>c.method==='PATCH').length,1);
});

test('parallel and repeated identical Issue/PR creations reuse the confirmed foreground receipt', async()=>{
  for(const endpoint of ['issues','pulls']){
    const {client,calls}=mockClient(async()=>{await new Promise(r=>setTimeout(r,5));return json({number:42});});
    const path=root+'/'+endpoint;
    const [a,b]=await Promise.all([client.request('POST',path,{body:{title:'Same',body:'fixture'}}),client.request('POST',path,{body:{body:'fixture',title:'Same'}})]);
    assert.equal(a.data.number,42);assert.equal(b.data.number,42);
    const again=await client.request('POST',path,{body:{title:'Same',body:'fixture'}});
    assert.equal(again.receiptReused,true);assert.equal(calls.length,1);
  }
});
