const KOB_NON_CHAT = /embed|whisper|tts|dall-e|image|moderation|realtime|audio|transcribe|rerank|guard|search|exp\b|robotics|live|veo|imagen|aqa|computer-use|learnlm|gemma|vision|(?:^|[-_/])vl(?:[-_/]|$)|omni/i;

// Order is curated from the user's live Kob AI catalog screenshots. Only IDs
// actually returned by /v1/models can enter the list; names are never invented.
const KOB_MODEL_PRIORITY = [
  /claude.*opus.*5[._-]?5/i,
  /gpt.*6[._-]?1.*sol.*pro/i,
  /claude.*sonnet.*5[._-]?5/i,
  /gpt.*6[._-]?1.*terra.*pro/i,
  /gpt.*6.*luna.*pro/i,
  /deepseek.*v4.*pro/i,
  /glm[-_/]?5[._-]?2/i,
  /kimi.*k2[._-]?7.*code|kimi.*k3(?:[._-]?1)?.*pro/i,
  /qwen.*coder|coder.*qwen/i,
  /deepseek.*(?:coder|reasoner|r1|v4.*flash)/i,
  /glm[-_/]?5[._-]?3/i,
  /kimi.*code/i,
  /claude.*haiku.*5[._-]?5/i,
  /qwen.*(?:max|plus)/i,
  /minimax.*m2[._-]?5/i,
  /nemotron.*super/i,
  /mistral.*large/i,
  /gpt[-_/]?oss/i
];

const KOB_FLAGSHIP = [
  /claude.*(?:opus|sonnet).*5[._-]?5/i,
  /gpt.*6[._-]?1.*(?:sol|terra).*pro/i,
  /gpt.*6.*luna.*pro/i
];

export function isKobAIKey(value) {
  return /^kob_/i.test(String(value || '').trim());
}

export function isKobAIBase(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && ['kob-ai.dev', 'www.kob-ai.dev'].includes(url.hostname.toLowerCase()) && url.pathname.replace(/\/+$/, '') === '/v1';
  } catch {
    return false;
  }
}

// Keep the account's live catalog as the source of truth, rank flagship and
// code/reasoning families first, and filter out non-chat modalities.
export function rankKobCodingModels(input) {
  const models = [...new Set((Array.isArray(input) ? input : []).map(x => String(x || '').trim()).filter(Boolean))];
  const pool = models.filter(model => !KOB_NON_CHAT.test(model));
  const rank = model => {
    const index = KOB_MODEL_PRIORITY.findIndex(pattern => pattern.test(model));
    return index < 0 ? KOB_MODEL_PRIORITY.length : index;
  };
  return pool.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

export function kobModelTier(model) {
  const name = String(model || '');
  if (KOB_FLAGSHIP.some(pattern => pattern.test(name))) return 'flagship';
  if (/claude.*haiku/i.test(name)) return 'fast';
  return 'coding';
}

// Prefer a capable but less costly flagship for first-time setup; keep Opus and
// the other top models visible and selectable rather than silently defaulting
// every new account to the most expensive tier.
export function selectKobDefaultModel(input) {
  const ranked = rankKobCodingModels(input);
  const preferred = [
    /claude.*sonnet.*5[._-]?5/i,
    /gpt.*6[._-]?1.*terra.*pro/i,
    /deepseek.*v4.*pro/i,
    /glm[-_/]?5[._-]?2/i,
    /kimi.*k2[._-]?7.*code/i,
    /qwen.*coder|coder.*qwen/i
  ];
  for (const pattern of preferred) {
    const match = ranked.find(model => pattern.test(model));
    if (match) return match;
  }
  return ranked[0] || '';
}

export function shouldPingOnQuickKey(providerName) {
  return !['Kob AI', 'NVIDIA NIM'].includes(String(providerName || ''));
}

// MiniMax M3.1 Flash returns its thinking stream in `reasoning_content`.
// Preserve it privately across tool rounds; never expose its contents in the UI.
export function isMiniMaxM31Flash(model) {
  return /minimax.*m3[._-]?1.*flash/i.test(String(model || ''));
}

export function extractOpenAIReasoningDelta(delta) {
  if (!delta || typeof delta !== 'object') return '';
  if (typeof delta.reasoning_content === 'string') return delta.reasoning_content;
  if (typeof delta.reasoning === 'string') return delta.reasoning;
  if (Array.isArray(delta.reasoning_details)) {
    return delta.reasoning_details.map(item => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') return String(item.text ?? item.content ?? '');
      return '';
    }).join('');
  }
  return '';
}

export function buildOpenAIAssistantMessage(message, model) {
  const out = {
    role: 'assistant',
    content: message?.text || null
  };
  if (Array.isArray(message?.toolCalls) && message.toolCalls.length) {
    out.tool_calls = message.toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.input || {}) }
    }));
  }
  if (isMiniMaxM31Flash(model) && typeof message?.reasoningContent === 'string' && message.reasoningContent) {
    out.reasoning_content = message.reasoningContent;
  }
  return out;
}


export const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
export const NVIDIA_DEFAULT_MAX_TOKENS = 4096;
export function isNvidiaBase(value) {
  try {
    const u = new URL(String(value || '').trim());
    return u.origin === 'https://integrate.api.nvidia.com' && !u.username && !u.password && !u.search && !u.hash && u.pathname.replace(/\/+$/, '') === '/v1';
  } catch { return false; }
}
export function normalizeNvidiaKey(value) {
  return String(value || '').trim().replace(/^Bearer\s+(?=nvapi-)/i, '');
}
export function isNvidiaKey(value) {
  return /^nvapi-[^\s]+$/i.test(normalizeNvidiaKey(value));
}
export function rankNvidiaModels(input) {
  const models = [...new Set((Array.isArray(input) ? input : []).map(x => String(x || '').trim()).filter(Boolean))];
  const nonChat = /embed|rerank|guard|moderation|retriev|asr|whisper|tts|transcrib|diffusion|text-to-image|text-to-video|image-generation|video-generation|segmentation|nemotron-parse|robotics/i;
  const preferred = [/qwen.*coder|coder.*qwen/i, /deepseek.*(?:coder|v4|r1)/i, /nemotron.*(?:super|ultra|nano)/i, /qwen.*(?:instruct|a\d+b)/i, /kimi|glm|mistral/i, /llama.*instruct/i];
  const rank = id => { const i = preferred.findIndex(re => re.test(id)); return i < 0 ? preferred.length : i; };
  return models.filter(id => !nonChat.test(id)).sort((a,b) => rank(a)-rank(b) || a.localeCompare(b, undefined, {numeric:true}));
}
export function nvidiaMaxTokens(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : NVIDIA_DEFAULT_MAX_TOKENS;
}
export function withNvidiaEnvironmentProvider(settings = {}, env = process.env) {
  if (!String(env.NVIDIA_API_KEY || '').trim()) return settings;
  const providers = Array.isArray(settings.providers) ? settings.providers : [];
  if (providers.some(p => isNvidiaBase(p.baseUrl) && !p.apiKey && p.envKey === 'NVIDIA_API_KEY')) return settings;
  const model = String(env.NVIDIA_MODEL || '').trim();
  return { ...settings, providers: [...providers, { id: 'nvidia-nim-env', name: 'NVIDIA NIM (Environment)', type: 'openai', baseUrl: NVIDIA_BASE, envKey: 'NVIDIA_API_KEY', apiKey: '', model, models: model ? [model] : [], maxTokens: NVIDIA_DEFAULT_MAX_TOKENS, recommendedModels: [] }] };
}
