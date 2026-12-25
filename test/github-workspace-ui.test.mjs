import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGithubTarget, githubTargetKey, githubCapabilityText } from '../public/github-workspace.mjs';
import { findPendingResume, buildResumeInstruction } from '../public/resume-utils.mjs';

test('GitHub work targets accept repository URLs and retain exact branch names without credentials', () => {
  assert.deepEqual(normalizeGithubTarget({ repository: 'https://github.com/Owner/Repo.git', branch: 'feature/UI', token: 'not-part-of-context' }), { repository: 'Owner/Repo', branch: 'feature/UI' });
  assert.equal(githubTargetKey({ repository: 'Owner/Repo', branch: 'feature/UI' }), 'owner/repo@feature/UI');
  for (const repository of ['https://example.com/o/r', 'https://user:pass@github.com/o/r', 'owner/repo/issues', '../repo', 'owner/repo?token=secret']) assert.equal(normalizeGithubTarget({ repository }), null);
  for (const branch of ['../main', 'bad branch', 'x@{1}', 'main.lock', '/main', 'main/']) assert.equal(normalizeGithubTarget({ repository: 'owner/repo', branch }), null);
});

test('GitHub resume remains pinned to original repository and branch even with another ZIP selected', () => {
  const original = { repository: 'owner/original', branch: 'feature/fix' };
  const run = { id: 'github-run', status: 'interrupted', agentMode: 'local', github: original, projectId: null, userMessageIndex: 0 };
  const result = findPendingResume({ runs: [run], history: [{ role: 'user', text: 'Fix the issue' }], selectedProjectId: 'unrelated-zip' });
  assert.deepEqual(result.github, original);
  assert.equal(result.projectId, null);
  assert.equal(result.source, 'github');
  const instruction = buildResumeInstruction(result);
  assert.match(instruction, /owner\/original · Branch: feature\/fix/);
});

test('invalid persisted GitHub target cannot silently become a local ZIP resume', () => {
  const result = findPendingResume({ runs: [{ id: 'bad', status: 'aborted', agentMode: 'local', github: { repository: 'wrong' }, userRequestText: 'Fix' }], selectedProjectId: 'another-zip' });
  assert.equal(result.source, 'github');
  assert.equal(result.github, null);
  assert.equal(result.projectId, null);
});

test('unknown mutation outcomes remain unknown in resume instructions', () => {
  const instruction = buildResumeInstruction({ run: { id: 'r', status: 'failed', events: [{ type: 'tool_finished', id: 'write', name: 'github_request', ok: false, status: 'unknown' }] } });
  assert.doesNotMatch(instruction, /github_request: เกิดข้อผิดพลาด/);
});

test('capability labels distinguish permissions and available runtime without promising a local shell', () => {
  const status = { connected: true, repository: 'o/r', permissions: { pull: true }, capabilities: { runtime: 'cloudflare-worker', localShell: false } };
  const text = githubCapabilityText(status, { repository: 'o/r' });
  assert.match(text, /มีสิทธิ์อ่าน/);
  assert.match(text, /GitHub Actions/);
  assert.match(text, /ไม่มี Terminal/);
  assert.doesNotMatch(text, /มีสิทธิ์อ่านและเขียน/);
  assert.doesNotMatch(githubCapabilityText(status, { repository: 'other/repo' }), /บัญชีมีสิทธิ์อ่าน/);
});

test('branch picker follows pagination and preserves more than 100 distinct branches', async () => {
  const {fetchGithubBranches} = await import('../public/github-workspace.mjs');
  const calls=[];
  const result=await fetchGithubBranches(async url=>{
    calls.push(url);
    if(url.endsWith('page=1'))return {branches:Array.from({length:100},(_,i)=>({name:'branch-'+i})),pagination:{next:{page:'2',url:'https://untrusted.invalid'}}};
    return {branches:[{name:'branch-99'},{name:'branch-100'}],pagination:{}};
  },'org/repo');
  assert.equal(result.branches.length,101);
  assert.equal(result.incomplete,false);
  assert.deepEqual(calls,['github/branches?repository=org%2Frepo&page=1','github/branches?repository=org%2Frepo&page=2']);
});

test('branch picker ignores stale requests', async () => {
  const {fetchGithubBranches} = await import('../public/github-workspace.mjs');
  assert.equal(await fetchGithubBranches(async()=>({branches:[{name:'stale'}]}),'org/repo',()=>false),null);
});
