import { normalizeGithubTarget } from './github-workspace.mjs';

const RESUMABLE_STATUSES = new Set(['aborted', 'interrupted', 'incomplete', 'failed', 'truncated']);
const normalizeIntent = value => String(value || '').trim().toLowerCase().replace(/[.!?。！？]+$/g, '').replace(/\s+/g, ' ');

export function isResumeIntent(value) {
  const text = normalizeIntent(value);
  return /^(?:ต่อ|ต่อเลย|ทำต่อ|ทำงานต่อ|ดำเนินการต่อ|ดำเนินต่อ|ไปต่อ|ต่อจากเดิม|ต่อจากที่ค้างไว้|ทำงานที่ค้างต่อ|resume|resume task|continue|continue task|continue previous task)$/i.test(text);
}

const lastUserView = view => {
  for (let i = (Array.isArray(view) ? view.length : 0) - 1; i >= 0; i--) {
    if (view[i]?.r === 'u' && String(view[i]?.text || '').trim()) return view[i];
  }
  return null;
};

function resolveOriginalUser({ run, history, view }) {
  if (Number.isInteger(run?.userMessageIndex)) {
    const message = history?.[run.userMessageIndex];
    if (message?.role === 'user' && !message.internal) return { index: run.userMessageIndex, message };
  }

  // Compatibility with runs created before explicit checkpoint metadata existed.
  const start = Number(run?.startedAt) || Number.POSITIVE_INFINITY;
  const userViews = (Array.isArray(view) ? view : []).filter(item => item?.r === 'u' && Number(item.at) <= start);
  const ordinal = userViews.length - 1;
  const userMessages = (Array.isArray(history) ? history : [])
    .map((message, index) => ({ message, index }))
    .filter(item => item.message?.role === 'user' && !item.message.internal);
  if (ordinal >= 0 && userMessages[ordinal]) return userMessages[ordinal];
  const fallback = userMessages.at(-1);
  return fallback || null;
}

function isLegacyNoopContinuation({ runs, view }) {
  const latest = runs.at(-1);
  const lastUser = lastUserView(view);
  return !!latest
    && latest.status === 'completed'
    && latest.agentMode === 'off'
    && (Number(latest.toolCalls) || 0) === 0
    && latest.wrote !== true
    && isResumeIntent(lastUser?.text);
}

/**
 * Find an interrupted Agent task that the user is asking to continue.
 * Also recovers the v1.27.8 failure mode: a short "ต่อ" was accidentally sent
 * as a normal chat request (agentMode=off), producing a no-op completed Run.
 */
export function findPendingResume({ runs, history, view, selectedProjectId = null } = {}) {
  if (!Array.isArray(runs) || !runs.length) return null;
  const latest = runs.at(-1);
  let candidates = runs.slice().reverse();

  if (isLegacyNoopContinuation({ runs, view })) {
    const placeholderIndex = runs.length - 1;
    candidates = runs.slice(0, placeholderIndex).reverse();
  } else if (!RESUMABLE_STATUSES.has(latest?.status)) {
    return null;
  }

  const run = candidates.find(item => RESUMABLE_STATUSES.has(item?.status) && !item?.resumedByRunId && ['local', 'off'].includes(item?.agentMode));
  if (!run) return null;
  const original = resolveOriginalUser({ run, history, view });
  const originalText = String(run.userRequestText || original?.message?.text || '').trim();
  if (!originalText) return null;

  return {
    run,
    userMessageIndex: original?.index ?? null,
    originalText,
    projectId: run.github ? null : run.projectId || selectedProjectId || null,
    github: run.github ? normalizeGithubTarget(run.github) : null,
    source: run.github ? 'github' : 'zip',
    agentMode: run.agentMode === 'off' ? 'off' : 'local',
    originalImagesAvailable: !!original?.message?.images?.length,
    hadOriginalImages: run.userHadImages === true,
    legacyNoopContinuation: isLegacyNoopContinuation({ runs, view })
  };
}

export function buildResumeInstruction(resume) {
  const run = resume?.run || {};
  const events = Array.isArray(run.events) ? run.events : [];
  const starts = events.filter(event => event?.type === 'tool_started');
  const finishes = events.filter(event => event?.type === 'tool_finished');
  const finishedIds = new Set(finishes.map(event => event.id).filter(Boolean));
  const pending = starts.filter(event => event.id && !finishedIds.has(event.id));
  const summary = [];

  for (const event of finishes.slice(-8)) {
    const output = String(event.output || '').trim();
    const result = event.status === 'unknown' || event.status === 'cancelled' ? 'ยังไม่ยืนยันผล (ตรวจสถานะจริงก่อนทำซ้ำ)' : event.ok ? 'เสร็จแล้ว' : 'เกิดข้อผิดพลาด';
    summary.push(`- ${event.name || 'tool'}: ${result}${output ? ` · ผลล่าสุด: ${output.slice(0, 700)}` : ''}`);
  }
  for (const event of pending.slice(-4)) summary.push(`- ${event.name || 'tool'}: เริ่มแล้วแต่ไม่มีผลลัพธ์ยืนยัน (ตรวจสถานะจริงก่อนทำซ้ำ)`);

  const workStatus = starts.length === 0
    ? 'Run ก่อนหน้าถูกหยุดก่อนมี Tool Call; ยังไม่มีการแก้ไฟล์ที่ระบบบันทึกยืนยันได้ ให้เริ่มทำคำสั่งเดิมได้เลย'
    : summary.length
      ? `เหตุการณ์เครื่องมือก่อนหยุด:\n${summary.join('\n')}`
      : 'มีการเรียกเครื่องมือก่อนหยุด แต่ไม่มีผลลัพธ์ที่บันทึกได้ครบ ให้ตรวจสถานะ Workspace จริงก่อนทำซ้ำ';
  const partialOutput = String(run.partialOutput || '').trim().slice(-3000);

  return [
    `[AICC_RESUME_TASK] ต่อจากงานเดิมที่ถูกหยุด`,
    `Run เดิม: ${String(run.id || 'ไม่ทราบ ID')}`,
    `สถานะเดิม: ${String(run.status || 'interrupted')}`,
    ...(resume?.github ? [`GitHub เดิม: ${resume.github.repository} · Branch: ${resume.github.branch} ให้ทำต่อใน Repository และ Branch เดิมนี้`] : []),
    'คำสั่งต้นฉบับของผู้ใช้ยังอยู่ในประวัติด้านบนและเป็นข้อกำหนดหลัก ห้ามตีความข้อความสั้นว่า “ต่อ” เป็นงานใหม่ และไม่ต้องถามให้ผู้ใช้พิมพ์คำสั่งเดิมซ้ำ',
    'ให้ดำเนินงานเดิมต่อจากสถานะ Workspace ปัจจุบัน ตรวจไฟล์/ผลลัพธ์ที่มีอยู่ก่อนเพื่อไม่ทำซ้ำสิ่งที่สำเร็จแล้ว จากนั้นทำเฉพาะขั้นตอนที่ยังไม่เสร็จและตรวจสอบตามความจำเป็น',
    workStatus,
    ...(partialOutput ? [`ข้อความบางส่วนที่โมเดลส่งมาก่อนหยุด (ใช้เป็นบริบทเท่านั้น ยังไม่ใช่หลักฐานว่างานเสร็จ):\n${partialOutput}`] : []),
    ...(resume?.hadOriginalImages && !resume?.originalImagesAvailable ? ['คำสั่งเดิมมีภาพแนบ แต่ระบบไม่เก็บข้อมูลภาพไบนารีในประวัติหลัง Reload; ดำเนินต่อจากข้อมูลข้อความ/Workspace ที่มี หากภาพจำเป็นจริงจึงค่อยแจ้งผู้ใช้ให้แนบภาพนั้นใหม่'] : [])
  ].join('\n');
}
