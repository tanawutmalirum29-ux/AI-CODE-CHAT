import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransportFailure, isSafeRunId, settlePendingRequests } from '../public/run-safety-utils.mjs';

test('unresolved Model API attempts are accounted as unknown, not failed or cancelled', () => {
  const result = settlePendingRequests({ attempted: 2, completed: 1, failed: 0, cancelled: 0, retries: 0 });
  assert.equal(result.settled, 1);
  assert.deepEqual(result.meter, { attempted: 2, completed: 1, failed: 0, cancelled: 0, unknown: 1, retries: 0 });
});

test('already terminal requests are not counted twice', () => {
  const result = settlePendingRequests({ attempted: 3, completed: 1, failed: 1, cancelled: 1, unknown: 0 });
  assert.equal(result.settled, 0);
  assert.equal(result.meter.unknown, 0);
});

test('settlement helper can record cancelled only when the caller has confirmed cancellation', () => {
  const result = settlePendingRequests({ attempted: 1 }, 'cancelled');
  assert.equal(result.meter.cancelled, 1);
  assert.equal(result.meter.unknown, 0);
});

test('transport failure does not guess whether Provider accepted or billed the request', () => {
  const failure = createTransportFailure(new Error('Load failed'), { partialOutputReceived: true });
  assert.equal(failure.code, 'CLIENT_STREAM_DISCONNECTED');
  assert.equal(failure.providerAccepted, null);
  assert.equal(failure.outcome, 'unknown');
  assert.equal(failure.retryable, false);
  assert.equal(failure.partialOutputReceived, true);
});

test('Run identifiers accepted for atomic resume claims are bounded and safe', () => {
  assert.equal(isSafeRunId('mwlix93426zj'), true);
  assert.equal(isSafeRunId('../etc/passwd'), false);
  assert.equal(isSafeRunId('x'), false);
});
