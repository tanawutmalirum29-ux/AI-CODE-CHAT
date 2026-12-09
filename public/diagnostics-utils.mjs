const TOKEN_PATTERNS = [
  /\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]*/gi,
  /\b(?:sk-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9_-]{8,}|rpa_[A-Za-z0-9_-]{8,}|kob_[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,})\b/gi,
  /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi,
  /\bAuthorization\s*[:=]\s*(?:"[^"]*"|\'[^\']*\'|[^,\r\n]+)/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /(https?:\/\/[^\s?#]+)\?[^\s#]*/gi,
  /(https?:\/\/)[^/@\s:]+:[^/@\s]+@/gi
];
export function redactBrowserText(value) {
  let text = String(value ?? '');
  for (const rx of TOKEN_PATTERNS) text = text.replace(rx, (match, prefix) => typeof prefix === 'string' ? `${prefix}?[REDACTED]` : '[REDACTED]');
  return text.slice(0, 1200);
}

export function createBrowserDiagnostics({ maxEntries = 60 } = {}) {
  const entries = [];
  const add = (type, message, source = '', line = 0, stack = '') => {
    entries.push({ type: redactBrowserText(type).slice(0, 40), message: redactBrowserText(message).slice(0, 500),
      source: redactBrowserText(source).replace(/[?#].*$/, '').slice(0, 180), line: Math.max(0, Number(line) || 0),
      stack: redactBrowserText(stack).slice(0, 800), at: new Date().toISOString() });
    if (entries.length > maxEntries) entries.shift();
  };
  function install(win = window) {
    win.addEventListener('error', event => add('window.onerror', event.message || 'error', event.filename || '', event.lineno || 0, event.error?.stack || ''));
    win.addEventListener('unhandledrejection', event => {
      const reason = event.reason;
      add('unhandledrejection', reason?.message || reason || 'unhandled rejection', '', 0, reason?.stack || '');
    });
    if (win.console && !win.console.__diagWrapped) {
      const original = win.console.error.bind(win.console);
      const wrapped = (...args) => { add('console.error', args.map(x => typeof x === 'string' ? x : x?.message || Object.prototype.toString.call(x)).join(' ')); original(...args); };
      Object.defineProperty(wrapped, '__diagWrapped', { value: true });
      win.console.error = wrapped;
    }
  }
  return { install, add, snapshot: () => entries.slice(-50).map(x => ({ ...x })), clear: () => { entries.length = 0; } };
}

export function browserDeviceInfo(win = window) {
  const nav = win.navigator || {};
  return {
    userAgent: redactBrowserText(nav.userAgent || '').slice(0, 300),
    screen: { width: Number(win.screen?.width) || 0, height: Number(win.screen?.height) || 0,
      availWidth: Number(win.screen?.availWidth) || 0, availHeight: Number(win.screen?.availHeight) || 0,
      devicePixelRatio: Math.min(5, Number(win.devicePixelRatio) || 1) },
    colorScheme: win.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light',
    support: { formData: typeof win.FormData === 'function', blob: typeof win.Blob === 'function',
      fetch: typeof win.fetch === 'function', abortController: typeof win.AbortController === 'function',
      readableStream: typeof win.ReadableStream === 'function', clipboard: !!nav.clipboard }
  };
}

const esc = value => String(value ?? '').replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
const bytes = value => new TextEncoder().encode(String(value)).length;
export function enforceReportLimit(report, maxBytes = 850 * 1024) {
  const out = structuredClone(report);
  // Pretty-printed JSON is usually the largest export; count that representation.
  const size = () => bytes(JSON.stringify(out, null, 2));
  const trimmed = new Set(out.truncated || []);
  for (const key of ['browserErrors', 'serverErrors', 'recentStudioJobs']) {
    while (size() > maxBytes && Array.isArray(out[key]) && out[key].length) { out[key].shift(); trimmed.add(key); }
  }
  for (const [key, item] of Object.entries(out.runpodServices || {})) {
    for (const name of Object.keys(item.diagnostics?.logTails || {})) {
      while (size() > maxBytes && item.diagnostics.logTails[name]) {
        item.diagnostics.logTails[name] = item.diagnostics.logTails[name].slice(Math.ceil(item.diagnostics.logTails[name].length * 0.3));
        trimmed.add(`runpodServices.${key}.logTails.${name}`);
      }
    }
  }
  if (size() > maxBytes) {
    for (const item of Object.values(out.runpodServices || {})) {
      for (const name of Object.keys(item.diagnostics?.logTails || {})) {
        if (item.diagnostics.logTails[name]) { item.diagnostics.logTails[name] = '(ตัด log ออกเพื่อจำกัดขนาดรายงาน)'; trimmed.add(`runpodServices.${name}.logTails`); }
      }
    }
  }
  if (size() > maxBytes) {
    delete out.browserErrors; delete out.serverErrors; delete out.recentStudioJobs;
    trimmed.add('errors/jobs');
  }
  if (size() > maxBytes) { out.runpodServices = {}; trimmed.add('runpodServices'); }
  out.truncated = [...trimmed];
  return out;
}

export function buildDiagnosticsMarkdown(report) {
  const r = report || {};
  const lines = [
    '# AI-CODE-CHAT · รายงานวินิจฉัยระบบ', '',
    `- เวอร์ชัน: ${esc(r.app?.version || 'ไม่ทราบ')}`,
    `- Build: ${esc(r.app?.buildId || 'ไม่มีข้อมูล')}`,
    `- เวลาสร้าง: ${esc(r.generatedAt || '')}`,
    `- เวลาระหว่าง UI/Server: ${esc(r.clock?.uiServerDeltaMs ?? 'ไม่มีข้อมูล')} ms`,
    `- หัวข้อที่เปิด: ${esc((r.options?.enabled || []).join(', ') || 'ไม่มี')}`,
    `- หัวข้อที่ปิด: ${esc((r.options?.disabled || []).join(', ') || 'ไม่มี')}`,
    `- สิ่งที่ถูกตัด: ${esc((r.truncated || []).join(', ') || 'ไม่มี')}`, '',
    '## AWS Web App', '```json', JSON.stringify({ app: r.app, server: r.server, envStatus: r.envStatus, providers: r.providers, providerTests: r.providerTests, device: r.device }, null, 2), '```', '',
    '## Studio ล่าสุด', '```json', JSON.stringify(r.recentStudioJobs || [], null, 2), '```', '',
    '## RunPod Services', '```json', JSON.stringify(r.runpodServices || {}, null, 2), '```', '',
    '## Browser / Server Errors', '```json', JSON.stringify({ browserErrors: r.browserErrors || [], serverErrors: r.serverErrors || [] }, null, 2), '```', '',
    '## Self-test', '```json', JSON.stringify(r.selfTest || null, null, 2), '```', '',
    '## ปัญหาที่ตรวจพบอัตโนมัติ', ...(r.findings || []).map(f => `- [${String(f.severity || 'info').toUpperCase()}] ${esc(f.title)} — ${esc(f.detail)}`),
    '', '> ตรวจรายงานก่อนส่งให้ AI ทุกครั้ง แม้ระบบจะกรอง Secret แล้วก็ไม่รับประกันได้ 100%'
  ];
  return lines.join('\n').slice(0, 950 * 1024);
}

export function buildDiagnosticsJson(report) { return JSON.stringify(report, null, 2); }
