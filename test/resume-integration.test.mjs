import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const resumeUtils = await readFile(new URL('../public/resume-utils.mjs', import.meta.url), 'utf8');

test('resume helper is loaded by the browser app module', () => {
  assert.match(html, /import \{ isResumeIntent, findPendingResume, buildResumeInstruction \} from \"\/resume-utils\.mjs\"/);
  assert.match(html, /import \{ normalizeAgentMode, getAgentModeUi \} from \"\/mode-utils\.mjs\"/);
});

test('resume restores the previous Agent mode and Project before sending', () => {
  assert.match(html, /const runMode = resume \? resume\.agentMode : \$\('#aMode'\)\.value/);
  assert.ok(html.includes("const runGithub = runMode === 'local' ? (resume ? resume.github : githubWorkspace.target) : null;"), 'resume must use the original run GitHub target');
  assert.ok(html.includes('await githubWorkspace.ensureTarget(runGithub)'), 'the original repository and branch must be verified before a GitHub resume');
  assert.ok(html.includes('resume ? resume.projectId : selectedProjectId'), 'a local resume must restore its original ZIP project');
  assert.match(html, /await refreshProjects\(runProjectId\)/);
  assert.match(html, /agent: run\.agentMode, projectId: run\.projectId/);
});

test('resuming sends a hidden checkpoint instruction rather than only the word ต่อ', () => {
  assert.match(html, /buildResumeInstruction\(resume\)/);
  assert.match(html, /resumeOfRunId: resume\.run\.id/);
  assert.match(resumeUtils, /ข้อความสั้นว่า “ต่อ” เป็นงานใหม่/);
});

test('aborted and failed Runs expose a Resume action and stale actions are removed when a new task starts', () => {
  assert.match(html, /if \(segs\.length \|\| aborted\) \{/);
  assert.match(html, /finish\(small\(aborted \? '■ หยุดแล้ว'/);
  assert.match(html, /appendResumeAction\(\);/);
  assert.match(html, /document\.querySelectorAll\('#log \.resume-action'\)\.forEach\(panel => panel\.remove\(\)\)/);
  assert.match(html, /data-a="resume"/);
});

test('server preserves Resume lineage metadata across chat persistence', () => {
  for (const field of ['projectId', 'userMessageIndex', 'userHadImages', 'resumedFromRunId', 'resumedByRunId']) {
    assert.ok(server.includes(field), `server should preserve ${field}`);
  }
});


test('a non-retryable provider failure immediately closes a stuck browser stream and marks the Run failed', async () => {
  assert.match(html, /if \(isTerminalRequestFailure\(o\.requestFailure\)\)/);
  assert.match(html, /for await \(const o of chatEvents\(/);
  assert.match(html, /run\.status = aborted \? 'aborted' : 'failed'/);
  const {chatEvents}=await import('../public/mali-reconnect.mjs');
  const {isTerminalRequestFailure}=await import('../public/activity-utils.mjs');
  let cancelled=false;
  const response=new Response(new ReadableStream({
    start(controller){controller.enqueue(new TextEncoder().encode(JSON.stringify({requestFailure:{retryable:false,message:'provider rejected'}})+'\n'));},
    cancel(){cancelled=true;}
  }));
  const events=chatEvents(response,'fixture','run',new AbortController().signal,()=>assert.fail('must not reconnect'));
  await assert.rejects(async()=>{
    for await(const o of events)if(isTerminalRequestFailure(o.requestFailure))throw Error(o.requestFailure.message);
  },/provider rejected/);
  assert.equal(cancelled,true,'actual stream reader must be cancelled even though the server never closes');
});

test('persisted terminal provider failures are recovered as failed instead of interrupted', () => {
  assert.match(html, /recoverOpenRunStatus\(run, Date\.now\(\)\)/);
});


test('background-tab guidance distinguishes switching tabs from closing or reloading the page', () => {
  assert.match(html, /การสลับแท็บไม่ส่ง Model API เพิ่ม/);
  assert.match(html, /iOS อาจพักแท็บเบื้องหลัง/);
  assert.match(html, /อย่าปิดหรือรีโหลดหน้าระหว่าง Run/);
});

test('heartbeat warning never claims that the Provider is still processing', () => {
  assert.match(html, /Heartbeat แต่ไม่ใช่หลักฐานว่า Provider ยังประมวลผลอยู่/);
});
