import test from 'node:test';
import assert from 'node:assert/strict';
import { isResumeIntent, findPendingResume, buildResumeInstruction } from '../public/resume-utils.mjs';

test('resume intent recognizes short Thai/English continuation commands only', () => {
  for (const value of ['ต่อ', 'ต่อเลย', 'ทำงานต่อ', 'ดำเนินการต่อ', 'resume', 'Continue task']) assert.equal(isResumeIntent(value), true, value);
  for (const value of ['ช่วยต่อระบบคูปอง', 'ต่อไปช่วยเขียน README', 'สรุปงานต่อ', 'หยุดก่อน']) assert.equal(isResumeIntent(value), false, value);
});

test('finds the latest interrupted Agent run and reuses its original task and project', () => {
  const history = [
    { role: 'user', text: 'แก้โปรเจกต์ให้ครบทุกงาน' },
    { role: 'assistant', text: 'งานถูกหยุดกลางคัน' }
  ];
  const run = { id: 'r1', status: 'aborted', agentMode: 'local', projectId: 'p1', startedAt: 100, userMessageIndex: 0, userRequestText: 'แก้โปรเจกต์ให้ครบทุกงาน' };
  const result = findPendingResume({ runs: [run], history, view: [{ r: 'u', at: 90, text: 'แก้โปรเจกต์ให้ครบทุกงาน' }] });
  assert.equal(result.run, run);
  assert.equal(result.originalText, 'แก้โปรเจกต์ให้ครบทุกงาน');
  assert.equal(result.projectId, 'p1');
  assert.equal(result.agentMode, 'local');
});

test('recovers v1.27.8 bug where a continuation was completed in chat-only mode', () => {
  const history = [
    { role: 'user', text: 'ทำงานใน ZIP ตาม TASKS_TH.md ให้ครบ' },
    { role: 'assistant', text: 'ยังไม่เสร็จ หยุดกลางคัน' },
    { role: 'user', text: 'ต่อ' },
    { role: 'assistant', text: 'ผมจะดำเนินการต่อจากจุดเดิม' }
  ];
  const runs = [
    { id: 'agent-1', status: 'aborted', agentMode: 'local', projectId: 'p1', startedAt: 100, userRequestText: 'ทำงานใน ZIP ตาม TASKS_TH.md ให้ครบ' },
    { id: 'chat-2', status: 'completed', agentMode: 'off', toolCalls: 0, wrote: false, startedAt: 200 }
  ];
  const view = [
    { r: 'u', at: 90, text: 'ทำงานใน ZIP ตาม TASKS_TH.md ให้ครบ' },
    { r: 'a', at: 150, text: '', note: 'หยุด' },
    { r: 'u', at: 190, text: 'ต่อ' },
    { r: 'a', at: 210, text: 'ผมจะดำเนินการต่อจากจุดเดิม' }
  ];
  const result = findPendingResume({ runs, history, view, selectedProjectId: 'p1' });
  assert.equal(result.run.id, 'agent-1');
  assert.equal(result.agentMode, 'local');
  assert.equal(result.legacyNoopContinuation, true);
  assert.equal(result.originalText, 'ทำงานใน ZIP ตาม TASKS_TH.md ให้ครบ');
});

test('does not resume an old Agent task after a genuinely new completed run', () => {
  const runs = [
    { id: 'old', status: 'aborted', agentMode: 'local', userRequestText: 'ทำงานเก่า' },
    { id: 'new', status: 'completed', agentMode: 'local', toolCalls: 3, wrote: true }
  ];
  assert.equal(findPendingResume({ runs, history: [{ role: 'user', text: 'ทำงานเก่า' }], view: [{ r: 'u', text: 'ทำงานใหม่' }] }), null);
});

test('resume instruction tells model to reuse original task and inspect actual workspace state', () => {
  const instruction = buildResumeInstruction({ run: { id: 'r2', status: 'aborted', events: [] } });
  assert.match(instruction, /คำสั่งต้นฉบับของผู้ใช้ยังอยู่ในประวัติด้านบน/);
  assert.match(instruction, /ตรวจไฟล์\/ผลลัพธ์ที่มีอยู่ก่อน/);
  assert.match(instruction, /ไม่มีการแก้ไฟล์ที่ระบบบันทึกยืนยันได้/);
});

test('resume instruction reports completed tool work and uncertain in-flight tools separately', () => {
  const instruction = buildResumeInstruction({ run: { id: 'r3', status: 'aborted', events: [
    { type: 'tool_started', id: 't1', name: 'local_write_files' },
    { type: 'tool_finished', id: 't1', name: 'local_write_files', ok: true, output: 'เขียนไฟล์แล้ว' },
    { type: 'tool_started', id: 't2', name: 'local_run' }
  ] } });
  assert.match(instruction, /local_write_files: เสร็จแล้ว/);
  assert.match(instruction, /local_run: เริ่มแล้วแต่ไม่มีผลลัพธ์ยืนยัน/);
});
