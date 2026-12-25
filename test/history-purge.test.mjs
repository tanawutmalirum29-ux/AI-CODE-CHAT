import test from 'node:test';
import assert from 'node:assert/strict';
import { isRunpodQwenChatProvider, planRunpodQwenTurnPurge } from '../src/context/history-purge.mjs';

const viewFor = history => history.map((message, index) => ({
  r: message.role === 'user' ? 'u' : 'a',
  text: message.text || `${message.role}-${index}`
}));

test('identifies only the retired RunPod Qwen provider', () => {
  assert.equal(isRunpodQwenChatProvider({ name: 'RunPod Qwen Chat', model: 'custom-model' }), true);
  assert.equal(isRunpodQwenChatProvider({ name: 'Other', model: 'ai-code-chat-fiction' }), true);
  assert.equal(isRunpodQwenChatProvider({ name: 'RunPod Image', model: 'qwen-image' }), false);
});

test('removes only Qwen turns and reindexes runs while preserving other-provider history', () => {
  const history = [
    { role: 'user', text: 'qwen prompt' },
    { role: 'assistant', text: 'qwen answer', usage: { model: 'ai-code-chat-fiction' } },
    { role: 'user', text: 'other prompt' },
    { role: 'assistant', text: 'other answer', usage: { model: 'gpt-model' } }
  ];
  const result = planRunpodQwenTurnPurge({
    id: 'chat-1', title: 'qwen prompt', history, view: viewFor(history),
    runs: [
      { id: 'qwen-run', provider: 'RunPod Qwen Chat', model: 'ai-code-chat-fiction', userMessageIndex: 0 },
      { id: 'other-run', provider: 'OpenAI', model: 'gpt-model', userMessageIndex: 2 }
    ]
  });
  assert.equal(result.changed, true);
  assert.equal(result.removedTurns, 1);
  assert.equal(result.removedRuns, 1);
  assert.deepEqual(result.chat.history.map(message => message.text), ['other prompt', 'other answer']);
  assert.deepEqual(result.chat.view.map(message => message.r), ['u', 'a']);
  assert.equal(result.chat.runs[0].userMessageIndex, 0);
  assert.equal(result.chat.title, 'other prompt');
});

test('preserves shared prompts and other-provider replies in a mixed-model turn', () => {
  const history = [
    { role: 'user', text: 'one prompt' },
    { role: 'assistant', text: 'qwen answer', usage: { model: 'ai-code-chat-fiction' } },
    { role: 'assistant', text: 'retry answer', usage: { model: 'other-model' } },
    { role: 'user', text: 'keep this' },
    { role: 'assistant', text: 'keep answer' }
  ];
  const result = planRunpodQwenTurnPurge({
    history, view: viewFor(history),
    runs: [
      { id: 'qwen-run', provider: 'RunPod Qwen Chat', model: 'ai-code-chat-fiction', userMessageIndex: 0 },
      { id: 'retry-run', provider: 'Other', model: 'other-model', userMessageIndex: 0 },
      { id: 'kept-run', provider: 'Other', model: 'other-model', userMessageIndex: 3 }
    ]
  });
  assert.deepEqual(result.chat.history.map(message => message.text), ['one prompt', 'retry answer', 'keep this', 'keep answer']);
  assert.deepEqual(result.chat.runs.map(run => run.id), ['retry-run', 'kept-run']);
  assert.equal(result.chat.runs[1].userMessageIndex, 2);
});

test('can infer a legacy Qwen turn from assistant usage metadata', () => {
  const history = [
    { role: 'user', text: 'legacy prompt' },
    { role: 'assistant', text: 'legacy answer', usage: { model: 'ai-code-chat-fiction' } }
  ];
  const result = planRunpodQwenTurnPurge({
    history, view: viewFor(history),
    runs: [{ id: 'legacy-run', provider: 'RunPod Qwen Chat', model: 'ai-code-chat-fiction' }]
  });
  assert.equal(result.changed, true);
  assert.equal(result.chat, null);
  assert.equal(result.removedTurns, 1);
});

test('refuses to mutate a chat when its stored view cannot align with history', () => {
  const chat = {
    history: [{ role: 'user', text: 'keep' }],
    view: [],
    runs: [{ provider: 'RunPod Qwen Chat', model: 'ai-code-chat-fiction', userMessageIndex: 0 }]
  };
  const result = planRunpodQwenTurnPurge(chat);
  assert.equal(result.changed, false);
  assert.equal(result.skipped, true);
  assert.equal(result.chat, chat);
});

test('leaves unrelated chats unchanged', () => {
  const chat = { history: [], view: [], runs: [{ provider: 'OpenAI', model: 'gpt-model' }] };
  assert.deepEqual(planRunpodQwenTurnPurge(chat), { changed: false, chat, removedTurns: 0, removedRuns: 0 });
});
