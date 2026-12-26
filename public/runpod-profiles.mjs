// Private RunPod profile labels and capabilities.
export const runpodProfiles = new Map([
  ['qwen4', ['มะลิ', 'chat', 'vision']],
  ['duo', ['มะลิ + พู่กัน', 'chat', 'vision', 'image']],
  ['coder14', ['AI Coder · Qwen2.5 Coder 14B', 'code']],
  ['coder30', ['AI Coder · Qwen3 Coder 30B', 'code']],
  ['coder48', ['AI Coder · Qwen3-Coder-Next 80B · 48 GB', 'code']],
  ['movie-image', ['Movie · ทิวา / ทิวา Edit · 48 GB', 'image']],
  ['movie-video', ['Movie · เวหา · 48 GB', 'video']],
  ['image', ['พู่กัน · Qwen Rapid v23', 'image']],
  ['hyperswap', ['พู่กัน · HyperSwap 1a', 'swap']],
  ['video', ['Video AI · Wan 2.2 + พู่กัน', 'video', 'image']],
  ['sulphur', ['Video AI · Sulphur 2 + พู่กัน', 'video', 'image']]
]);
// Keep the upstream model ID in request payloads and saved selections.
export function modelLabel(id) {
  if (id === 'qwen-image-2512') return 'ทิวา · Qwen Image 2512';
  if (id === 'qwen-image-edit-2511') return 'ทิวา Edit · Qwen Image Edit 2511';
  if (id === 'wan-2.2-i2v-a14b') return 'เวหา · Wan 2.2 I2V A14B';
  if (id === 'wan-2.2-ti2v-5b') return 'Video AI · Wan 2.2';
  if (id === 'sulphur-2-ltx-2.3') return 'Video AI · Sulphur 2';
  if (id === 'qwen3-coder-next-80b') return runpodProfiles.get('coder48')[0];
  if (id === 'qwen25-coder-14b' || id === 'qwen3-coder-30b') return runpodProfiles.get(id === 'qwen25-coder-14b'?'coder14':'coder30')[0];
  if (id === 'qwen-rapid-aio-nsfw-v23') return 'พู่กัน';
  return id === 'qwen4-prompt' ? runpodProfiles.get('qwen4')[0] : id;
}

// Only offer a saved RunPod advertising the requested image model.
export function isPhukanProvider(p) {
  return p?.type==='openai' && typeof p.id==='string' && /^[\w-]{1,100}$/.test(p.id) &&
    /^https:\/\/[a-z0-9][a-z0-9-]{4,55}-[1-9]\d{0,4}\.proxy\.runpod\.net\/v1\/*$/.test(p.baseUrl) &&
    Array.isArray(p.models) && p.models.includes('qwen-rapid-aio-nsfw-v23');
}

export function isDuoProvider(p) {
  return isPhukanProvider(p) && p.models.includes('qwen4-prompt');
}

// Match retired project IDs, including the original registry paths and Ollama tags.
// Do not blanket-match "Qwen3" or models supplied by a user's own provider.
export function retiredModel(value) {
  const id=String(value?.id ?? value ?? '').trim().toLowerCase().split('/').at(-1);
  return /^(?:wut-friend|ai-code-chat-fiction|mali(?:4u?|17|06))(?::latest)?$/.test(id) ||
    /^qwen3-(?:14|32)b-abliterated(?:-gguf)?(?:[:.].*)?$/.test(id) ||
    /^qwen3\.5-(?:27b-abliterated|abliterated[:\-]27b)(?:-gguf)?(?:[:.-].*)?$/.test(id) ||
    /^qwen(?:3-vl-abliterated:8b|2\.5-vl-abliterated:32b)(?:[-:].*)?$/.test(id);
}

// Project only the selectable catalog. The stored provider and past runs are retained.
export function visibleProvider(p, retiredMali=false) {
  const visible={...p};
  for(const key of ['models','recommendedModels','studioModelMetadata']) {
    if(Array.isArray(p[key])) visible[key]=retiredMali?[]:p[key].filter(m=>!retiredModel(m));
  }
  for(const key of ['modelRates','studioModelKinds']) {
    if(p[key]) visible[key]=Object.fromEntries(Object.entries(p[key]).filter(([id])=>!retiredModel(id)));
  }
  if(retiredMali || retiredModel(p.model)) {
    visible.model='';
    visible.retiredModel=true;
  }
  return visible;
}
