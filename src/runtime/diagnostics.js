import crypto from 'node:crypto';

export const DIAGNOSTIC_ENV_KEYS = Object.freeze([
  'NODE_ENV','PORT','TZ','APP_BUILD_ID','GITHUB_SHA','CODEBUILD_RESOLVED_SOURCE_VERSION','SOURCE_VERSION','COMMIT_SHA',
  'SESSION_SECRET','DATA_KEY','ADMIN_TOTP_SECRET','APP_PASSWORD','GITHUB_TOKEN','EXTRA_ALLOWED_HOSTS','EXTRA_ENV_KEYS',
  'OPENAI_API_KEY','ANTHROPIC_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY','KOB_AI_API_KEY','OPENROUTER_API_KEY',
  'GROQ_API_KEY','XAI_API_KEY','DEEPSEEK_API_KEY','MISTRAL_API_KEY','NVIDIA_API_KEY','HUGGINGFACE_API_KEY',
  'TOGETHER_API_KEY','FIREWORKS_API_KEY','CEREBRAS_API_KEY','SAMBANOVA_API_KEY','SILICONFLOW_API_KEY',
  'MOONSHOT_API_KEY','ZAI_API_KEY','DASHSCOPE_API_KEY','PERPLEXITY_API_KEY','COHERE_API_KEY','DEEPINFRA_API_KEY',
  'NOVITA_API_KEY','HYPERBOLIC_API_KEY','NEBIUS_API_KEY','AI_GATEWAY_API_KEY','OLLAMA_API_KEY','REPLICATE_API_KEY',
  'FAL_API_KEY','FACEFUSION_API_KEY','DATA_DIR','JSON_BODY_LIMIT','ALLOW_PRIVATE_URLS','PROVIDER_STREAM_IDLE_TIMEOUT_MS',
  'PROVIDER_STREAM_WARNING_MS','RESUME_CLAIM_TTL_MS'
]);

// Also mask shortened/truncated token payloads; token prefixes are not useful diagnostics.
const GITHUB_TOKEN_PATTERN = /\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]*/gi;
const TOKEN_PATTERNS = [
  /\b(?:sk-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|rpa_[A-Za-z0-9_-]{8,}|kob_[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,}|r8_[A-Za-z0-9_-]{12,})\b/gi,
  /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi,
  /\bAuthorization\s*[:=]\s*(?:"[^"]*"|\'[^\']*\'|[^,\r\n]+)/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /(https?:\/\/[^\s?#]+)\?[^\s#]*/gi,
  /(https?:\/\/)[^/@\s:]+:[^/@\s]+@/gi
];

// ตัวกรองแบบ "ไม่กำกวม": [^"\\] แยกจาก \\. เพื่อกัน regex backtracking แบบทวีคูณ (ReDoS)
const PRIVATE_KEY_VALUE = /([\"']?(?:prompt|negative_prompt|messages|content|image|mask|apiKey|api_key|access_token|refresh_token)[\"']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,}\]]+)/gi;
const MAX_REGEX_INPUT = 20000;   // จำกัดงาน regex ต่อค่าเดียว
const MAX_TAIL_INPUT = 40000;    // log tail: ดูเฉพาะท้ายไฟล์

// opts.max = ความยาวสูงสุดของผลลัพธ์; opts.tail = true เก็บ "ท้าย" ข้อความ (ใช้กับ log) แทน "หัว"
export function redactDiagnosticText(value, secrets = [], opts = {}) {
  const max = Number.isFinite(opts.max) ? opts.max : 2400;
  let text = String(value ?? '');
  const exact = [...new Set((secrets || []).filter(s => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  // Exact replacements and this linear token matcher run before slicing so a
  // log-window boundary cannot remove a prefix and expose the credential tail.
  for (const secret of exact) text = text.split(secret).join('[REDACTED]');
  text = text.replace(GITHUB_TOKEN_PATTERN, '[REDACTED]');
  if (opts.tail) {
    if (text.length > MAX_TAIL_INPUT) {
      text = text.slice(-MAX_TAIL_INPUT);
      const nl = text.indexOf('\n');              // ทิ้งบรรทัดแรกที่อาจขาดครึ่ง (กัน Secret ถูกตัดแล้วหลุดบางส่วน)
      if (nl >= 0) text = text.slice(nl + 1);
    }
  } else if (text.length > MAX_REGEX_INPUT) {
    text = text.slice(0, MAX_REGEX_INPUT);
  }
  for (const pattern of TOKEN_PATTERNS) text = text.replace(pattern, (match, prefix) => typeof prefix === 'string' ? `${prefix}[REDACTED]` : '[REDACTED]');
  text = text.replace(PRIVATE_KEY_VALUE, '$1[REDACTED]');
  return opts.tail ? text.slice(-max) : text.slice(0, max);
}

// รายการ Secret ที่ "สะสม" ข้ามคำขอ (ไม่ล้างค่าของผู้ใช้คนอื่น) กันกรณีหลายคำขอซ้อนกัน
export function createSecretRegistry(initial = [], { minLength = 8 } = {}) {
  const values = [];
  const add = list => {
    for (const v of list || []) {
      const s = typeof v === 'string' ? v : '';
      if (s.length >= minLength && !values.includes(s)) values.push(s);
    }
    return values;
  };
  add(initial);
  return { values, add };
}

export function diagnosticHost(raw) {
  try {
    const u = new URL(String(raw || ''));
    return `${u.hostname}${u.port ? `:${u.port}` : ''}`.slice(0, 255);
  } catch { return ''; }
}

export function runpodEndpointInfo(raw) {
  try {
    const url = new URL(String(raw || ''));
    if (!/\.proxy\.runpod\.net$/i.test(url.hostname)) return null;
    const match = /-(\d+)\.proxy\.runpod\.net$/i.exec(url.hostname);
    return { host: url.hostname.slice(0, 255), port: Number(match?.[1] || url.port) || null };
  } catch { return null; }
}

export function createDiagnosticsCollector({ getSecrets = () => [] } = {}) {
  const serverErrors = [];
  let extraSecrets = [];
  const allSecrets = () => [...(getSecrets() || []), ...extraSecrets];
  const push = (list, value, limit) => { list.push(value); if (list.length > limit) list.splice(0, list.length - limit); };
  const redact = value => redactDiagnosticText(value, allSecrets());
  return {
    redact,
    recordServerError({ route = 'server', status = 500, code = '', message = '' } = {}) {
      push(serverErrors, {
        at: new Date().toISOString(), route: redact(route).replace(/[?#].*$/, '').slice(0, 180),
        status: Number(status) || 500, code: redact(code).slice(0, 100), message: redact(message).slice(0, 600)
      }, 200);
    },
    serverErrors() { return serverErrors.slice(-200).map(x => ({ ...x })); },
    setSecretSource(source) { extraSecrets = Array.isArray(source) ? source.filter(Boolean) : []; },
    clear() { serverErrors.length = 0; }
  };
}

export function safeProviderSummary(provider = {}, secrets = []) {
  const safe = value => redactDiagnosticText(value, secrets);
  const type = safe(provider.type || 'openai').slice(0, 40);
  const defaults = { openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com', gemini: 'https://generativelanguage.googleapis.com/v1beta', replicate: 'https://api.replicate.com/v1', fal: 'https://queue.fal.run' };
  return {
    name: safe(provider.name || provider.id || 'Provider').slice(0, 80),
    type,
    host: safe(diagnosticHost(provider.baseUrl || provider.base || defaults[type] || '')),
    model: safe(provider.model || '').slice(0, 120),
    loadedModels: Array.isArray(provider.models) ? provider.models.length : 0,
    hasKey: !!provider.apiKey || !!provider.hasKey
  };
}

export function makeEnvStatus(env = process.env, known = DIAGNOSTIC_ENV_KEYS) {
  const names = new Set([...known, ...String(env.EXTRA_ENV_KEYS || '').split(',').map(x => x.trim()).filter(x => /^[A-Z][A-Z0-9_]{0,79}$/.test(x))]);
  return Object.fromEntries([...names].sort().map(name => [name, !!String(env[name] || '').trim()]));
}

export function sanitizeBrowserErrors(errors, secrets = []) {
  return (Array.isArray(errors) ? errors : []).slice(-50).map(item => ({
    type: redactDiagnosticText(item?.type || 'error', secrets).slice(0, 40),
    message: redactDiagnosticText(item?.message || '', secrets).slice(0, 500),
    source: redactDiagnosticText(item?.source || '', secrets).replace(/[?#].*$/, '').slice(0, 180),
    line: Math.max(0, Number(item?.line) || 0),
    stack: redactDiagnosticText(item?.stack || '', secrets).slice(0, 800),
    at: redactDiagnosticText(item?.at || '', secrets).slice(0, 40)
  }));
}

const own = (o, keys) => Object.fromEntries(keys.filter(k => o && Object.hasOwn(o, k)).map(k => [k, o[k]]));
export function sanitizeRunpodDiagnostics(payload, kind, secrets = []) {
  if (!payload || typeof payload !== 'object') return { status: 'unavailable' };
  const out = {};
  const pick = (src, keys) => {
    const selected = own(src, keys);
    for (const [key, value] of Object.entries(selected)) {
      if (typeof value === 'string') selected[key] = redactDiagnosticText(value, secrets);
      else if (value !== null && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) delete selected[key];
    }
    return selected;
  };
  out.status = String(payload.status || 'ok').slice(0, 30);
  if (payload.gpuManager && typeof payload.gpuManager === 'object') {
    const manager = payload.gpuManager;
    out.gpuManager = pick(manager, ['state','context','parallel','cache','promptTps','generationTps','loadSeconds',
      'paintTier','paintMode','reserveMiB','residency','loadedMiB','offloadedMiB','tuned','mediaLoadSeconds','queueSeconds','switchSeconds','imageSeconds','lastError','gpuLayers','totalLayers',
      'cpuModelMiB','cudaModelMiB','pleLazy','batch','microBatch','kvMiB','flashAttention','unusedMtp','unusedUnknown',
      'slotBusy','firstTokenSeconds','lastTokenSeconds','idleSeconds','promptProcessed','decoded','recoveries',
      'startupSeconds','loadCount','loadingSeconds','zeroGpuSamples','majorFaults','readChars','readBytes','cpuTicks','processState','warmHandoff']);
    out.gpuManager.models = (Array.isArray(manager.models) ? manager.models : []).slice(0, 8)
      .map(row => pick(row, ['model','state','vramMiB','rssAnonBytes','rssFileBytes']));
  }
  const ramFields=['totalBytes','availableBytes','usedBytes','cgroupLimitBytes','chargedBytes','anonBytes','fileBytes','inactiveCleanBytes'];
  if (kind === 'gateway') {
    if (payload.resources) out.resources={
      gpu:pick(payload.resources.gpu,['name','memoryTotalMiB','memoryUsedMiB','memoryFreeMiB','utilizationPercent']),
      ram:pick(payload.resources.ram,ramFields)
    };
    out.versions = pick(payload.versions, ['python', 'vllm']);
    out.gpu = pick(payload.gpu, ['available', 'name', 'computeCapability', 'memoryTotalMiB', 'memoryFreeMiB', 'memoryUsedMiB', 'driverVersion']);
    out.disk = pick(payload.disk, ['workspaceUsedBytes', 'workspaceFreeBytes', 'workspaceTotalBytes', 'modelsSizeBytes']);
    out.logTails = sanitizeLogTails(payload.logTails, secrets);
    out.errors = sanitizeRemoteErrors(payload.errors, secrets);
    return out;
  }
  out.versions = pick(payload.versions, ['python', 'fastapi', 'pillow', 'comfyuiCommit']);
  out.gpu = pick(payload.gpu, ['available', 'name', 'computeCapability', 'memoryTotalMiB', 'memoryFreeMiB', 'memoryUsedMiB', 'driverVersion']);
  out.disk = pick(payload.disk, ['workspaceUsedBytes', 'workspaceFreeBytes', 'workspaceTotalBytes', 'modelsSizeBytes']);
  const comfy = payload.comfy || {};
  out.comfy = {
    available: !!comfy.available,
    systemStats: sanitizeSystemStats(comfy.systemStats, secrets),
    requiredNodes: Array.isArray(comfy.requiredNodes) ? comfy.requiredNodes.slice(0, 32).map(n => ({ name: redactDiagnosticText(n.name || '', secrets).slice(0, 80), available: !!n.available })) : [],
    checkpoints: Array.isArray(comfy.checkpoints) ? comfy.checkpoints.slice(0, 100).map(x => redactDiagnosticText(x, secrets).slice(0, 180)) : []
  };
  out.models = Array.isArray(payload.models) ? payload.models.slice(0, 100).map(m => ({
    id: redactDiagnosticText(m?.id, secrets).slice(0, 64), family: redactDiagnosticText(m?.family || '', secrets).slice(0, 32),
    enabled: !!m?.enabled, checkpointExists: !!m?.checkpointExists
  })) : [];
  out.queue = pick(payload.queue, ['totalSlots', 'freeSlots', 'waiting', 'queueMax', 'requestTimeoutSeconds', 'comfyTimeoutSeconds', 'concurrency']);
  out.recentErrors = sanitizeRemoteErrors(payload.recentErrors, secrets);
  out.timing = pick(payload.timing, ['sampleCount', 'averageMs', 'maximumMs', 'proxyLimitSeconds', 'nearProxyLimit']);
  out.logTails = sanitizeLogTails(payload.logTails, secrets);
  const resources = payload.resources || {};
  out.resources = {
    gpu: pick(resources.gpu, ['available', 'name', 'architecture', 'computeCapability', 'memoryTotalMiB', 'memoryUsedMiB', 'memoryFreeMiB', 'utilizationPercent', 'temperatureC', 'powerW', 'powerLimitW', 'pcieWidth', 'pcieGeneration', 'driverVersion']),
    ram: pick(resources.ram, ramFields),
    cpu: pick(resources.cpu, ['name', 'model', 'logicalCores', 'physicalCores', 'usableCores']),
    disk: pick(resources.disk, ['totalBytes', 'freeBytes', 'usedBytes']),
    runtime: pick(resources.runtime, ['mode', 'profile', 'torch', 'cuda', 'driverVersion'])
  };
  out.resources.runtime.torch = pick(resources.runtime?.torch, ['version', 'cudaVersion', 'cudaAvailable', 'bf16Supported', 'fp8StorageAvailable', 'sdpaAvailable', 'sdpaReady', 'cudaKernelReady','deviceCopyGBps','h2dGBps','d2hGBps']);
  const adaptive = payload.adaptive || {};
  out.adaptive = {
    ...pick(adaptive, ['profile', 'mode', 'active_profile', 'active_mode', 'restart_required', 'loadedModel']),
    warnings: (Array.isArray(adaptive.warnings) ? adaptive.warnings : []).slice(0, 16).map(value => redactDiagnosticText(value, secrets).slice(0, 400)),
    blockers: (Array.isArray(adaptive.blockers) ? adaptive.blockers : []).slice(0, 16).map(value => redactDiagnosticText(value, secrets).slice(0, 400))
  };
  const jobs = payload.imageJobs || payload.image_jobs || {};
  out.imageJobs = {
    ...pick(jobs, ['queued', 'running', 'completed', 'failed', 'cancelled', 'queue_depth', 'loaded_model', 'active_model', 'active_stage', 'elapsed_seconds', 'average_seconds', 'peak_vram_bytes', 'peak_ram_bytes']),
    active: { ...pick(jobs.active, ['model', 'stage', 'status', 'elapsed_seconds', 'progress']), metrics: pick(jobs.active?.metrics, ['peak_vram_bytes', 'peak_ram_bytes', 'processing_seconds', 'memory_profile', 'memory_mode', 'memory_active_profile', 'memory_active_mode', 'memory_restart_required', 'model_load_seconds']) },
    metrics: pick(jobs.metrics, ['completed', 'failed', 'failure_rate', 'average_seconds', 'cold_start_seconds', 'warm_start_seconds', 'peak_vram_bytes', 'peak_ram_bytes', 'offload_count', 'cost_per_image', 'cost_per_100', 'cost_per_1000']),
    last_error: pick(jobs.last_error || jobs.latestError, ['code', 'message']),
    statistics: { ...pick(jobs.statistics, ['jobs', 'terminal_jobs', 'successful_jobs', 'failed_jobs', 'cancelled_jobs', 'successful_images', 'failure_rate', 'first_model_load_seconds', 'first_image_job_seconds', 'average_seconds_per_image', 'cold_model_job_seconds', 'warm_model_job_seconds', 'average_queue_seconds', 'sampled_peak_vram_bytes', 'sampled_peak_ram_bytes', 'offload_count', 'images_per_busy_hour','images_per_billed_hour','failed_cost','model_load_cost','retry_cost','sampled_idle_cost','oom_count','oom_retries', 'busy_seconds', 'hourly_rate', 'billed_seconds']),
      busy_cost_estimate: pick(jobs.statistics?.busy_cost_estimate, ['total', 'per_successful_image', 'per_100_images', 'per_1000_images']),
      allocated_cost: pick(jobs.statistics?.allocated_cost, ['total', 'per_successful_image', 'per_100_images', 'per_1000_images']) }
  };
  return out;
}
function sanitizeLogTails(value, secrets) {
  if (!value || typeof value !== 'object') return {};
  const out = {};
  for (const key of ['start', 'vllm', 'comfyui', 'bridge', 'gateway']) {
    if (typeof value[key] === 'string') out[key] = redactDiagnosticText(value[key], secrets, { max: 12000, tail: true });
  }
  return out;
}
function sanitizeRemoteErrors(value, secrets) {
  return (Array.isArray(value) ? value : []).slice(-50).map(e => ({
    code: redactDiagnosticText(e?.code || '', secrets).slice(0, 100),
    at: redactDiagnosticText(e?.at || '', secrets).slice(0, 40), kind: redactDiagnosticText(e?.kind || '', secrets).slice(0, 32),
    durationMs: Math.max(0, Number(e?.durationMs) || 0), comfyuiRejected: !!e?.comfyuiRejected,
    message: redactDiagnosticText(e?.message || '', secrets).slice(0, 500)
  }));
}
function sanitizeSystemStats(value, secrets = []) {
  if (!value || typeof value !== 'object') return null;
  const sys = value.system || {};
  return {
    system: pickFinite(sys, ['os', 'python_version', 'embedded_python', 'pytorch_version'], secrets),
    devices: (Array.isArray(value.devices) ? value.devices : []).slice(0, 8).map(d => pickFinite(d, ['name', 'type', 'index', 'vram_total', 'vram_free', 'torch_vram_total', 'torch_vram_free'], secrets))
  };
}
function pickFinite(obj, keys, secrets = []) {
  const out = {};
  for (const k of keys) if (obj && Object.hasOwn(obj, k) && (typeof obj[k] === 'string' || Number.isFinite(Number(obj[k]))))
    out[k] = typeof obj[k] === 'string' ? redactDiagnosticText(obj[k], secrets) : obj[k];
  return out;
}

export function capDiagnosticObject(payload, maxBytes = 900 * 1024) {
  const clone = structuredClone(payload);
  const size = () => Buffer.byteLength(JSON.stringify(clone), 'utf8');
  let trimmed = [];
  const trimArrays = ['browserErrors', 'serverErrors', 'recentStudioJobs'];
  for (const key of trimArrays) {
    while (size() > maxBytes && Array.isArray(clone[key]) && clone[key].length) { clone[key].shift(); trimmed.push(key); }
  }
  for (const role of Object.values(clone.runpodServices || {})) {
    for (const key of Object.keys(role?.logTails || {})) {
      while (size() > maxBytes && role.logTails[key]) { role.logTails[key] = role.logTails[key].slice(Math.floor(role.logTails[key].length * 0.25)); trimmed.push(`logTails.${key}`); }
    }
  }
  if (size() > maxBytes) {
    delete clone.browserErrors; delete clone.serverErrors; delete clone.recentStudioJobs;
    trimmed.push('errors/jobs');
  }
  clone.truncated = [...new Set(trimmed)];
  if (size() > maxBytes) {
    clone.runpodServices = {};
    clone.truncated.push('runpodServices (payload exceeded size limit)');
  }
  return clone;
}
