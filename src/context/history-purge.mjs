export const RUNPOD_QWEN_CHAT_MODEL_ID = 'ai-code-chat-fiction';
export const RUNPOD_QWEN_CHAT_PROVIDER_NAME = 'RunPod Qwen Chat';

export const isRunpodQwenChatProvider = provider =>
  !!provider && (
    String(provider.model || '') === RUNPOD_QWEN_CHAT_MODEL_ID
    || String(provider.name || '').trim().toLowerCase() === RUNPOD_QWEN_CHAT_PROVIDER_NAME.toLowerCase()
  );

const isTargetRun = run =>
  !!run && (
    String(run.model || '') === RUNPOD_QWEN_CHAT_MODEL_ID
    || String(run.provider || '').trim().toLowerCase() === RUNPOD_QWEN_CHAT_PROVIDER_NAME.toLowerCase()
  );

const historyRole = message => message?.role === 'user' ? 'u' : message?.role === 'assistant' ? 'a' : '';
const viewRole = message => message?.r === 'u' || message?.r === 'a' ? message.r : '';
const runMessageIndex = run => {
  const value = run?.userMessageIndex;
  if (value == null || value === '') return -1;
  const index = Number(value);
  return Number.isInteger(index) && index >= 0 ? index : -1;
};

function inferUserIndex(history, assistantIndex) {
  for (let index = assistantIndex - 1; index >= 0; index--) {
    if (history[index]?.role === 'user' && history[index]?.internal !== true) return index;
  }
  return -1;
}

/**
 * Remove only Qwen replies and runs. Preserve a shared user prompt when another
 * model replied to it, including retries/resumes. Never guess in ambiguous chats.
 * If the persisted view cannot be aligned safely, the caller must not mutate the chat.
 */
export function planRunpodQwenTurnPurge(chat) {
  const history = Array.isArray(chat?.history) ? chat.history : [];
  const view = Array.isArray(chat?.view) ? chat.view : [];
  const runs = Array.isArray(chat?.runs) ? chat.runs : [];
  const targetRuns = runs.filter(isTargetRun);
  const modelAt = index => {
    const usageModel = String(history[index]?.usage?.model || '');
    const activityModel = String(view[index]?.segs?.find(segment => segment?.k === 'activity')?.model || '');
    return usageModel || activityModel;
  };
  const targetAssistantIndices = history.map((message, index) =>
    message?.role === 'assistant' && modelAt(index) === RUNPOD_QWEN_CHAT_MODEL_ID ? index : -1).filter(index => index >= 0);
  if (!targetRuns.length && !targetAssistantIndices.length) return { changed: false, chat, removedTurns: 0, removedRuns: 0 };
  const skip = reason => ({ changed: false, skipped: true, reason, chat, removedTurns: 0, removedRuns: 0 });

  if (history.length !== view.length || history.some((message, index) => historyRole(message) !== viewRole(view[index]))) {
    return skip('history_view_mismatch');
  }
  if (runs.some(run => !isTargetRun(run) && runMessageIndex(run) < 0)) return skip('unmapped_other_run');

  const starts = new Set(targetAssistantIndices.map(index => inferUserIndex(history, index)));
  if (starts.has(-1)) return skip('missing_user_prompt');
  for (const run of targetRuns) {
    const rawIndex = runMessageIndex(run);
    let index = rawIndex >= 0 && rawIndex < history.length && history[rawIndex]?.role === 'user'
      ? (history[rawIndex]?.internal ? inferUserIndex(history, rawIndex) : rawIndex)
      : -1;
    if (index < 0) {
      // A single legacy run can be linked only to one unambiguous tagged turn.
      if (targetRuns.length === 1 && starts.size === 1) index = [...starts][0];
    }
    if (index < 0) return skip('missing_turn_index');
    starts.add(index);
  }

  const sortedStarts = [...starts].sort((a, b) => a - b);
  const removed = new Set();
  const removedRunIds = new Set(targetRuns.map(run => String(run?.id || '')).filter(Boolean));
  for (const start of sortedStarts) {
    let end = history.length;
    for (let index = start + 1; index < history.length; index++) {
      if (history[index]?.role === 'user' && history[index]?.internal !== true) {
        end = index;
        break;
      }
    }
    const turnRuns = runs.filter(run => runMessageIndex(run) >= start && runMessageIndex(run) < end);
    const hasOtherRun = turnRuns.some(run => !isTargetRun(run));
    const hasOtherReply = history.some((message, index) => index > start && index < end
      && message?.role === 'assistant' && modelAt(index) && modelAt(index) !== RUNPOD_QWEN_CHAT_MODEL_ID);
    const shared = hasOtherRun || hasOtherReply;
    if (!shared) {
      const replies = history.filter((message, index) => index > start && index < end && message?.role === 'assistant');
      const unknownReply = history.some((message, index) => index > start && index < end
        && message?.role === 'assistant' && !modelAt(index));
      if (unknownReply && replies.length > turnRuns.filter(isTargetRun).length) return skip('ambiguous_untagged_reply');
      for (let index = start; index < end; index++) removed.add(index);
      continue;
    }
    // Retain the prompt and all other-model outputs in a mixed-model turn.
    for (let index = start + 1; index < end; index++) {
      const message = history[index];
      if (message?.role === 'assistant') {
        const model = modelAt(index);
        if (!model) return skip('ambiguous_mixed_model_reply');
        if (model === RUNPOD_QWEN_CHAT_MODEL_ID) removed.add(index);
      } else if (message?.internal) {
        if (!message.resumeOfRunId) return skip('ambiguous_resume');
        if (removedRunIds.has(String(message.resumeOfRunId))) removed.add(index);
      }
    }
  }
  const removedIndices = [...removed].sort((a, b) => a - b);
  const countRemovedBefore = index => {
    let low = 0, high = removedIndices.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (removedIndices[middle] < index) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const keptRuns = runs
    .filter(run => !isTargetRun(run))
    .map(run => {
      const next = { ...run };
      const oldIndex = runMessageIndex(run);
      if (oldIndex >= 0) {
        next.userMessageIndex = oldIndex - countRemovedBefore(oldIndex);
      }
      if (removedRunIds.has(String(next.resumedFromRunId || ''))) delete next.resumedFromRunId;
      if (removedRunIds.has(String(next.resumedByRunId || ''))) delete next.resumedByRunId;
      return next;
    });

  const nextHistory = history.filter((_, index) => !removed.has(index));
  const nextView = view.filter((_, index) => !removed.has(index));
  const previousAutoTitle = String(view.find(message => message?.r === 'u')?.text || '').trim().slice(0, 40)
    || (runs.length ? 'งานที่บันทึกการทำงาน' : 'แชทใหม่');
  const nextAutoTitle = String(nextView.find(message => message?.r === 'u')?.text || '').trim().slice(0, 40)
    || (keptRuns.length ? 'งานที่บันทึกการทำงาน' : 'แชทใหม่');
  const nextChat = {
    ...chat,
    history: nextHistory,
    view: nextView,
    runs: keptRuns,
    ...(String(chat.title || '') === previousAutoTitle ? { title: nextAutoTitle } : {})
  };
  // Derived notes contain references to original turn numbers.
  delete nextChat.memoryEnvelope;
  delete nextChat.contextState;
  const deleted = nextHistory.length === 0 && nextView.length === 0 && keptRuns.length === 0;
  return {
    changed: true,
    chat: deleted ? null : nextChat,
    removedTurns: sortedStarts.length,
    removedRuns: runs.length - keptRuns.length
  };
}
