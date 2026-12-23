// Labels and capabilities only. The share protocol never accepts a provider URL or an arbitrary model.
export const shareProfiles = new Map([
  ['14', ['Qwen3 14B', 'chat']],
  ['32', ['Qwen3 32B', 'chat']],
  ['vl', ['Qwen3.5 27B', 'chat', 'vision']],
  ['image', ['พู่กัน · Qwen Rapid v23', 'image']],
  ['duo', ['มะลิ + พู่กัน', 'chat', 'vision', 'image']],
  ['combo', ['Qwen3.5 + Qwen Rapid', 'chat', 'vision', 'image']],
  ['video', ['Wan 2.2 + Qwen Rapid', 'video', 'image']],
  ['sulphur', ['Sulphur 2 + Qwen Rapid', 'video', 'image']],
  ['hyperswap', ['HyperSwap 1a', 'swap']],
  ['qwen4', ['มะลิ', 'chat', 'vision']],
  ['coder14', ['Qwen2.5 Coder 14B', 'code']],
  ['coder30', ['Qwen3 Coder 30B', 'code']]
]);
export const shareKinds = new Map([
  ['chat','ข้อความ'], ['code','เขียนโค้ด'], ['vision','อ่านภาพ'], ['image','สร้างภาพ'],
  ['video','สร้างวิดีโอ'], ['swap','สลับใบหน้า']
]);

// Keep the upstream model ID in request payloads and saved selections.
export function modelLabel(id) {
  if (id === 'qwen-rapid-aio-nsfw-v23') return 'พู่กัน';
  return id === 'qwen4-prompt' ? shareProfiles.get('qwen4')[0] : id;
}

// Only offer a saved RunPod advertising both models for private generation.
export function isDuoProvider(p) {
  return p?.type==='openai' && typeof p.id==='string' && /^[\w-]{1,100}$/.test(p.id) &&
    /^https:\/\/[a-z0-9][a-z0-9-]{4,55}-[1-9]\d{0,4}\.proxy\.runpod\.net\/v1\/*$/.test(p.baseUrl) &&
    Array.isArray(p.models) && p.models.includes('qwen4-prompt') && p.models.includes('qwen-rapid-aio-nsfw-v23');
}
