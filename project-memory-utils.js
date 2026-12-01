const PROGRESS_START = '[Agent Progress Mirror]';
const PROGRESS_END = '[/Agent Progress Mirror]';

/** Replace only the reserved progress block while preserving user-authored notes before and after it. */
export function mergeAgentProgressMirror(currentValue, progressValue, maxChars = Infinity) {
  const current = String(currentValue || '');
  const progress = String(progressValue || '').trim();
  const startAt = current.indexOf(PROGRESS_START);
  let base = current;
  if (startAt >= 0) {
    const endAt = current.indexOf(PROGRESS_END, startAt + PROGRESS_START.length);
    // Legacy v1.20 early builds used a start marker only; drop that old mirror tail on first rewrite.
    base = endAt >= 0
      ? current.slice(0, startAt) + current.slice(endAt + PROGRESS_END.length)
      : current.slice(0, startAt);
  }
  const block = progress ? `${PROGRESS_START}\n${progress}\n${PROGRESS_END}` : '';
  const next = [base.trim(), block].filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n');
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : Infinity;
  return Number.isFinite(limit) && next.length > limit ? next.slice(-limit) : next;
}
