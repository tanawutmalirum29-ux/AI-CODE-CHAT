import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { appendAssistantDelta, classifyToolActivity, finishToolActivities, formatActivityDuration, getActivitySilenceSeconds, isActivityActive, toolDisplayState } from '../public/activity-utils.mjs';
import { blockCopyButtonHtml, escHtml, formatToolDuration, highlightToLines, summarizeToolGroup, toolMeta } from '../public/chat-render-utils.mjs';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const renderSource = html.slice(html.indexOf('const toolDiffHtml ='), html.indexOf('\nfunction pendingResumeState()'));
const displayContext = vm.createContext({
  esc: escHtml, blockCopyButtonHtml, toolMeta, toolDisplayState, formatToolDuration, formatActivityDuration,
  summarizeToolGroup, isActivityActive, getActivitySilenceSeconds, highlightToLines,
  langOfPath: path => String(path || '').split('.').at(-1),
  uidOf: value => value.uid || value.id || 'fixture',
  openAttr: (key, fallback) => fallback ? ' open' : '',
  render: value => `<p>${escHtml(value)}</p>`, renderLive: value => `<p>${escHtml(value)}</p>`
});
vm.runInContext(`${renderSource}\nglobalThis.renderSegments = segHtml;`, displayContext);
const renderSegments = (segments, live = true) => displayContext.renderSegments(segments, live);

test('assistant text stays in event order without duplicating pre-tool commentary', () => {
  const segments = [];
  appendAssistantDelta(segments, 'Inspecting ');
  appendAssistantDelta(segments, 'the repository.');
  segments.push({ k: 'tool', id: 'one', name: 'github_repo', st: 'ok' });
  appendAssistantDelta(segments, 'Now editing.');
  segments.push({ k: 'tool', id: 'two', name: 'github_commit_files', st: 'ok' });
  appendAssistantDelta(segments, 'Committed.');
  assert.deepEqual(segments.filter(s => s.k === 't').map(s => s.text), ['Inspecting the repository.', 'Now editing.', 'Committed.']);
  const rendered = renderSegments(segments, false);
  assert.equal((rendered.match(/Inspecting the repository\./g) || []).length, 1);
  assert.ok(rendered.indexOf('Inspecting the repository.') < rendered.indexOf('github_repo'));
  assert.ok(rendered.indexOf('Now editing.') > rendered.indexOf('github_repo'));
});

test('stop and disconnect retain completed results and never invent failed remote writes', () => {
  const segments = [
    { k: 'tool', st: 'ok', name: 'github_repo', out: 'read completed', t1: 10 },
    { k: 'tool', st: 'run', name: 'github_commit_files', t0: 20, out: 'request sent' }
  ];
  finishToolActivities(segments, 'aborted', 80);
  assert.equal(segments[0].st, 'ok');
  assert.equal(segments[0].t1, 10);
  assert.equal(segments[1].st, 'cancelled');
  assert.equal(segments[1].t1, 80);
  assert.match(segments[1].out, /request sent[\s\S]*ยังไม่ได้รับผลยืนยัน/);
  const disconnected = [{ k: 'tool', st: 'run', name: 'github_request' }];
  finishToolActivities(disconnected, 'failed', 100);
  assert.equal(disconnected[0].st, 'unknown');
  assert.match(disconnected[0].out, /ยังสรุปว่าสำเร็จหรือล้มเหลวไม่ได้/);
});

test('reopened activity shows an interrupted outcome and no running tool spinner', () => {
  const segments = [
    { k: 'activity', state: 'tool', startedAt: 1000, entries: [{ at: 2000, label: 'Commit request sent', status: 'active' }], toolCalls: 1 },
    { k: 'tool', id: 'pending', name: 'github_commit_files', st: 'run', t0: 2000 }
  ];
  const rendered = renderSegments(segments, false);
  assert.match(rendered, /data-state="interrupted"/);
  assert.match(rendered, /งานหยุดก่อนยืนยันผล/);
  assert.match(rendered, /ยังไม่ทราบผล/);
  assert.doesNotMatch(rendered, /class="tool-spin"|class="agent-run active"/);
  assert.equal(toolDisplayState(segments[1], false).tone, 'unknown');
});

test('live activity is below the latest tool and completed summary remains inspectable', () => {
  const activity = { k: 'activity', state: 'tool', startedAt: 1000, model: 'Example Model', entries: [{ at: 1100, label: 'Reading source', detail: 'src/main.js', status: 'active' }] };
  const tool = { k: 'tool', id: 'read', name: 'local_read', sum: 'src/main.js', st: 'run', t0: 1100 };
  const live = renderSegments([activity, tool]);
  assert.ok(live.indexOf('local_read') < live.indexOf('class="agent-run active"'));
  assert.match(live, /data-tool-start="1100"/);
  activity.state = 'completed'; activity.finishedAt = 5000;
  activity.entries.push({ at: 5000, label: 'Finished', status: 'done' });
  tool.st = 'ok'; tool.t1 = 3000;
  const completed = renderSegments([activity, tool], false);
  assert.match(completed, /จบการทำงานรอบนี้/);
  assert.match(completed, /data-activity-elapsed>00:04/);
  assert.match(completed, /aria-label="เหตุการณ์การทำงานที่ได้รับจริง"/);
  assert.match(completed, /Reading source/);
  assert.equal(isActivityActive(activity), false);
});

test('GitHub and terminal evidence renders escaped with result exit code and file diffs', () => {
  const rendered = renderSegments([
    { k: 'tool', id: 'command', name: 'local_run', st: 'err', out: '<script>unsafe</script>', exitCode: 7, t0: 100, t1: 200 },
    { k: 'tool', id: 'commit', name: 'github_commit_files', st: 'ok', changes: [{ path: '<img src=x onerror=bad>.js', kind: 'modified', additions: 1, deletions: 1, patch: '--- a/test.js\n+++ b/test.js\n@@ -1 +1 @@\n-before\n+after' }] }
  ], false);
  assert.match(rendered, /Exit 7/);
  assert.match(rendered, /&lt;script&gt;unsafe&lt;\/script&gt;/);
  assert.match(rendered, /&lt;img src=x onerror=bad&gt;\.js/);
  assert.doesNotMatch(rendered, /<script>|<img /);
  assert.match(rendered, /tool-diff-line add/);
  assert.match(rendered, /tool-diff-line del/);
});

test('group status does not report all-success while a tool result is unknown', () => {
  const tools = [{ k: 'tool', name: 'local_read', st: 'ok' }, { k: 'tool', name: 'github_request', st: 'unknown' }];
  const summary = summarizeToolGroup(tools);
  assert.equal(summary.unresolved, 1);
  assert.equal(summary.failed, 0);
  const rendered = renderSegments(tools, false);
  assert.match(rendered, /มีงานที่ยังไม่ยืนยันผล/);
  assert.match(rendered, /ยังไม่ยืนยันผล 1/);
});

test('GitHub calls are labeled by their actual task family', () => {
  assert.equal(toolMeta('github_read_file').kind, 'inspect');
  assert.equal(toolMeta('github_commit_files').kind, 'edit');
  assert.equal(toolMeta('github_request').verb, 'จัดการ GitHub');
  assert.equal(classifyToolActivity('github_request', 'PATCH /repos/o/r/pulls/1').kind, 'edit');
});


test('compact tool rows expose exact line counts and the run summary groups repeated paths', () => {
  const change = (path, additions, deletions) => ({ path, kind: 'modified', additions, deletions, patch: '@@ -1 +1 @@\n-old\n+new' });
  const rendered = renderSegments([
    { k: 'tool', uid: 'one', name: 'local_write_files', st: 'ok', changes: [change('src/a.js', 7, 2)] },
    { k: 'tool', uid: 'two', name: 'github_commit_files', st: 'ok', changes: [change('src/a.js', 3, 1), change('src/b.js', 4, 0)] }
  ], false);
  assert.match(rendered, /class="tool-row"[^]*?class="activity-plus"[^>]*>\+7/);
  assert.match(rendered, /2 ไฟล์มีการเปลี่ยนแปลง/);
  assert.match(rendered, /class="activity-plus"[^>]*>\+14/);
  assert.match(rendered, /class="activity-minus"[^>]*>−3/);
  assert.match(rendered, /data-tool-key="f:two:src\/a.js"/);
  assert.match(rendered, /ไม่ใช่ Diff สุทธิ/);
});

test('large omitted patches do not falsely report zero line changes', () => {
  const rendered = renderSegments([{ k: 'tool', uid: 'big', name: 'github_commit_files', st: 'ok', changes: [
    { path: 'big.js', kind: 'modified', statsKnown: false, additions: 0, deletions: 0, previewOmitted: 'Large diff' }
  ] }], false);
  assert.match(rendered, /±\?/);
  assert.match(rendered, /Large diff/);
  assert.doesNotMatch(rendered, /class="activity-plus"[^>]*>\+0/);
});

test('shell output and actual safe raster previews can be expanded without executing HTML', () => {
  const rendered = renderSegments([
    { k: 'tool', uid: 'shell', name: 'local_run', st: 'ok', sum: 'npm test', out: '', exitCode: 0 },
    { k: 'tool', uid: 'pic', name: 'local_write_files', st: 'ok', changes: [
      { path: 'art.png', kind: 'added', binary: true, imagePreview: { mime: 'image/png', base64: 'aGVsbG8=' } },
      { path: 'unsafe.svg', kind: 'added', binary: true, imagePreview: { mime: 'image/svg+xml', base64: 'aGVsbG8=' } }
    ] }
  ], false);
  assert.match(rendered, /Shell · Exit 0/);
  assert.match(rendered, /ไม่มีเอาต์พุต/);
  assert.match(rendered, /data:image\/png;base64,aGVsbG8=/);
  assert.doesNotMatch(rendered, /data:image\/svg\+xml/);
  assert.match(rendered, /activity-image-preview/);
});

test('only nonempty tool results expose an independent copy action, live and restored', () => {
  for (const live of [true,false]) {
    const html = renderSegments([
      {k:'tool',uid:'one',name:'local_run',sum:'example',st:'ok',out:'<unsafe>\n  text'},
      {k:'tool',uid:'two',name:'local_read',st:'ok',out:''}
    ], live);
    assert.equal((html.match(/data-a="copy-block"/g) || []).length,1);
    assert.ok(html.includes('<pre class="block-text"><span>&lt;unsafe&gt;\n  text</span></pre>'));
  }
});
