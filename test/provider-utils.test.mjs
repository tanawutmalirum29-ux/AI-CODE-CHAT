import test from 'node:test';
import assert from 'node:assert/strict';
import { isKobAIKey, isKobAIBase, rankKobCodingModels, selectKobDefaultModel, kobModelTier, shouldPingOnQuickKey, isMiniMaxM31Flash, extractOpenAIReasoningDelta, buildOpenAIAssistantMessage } from '../src/providers/provider-utils.js';

test('recognizes Kob AI keys by the provider prefix without exposing or parsing the secret', () => {
  assert.equal(isKobAIKey('kob_example:secret'), true);
  assert.equal(isKobAIKey(' KOB_example:secret '), true);
  assert.equal(isKobAIKey('sk-example'), false);
  assert.equal(isKobAIKey(''), false);
});

test('accepts only the documented Kob AI HTTPS API base path', () => {
  assert.equal(isKobAIBase('https://kob-ai.dev/v1'), true);
  assert.equal(isKobAIBase('https://www.kob-ai.dev/v1/'), true);
  assert.equal(isKobAIBase('http://kob-ai.dev/v1'), false);
  assert.equal(isKobAIBase('https://kob-ai.dev.evil.test/v1'), false);
  assert.equal(isKobAIBase('https://kob-ai.dev/other'), false);
});

test('ranks Kob flagship Claude and GPT models before coding/reasoning specialists', () => {
  const input = [
    'gemma-4', 'qwen3-vl-plus', 'glm-5.2', 'deepseek-v4-pro:0813',
    'openai/gpt-6-luna-pro', 'anthropic/claude-sonnet-5.5',
    'openai/gpt-6.1-terra-pro', 'anthropic/claude-opus-5.5',
    'openai/gpt-6.1-sol-pro', 'kimi-k2.7-code', 'qwen3-coder-flash',
    'text-embedding-3-large', 'whisper-large'
  ];
  assert.deepEqual(rankKobCodingModels(input).slice(0, 8), [
    'anthropic/claude-opus-5.5',
    'openai/gpt-6.1-sol-pro',
    'anthropic/claude-sonnet-5.5',
    'openai/gpt-6.1-terra-pro',
    'openai/gpt-6-luna-pro',
    'deepseek-v4-pro:0813',
    'glm-5.2',
    'kimi-k2.7-code'
  ]);
});

test('recognizes namespaced and unnamespaced model IDs and deduplicates catalog entries', () => {
  const ranked = rankKobCodingModels(['ZHIPU/GLM-5.2', 'kimi/kimi-k2.7-code', 'kimi/kimi-k2.7-code', 'Qwen/Qwen3-Coder-Flash']);
  assert.deepEqual(ranked, ['ZHIPU/GLM-5.2', 'kimi/kimi-k2.7-code', 'Qwen/Qwen3-Coder-Flash']);
  assert.equal(rankKobCodingModels(['claude-opus-5.5', 'gpt-6.1-sol-pro']).length, 2);
});

test('keeps a usable fallback for ordinary chat model ids without known family labels', () => {
  assert.deepEqual(rankKobCodingModels(['model-b', 'model-a']), ['model-a', 'model-b']);
});

test('filters obvious non-chat modalities but keeps text reasoning and flagship models', () => {
  const ranked = rankKobCodingModels(['qwen3-vl-plus', 'deepseek-v4-pro:0813', 'text-embedding-3-large', 'whisper-large', 'anthropic/claude-opus-5.5']);
  assert.deepEqual(ranked, ['anthropic/claude-opus-5.5', 'deepseek-v4-pro:0813', 'qwen3-vl-plus']);
  assert.deepEqual(rankKobCodingModels(['gemma-4','custom-vision','qwen-omni']), ['custom-vision','gemma-4','qwen-omni']);
});

test('selects a balanced Sonnet default while keeping Opus and GPT flagships selectable', () => {
  const models = ['anthropic/claude-opus-5.5', 'openai/gpt-6.1-terra-pro', 'anthropic/claude-sonnet-5.5'];
  assert.equal(selectKobDefaultModel(models), 'anthropic/claude-sonnet-5.5');
  assert.equal(selectKobDefaultModel(['openai/gpt-6.1-terra-pro', 'glm-5.2']), 'openai/gpt-6.1-terra-pro');
  assert.equal(selectKobDefaultModel(['glm-5.2']), 'glm-5.2');
});

test('classifies flagship, fast and coding models for separate UI groups', () => {
  assert.equal(kobModelTier('anthropic/claude-opus-5.5'), 'flagship');
  assert.equal(kobModelTier('openai/gpt-6.1-sol-pro'), 'flagship');
  assert.equal(kobModelTier('anthropic/claude-haiku-5.5'), 'fast');
  assert.equal(kobModelTier('deepseek-v4-pro:0813'), 'coding');
});

test('skips paid chat-completion setup ping for Kob AI but keeps normal provider checks', () => {
  assert.equal(shouldPingOnQuickKey('Kob AI'), false);
  assert.equal(shouldPingOnQuickKey('OpenAI'), true);
  assert.equal(shouldPingOnQuickKey('DeepSeek'), true);
});


test('MiniMax M3.1 Flash: identifies the model ID in namespaced/case variants', () => {
  assert.equal(isMiniMaxM31Flash('minimax-m3.1-flash'), true);
  assert.equal(isMiniMaxM31Flash('MiniMax/MiniMax-M3.1-Flash'), true);
  assert.equal(isMiniMaxM31Flash('minimax-m3-flash'), false);
  assert.equal(isMiniMaxM31Flash('minimax-m3.1'), false);
});

test('MiniMax M3.1 Flash: reads reasoning_content without leaking it into user-facing text', () => {
  assert.equal(extractOpenAIReasoningDelta({ reasoning_content: 'private thought' }), 'private thought');
  assert.equal(extractOpenAIReasoningDelta({ content: 'visible answer' }), '');
});

test('MiniMax M3.1 Flash: sends reasoning_content back together with the original tool_calls', () => {
  const assistant = buildOpenAIAssistantMessage({
    text: '', reasoningContent: 'reasoning bytes from provider',
    toolCalls: [{ id: 'call_1', name: 'local_read', input: { path: 'src/index.js' } }]
  }, 'minimax-m3.1-flash');
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content, null);
  assert.equal(assistant.reasoning_content, 'reasoning bytes from provider');
  assert.deepEqual(assistant.tool_calls, [{
    id: 'call_1', type: 'function', function: { name: 'local_read', arguments: '{"path":"src/index.js"}' }
  }]);
});

test('Other models do not receive a MiniMax-only reasoning_content field', () => {
  const assistant = buildOpenAIAssistantMessage({ text: 'answer', reasoningContent: 'private', toolCalls: [] }, 'claude-sonnet');
  assert.deepEqual(assistant, { role: 'assistant', content: 'answer' });
});

import { classifyMediaModel, mediaModelsOf, isRunPodBase, moderationEndpointFor } from '../public/studio-utils.mjs';

test('shared Studio classifier honors provider metadata then overrides then heuristic fallback', () => {
  assert.equal(classifyMediaModel({ id: 'odd-1', kind: 'video' }, { 'odd-1': 'image' }), 'video');
  assert.equal(classifyMediaModel({ id: 'odd-2' }, { 'odd-2': 'image' }), 'image');
  assert.equal(classifyMediaModel({ id: 'array-task', task: ['text-to-image', 'text-to-video'] }), 'image');
  assert.equal(classifyMediaModel({ id: 'array-modality', modality: ['text'] }), 'chat');
  assert.equal(classifyMediaModel({ id: 'odd-3-flux' }), 'image');
  assert.equal(classifyMediaModel({ id: 'truly-unknown' }), 'other');
  assert.deepEqual(mediaModelsOf('other', ['truly-unknown']), ['truly-unknown']);
});

test('RunPod proxy endpoint recognition accepts every proxy port without suffix spoofing', () => {
  for (const port of [3000, 8001, 8188, 9000]) assert.equal(isRunPodBase(`https://pod-${port}.proxy.runpod.net/v1`), true);
  assert.equal(isRunPodBase('https://pod-8001.proxy.runpod.net.attacker.test/v1'), false);
  assert.equal(isRunPodBase('https://runpod.net.attacker.test/v1'), false);
});

test('RunPod moderation endpoint includes the Bridge /v1 prefix when the root URL was pasted', () => {
  assert.equal(moderationEndpointFor('https://pod-8001.proxy.runpod.net'), 'https://pod-8001.proxy.runpod.net/v1/moderation');
  assert.equal(moderationEndpointFor('https://pod-8001.proxy.runpod.net/'), 'https://pod-8001.proxy.runpod.net/v1/moderation');
  assert.equal(moderationEndpointFor('https://pod-8001.proxy.runpod.net/v1/'), 'https://pod-8001.proxy.runpod.net/v1/moderation');
  assert.equal(moderationEndpointFor('https://bridge.example/v1'), 'https://bridge.example/v1/moderation');
});
