import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyToolActivity, explainProviderFailure, extractVisiblePlan, extractVisiblePlanSteps, formatActivityDuration, getActivitySilenceSeconds, isTerminalRequestFailure, recoverOpenRunStatus, stripVisiblePlanFromText } from '../public/activity-utils.mjs';

test('activity timeline classifies real tool events into inspection, edit and verification', () => {
  assert.equal(classifyToolActivity('local_read_many', 'src/a.js, src/b.js').kind, 'inspect');
  assert.equal(classifyToolActivity('local_write_files', 'src/a.js').kind, 'edit');
  assert.equal(classifyToolActivity('local_run', 'npm test').kind, 'verify');
  assert.equal(classifyToolActivity('project_versions').kind, 'inspect');
});

test('activity timeline duration and stale provider signal are deterministic', () => {
  assert.equal(formatActivityDuration(272000), '04:32');
  assert.equal(formatActivityDuration(3723000), '01:02:03');
  assert.equal(getActivitySilenceSeconds(100000, 55000), 45);
  assert.equal(getActivitySilenceSeconds(100000, null), null);
});

test('provider temporary-unavailable errors explain why an accepted request is not retried', () => {
  const text = explainProviderFailure({ providerAccepted: true, partialOutputReceived: true }, 'Service temporarily unavailable. Please retry later.');
  assert.match(text, /Provider รับคำขอแล้ว/);
  assert.match(text, /ไม่ Retry อัตโนมัติ/);
  assert.match(text, /ค่าใช้จ่ายซ้ำ/);
});

test('provider temporary-unavailable SSE error with an explicit retryable status tells the user it will retry', () => {
  const text = explainProviderFailure({ providerAccepted: true, partialOutputReceived: true, retryable: true }, 'Service temporarily unavailable. Please retry later.');
  assert.match(text, /หลังจาก Provider รับคำขอแล้ว/);
  assert.match(text, /ระบบจะ Retry/);
  assert.doesNotMatch(text, /ไม่ Retry อัตโนมัติ/);
});

test('other explicit transient Provider failures also display Retry state', () => {
  const text = explainProviderFailure({ providerAccepted: true, retryable: true }, 'upstream temporarily unavailable');
  assert.match(text, /ระบบจะ Retry/);
});

test('activity timeline extracts only a concise public plan, not private reasoning', () => {
  const source = '## แผนการดำเนินงาน:\n1. ตรวจไฟล์ที่เกี่ยวข้อง\n2. แก้ระบบสตรีม\n3. เพิ่มการทดสอบ\n\nเริ่มดำเนินการ';
  const plan = extractVisiblePlan(source);
  assert.equal(plan, 'ตรวจไฟล์ที่เกี่ยวข้อง · แก้ระบบสตรีม · เพิ่มการทดสอบ');
  assert.deepEqual(extractVisiblePlanSteps(source), ['ตรวจไฟล์ที่เกี่ยวข้อง', 'แก้ระบบสตรีม', 'เพิ่มการทดสอบ']);
  assert.equal(stripVisiblePlanFromText(source), 'เริ่มดำเนินการ');
  const benchmarkPlan = '## แผนการดำเนินงาน:\n1. **A (Validation/Money)** – สร้าง `utils.js` และปรับ `money.js`\n2. **B–C (Cart/Pricing)** – ปรับ `cart.js` และ `pricing.js`';
  assert.deepEqual(extractVisiblePlanSteps(benchmarkPlan), [
    'A (Validation/Money) – สร้าง utils.js และปรับ money.js',
    'B–C (Cart/Pricing) – ปรับ cart.js และ pricing.js'
  ]);
  assert.equal(stripVisiblePlanFromText(benchmarkPlan), '');
  assert.equal(extractVisiblePlan('กำลังวิเคราะห์งานโดยละเอียด'), null);
  assert.equal(extractVisiblePlan('Plan:\n- Inspect source\n- Update flow', 2), 'Inspect source · Update flow');
  assert.equal(stripVisiblePlanFromText('ก่อนหน้า\n\nPlan:\n- Inspect source\n- Update flow\n\nContinuing'), 'ก่อนหน้า\n\nContinuing');
});


test('non-retryable provider request failure is terminal for the browser Run', () => {
  assert.equal(isTerminalRequestFailure({ retryable: false, providerAccepted: true }), true);
  assert.equal(isTerminalRequestFailure({ retryable: true }), false);
  assert.equal(isTerminalRequestFailure({}), false);
});

test('incomplete Provider stream gets a clear non-success explanation', () => {
  const text = explainProviderFailure({ code: 'ERR_INCOMPLETE_STREAM', providerAccepted: true, partialOutputReceived: true }, 'Provider stream terminated before [DONE] or finish_reason');
  assert.match(text, /\[DONE\]/);
  assert.match(text, /ยังยืนยันไม่ได้/);
  assert.match(text, /ไม่ Retry อัตโนมัติ/);
});

test('reopening chat recovers a persisted failed Request instead of showing Run as running', () => {
  const run = { id: 'r1', status: 'running', finishedAt: null, events: [
    { at: 100, type: 'api_request_error', code: 'ERR_INCOMPLETE_STREAM', retryable: false, providerAccepted: true }
  ] };
  const recovered = recoverOpenRunStatus(run, 200);
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.finishedAt, 100);
  assert.equal(recovered.events.at(-1).type, 'run_recovered_failure_state');
});

test('reopening a genuinely active Run marks it interrupted, not completed', () => {
  const run = { id: 'r2', status: 'running', events: [{ at: 100, type: 'api_request_started' }] };
  const recovered = recoverOpenRunStatus(run, 250);
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.events.at(-1).type, 'run_interrupted_on_reopen');
});


test('ambiguous client/transport failure warns that Provider acceptance or billing is unknown', () => {
  const text = explainProviderFailure({ code: 'CLIENT_STREAM_DISCONNECTED', outcome: 'unknown', partialOutputReceived: true }, 'Load failed');
  assert.match(text, /ได้รับข้อมูลบางส่วน/);
  assert.match(text, /ไม่ทราบว่า Provider ดำเนินคำขอต่อหรือคิดค่าใช้จ่ายแล้วหรือไม่/);
  assert.match(text, /ไม่ Retry อัตโนมัติ/);
});
