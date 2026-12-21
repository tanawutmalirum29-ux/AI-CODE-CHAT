const TOOL_READ = new Set(['local_tree', 'local_read', 'local_read_many', 'local_search']);
const TOOL_WRITE = new Set(['local_write_files', 'local_save', 'project_restore_version']);
const TOOL_VERIFY = new Set(['local_run', 'project_diff']);
const RUN_TERMINAL_STATES = new Set(['completed', 'no_action', 'failed', 'aborted', 'incomplete', 'interrupted', 'truncated']);

/** Display only outcomes backed by an event. Reopened tools cannot keep spinning. */
export function toolDisplayState(tool = {}, live = true) {
  const states = {
    ok: { label: 'สำเร็จ', marker: '✓', tone: 'ok' },
    err: { label: 'ผิดพลาด', marker: '!', tone: 'err' },
    cancelled: { label: 'หยุดรอผล', marker: '■', tone: 'cancelled' },
    unknown: { label: 'ยังไม่ทราบผล', marker: '?', tone: 'unknown' },
    queued: { label: 'รอทำงาน', marker: '·', tone: 'queued' },
    run: { label: 'กำลังทำงาน', marker: '', tone: 'run' }
  };
  const status = !live && ['run', 'queued'].includes(tool.st) ? 'unknown' : tool.st;
  return states[status] || states.unknown;
}

export function isActivityActive(activity = {}, live = true) {
  return live && !RUN_TERMINAL_STATES.has(activity.state);
}

/** A client cancellation ends observation; it does not prove a remote write was undone. */
export function finishToolActivities(segments, outcome, at = Date.now()) {
  for (const tool of segments || []) {
    if (tool?.k !== 'tool' || !['run', 'queued'].includes(tool.st)) continue;
    tool.st = outcome === 'aborted' ? 'cancelled' : 'unknown';
    tool.t1 = at;
    tool.out = [tool.out, outcome === 'aborted'
      ? 'หยุดรอผลตามคำสั่งผู้ใช้ ยังไม่ได้รับผลยืนยันจากเครื่องมือ โปรดตรวจสถานะจริงก่อนทำรายการเดิมซ้ำ'
      : 'การเชื่อมต่อสิ้นสุดก่อนรับผลยืนยันจากเครื่องมือ ยังสรุปว่าสำเร็จหรือล้มเหลวไม่ได้'].filter(Boolean).join('\n');
  }
  return segments;
}

/** Provider deltas belong to the current prose segment, not to every prior segment. */
export function appendAssistantDelta(segments, delta) {
  const text = String(delta || '');
  if (!text) return;
  const last = segments.at(-1);
  if (last?.k === 't') last.text += text;
  else segments.push({ k: 't', text });
}

export function classifyToolActivity(name, summary = '') {
  const tool = String(name || 'tool');
  const detail = String(summary || '').trim();
  if (tool.startsWith('github_')) {
    const writes = /(?:write|commit|push|create|update|delete|merge|dispatch|rerun|cancel|close|reopen|comment)/.test(tool) || (tool === 'github_request' && /\b(?:POST|PATCH|PUT|DELETE)\b/.test(detail));
    const runs = /(?:workflow|checks|status)/.test(tool);
    return { label: writes ? 'กำลังจัดการงานบน GitHub' : runs ? 'กำลังตรวจสถานะบน GitHub' : 'กำลังตรวจสอบข้อมูลจาก GitHub', detail: detail || `เครื่องมือ ${tool}`, kind: writes ? 'edit' : runs ? 'verify' : 'inspect' };
  }
  if (TOOL_READ.has(tool)) {
    return { label: 'กำลังตรวจสอบไฟล์และข้อมูลโปรเจกต์', detail: detail || `เครื่องมือ ${tool}`, kind: 'inspect' };
  }
  if (TOOL_WRITE.has(tool)) {
    return { label: 'กำลังแก้ไขโปรเจกต์', detail: detail || `เครื่องมือ ${tool}`, kind: 'edit' };
  }
  if (TOOL_VERIFY.has(tool)) {
    return { label: 'กำลังตรวจสอบความถูกต้อง', detail: detail || `เครื่องมือ ${tool}`, kind: 'verify' };
  }
  if (tool.startsWith('project_')) {
    return { label: 'กำลังตรวจสอบข้อมูลเวอร์ชันและประวัติ', detail: detail || `เครื่องมือ ${tool}`, kind: 'inspect' };
  }
  return { label: 'กำลังใช้เครื่องมือ', detail: detail || `เครื่องมือ ${tool}`, kind: 'tool' };
}

export function isTerminalRequestFailure(failure) {
  return !!failure && typeof failure === 'object' && failure.retryable === false;
}

/** Recover stale persisted Run state without inventing a successful completion. */
export function recoverOpenRunStatus(run, at = Date.now()) {
  if (!run || run.status !== 'running') return run;
  const events = Array.isArray(run.events) ? run.events : [];
  const endEvent = [...events].reverse().find(event => ['run_error', 'run_aborted', 'run_completed', 'run_incomplete'].includes(event?.type));
  if (endEvent) {
    const statusByEvent = { run_error: 'failed', run_aborted: 'aborted', run_completed: 'completed', run_incomplete: 'incomplete' };
    return { ...run, status: statusByEvent[endEvent.type], finishedAt: run.finishedAt || endEvent.at || at };
  }
  const failedRequest = events.find(event => event?.type === 'api_request_error' && event?.retryable === false);
  if (failedRequest) {
    return {
      ...run, status: 'failed', finishedAt: run.finishedAt || failedRequest.at || at,
      events: [...events, { at, type: 'run_recovered_failure_state', reason: 'มี API Request ล้มเหลวแบบไม่สามารถ Retry ได้ แต่สถานะ Run เดิมไม่ได้รับการปิด' }]
    };
  }
  return {
    ...run, status: 'interrupted', finishedAt: run.finishedAt || at,
    events: [...events, { at, type: 'run_interrupted_on_reopen', reason: 'พบสถานะ running ค้างจากการปิด/รีโหลดหน้า' }]
  };
}

export function getActivitySilenceSeconds(now, lastProviderAt) {
  if (!Number.isFinite(Number(lastProviderAt)) || Number(lastProviderAt) <= 0) return null;
  return Math.max(0, Math.floor((Number(now) - Number(lastProviderAt)) / 1000));
}

export function formatActivityDuration(milliseconds) {
  const total = Math.max(0, Math.floor(Number(milliseconds) / 1000) || 0);
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function explainProviderFailure(failure = {}, message = '') {
  const detail = String(message || failure.message || 'ไม่ทราบสาเหตุ').trim();
  if (/Failed to load image or audio file/i.test(detail) && /400/.test(detail)) {
    return 'HTTP 400 โมเดลเปิดไฟล์แนบไม่ได้ ลองแนบภาพใหม่เป็น JPEG หรือ PNG แล้วส่งอีกครั้ง';
  }
  const accepted = failure.providerAccepted === true;
  const partial = failure.partialOutputReceived === true;
  const retryable = failure.retryable === true;
  if (failure.outcome === 'unknown' || failure.code === 'CLIENT_STREAM_DISCONNECTED') {
    const partialText = partial ? ' ได้รับข้อมูลบางส่วนก่อนการเชื่อมต่อขาดหาย' : '';
    return `${detail}${partialText} · ไม่ทราบว่า Provider ดำเนินคำขอต่อหรือคิดค่าใช้จ่ายแล้วหรือไม่ จึงไม่ Retry อัตโนมัติเพื่อป้องกัน Request ซ้ำ`;
  }
  if (retryable) {
    const stage = accepted ? 'หลังจาก Provider รับคำขอแล้ว' : 'ก่อน Provider รับคำขอ';
    const partialText = partial ? ' โดยได้รับข้อมูลบางส่วนจาก Stream แล้ว' : '';
    return `${detail} (${stage}${partialText}) · ระบบจะ Retry ตามสถานะชั่วคราวที่ Provider ส่งกลับมา`;
  }
  if (failure.code === 'ERR_INCOMPLETE_STREAM') {
    const partialText = partial ? ' ได้รับข้อมูลบางส่วนแล้ว' : '';
    return `Stream จาก Provider สิ้นสุดก่อนส่งสัญญาณจบงาน [DONE]/finish_reason${partialText}; ยังยืนยันไม่ได้ว่าคำตอบหรือการแก้ไขเสร็จสมบูรณ์${accepted ? ' และเนื่องจาก Provider รับคำขอแล้วจึงไม่ Retry อัตโนมัติเพื่อป้องกัน Request/ค่าใช้จ่ายซ้ำ' : ''}`;
  }
  if (/service temporarily unavailable/i.test(detail)) {
    const stage = accepted ? 'หลังจาก Provider รับคำขอแล้ว' : 'ระหว่างเชื่อมต่อกับ Provider';
    const partialText = partial ? ' มีข้อมูลบางส่วนจาก Stream ก่อนเกิดข้อผิดพลาด' : '';
    const retryText = retryable
      ? ' ระบบจะลอง Request ใหม่ตามรหัสข้อผิดพลาดชั่วคราวที่ Provider ส่งกลับมา'
      : accepted || partial
        ? ' ระบบจึงไม่ Retry อัตโนมัติเพื่อป้องกัน Request/ค่าใช้จ่ายซ้ำ และเก็บสถานะไว้ให้ทำงานต่อได้'
        : '';
    return `Provider แจ้ง “Service temporarily unavailable” ${stage}.${partialText}${retryText}`;
  }
  if (accepted || partial) {
    return `${detail}${partial ? ' (ได้รับข้อมูลบางส่วนแล้ว)' : ''} ระบบไม่ Retry อัตโนมัติหลัง Provider รับคำขอ เพื่อป้องกันการเรียกซ้ำและค่าใช้จ่ายซ้ำ`;
  }
  return detail;
}


export function extractVisiblePlanSteps(text, minimumSteps = 2) {
  const source = String(text || '').slice(0, 6000);
  const heading = /(?:^|\n)[ \t]*(?:#{1,3}[ \t]*)?(?:แผนการดำเนินงาน|แผนงาน|Implementation plan|Plan)[ \t]*:?[ \t]*\r?\n/i.exec(source);
  if (!heading) return null;
  const body = source.slice(heading.index + heading[0].length).split(/\r?\n/);
  const steps = [];
  for (const line of body) {
    if (!line.trim()) {
      if (steps.length) break;
      continue;
    }
    const item = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.+?)\s*$/);
    if (!item) break;
    steps.push(item[1]
      .replace(/\*\*/g, '')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim());
    if (steps.length === 6) break;
  }
  const min = Math.max(1, Math.min(6, Number(minimumSteps) || 2));
  return steps.length >= min ? steps : null;
}

export function extractVisiblePlan(text, minimumSteps = 2) {
  return extractVisiblePlanSteps(text, minimumSteps)?.join(' · ').slice(0, 500) || null;
}

/** Remove a recognized public plan from the chat body after moving it to Activity. */
export function stripVisiblePlanFromText(text) {
  const source = String(text || '');
  const pattern = /(^|\n)[ \t]*(?:#{1,3}[ \t]*)?(?:แผนการดำเนินงาน|แผนงาน|Implementation plan|Plan)[ \t]*:?[ \t]*\r?\n(?:(?:[ \t]*(?:[-*•]|\d+[.)])\s+[^\r\n]*(?:\r?\n|$)){2,6})[ \t]*(?:\r?\n)?/i;
  return source.replace(pattern, prefix => prefix.startsWith('\n') ? '\n' : '').replace(/\n{3,}/g, '\n\n').trimStart();
}
