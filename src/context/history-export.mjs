const encoder = new TextEncoder();

const asText = value => value == null ? '' : String(value);
const asNumber = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const iso = value => {
  const n = asNumber(value);
  return n > 0 ? new Date(n).toISOString() : '';
};
const bangkok = value => {
  const n = asNumber(value);
  if (!n) return '';
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).format(new Date(n)).replace(' ', 'T') + '+07:00';
  } catch {
    return new Date(n).toISOString();
  }
};

/** Redact common API credentials while preserving the surrounding conversation. */
export function redactText(input) {
  return asText(input)
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{12,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-or-v1-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{15,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{25,})\b/g, '[REDACTED_SECRET]')
    .replace(/((?:api[_ -]?key|access[_ -]?(?:token|key)|refresh[_ -]?token|client[_ -]?secret|secret[_ -]?access[_ -]?key|private[_ -]?key|password|authorization|github[_ -]?token|gh[_ -]?token|token|secret)\s*[:=]\s*)(["']?)[^\s"'`,;]{6,}/gi, '$1[REDACTED]');
}

function safeDeep(value, key = '', depth = 0) {
  if (depth > 20) return '[MAX_DEPTH]';
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (/^(?:data:image\/|data:application\/octet-stream)/i.test(value)) return '[BINARY_OMITTED]';
    return redactText(value);
  }
  if (Array.isArray(value)) return value.map(v => safeDeep(v, key, depth + 1));
  if (typeof value !== 'object') return String(value);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|authorization|ghToken|githubToken|token|secret)$/i.test(k)) {
      out[k] = '[REDACTED]';
    } else if (k === 'data' && (key === 'images' || /image/i.test(key))) {
      out[k] = '[BINARY_OMITTED]';
    } else if (k === 'images' && Array.isArray(v)) {
      out[k] = v.map(img => ({ mime: asText(img?.mime).slice(0, 100), name: asText(img?.name).slice(0, 200), archivePath: asText(img?.archivePath), archiveStatus: asText(img?.archiveStatus), sizeBytes: asNumber(img?.sizeBytes), payloadStored: img?.payloadStored === true, data: '[BINARY_OMITTED]' }));
    } else {
      out[k] = safeDeep(v, k, depth + 1);
    }
  }
  return out;
}

export function normalizeRuns(chat = {}) {
  const input = Array.isArray(chat.runs) ? chat.runs : [];
  const stored = input.map((run, index) => {
    const meter = run?.requestMeter || {};
    const tokens = run?.tokens || {};
    const events = Array.isArray(run?.events) ? run.events.map(event => {
      // Keep every recorded event and future diagnostic fields; safeDeep removes binary data and redacts secrets.
      const preserved = safeDeep(event && typeof event === 'object' ? event : {});
      return {
        ...preserved,
        at: asNumber(event?.at), type: redactText(asText(event?.type)),
        attempt: event?.attempt == null ? null : asNumber(event.attempt),
        retry: event?.retry == null ? null : asNumber(event.retry),
        id: redactText(asText(event?.id)), name: redactText(asText(event?.name)),
        summary: redactText(asText(event?.summary)),
        ok: typeof event?.ok === 'boolean' ? event.ok : null,
        output: redactText(asText(event?.output)), error: redactText(asText(event?.error)),
        status: redactText(asText(event?.status)), code: redactText(asText(event?.code)),
        providerCode: redactText(asText(event?.providerCode)), requestId: redactText(asText(event?.requestId)),
        phase: redactText(asText(event?.phase)), reason: redactText(asText(event?.reason)),
        outcome: asText(event?.outcome), elapsedMs: event?.elapsedMs == null ? null : asNumber(event.elapsedMs),
        retryable: typeof event?.retryable === 'boolean' ? event.retryable : null,
        providerAccepted: typeof event?.providerAccepted === 'boolean' ? event.providerAccepted : null,
        partialOutputReceived: typeof event?.partialOutputReceived === 'boolean' ? event.partialOutputReceived : null,
        cancelled: typeof event?.cancelled === 'boolean' ? event.cancelled : null,
        requests: event?.requests && typeof event.requests === 'object' ? {
          ...safeDeep(event.requests), attempted: asNumber(event.requests.attempted), completed: asNumber(event.requests.completed),
          failed: asNumber(event.requests.failed), cancelled: asNumber(event.requests.cancelled), unknown: asNumber(event.requests.unknown), retries: asNumber(event.requests.retries)
        } : null
      };
    }) : [];
    return {
      id: asText(run?.id || `run-${index + 1}`).slice(0, 100),
      startedAt: asNumber(run?.startedAt), finishedAt: asNumber(run?.finishedAt) || null,
      status: asText(run?.status || 'unknown').slice(0, 40),
      provider: redactText(asText(run?.provider).slice(0, 120)),
      providerType: asText(run?.providerType).slice(0, 40),
      model: asText(run?.model).slice(0, 160),
      agentMode: asText(run?.agentMode).slice(0, 40),
      projectId: asText(run?.projectId).slice(0, 100),
      userMessageIndex: Number.isInteger(Number(run?.userMessageIndex)) ? Number(run.userMessageIndex) : null,
      userHadImages: run?.userHadImages === true,
      resumedFromRunId: asText(run?.resumedFromRunId).slice(0, 100),
      resumedByRunId: asText(run?.resumedByRunId).slice(0, 100),
      checkpointAt: asNumber(run?.checkpointAt),
      lastProviderAt: asNumber(run?.lastProviderAt),
      activityState: redactText(asText(run?.activityState)),
      activityLabel: redactText(asText(run?.activityLabel)),
      activityDetail: redactText(asText(run?.activityDetail)),
      partialOutput: redactText(asText(run?.partialOutput)),
      requestMeter: {
        attempted: asNumber(meter.attempted), completed: asNumber(meter.completed),
        failed: asNumber(meter.failed), cancelled: asNumber(meter.cancelled), unknown: asNumber(meter.unknown), retries: asNumber(meter.retries)
      },
      tokens: { in: asNumber(tokens.in), out: asNumber(tokens.out), cached: asNumber(tokens.cached) },
      estimatedCredits: run?.estimatedCredits == null ? null : asNumber(run.estimatedCredits),
      creditRate: run?.creditRate == null ? null : asNumber(run.creditRate),
      creditBudget: run?.creditBudget == null ? null : asNumber(run.creditBudget),
      toolCalls: asNumber(run?.toolCalls), wrote: !!run?.wrote,
      legacy: !!run?.legacy,
      events
    };
  });

  // Merge historical v1.18 usage rows that predate structured run logging.
  // Match by model + request counters so chats upgraded in place do not lose old metrics.
  const signature = item => {
    const meter = item.requestMeter || item.usage || {};
    return [item.model || item.usage?.model || '', asNumber(meter.attempted), asNumber(meter.completed), asNumber(meter.failed), asNumber(meter.retries)].join('|');
  };
  const remaining = new Map();
  for (const run of stored) remaining.set(signature(run), (remaining.get(signature(run)) || 0) + 1);
  const legacy = [];
  const history = Array.isArray(chat.history) ? chat.history : [];
  for (const message of history) {
    if (message?.role !== 'assistant' || !message?.usage || !Number.isFinite(Number(message.usage.attempted))) continue;
    const sig = signature({ model: message.usage.model, usage: message.usage });
    const count = remaining.get(sig) || 0;
    if (count > 0) { remaining.set(sig, count - 1); continue; }
    legacy.push({
      id: `legacy-${legacy.length + 1}`, startedAt: 0, finishedAt: null,
      status: 'legacy-record', provider: '', providerType: '', model: asText(message.usage.model), agentMode: '',
      requestMeter: {
        attempted: asNumber(message.usage.attempted), completed: asNumber(message.usage.completed),
        failed: asNumber(message.usage.failed), cancelled: asNumber(message.usage.cancelled), unknown: asNumber(message.usage.unknown), retries: asNumber(message.usage.retries)
      },
      tokens: { in: asNumber(message.usage.tokens?.in), out: asNumber(message.usage.tokens?.out), cached: asNumber(message.usage.tokens?.cached) },
      estimatedCredits: message.usage.estimatedCredits == null ? null : asNumber(message.usage.estimatedCredits),
      creditRate: message.usage.creditRate == null ? null : asNumber(message.usage.creditRate),
      creditBudget: message.usage.creditBudget == null ? null : asNumber(message.usage.creditBudget),
      toolCalls: 0, wrote: false, legacy: true, events: []
    });
  }
  return [...legacy, ...stored];
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}
function csv(rows, headers) {
  return '\uFEFF' + [headers, ...rows.map(row => headers.map(h => row[h] ?? ''))]
    .map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
function safeFilename(value, fallback = 'chat') {
  const text = asText(value).normalize('NFKC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
  return text || fallback;
}
function titleOf(chat) { return redactText(asText(chat.title || 'แชทไม่มีชื่อ')).slice(0, 200); }
function roleCode(role) {
  if (role === 'user') return 'u';
  if (role === 'assistant') return 'a';
  return '';
}
function comparableText(value) {
  return asText(value).replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}
function viewText(item) {
  if (asText(item?.text)) return asText(item.text);
  return (Array.isArray(item?.segs) ? item.segs : [])
    .filter(segment => segment?.k === 't').map(segment => asText(segment.text)).join('\n\n');
}
function renderViewDetails(item, historyText = '') {
  if (!item) return '';
  const parts = [];
  const sourceText = viewText(item);
  const a = comparableText(historyText), b = comparableText(sourceText);
  if (sourceText && (!a || !(a.includes(b) || b.includes(a)))) {
    parts.push(`ข้อความจากหน้าจอที่ต่างจาก history:\n\n${redactText(sourceText)}`);
  }
  for (const segment of Array.isArray(item.segs) ? item.segs : []) {
    if (segment?.k === 'tool') {
      const status = segment.st === 'ok' ? 'สำเร็จ' : segment.st === 'err' ? 'ล้มเหลว' : 'ไม่ทราบสถานะ';
      parts.push(`#### เครื่องมือ: ${redactText(asText(segment.name))}\n\n- สรุป: ${redactText(asText(segment.sum))}\n- สถานะ: ${status}${segment.ap ? '\n- มีขั้นตอนรออนุมัติ' : ''}${segment.input ? `\n- ข้อมูลอนุมัติ:\n\n\`\`\`text\n${redactText(asText(segment.input))}\n\`\`\`` : ''}${segment.out ? `\n\nผลลัพธ์ที่หน้าแอปบันทึกไว้:\n\n\`\`\`text\n${redactText(asText(segment.out))}\n\`\`\`` : ''}`);
    } else if (segment?.k === 'activity' || segment?.k === 'status') {
      const label = redactText(asText(segment.label || segment.text || segment.title));
      const detail = redactText(asText(segment.detail || segment.summary));
      if (label || detail) parts.push(`สถานะกิจกรรม: ${[label, detail].filter(Boolean).join(' — ')}`);
    }
  }
  const note = stripHtml(asText(item.note));
  if (note) parts.push(note);
  return parts.join('\n\n');
}
function attachmentPath(chat, messageIndex, imageIndex, image) {
  const chatPart = safeFilename(chat.id, 'chat');
  const fileName = safeFilename(image?.name || `image-${imageIndex + 1}`, `image-${imageIndex + 1}`);
  return `attachments/${chatPart}/message-${messageIndex + 1}-${imageIndex + 1}-${fileName}`;
}
function decodeImagePayload(image) {
  const value = asText(image?.data);
  const dataUrl = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\r\n]+)$/i.exec(value);
  const mime = asText(dataUrl?.[1] || image?.mime).toLowerCase();
  const base64 = (dataUrl?.[2] || value).replace(/\s+/g, '');
  if (!/^image\/[a-z0-9.+-]+$/i.test(mime) || !/^[a-z0-9+/]+={0,2}$/i.test(base64)) return null;
  try {
    if (typeof Buffer !== 'undefined') return { mime, bytes: new Uint8Array(Buffer.from(base64, 'base64')) };
    if (typeof atob === 'function') {
      const binary = atob(base64);
      return { mime, bytes: Uint8Array.from(binary, char => char.charCodeAt(0)) };
    }
  } catch {}
  return null;
}
function conversationToMarkdown(chat, exportedAttachments = new Map()) {
  const history = Array.isArray(chat.history) ? chat.history : [];
  const view = Array.isArray(chat.view) ? chat.view : [];
  const available = new Set(view.map((_, index) => index));
  const usedView = new Set();
  const byRole = { u: [], a: [] };
  view.forEach((item, index) => { if (byRole[item?.r]) byRole[item.r].push(index); });
  const roleCounters = { u: 0, a: 0 };
  const chunks = [];

  history.forEach((message, messageIndex) => {
    const role = roleCode(message?.role);
    let matchedIndex = -1;
    if (role) {
      const candidates = byRole[role].filter(index => available.has(index));
      const wanted = comparableText(message?.text);
      if (wanted) matchedIndex = candidates.find(index => {
        const candidate = comparableText(viewText(view[index]));
        return candidate && (candidate === wanted || candidate.includes(wanted) || wanted.includes(candidate));
      }) ?? -1;
      // Positional fallback is safe only when history has no text to match. If text exists but differs,
      // leave the view record unmatched rather than attaching another message's tools/activity to it.
      if (matchedIndex < 0 && !wanted) {
        const positional = byRole[role][roleCounters[role]];
        if (positional != null && available.has(positional)) matchedIndex = positional;
      }
      roleCounters[role]++;
    }
    const matched = matchedIndex >= 0 ? view[matchedIndex] : null;
    if (matchedIndex >= 0) { available.delete(matchedIndex); usedView.add(matchedIndex); }
    const timestamp = message?.at || message?.timestamp || message?.createdAt || matched?.at;
    const time = timestamp ? `\n\n_เวลา: ${iso(timestamp)} (${bangkok(timestamp)} เวลาไทย)_` : '';
    const roleLabel = message?.role === 'user' ? 'ผู้ใช้' : message?.role === 'assistant' ? 'AI' : message?.role === 'tool' ? 'ผลเครื่องมือ' : `ข้อความ (${redactText(asText(message?.role || 'ไม่ทราบบทบาท'))})`;
    let body = '';
    if (message?.role === 'tool') body = redactText(JSON.stringify(message.results ?? message.content ?? message, null, 2));
    else if (typeof message?.text === 'string') body = redactText(message.text);
    else body = redactText(JSON.stringify(message, null, 2));
    if (!body) body = redactText(viewText(matched)) || '(ไม่มีข้อความ)';
    const images = Array.isArray(message?.images) ? message.images : [];
    const imageLines = images.map((image, imageIndex) => {
      const path = asText(image?.archivePath) || exportedAttachments.get(`${messageIndex}:${imageIndex}`);
      const name = redactText(asText(image?.name || `ภาพแนบ ${imageIndex + 1}`));
      const metadata = [image?.mime, Number(image?.sizeBytes) > 0 ? `${image.sizeBytes} bytes` : ''].filter(Boolean).join(' · ');
      return path ? `- ${name}: \`${path}\`${metadata ? ` (${metadata})` : ''}` : `- ${name}: [ไม่มีไฟล์ภาพต้นฉบับใน Store${metadata ? ` · ${metadata}` : ''}]`;
    });
    const chipLines = matched?.chips ? `\n\nไฟล์/สิ่งที่แนบในหน้าจอ: ${redactText(asText(matched.chips))}` : '';
    const details = message?.role === 'assistant' ? renderViewDetails(matched, message?.text) : '';
    chunks.push(`### ${roleLabel}${time}\n\n${body}${imageLines.length ? `\n\nไฟล์ภาพแนบ:\n${imageLines.join('\n')}` : ''}${chipLines}${details ? `\n\n#### รายละเอียดจากหน้าจอ/เครื่องมือ\n\n${details}` : ''}`);
  });

  const unmatched = view.map((item, index) => ({ item, index })).filter(entry => !usedView.has(entry.index));
  if (unmatched.length) {
    const extra = unmatched.map(({ item }, index) => {
      const label = item?.r === 'u' ? 'ผู้ใช้' : item?.r === 'a' ? 'AI / ผลการทำงาน' : 'รายการจากหน้าจอ';
      const text = redactText(viewText(item));
      const details = renderViewDetails(item, '');
      const time = item?.at ? `\n\n_เวลา: ${iso(item.at)} (${bangkok(item.at)} เวลาไทย)_` : '';
      return `### รายการหน้าจอที่ ${index + 1} — ${label}${time}\n\n${text || '(ไม่มีข้อความหลัก)'}${details ? `\n\n${details}` : ''}`;
    });
    chunks.push(`## ข้อมูลจากหน้าจอที่ไม่พบคู่ตรงกันใน history\n\n${extra.join('\n\n---\n\n')}`);
  }
  return chunks.join('\n\n---\n\n') || '_ไม่มีข้อความที่บันทึกไว้_';
}
function stripHtml(text) {
  return text.replace(/<\/small\s*>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim();
}
function statsFor(chats) {
  const runs = chats.flatMap(c => normalizeRuns(c));
  const sum = key => runs.reduce((n, r) => n + asNumber(r.requestMeter?.[key]), 0);
  const priced = runs.filter(r => r.estimatedCredits != null);
  return {
    chats: chats.length,
    messages: chats.reduce((n, c) => n + (Array.isArray(c.history) ? c.history.length : 0), 0),
    runs: runs.length,
    attempted: sum('attempted'), completed: sum('completed'), failed: sum('failed'), cancelled: sum('cancelled'), unknown: sum('unknown'), retries: sum('retries'),
    estimatedCredits: priced.reduce((n, r) => n + asNumber(r.estimatedCredits), 0), pricedRuns: priced.length,
    tokensIn: runs.reduce((n, r) => n + asNumber(r.tokens.in), 0),
    tokensOut: runs.reduce((n, r) => n + asNumber(r.tokens.out), 0)
  };
}
function makeChatMarkdown(chat) {
  const runs = normalizeRuns(chat);
  const total = runs.reduce((a, r) => ({
    attempted: a.attempted + r.requestMeter.attempted,
    completed: a.completed + r.requestMeter.completed,
    failed: a.failed + r.requestMeter.failed,
    cancelled: a.cancelled + r.requestMeter.cancelled,
    unknown: a.unknown + r.requestMeter.unknown,
    retries: a.retries + r.requestMeter.retries,
    credits: a.credits + (r.estimatedCredits || 0),
    priced: a.priced + (r.estimatedCredits == null ? 0 : 1)
  }), { attempted: 0, completed: 0, failed: 0, cancelled: 0, unknown: 0, retries: 0, credits: 0, priced: 0 });
  const runText = runs.length ? runs.map((r, i) => {
    const eventLines = r.events.map(event => {
      const time = event.at ? `${iso(event.at)} (${bangkok(event.at)})` : 'เวลาไม่ทราบ';
      const diagnostic = [event.code, event.providerCode, event.requestId ? `Request ID ${event.requestId}` : '', event.phase, event.elapsedMs == null ? '' : `${event.elapsedMs} ms`, event.providerAccepted === true ? 'Provider รับคำขอแล้ว' : '', event.partialOutputReceived === true ? 'ได้รับข้อมูลบางส่วนแล้ว' : '', event.retryable === true ? 'Retry ได้' : event.retryable === false ? 'ไม่ Retry อัตโนมัติ' : ''].filter(Boolean).join(' · ');
      const detail = [event.name, event.summary, event.status, event.reason, event.outcome, diagnostic, event.ok == null ? '' : (event.ok ? 'สำเร็จ' : 'ล้มเหลว'), event.error, event.output].filter(Boolean).join(' — ');
      const request = event.requests ? ` [Model Request ${event.requests.attempted}; สำเร็จ ${event.requests.completed}; ล้มเหลว ${event.requests.failed}; Retry ${event.requests.retries}]` : '';
      return `- ${time} · ${event.type}${event.attempt ? ` #${event.attempt}` : ''}${event.retry ? ` (Retry ${event.retry})` : ''}${request}${detail ? ` — ${redactText(detail)}` : ''}`;
    }).join('\n');
    return `### งาน ${i + 1}: ${r.model || 'ไม่ระบุโมเดล'}\n\n- เริ่ม: ${iso(r.startedAt) || 'ไม่ทราบ'} (${bangkok(r.startedAt) || 'ไม่ทราบเวลาไทย'})\n- สิ้นสุด: ${iso(r.finishedAt) || 'ยังไม่มีข้อมูล'}\n- สถานะ: ${r.status}${r.legacy ? ' (ข้อมูลย้อนหลังจาก v1.18 หรือต่ำกว่า)' : ''}\n- Provider: ${r.provider || 'ไม่ระบุ'}${r.providerType ? ` (${r.providerType})` : ''}\n- โหมด: ${r.agentMode || 'ไม่ระบุ'}\n- ตำแหน่งคำสั่งเดิม: ${r.userMessageIndex == null ? 'ไม่ระบุ' : r.userMessageIndex}${r.userHadImages ? ' · มีภาพแนบเดิม' : ''}\n- Project: ${r.projectId || 'ไม่ระบุ'}${r.resumedFromRunId ? ` · Resume จาก ${r.resumedFromRunId}` : ''}${r.resumedByRunId ? ` · ถูก Resume โดย ${r.resumedByRunId}` : ''}\n- Model API Request: ${r.requestMeter.attempted} ครั้ง · สำเร็จ ${r.requestMeter.completed} · ล้มเหลว ${r.requestMeter.failed} · ยกเลิก ${r.requestMeter.cancelled} · ไม่ทราบผล ${r.requestMeter.unknown} · Retry ${r.requestMeter.retries}\n- Token: เข้า ${r.tokens.in} · ออก ${r.tokens.out} · แคช ${r.tokens.cached}\n- เครดิตประมาณ: ${r.estimatedCredits == null ? 'ไม่มีข้อมูลราคา' : `${r.estimatedCredits} เครดิต`} ${r.creditRate == null ? '' : `(เรต ${r.creditRate}/Request)`}\n- งบต่อรอบ: ${r.creditBudget == null ? 'ไม่ระบุ' : `${r.creditBudget} เครดิต`}\n- จำนวน Tool calls: ${r.toolCalls}\n${r.checkpointAt ? `- Checkpoint ล่าสุด: ${iso(r.checkpointAt)} (${bangkok(r.checkpointAt)})\n` : ''}${r.lastProviderAt ? `- Provider activity ล่าสุด: ${iso(r.lastProviderAt)} (${bangkok(r.lastProviderAt)})\n` : ''}${r.activityState || r.activityLabel || r.activityDetail ? `- สถานะล่าสุด: ${[r.activityState, r.activityLabel, r.activityDetail].filter(Boolean).join(' · ')}\n` : ''}${r.partialOutput ? `\n#### ผลลัพธ์บางส่วนที่บันทึกไว้\n\n${redactText(r.partialOutput)}\n` : ''}${eventLines ? `\n#### ลำดับเหตุการณ์\n\n${eventLines}` : '\n_ไม่มี Event log แยก (อาจเป็นประวัติจากเวอร์ชันเก่า)_'}\n`;
  }).join('\n') : '_แชทนี้ไม่มีข้อมูล Run/Usage ที่บันทึกไว้_';
  return `# ${titleOf(chat)}\n\n- Chat ID: \`${redactText(asText(chat.id))}\`\n- อัปเดตล่าสุด: ${iso(chat.updated) || 'ไม่ทราบ'} (${bangkok(chat.updated) || 'ไม่ทราบเวลาไทย'})\n- จำนวนข้อความที่ส่งให้โมเดล: ${(chat.history || []).length}\n\n## สรุปการใช้งาน\n\n- จำนวนงาน: ${runs.length}\n- Model API Request: ${total.attempted} · สำเร็จ ${total.completed} · ล้มเหลว ${total.failed} · ยกเลิก ${total.cancelled} · Retry ${total.retries}\n- Token: เข้า ${runs.reduce((n, r) => n + r.tokens.in, 0)} · ออก ${runs.reduce((n, r) => n + r.tokens.out, 0)}\n- เครดิตประมาณ: ${total.priced ? `${total.credits.toFixed(4)} เครดิต (${total.priced}/${runs.length} งานมีเรต)` : 'ไม่มีข้อมูลราคา'}\n\n## ประวัติการสนทนาและการทำงาน\n\n${conversationToMarkdown(chat, chat.exportedAttachments || new Map())}\n\n## รายละเอียดเชิงวิเคราะห์ของแต่ละงาน\n\n${runText}\n\n---\n\n> หมายเหตุ: เครดิตเป็นค่าประมาณจากเรตที่ผู้ใช้ตั้ง ไม่ใช่ใบเรียกเก็บเงินจริง; ภาพแนบที่ถอดได้อยู่ในโฟลเดอร์ attachments; ผลลัพธ์ Tool จะตรงตามข้อมูลที่แอปบันทึกไว้; เวลามีทั้ง UTC และ Asia/Bangkok.\n`;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}
function write16(view, offset, value) { view.setUint16(offset, value, true); }
function write32(view, offset, value) { view.setUint32(offset, value >>> 0, true); }

/** Build a standards-compliant ZIP using STORE (no external dependencies). */
export function zipStore(entries, date = new Date(), options = {}) {
  if (!Array.isArray(entries) || entries.length > 65535) throw new Error('จำนวนไฟล์ใน ZIP ไม่ถูกต้อง');
  const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0 ? Number(options.maxBytes) : Infinity;
  const stamp = dosDateTime(date);
  const locals = [], centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(asText(entry.path));
    const data = entry.bytes instanceof Uint8Array ? entry.bytes : encoder.encode(asText(entry.content));
    if (name.length > 65535 || data.length > 0xffffffff) throw new Error('ไฟล์ใหญ่เกินขีดจำกัด ZIP');
    const crc = crc32(data);
    const nextOffset = offset + 30 + name.length + data.length;
    if (nextOffset > maxBytes) throw new Error(`ไฟล์ส่งออกมีขนาดเกิน ${Math.floor(maxBytes / (1024 * 1024))} MB กรุณาส่งออกแชทแยกแทนการส่งออกทั้งหมด`);
    const local = new Uint8Array(30 + name.length + data.length);
    const lv = new DataView(local.buffer);
    write32(lv, 0, 0x04034b50); write16(lv, 4, 20); write16(lv, 6, 0x0800); write16(lv, 8, 0);
    write16(lv, 10, stamp.time); write16(lv, 12, stamp.date); write32(lv, 14, crc);
    write32(lv, 18, data.length); write32(lv, 22, data.length); write16(lv, 26, name.length); write16(lv, 28, 0);
    local.set(name, 30); local.set(data, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    write32(cv, 0, 0x02014b50); write16(cv, 4, 20); write16(cv, 6, 20); write16(cv, 8, 0x0800); write16(cv, 10, 0);
    write16(cv, 12, stamp.time); write16(cv, 14, stamp.date); write32(cv, 16, crc);
    write32(cv, 20, data.length); write32(cv, 24, data.length); write16(cv, 28, name.length);
    write16(cv, 30, 0); write16(cv, 32, 0); write16(cv, 34, 0); write32(cv, 36, 0); write32(cv, 38, 0); write32(cv, 42, offset);
    central.set(name, 46); centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((n, part) => n + part.length, 0);
  const end = new Uint8Array(22); const ev = new DataView(end.buffer);
  write32(ev, 0, 0x06054b50); write16(ev, 4, 0); write16(ev, 6, 0);
  write16(ev, 8, entries.length); write16(ev, 10, entries.length);
  write32(ev, 12, centralSize); write32(ev, 16, offset); write16(ev, 20, 0);
  const total = offset + centralSize + end.length;
  if (total > 0xffffffff) throw new Error('ไฟล์ ZIP ใหญ่เกิน 4 GB');
  if (total > maxBytes) throw new Error(`ไฟล์ส่งออกมีขนาดเกิน ${Math.floor(maxBytes / (1024 * 1024))} MB กรุณาส่งออกแชทแยกแทนการส่งออกทั้งหมด`);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of locals) { out.set(part, cursor); cursor += part.length; }
  for (const part of centrals) { out.set(part, cursor); cursor += part.length; }
  out.set(end, cursor);
  return out;
}

export function buildHistoryArchive(inputChats, options = {}) {
  const generatedAt = asNumber(options.generatedAt) || Date.now();
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 128 * 1024 * 1024;
  const attachmentEntries = [];
  const chats = (Array.isArray(inputChats) ? inputChats : []).map(chat => ({
    id: asText(chat?.id).slice(0, 100), title: titleOf(chat), updated: asNumber(chat?.updated),
    history: (Array.isArray(chat?.history) ? chat.history : []).map(message => ({
      ...(message && typeof message === 'object' ? message : {}),
      ...(Array.isArray(message?.images) ? { images: message.images.map(image => ({ ...(image && typeof image === 'object' ? image : {}) })) } : {})
    })),
    view: Array.isArray(chat?.view) ? chat.view : [],
    runs: normalizeRuns(chat)
  })).sort((a, b) => a.updated - b.updated);

  // Images are kept as separate original files. JSON stores safe metadata and archive paths, never base64 payloads.
  let attachmentCount = 0;
  let attachmentSkipped = 0;
  for (const chat of chats) {
    chat.history.forEach((message, messageIndex) => {
      const images = Array.isArray(message?.images) ? message.images : [];
      images.forEach((image, imageIndex) => {
        const source = asText(image?.data);
        const path = attachmentPath(chat, messageIndex, imageIndex, image);
        const decoded = source.length <= maxBytes * 1.4 ? decodeImagePayload(image) : null;
        if (decoded?.bytes?.length) {
          image.archivePath = path;
          image.archiveStatus = 'included';
          attachmentEntries.push({ path, bytes: decoded.bytes });
          attachmentCount++;
        } else {
          image.archivePath = '';
          image.archiveStatus = source ? 'unsupported-or-invalid-image-data' : 'image-data-not-stored';
          attachmentSkipped++;
        }
      });
    });
  }

  const stats = statsFor(chats);
  const safeChats = safeDeep(chats);
  const runCount = chats.reduce((sum, chat) => sum + chat.runs.length, 0);
  const eventCount = chats.reduce((sum, chat) => sum + chat.runs.reduce((n, run) => n + run.events.length, 0), 0);
  const viewItemCount = chats.reduce((sum, chat) => sum + chat.view.length, 0);
  const chatRows = chats.map(chat => {
    const runs = normalizeRuns(chat);
    const priced = runs.filter(r => r.estimatedCredits != null);
    const req = runs.reduce((a, r) => a + r.requestMeter.attempted, 0);
    return {
      chat_id: chat.id, title: titleOf(chat), updated_utc: iso(chat.updated), updated_bangkok: bangkok(chat.updated),
      message_count: chat.history.length, view_item_count: chat.view.length,
      run_count: runs.length, event_count: runs.reduce((n, run) => n + run.events.length, 0),
      attachment_count: chat.history.reduce((n, message) => n + (message.images || []).filter(image => image.archiveStatus === 'included').length, 0),
      request_attempted: req,
      request_completed: runs.reduce((a, r) => a + r.requestMeter.completed, 0),
      request_failed: runs.reduce((a, r) => a + r.requestMeter.failed, 0),
      request_cancelled: runs.reduce((a, r) => a + r.requestMeter.cancelled, 0),
      request_unknown: runs.reduce((a, r) => a + r.requestMeter.unknown, 0),
      retries: runs.reduce((a, r) => a + r.requestMeter.retries, 0),
      estimated_credits: priced.reduce((a, r) => a + asNumber(r.estimatedCredits), 0),
      priced_runs: priced.length, models: [...new Set(runs.map(r => r.model).filter(Boolean))].join(' | ')
    };
  });
  const runRows = [];
  const eventRows = [];
  for (const chat of chats) {
    for (const run of normalizeRuns(chat)) {
      runRows.push({
        chat_id: chat.id, chat_title: titleOf(chat), run_id: run.id,
        started_at_utc: iso(run.startedAt), started_at_bangkok: bangkok(run.startedAt),
        finished_at_utc: iso(run.finishedAt), finished_at_bangkok: bangkok(run.finishedAt),
        checkpoint_at_utc: iso(run.checkpointAt), checkpoint_at_bangkok: bangkok(run.checkpointAt),
        last_provider_at_utc: iso(run.lastProviderAt), last_provider_at_bangkok: bangkok(run.lastProviderAt),
        status: run.status, provider: run.provider, provider_type: run.providerType,
        model: run.model, agent_mode: run.agentMode, project_id: run.projectId,
        user_message_index: run.userMessageIndex ?? '', user_had_images: run.userHadImages, resumed_from_run_id: run.resumedFromRunId, resumed_by_run_id: run.resumedByRunId,
        activity_state: run.activityState, activity_label: run.activityLabel, activity_detail: run.activityDetail, partial_output: run.partialOutput,
        requests_attempted: run.requestMeter.attempted, requests_completed: run.requestMeter.completed,
        requests_failed: run.requestMeter.failed, requests_cancelled: run.requestMeter.cancelled, requests_unknown: run.requestMeter.unknown, retries: run.requestMeter.retries,
        tokens_in: run.tokens.in, tokens_out: run.tokens.out, tokens_cached: run.tokens.cached,
        estimated_credits: run.estimatedCredits ?? '', credit_per_request: run.creditRate ?? '',
        credit_budget: run.creditBudget ?? '', tool_calls: run.toolCalls, wrote_files: run.wrote,
        legacy_record: run.legacy, event_count: run.events.length
      });
      for (const event of run.events) eventRows.push({
        chat_id: chat.id, chat_title: titleOf(chat), run_id: run.id,
        occurred_at_utc: iso(event.at), occurred_at_bangkok: bangkok(event.at), event_type: event.type,
        attempt: event.attempt ?? '', retry: event.retry ?? '', event_id: event.id || '', tool_name: event.name,
        success: event.ok == null ? '' : event.ok, event_status: event.status || '', request_attempted: event.requests?.attempted ?? '',
        request_completed: event.requests?.completed ?? '', request_failed: event.requests?.failed ?? '', request_cancelled: event.requests?.cancelled ?? '', request_unknown: event.requests?.unknown ?? '',
        retries_total: event.requests?.retries ?? '', summary: event.summary, error: event.error, error_code: event.code,
        provider_error_code: event.providerCode, provider_request_id: event.requestId, error_phase: event.phase, elapsed_ms: event.elapsedMs ?? '',
        retryable: event.retryable ?? '', provider_accepted: event.providerAccepted ?? '', partial_output_received: event.partialOutputReceived ?? '',
        cancelled: event.cancelled ?? '', outcome: event.outcome || '', reason: event.reason || '', output: event.output
      });
      if (!run.events.length) eventRows.push({
        chat_id: chat.id, chat_title: titleOf(chat), run_id: run.id,
        occurred_at_utc: iso(run.startedAt), occurred_at_bangkok: bangkok(run.startedAt),
        event_type: run.legacy ? 'legacy_usage_recovered' : 'run_summary',
        request_attempted: run.requestMeter.attempted, request_completed: run.requestMeter.completed,
        request_failed: run.requestMeter.failed, request_cancelled: run.requestMeter.cancelled, request_unknown: run.requestMeter.unknown, retries_total: run.requestMeter.retries,
        summary: run.legacy ? 'สร้างจาก usage record เดิม; ไม่มี event timeline' : 'ไม่มี event timeline'
      });
    }
  }
  const chatSummaryLines = chats.map(c => `- **${titleOf(c)}** — ${c.id} — ${c.history.length} ข้อความใน history · ${c.view.length} รายการ view · ${c.runs.length} งาน`);
  const summaryMd = [
    '# สรุปประวัติการทำงาน AI Code Chat', '',
    `- สร้างเมื่อ: ${iso(generatedAt)} (${bangkok(generatedAt)} เวลาไทย)`,
    `- จำนวนแชท: ${stats.chats}`,
    `- จำนวนข้อความใน history: ${stats.messages}`,
    `- จำนวนรายการแสดงผลใน view: ${viewItemCount}`,
    `- จำนวนงาน/Run: ${stats.runs}`,
    `- จำนวน Event ที่ส่งออก: ${eventCount}`,
    `- ภาพแนบที่รวมเป็นไฟล์: ${attachmentCount} · ภาพที่ไม่มีไฟล์ต้นฉบับ: ${attachmentSkipped}`,
    `- Model API Request: ${stats.attempted} · สำเร็จ ${stats.completed} · ล้มเหลว ${stats.failed} · ยกเลิก ${stats.cancelled} · ไม่ทราบผล ${stats.unknown} · Retry ${stats.retries}`,
    `- Token: เข้า ${stats.tokensIn} · ออก ${stats.tokensOut}`,
    `- เครดิตประมาณ: ${stats.pricedRuns ? `${stats.estimatedCredits.toFixed(4)} (มีเรต ${stats.pricedRuns}/${stats.runs} งาน)` : 'ไม่มีข้อมูลราคา'}`,
    '', '## แชทที่รวมในชุดนี้', '', ...(chatSummaryLines.length ? chatSummaryLines : ['- ไม่มีแชท']),
    '', '## ข้อจำกัดและวิธีอ่านข้อมูล', '',
    '- ใช้ไฟล์ data/chats.csv เพื่อดูสถิติระดับแชท',
    '- ใช้ data/runs.csv เพื่อเปรียบเทียบต้นทุน/Request ต่อ Run',
    '- ใช้ data/events.csv เพื่อไล่ Event ที่บันทึกไว้ทั้งหมดในแต่ละ Run',
    '- ใช้ data/chats.json สำหรับข้อมูลเชิงโครงสร้าง โดย payload ภาพจะแยกเป็นไฟล์ใน attachments/',
    '- ใช้ manifest.json ตรวจจำนวนรายการและ CRC32 ของไฟล์ใน ZIP',
    '- history เป็นแหล่งหลักของข้อความ; view ใช้เสริมข้อมูล Tool/สถานะและแสดงรายการที่จับคู่ไม่ได้',
    '- เวลามีทั้ง UTC และ Asia/Bangkok (+07:00)',
    '- ค่าเครดิตเป็นค่าประมาณจากเรตต่อ Request ที่ตั้งไว้ ไม่ใช่ยอดเรียกเก็บจริง',
    '- ข้อมูลลับที่ตรวจพบจะถูกปกปิด; ควรตรวจไฟล์ก่อนส่งต่อ',
    '- ข้อมูลที่ไม่เคยถูกบันทึกลง Store ไม่สามารถสร้างย้อนหลังได้', ''
  ].join('\n');
  const readme = [
    '# AI Code Chat — Work History Archive (schema v2)', '',
    'ชุดข้อมูลนี้เก็บประวัติข้อความ ข้อมูล Run/Event และไฟล์ภาพแนบที่มีอยู่ใน Store ณ เวลาส่งออก', '',
    '## โครงสร้าง', '',
    '- SUMMARY.md — ภาพรวมและจำนวนรายการ',
    '- chats/*.md — บทสนทนาที่ใช้ history เป็นฐาน และเสริมรายละเอียดจาก view',
    '- data/chats.json — ข้อมูลโครงสร้าง; ภาพถูกแทนด้วย metadata และ archivePath',
    '- data/chats.csv — สถิติระดับแชท',
    '- data/runs.csv — หนึ่งแถวต่อหนึ่ง Run',
    '- data/events.csv — Event ทุกตัวที่ยังมีอยู่ใน Store',
    '- attachments/ — ไฟล์ภาพต้นฉบับที่สามารถถอดจาก data URL ได้',
    '- manifest.json — จำนวนรายการและ CRC32 ของไฟล์ประกอบใน ZIP', '',
    '## การตรวจความครบถ้วน', '',
    'manifest.json มีจำนวน chats/messages/view items/runs/events/attachments และรายการไฟล์พร้อมขนาดกับ CRC32 (ไม่รวม manifest เอง) ใช้ตรวจความเสียหายหลังดาวน์โหลด/ย้ายไฟล์ได้', '',
    '## ความหมายและข้อจำกัด', '',
    '- Request unknown คือส่ง Request แล้วไม่มีผลสุดท้ายที่เชื่อถือได้ จึงไม่เหมารวมเป็น failed/cancelled',
    '- Estimated credits เป็นค่าประมาณจากเรตที่ตั้งไว้ ไม่ใช่ยอดเรียกเก็บจริง',
    '- Event จะส่งออกทุกตัวที่ Store มี ไม่สามารถกู้ Event ที่ไม่เคยบันทึกหรือถูกลบไปแล้ว',
    '- ภาพจะแยกเป็นไฟล์เมื่อพบ base64 ที่ถอดได้; ข้อมูลที่ Store เก็บเฉพาะ metadata จะไม่มีภาพต้นฉบับให้กู้คืน',
    '- API key/token ที่ตรวจพบจะถูกปกปิด แต่ควรตรวจโค้ดและข้อความส่วนตัวก่อนแชร์', '',
    `สร้างเมื่อ ${iso(generatedAt)} (${bangkok(generatedAt)} เวลาไทย)`, ''
  ].join('\n');
  const entries = [
    { path: 'README.md', content: readme },
    { path: 'SUMMARY.md', content: summaryMd },
    { path: 'data/chats.json', content: JSON.stringify({ schemaVersion: 2, generatedAt: iso(generatedAt), timezone: 'Asia/Bangkok', stats, completeness: { chats: chats.length, messages: stats.messages, viewItems: viewItemCount, runs: runCount, events: eventCount, attachments: attachmentCount, attachmentsSkipped: attachmentSkipped }, chats: safeChats }, null, 2) },
    { path: 'data/chats.csv', content: csv(chatRows, ['chat_id','title','updated_utc','updated_bangkok','message_count','view_item_count','run_count','event_count','attachment_count','request_attempted','request_completed','request_failed','request_cancelled','request_unknown','retries','estimated_credits','priced_runs','models']) },
    { path: 'data/runs.csv', content: csv(runRows, ['chat_id','chat_title','run_id','started_at_utc','started_at_bangkok','finished_at_utc','finished_at_bangkok','checkpoint_at_utc','checkpoint_at_bangkok','last_provider_at_utc','last_provider_at_bangkok','status','provider','provider_type','model','agent_mode','project_id','user_message_index','user_had_images','resumed_from_run_id','resumed_by_run_id','activity_state','activity_label','activity_detail','partial_output','requests_attempted','requests_completed','requests_failed','requests_cancelled','requests_unknown','retries','tokens_in','tokens_out','tokens_cached','estimated_credits','credit_per_request','credit_budget','tool_calls','wrote_files','legacy_record','event_count']) },
    { path: 'data/events.csv', content: csv(eventRows, ['chat_id','chat_title','run_id','occurred_at_utc','occurred_at_bangkok','event_type','attempt','retry','event_id','tool_name','success','event_status','request_attempted','request_completed','request_failed','request_cancelled','request_unknown','retries_total','summary','error','error_code','provider_error_code','provider_request_id','error_phase','elapsed_ms','retryable','provider_accepted','partial_output_received','cancelled','outcome','reason','output']) },
    ...attachmentEntries
  ];
  const used = new Set();
  for (const chat of chats) {
    const name = safeFilename(titleOf(chat), 'chat');
    let path = `chats/${name}-${safeFilename(chat.id, 'id')}.md`;
    let n = 2;
    while (used.has(path)) path = `chats/${name}-${safeFilename(chat.id, 'id')}-${n++}.md`;
    used.add(path);
    entries.push({ path, content: makeChatMarkdown(chat) });
  }

  const manifestFiles = entries.map(entry => {
    const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : encoder.encode(asText(entry.content));
    return { path: entry.path, bytes: bytes.byteLength, crc32: crc32(bytes).toString(16).padStart(8, '0') };
  });
  entries.push({ path: 'manifest.json', content: JSON.stringify({
    schemaVersion: 2, generatedAt: iso(generatedAt), timezone: 'Asia/Bangkok',
    counts: { chats: chats.length, messages: stats.messages, viewItems: viewItemCount, runs: runCount, events: eventCount, attachments: attachmentCount, attachmentsSkipped: attachmentSkipped, files: manifestFiles.length },
    files: manifestFiles
  }, null, 2) });
  return zipStore(entries, new Date(generatedAt), { maxBytes });
}
if (typeof window !== 'undefined') {
  window.AICCHistoryExport = { buildHistoryArchive, normalizeRuns, redactText };
}
