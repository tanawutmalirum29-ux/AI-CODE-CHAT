/**
 * Parse an SSE response while distinguishing actual provider payload from
 * comment heartbeats. The timeout is based on payload bytes, not the app's own
 * NDJSON heartbeat, so a quiet upstream cannot look alive forever.
 */
export const DEFAULT_PROVIDER_STREAM_WARNING_MS = 90_000;
export const DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS = 8 * 60_000;

function createPayloadDetector() {
  // Keep SSE line state across arbitrary network chunk boundaries. In
  // particular, a comment may arrive as ":" + " heartbeat\n" and an
  // event field may arrive as "ev" + "ent: ping\n"; neither is model data.
  let mode = 'probe';
  let probe = '';
  let dataStarted = false;
  const metadataPrefixes = ['event:', 'id:', 'retry:'];
  const dataPrefix = 'data:';

  return chunk => {
    let payload = false;
    for (const char of String(chunk || '')) {
      if (char === '\n') {
        mode = 'probe'; probe = ''; dataStarted = false;
        continue;
      }
      if (mode === 'comment' || mode === 'metadata' || mode === 'other') continue;
      if (mode === 'data') {
        if (!dataStarted && char !== '\r' && !/\s/.test(char)) {
          dataStarted = true;
          payload = true;
        } else if (dataStarted) payload = true;
        continue;
      }

      probe += char;
      if (probe.startsWith(':')) {
        mode = 'comment'; probe = '';
        continue;
      }
      if (probe === dataPrefix) {
        mode = 'data'; probe = ''; dataStarted = false;
        continue;
      }
      if (metadataPrefixes.includes(probe)) {
        mode = 'metadata'; probe = '';
        continue;
      }
      if (dataPrefix.startsWith(probe) || metadataPrefixes.some(prefix => prefix.startsWith(probe))) continue;
      if (probe.startsWith(dataPrefix)) {
        mode = 'data';
        const remainder = probe.slice(dataPrefix.length);
        dataStarted = /[^\s\r]/.test(remainder);
        payload ||= dataStarted;
        probe = '';
      } else if (metadataPrefixes.some(prefix => probe.startsWith(prefix))) {
        mode = 'metadata'; probe = '';
      } else {
        // SSE fields other than data/event/id/retry do not contain model
        // payload. Ignore malformed/unknown fields rather than resetting idle.
        mode = 'other'; probe = '';
      }
    }
    return payload;
  };
}

function ssePayload(frame) {
  return String(frame || '').split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, ''))
    .join('\n').trim();
}

export async function* sseData(response, options = {}) {
  const body = response?.body;
  if (!body || typeof body.getReader !== 'function') {
    const error = new Error('Provider response has no readable stream body');
    error.code = 'ERR_PROVIDER_STREAM_BODY_MISSING';
    error.phase = 'stream_body';
    throw error;
  }

  const warningAfterMs = Math.max(1, Number(options.warningAfterMs) || DEFAULT_PROVIDER_STREAM_WARNING_MS);
  const idleTimeoutMs = Math.max(warningAfterMs + 1, Number(options.idleTimeoutMs) || DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS);
  const onSilence = typeof options.onSilence === 'function' ? options.onSilence : () => {};
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let pendingRead = null;
  let lastPayloadAt = Date.now();
  const detectPayload = createPayloadDetector();
  let warningSent = false;
  let silenceStartedAt = null;
  let finished = false;

  const notify = value => { try { onSilence(value); } catch { /* telemetry must not break provider streaming */ } };

  try {
    while (!finished) {
      if (!pendingRead) pendingRead = reader.read();
      const elapsed = Date.now() - lastPayloadAt;
      const remainingIdle = idleTimeoutMs - elapsed;
      if (remainingIdle <= 0) {
        const error = new Error(`Provider stream stalled: no model payload for ${Math.floor(elapsed / 1000)} seconds`);
        error.code = 'ERR_PROVIDER_STREAM_STALLED';
        error.phase = 'stream_idle_timeout';
        throw error;
      }
      const remainingWarning = warningSent ? remainingIdle : Math.max(1, warningAfterMs - elapsed);
      const waitMs = Math.max(1, Math.min(remainingIdle, remainingWarning));
      let timer;
      const outcome = await Promise.race([
        pendingRead.then(value => ({ type: 'read', value }), error => ({ type: 'error', error })),
        new Promise(resolve => { timer = setTimeout(() => resolve({ type: 'timer' }), waitMs); })
      ]);
      clearTimeout(timer);

      if (outcome.type === 'timer') {
        const silenceMs = Date.now() - lastPayloadAt;
        if (!warningSent && silenceMs >= warningAfterMs) {
          warningSent = true;
          silenceStartedAt = lastPayloadAt;
          notify({ state: 'warning', silenceSeconds: Math.floor(silenceMs / 1000), idleTimeoutSeconds: Math.floor(idleTimeoutMs / 1000) });
        }
        continue;
      }
      if (outcome.type === 'error') throw outcome.error;

      pendingRead = null;
      const { value, done } = outcome.value;
      if (done) { finished = true; break; }
      const chunk = decoder.decode(value, { stream: true });
      if (detectPayload(chunk)) {
        const resumedAfterSilence = warningSent;
        const silenceDuration = silenceStartedAt ? Math.floor((Date.now() - silenceStartedAt) / 1000) : 0;
        lastPayloadAt = Date.now();
        warningSent = false;
        silenceStartedAt = null;
        if (resumedAfterSilence) notify({ state: 'resumed', silenceSeconds: silenceDuration });
      }
      buffer += chunk.replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = ssePayload(frame);
        if (data) yield data;
      }
    }

    buffer += decoder.decode();
    const remaining = ssePayload(buffer.replace(/\r\n/g, '\n'));
    if (remaining) yield remaining;
  } catch (error) {
    if (!error.phase) error.phase = 'stream_body';
    throw error;
  } finally {
    try { await reader.cancel(); } catch { /* stream may already be closed */ }
    try { reader.releaseLock(); } catch { /* reader already released */ }
  }
}
