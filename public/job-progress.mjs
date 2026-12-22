// Shared terminal projection for the database and a reconnecting chat.
// No HTML, credentials or raw model/tool arguments in the public status.
export function jobSummary(job) {
  const q = job.requests, u = job.usage;
  return [
    'รอบ ' + job.alarms, 'Model API ' + q.attempted + '/' + job.callCap +
      ' (สำเร็จ ' + q.completed + ' · ล้มเหลว ' + q.failed + ' · ไม่ทราบผล ' + q.unknown + ')',
    'GitHub API ' + job.github, 'Subrequest ที่นับได้ ' + job.subrequests + ' (รอบนี้ ' + job.slice + ' · สูงสุด ' + job.peak + ')',
    'Retry ' + job.retries, 'แคช ' + job.hits, 'เครื่องมือ ' + job.tools,
    'โทเคนเข้า ' + (u.in ?? '—') + ' / ออก ' + (u.out ?? '—') + ' / แคช ' + (u.cached ?? '—'),
    job.credits == null ? 'ไม่ทราบราคา' : 'ประมาณ ' + job.credits + '/' + job.creditCap + ' เครดิต',
    job.warning ? 'ใกล้ถึงเพดานงาน' : ''
  ].filter(Boolean).join(' · ');
}

export function projectJob(chat, job) {
  const run = chat.runs?.at(-1);
  if (!run?.background || run.id !== job.id || run.status !== 'background' || !job.finished) return false;
  const item = chat.view.find(entry => entry.runId === job.id && entry.r === 'a');
  if (!item) return false;
  const label = job.status === 'attention' ? 'ต้องการการดำเนินการจากผู้ใช้ · ' + job.stage : job.stage;
  const text = [job.output, label, jobSummary(job), job.code && (job.code + (job.lastRequest ? ' · Request ' + job.lastRequest : ''))].filter(Boolean).join('\n\n');
  Object.assign(run, { status: job.status, finishedAt: job.finished, tokens: job.usage, requestMeter: job.requests,
    estimatedCredits: job.credits, creditRate: job.rate, creditBudget: job.creditCap, toolCalls: job.tools,
    activityLabel: label, activityDetail: jobSummary(job), wrote: job.writes > 0 });
  run.events.push({ type: 'background_' + job.status, at: job.finished, requests: job.requests });
  delete item.segs;
  item.text = text;
  item.at = job.finished;
  chat.history.push({ role: 'assistant', text: [job.output, label].filter(Boolean).join('\n\n'),
    usage: { model: job.model, ...job.requests, estimatedCredits: job.credits, creditRate: job.rate, tokens: job.usage } });
  return true;
}
