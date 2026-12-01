/** Client-side accounting for Model API requests whose terminal event was lost.
 * Unknown is deliberately separate from failed/cancelled: the Provider may have
 * accepted or billed a request even when the browser did not receive its outcome.
 */
export function settlePendingRequests(meter, outcome = 'unknown') {
  const next = {
    attempted: Number(meter?.attempted) || 0,
    completed: Number(meter?.completed) || 0,
    failed: Number(meter?.failed) || 0,
    cancelled: Number(meter?.cancelled) || 0,
    unknown: Number(meter?.unknown) || 0,
    retries: Number(meter?.retries) || 0
  };
  const pending = Math.max(0, next.attempted - next.completed - next.failed - next.cancelled - next.unknown);
  if (pending && ['unknown', 'cancelled'].includes(outcome)) next[outcome] += pending;
  return { meter: next, settled: pending };
}

export function createTransportFailure(error, options = {}) {
  const message = String(error?.message || error || 'การเชื่อมต่อขาดหาย').replace(/[\r\n\t]+/g, ' ').slice(0, 600);
  return {
    code: 'CLIENT_STREAM_DISCONNECTED',
    phase: options.phase || 'client_transport',
    message,
    providerAccepted: null,
    partialOutputReceived: options.partialOutputReceived === true,
    retryable: false,
    outcome: 'unknown'
  };
}

export function isSafeRunId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{6,100}$/.test(value);
}
