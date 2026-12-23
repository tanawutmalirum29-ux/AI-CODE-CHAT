// ตัวช่วยของ Studio (เจนภาพ/วิดีโอ) ที่ใช้ร่วมกันทั้งเซิร์ฟเวอร์และเบราว์เซอร์ — ไม่มี dependency

export const VIDEO_RE = /video|veo|sora|kling|wan[-_.]?\d|runway|hailuo|seedance|pika|luma|ray[-_]?\d|cogvideo|vidu|pixverse|ltx|hunyuan|mochi|animatediff|svd/i;
export const IMAGE_RE = /qwen.*(?:image|rapid)|(?:image|rapid).*qwen|image|imagen|dall-e|gpt-image|nano-banana|flux|stable[-_.]?diffusion|sdxl|sd3|sd15|seedream|ideogram|recraft|kolors|cogview|midjourney|juggernaut|pony|dreamshaper/i;

export const STUDIO_LIMITS = {
  maxRefs: 8,
  maxUploadBytes: 12 * 1024 * 1024,
  maxAdminUploadBytes: 64 * 1024 * 1024,
  maxSwapVideoBytes: 128 * 1024 * 1024,
  maxPromptChars: 8000,
  maxImagesPerRequest: 4,
  maxItemsPerUser: 150,
  maxUploadsPerUser: 80,
  maxRunningPerUser: 3,
  maxThreadsPerUser: 20,
  maxThreadNameChars: 40
};

export const STUDIO_ASPECTS = ['auto', '1:1', '16:9', '9:16', '4:3', '3:4'];

// ---- RunPod / ComfyUI (โมเดลภาพที่รันบน GPU ของเรา) ----
// ชื่อ Checkpoint SDXL ที่ใช้บน ComfyUI — ไม่มีบริการเชิงพาณิชย์ใช้ชื่อเหล่านี้ จึงใช้ตรวจโมเดลโลคัลได้
export const LOCAL_SD_RE = /juggernaut|pony|dreamshaper/i;
export const isLocalSdModel = id => LOCAL_SD_RE.test(String(id || ''));
export const LOCAL_QWEN_RE = /qwen.*(?:rapid|image[-_.]?edit)|(?:rapid|image[-_.]?edit).*qwen/i;
export const isLocalQwenModel = id => LOCAL_QWEN_RE.test(String(id || ''));
export function isRunPodBase(base) {
  try { return /\.proxy\.runpod\.net$/i.test(new URL(String(base || '')).hostname); } catch { return false; }
}

// The paired Pod API accepts two images as JSON. The standalone worker
// uses multipart and also accepts video targets.
export function isPodHyperSwap(provider) {
  return provider?.type === 'facefusion' &&
    /^https:\/\/[a-z0-9-]+-\d+\.proxy\.runpod\.net\/v1\/?$/i.test(provider.base || provider.baseUrl || '');
}

// The bundled image bridge consumes only one input image. Do not silently
// submit two-image identity edits to an endpoint with unverified support.
export function swapBridgeError(provider = {}) {
  const base = provider.base || provider.baseUrl;
  if (provider.type === 'openai' && (isRunPodBase(base) || provider.envKey === 'RUNPOD_IMAGE_API_KEY' || provider.gpuEndpoint === true)) {
    return 'GPU Image Bridge รุ่นนี้อ่านเฉพาะภาพแรก จึงใช้ภาพเป้าหมายสลับหน้าไม่ได้ เลือก FaceFusion หรือบริการสลับหน้าที่รับภาพสองใบ';
  }
  return '';
}

// RunPod Bridge routes are mounted beneath /v1 even when an admin pasted only
// the public pod root. Preserve already-qualified/custom base paths.
export function moderationEndpointFor(base) {
  const url = new URL(String(base || ''));
  if (isRunPodBase(base)) {
    const path = url.pathname.replace(/\/+$/, '');
    if (!/(?:^|\/)v1$/i.test(path)) url.pathname = `${path}/v1`;
  }
  url.search = '';
  url.hash = '';
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}/moderation`;
}

const KIND_ALIASES = new Map([
  ['image', 'image'], ['images', 'image'], ['text-to-image', 'image'], ['text2image', 'image'], ['img', 'image'],
  ['video', 'video'], ['videos', 'video'], ['text-to-video', 'video'], ['text2video', 'video'],
  ['chat', 'chat'], ['text', 'chat'], ['llm', 'chat'], ['completion', 'chat'], ['embeddings', 'other'], ['embedding', 'other'], ['audio', 'other'], ['speech', 'other']
]);
const kindValue = value => {
  if (Array.isArray(value)) { const found = value.map(kindValue).filter(Boolean); return found.includes('image') ? 'image' : found.includes('video') ? 'video' : found.includes('chat') ? 'chat' : found[0] || null; }
  if (value && typeof value === 'object') {
    for (const key of ['kind', 'type', 'task', 'modality', 'name', 'id']) if (value[key] != null) { const k = kindValue(value[key]); if (k) return k; }
    return null;
  }
  const raw = String(value ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!raw) return null;
  if (KIND_ALIASES.has(raw)) return KIND_ALIASES.get(raw);
  for (const [needle, kind] of KIND_ALIASES) if (needle.length > 3 && raw.includes(needle)) return kind;
  return null;
};

/** Single source of truth for model classification (metadata > user override > name heuristic). */
export function classifyMediaModel(model, overrides = {}) {
  const entry = model && typeof model === 'object' ? model : { id: model };
  const id = String(entry.id ?? entry.name ?? entry.model ?? '').replace(/^models\//, '').trim();
  if (!id) return 'other';
  for (const field of ['kind', 'type', 'task', 'modality', 'modalities', 'capabilities']) {
    const found = kindValue(entry[field]);
    if (found) return found;
  }
  const override = overrides instanceof Map ? overrides.get(id) : overrides?.[id];
  const chosen = kindValue(override);
  if (chosen) return chosen;
  if (VIDEO_RE.test(id)) return 'video';
  if (IMAGE_RE.test(id)) return 'image';
  if (/embedding|whisper|audio|speech|transcrib|\btts\b|\basr\b/i.test(id)) return 'other';
  if (/chat|text|llama|qwen|mistral|claude|gpt|deepseek|gemma|phi/i.test(id)) return 'chat';
  return 'other';
}
// ค่าที่ผู้ใช้ปรับได้ (ว่าง/0 = ไม่ส่ง ให้ Provider ใช้ค่าเริ่มต้นของตัวเอง)
export const STUDIO_GEN_LIMITS = {
  steps: { min: 1, max: 150 },
  cfg: { min: 1, max: 100 },
  seconds: { min: 1, max: 180 },
  denoise: { min: 0.01, max: 1 },
  seedMax: 4294967295,
  negativeChars: 4000,
  maxPixels: 16777216
};
export function normalizeCustomSize(value, maxPixels = STUDIO_GEN_LIMITS.maxPixels) {
  const match = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.exec(String(value ?? '').trim());
  if (!match) return '';
  const width = Number(match[1]), height = Number(match[2]);
  const limit = Number.isFinite(Number(maxPixels)) ? Math.max(262144, Math.min(Number(maxPixels), 67108864)) : STUDIO_GEN_LIMITS.maxPixels;
  if (width < 256 || height < 256 || width > 8192 || height > 8192 || width * height > limit) return '';
  return `${width}x${height}`;
}
export function normalizeGenParams(b = {}, limits = {}) {
  const num = v => (v === '' || v === null || v === undefined ? NaN : Number(v));
  const out = {};
  const maxSteps = Math.max(1, Math.min(Number(limits.stepsMax) || STUDIO_GEN_LIMITS.steps.max, 1000));
  const maxCfg = Math.max(0, Math.min(Number(limits.cfgMax) || STUDIO_GEN_LIMITS.cfg.max, 1000));
  const steps = Math.trunc(num(b.steps));
  if (Number.isFinite(steps) && steps >= STUDIO_GEN_LIMITS.steps.min) out.steps = Math.min(steps, maxSteps);
  const cfg = num(b.cfg ?? b.cfg_scale);
  if (Number.isFinite(cfg) && cfg >= STUDIO_GEN_LIMITS.cfg.min) out.cfg = Math.min(Math.round(cfg * 10) / 10, maxCfg);
  const seed = Math.trunc(num(b.seed));
  if (Number.isFinite(seed) && seed >= 0) out.seed = Math.min(seed, STUDIO_GEN_LIMITS.seedMax);
  const denoise = num(b.denoise ?? b.strength);
  if (Number.isFinite(denoise) && denoise > 0) out.denoise = Math.min(Math.max(Math.round(denoise * 100) / 100, STUDIO_GEN_LIMITS.denoise.min), STUDIO_GEN_LIMITS.denoise.max);
  const negative = String(b.negative ?? b.negative_prompt ?? '').trim().slice(0, STUDIO_GEN_LIMITS.negativeChars);
  if (negative) out.negative = negative;
  const size = normalizeCustomSize(b.size, limits.maxPixels);
  if (size) out.size = size;
  const seconds = Math.trunc(num(b.seconds));
  if (Number.isFinite(seconds) && seconds >= STUDIO_GEN_LIMITS.seconds.min) out.seconds = Math.min(seconds, Math.max(1, Math.min(Number(limits.secondsMax) || STUDIO_GEN_LIMITS.seconds.max, 600)));
  return out;
}
// ขนาดมาตรฐานของ SDXL/Pony (ด้านยาว ≤ 1344, หารด้วย 8 ลงตัว) — เริ่มต้น 1024x1024
export const SDXL_SIZES = { '1:1': '1024x1024', '16:9': '1344x768', '9:16': '768x1344', '4:3': '1152x896', '3:4': '896x1152' };
// Qwen aspect presets stay within the Bridge's 1.5MP / 1536px limits and use 32px multiples.
export const QWEN_SIZES = { '1:1': '1024x1024', '16:9': '1536x864', '9:16': '864x1536', '4:3': '1152x864', '3:4': '864x1152' };

// รุ่นเริ่มต้นเมื่อ Provider ยังไม่ได้โหลดรายการโมเดล
export const STUDIO_FALLBACK_MODELS = {
  openai: { image: 'gpt-image-1', video: 'sora-2' },
  gemini: { image: 'gemini-2.5-flash-image', video: 'veo-3.0-fast-generate-001' },
  anthropic: { image: '', video: '' },
  replicate: { image: '', video: '' },
  fal: { image: '', video: '' }
};

// ---- FaceFusion Cloud GPU ----
export const FACEFUSION_MODELS = [
  'hyperswap_1a_256', 'hyperswap_1b_256', 'hyperswap_1c_256',
  'inswapper_128', 'inswapper_128_fp16', 'ghost_1_256', 'ghost_2_256', 'ghost_3_256',
  'alphaface_256', 'blendswap_256', 'hififace_unofficial_256', 'simswap_256',
  'simswap_unofficial_512', 'uniface_256'
];

// ---- โหมดสลับใบหน้า (Face swap) ----
// ชื่อฟิลด์ที่แต่ละโมเดลต้องการ: target = ภาพเป้าหมาย (ที่จะถูกเปลี่ยนใบหน้า), face = ภาพใบหน้าต้นทาง
// ตรวจสอบจากหน้า API ของ Replicate / fal.ai; โมเดลที่ไม่รู้จักใช้ค่าเริ่มต้นของ Replicate/fal
export const SWAP_PROFILES = {
  replicate: {
    'codeplugtech/face-swap': { target: 'input_image', face: 'swap_image' },
    'noahgsolomon/face-swap': { target: 'input_image', face: 'swap_image' },
    default: { target: 'input_image', face: 'swap_image' }
  },
  fal: {
    'half-moon-ai/ai-face-swap/faceswapimage': { target: 'target_image_url', face: 'source_face_url' },
    'fal-ai/face-swap': { target: 'base_image_url', face: 'swap_image_url' },
    default: { target: 'target_image_url', face: 'source_face_url' }
  },
  facefusion: {}
};
export function swapProfileFor(type, model) {
  const table = SWAP_PROFILES[type] || {};
  return table[String(model || '').replace(/:[0-9a-f]{16,}$/i, '')] || table.default;
}
// โมเดลสลับหน้าที่แนะนำต่อชนิด Provider (โมเดลสร้างภาพทั่วไปใช้ชุดเดียวกับโหมดภาพ)
export const SWAP_MODELS = {
  replicate: ['codeplugtech/face-swap', 'noahgsolomon/face-swap'],
  fal: ['half-moon-ai/ai-face-swap/faceswapimage', 'fal-ai/face-swap']
};
export const SWAP_ONLY_TYPES = ['replicate', 'fal', 'facefusion'];
export const isSwapOnlyType = t => SWAP_ONLY_TYPES.includes(t);

export function swapModelsOf(type, models) {
  if (type === 'facefusion') return [...new Set([...FACEFUSION_MODELS, ...(Array.isArray(models) ? models : [])])];
  if (SWAP_MODELS[type]) return [...new Set([...SWAP_MODELS[type], ...(Array.isArray(models) ? models : [])])];
  return mediaModelsOf('image', models);
}
export function pickSwapModel(type, models) {
  if (type === 'facefusion') return 'hyperswap_1a_256';
  if (SWAP_MODELS[type]) return SWAP_MODELS[type][0];
  return pickStudioModel('image', models) || STUDIO_FALLBACK_MODELS[type]?.image || '';
}

// คำสั่งสำหรับโมเดลสร้าง/แก้ภาพทั่วไป: ภาพที่ 1 = ใบหน้าต้นทาง, ภาพที่ 2 = ภาพเป้าหมาย
export function buildSwapPrompt(note = '') {
  const extra = String(note || '').trim();
  return [
    'Edit the SECOND image. Replace the face of the main person in the second image with the face of the person in the FIRST image.',
    'Keep everything else in the second image unchanged: body, pose, hair style, clothing, background, lighting, camera angle and image composition.',
    'Match skin tone, lighting and perspective so the result looks natural. The first image is only the identity reference for the face.',
    extra ? `Additional instruction: ${extra}` : ''
  ].filter(Boolean).join(' ');
}

export function modelIdOf(model) {
  return String(model && typeof model === 'object' ? (model.id ?? model.name ?? model.model ?? '') : model ?? '').replace(/^models\//, '').trim();
}
export function mediaModelsOf(kind, models, overrides = {}) {
  const seen = new Set();
  return (Array.isArray(models) ? models : [])
    .filter(entry => { const id = modelIdOf(entry); return id && !seen.has(id) && seen.add(id) && classifyMediaModel(entry, overrides) === kind; })
    .map(modelIdOf);
}

const PREFERRED = {
  image: [/qwen.*(?:rapid|image[-_.]?edit)|(?:rapid|image[-_.]?edit).*qwen/i, /gpt-image/i, /nano-banana|gemini.*flash.*image/i, /imagen/i, /flux/i, /juggernaut/i, /dreamshaper/i, /pony/i],
  video: [/sora/i, /veo.*fast/i, /veo/i, /kling|wan|seedance|hailuo/i]
};
export function pickStudioModel(kind, models, overrides = {}) {
  const pool = mediaModelsOf(kind, models, overrides);
  for (const re of PREFERRED[kind] || []) { const m = pool.find(x => re.test(x)); if (m) return m; }
  return pool[0] || '';
}

export function normalizeAspect(value) {
  return STUDIO_ASPECTS.includes(value) ? value : 'auto';
}

// OpenAI-compatible /images/*: gpt-image ใช้ 1536x1024 / 1024x1536, dall-e-3 ใช้ 1792x1024 / 1024x1792
export function openaiImageSize(aspect, model, base = '') {
  const a = normalizeAspect(aspect);
  // auto ต้องรักษาสัดส่วนภาพต้นฉบับ; ให้ Provider/Bridge คำนวณขนาดเอง ห้าม fallback เป็น 1:1
  if (a === 'auto') return '';
  if (isLocalQwenModel(model)) return QWEN_SIZES[a] || '';
  if (isLocalSdModel(model)) return SDXL_SIZES[a] || '';
  if (a === '1:1') return '1024x1024';
  const wide = a === '16:9' || a === '4:3';
  const big = /dall-e-3/i.test(String(model || ''));
  return wide ? (big ? '1792x1024' : '1536x1024') : (big ? '1024x1792' : '1024x1536');
}

export function openaiVideoSize(aspect) {
  const a = normalizeAspect(aspect);
  return ({ '1:1': '1024x1024', '16:9': '1280x720', '9:16': '720x1280', '4:3': '1152x864', '3:4': '864x1152' })[a] || '';
}

export function geminiVideoAspect(aspect) {
  const a = normalizeAspect(aspect);
  return a === '9:16' || a === '3:4' ? '9:16' : '16:9';
}

export function normalizeSeconds(value, max = STUDIO_GEN_LIMITS.seconds.max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= Math.max(1, Math.min(Number(max) || STUDIO_GEN_LIMITS.seconds.max, 600)) ? n : 0; // 0 = ค่าเริ่มต้นของโมเดล
}

export function sniffMedia(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
}

export const MEDIA_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm' };

// Auto-preserve for image edits: the model keeps identity and everything the user did not ask to change.
export function buildPreservePrompt(prompt = '', { masked = false } = {}) {
  const instruction = String(prompt || '').trim();
  return [
    'Edit the provided reference image. Change ONLY what the instruction asks for.',
    'Keep everything else exactly as in the reference unless the instruction explicitly says to change it: the face and identity of every person (facial features, expression, skin tone, age), hair style and colour, body shape and proportions, pose, clothing and accessories, background, lighting, camera angle, art style and overall composition.',
    masked ? 'The edit is limited to the marked area; the rest of the image must stay identical.' : '',
    `Instruction: ${instruction}`
  ].filter(Boolean).join(' ');
}

// Only advertise inputs the selected adapter actually forwards.
export function vaultInputs({kind,slot='reference',provider={},model='',meta={},used=0,draft=false}={}) {
  provider ||= {};
  meta ||= {};
  const bridge = provider.gpuEndpoint || provider.envKey==='RUNPOD_IMAGE_API_KEY' ||
    isRunPodBase(provider.base || provider.baseUrl) || isLocalQwenModel(model) || isLocalSdModel(model);
  const types = ['image/jpeg','image/png','image/webp'];
  let max = STUDIO_LIMITS.maxRefs, maxBytes = STUDIO_LIMITS.maxAdminUploadBytes;
  let note = '';
  const modalities = meta.input_modalities || meta.architecture?.input_modalities;
  const textOnly=meta.supports_image_input===false || (Array.isArray(modalities) && !modalities.includes('image'));
  if (kind==='chat') {
    // Unknown model names are not evidence that the model is text-only.
    // Let the configured API answer for unknown capabilities; never drop attachments.
    const explicitlyTextOnly = textOnly || meta.vision===false || meta.supports_vision===false ||
      /^(?:text-only|qwen4-prompt)(?::latest)?$/i.test(model);
    if (explicitlyTextOnly || isSwapOnlyType(provider.type) || (!model && !draft)) {
      max=0; note='เลือกโมเดลแชทที่รองรับการวิเคราะห์ภาพก่อน';
    } else if (!model) note='แนบไว้ก่อนได้ เลือกโมเดลก่อนส่ง';
    else if (!Array.isArray(modalities) && meta.vision!==true && meta.supports_vision!==true && meta.supports_image_input!==true) {
      note='ยังไม่ทราบความสามารถด้านภาพของโมเดลนี้ ระบบจะส่งภาพให้ API ตรวจสอบ';
    }
    maxBytes=(provider.type==='anthropic'?5:12)*1024*1024;
  } else if (textOnly || /imagen|dall-e-3/i.test(model) || provider.type==='anthropic') {
    max=0; note='โมเดลนี้ไม่รองรับภาพอ้างอิง';
  } else if (kind==='swap') {
    const blocked = swapBridgeError(provider);
    max = blocked ? 0 : 1;
    note = blocked;
    if (isPodHyperSwap(provider)) maxBytes = Math.min(maxBytes, 8 * 1024 * 1024);
    else if (slot==='target' && provider.type==='facefusion') types.push('video/mp4','video/webm');
  } else if (kind==='video') {
    const twoFrames = provider.type==='gemini' && /veo-3[.]1/i.test(model);
    max=twoFrames ? 2 : 1;
    note=twoFrames ? 'เลือกเฟรมเริ่มต้นก่อน ตามด้วยเฟรมสุดท้าย · 8 วินาที' : 'ใช้ภาพเดียวเป็นเฟรมเริ่มต้น';
  } else if (/dall-e-2/i.test(model)) {
    max=1; maxBytes=4*1024*1024-1;
    types.splice(0,types.length,'image/png');
  } else if (slot==='mask') {
    max=provider.type==='gemini' ? 0 : 1;
    if (!max) note='โมเดลนี้ไม่รองรับมาสก์';
  } else if (bridge) max=1;
  if (kind!=='chat' && bridge) maxBytes=Math.min(maxBytes,STUDIO_LIMITS.maxUploadBytes);
  const cap=Number(meta.max_images ?? meta.maxImages);
  if (Number.isSafeInteger(cap) && cap>=0) max=Math.min(max,cap);
  if (max>0 && used>=max) note='แนบครบแล้ว นำไฟล์เดิมออกก่อนเลือกใหม่';
  return {types,maxBytes,max:Math.max(0,max-used),note};
}
