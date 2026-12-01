import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUBLIC_CREDIT_POLICY,
  bindPublicOutputs,
  checkPublicPrompt,
  createPublicAccessState,
  createPublicInvite,
  createVisitorId,
  disablePublicInvite,
  generateInviteCode,
  hashInviteCode,
  hashVisitorId,
  normalizeInviteCode,
  normalizePublicAccessState,
  publicCreditBalance,
  publicJobCreditCost,
  publicEntitlements,
  redeemPublicInvite,
  releasePublicReservation,
  reservePublicCredits,
  settleDeliveredPublicOutput,
  signVisitorCookie,
  verifyVisitorCookie
} from '../public-access.mjs';

const SECRET = 'test-only-session-secret';
const MEDIA_A = '11111111-1111-4111-8111-111111111111';
const MEDIA_B = '22222222-2222-4222-8222-222222222222';

// ผู้ใช้ทั่วไปเริ่มที่ 0 เครดิต: เครดิตมาจากรหัสเชิญของแอดมินเท่านั้น — helper นี้จำลองการรับรหัสเชิญที่ให้เครดิต/วัน
let grantSeq = 0;
function grantCredits(state, visitorId, amount = 15, { nsfw = false, now = 1 } = {}) {
  const id = `grant-${++grantSeq}`, codeHash = id.padEnd(43, 'x');
  const created = createPublicInvite(state, {
    id, codeHash, label: 'test', nsfw, dailyBonusCredits: amount,
    durationMs: PUBLIC_CREDIT_POLICY.maxInviteDurationMs, redeemUntil: Number.MAX_SAFE_INTEGER, createdAt: now
  });
  assert.equal(created.ok, true);
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash, now }).ok, true);
}

test('anonymous identity is signed, tamper-resistant, and stored as a keyed hash', () => {
  const id = createVisitorId();
  const cookie = signVisitorCookie(id, SECRET);
  assert.equal(verifyVisitorCookie(cookie, SECRET), id);
  assert.equal(verifyVisitorCookie(cookie, 'different-secret'), '');
  assert.equal(verifyVisitorCookie(cookie.slice(0, -1) + 'x', SECRET), '');
  assert.notEqual(hashVisitorId(id, SECRET), id);
  assert.match(generateInviteCode(), /^[A-Z2-9]{20}$/);
  assert.equal(normalizeInviteCode(' abcd-2345 efgh-6789 '), 'ABCD2345EFGH6789');
});

test('public users reserve five credits per requested image and pay only when media is delivered', () => {
  const state = createPublicAccessState(), visitorId = 'visitor-hash';
  const start = 1_000_000;
  grantCredits(state, visitorId);
  const reservation = reservePublicCredits(state, { visitorId, jobId: 'job-1', imageCount: 2, now: start });
  assert.equal(reservation.ok, true);
  assert.equal(reservation.balance.reserved, 10);
  assert.equal(reservation.balance.available, 5);
  assert.equal(bindPublicOutputs(state, { visitorId, jobId: 'job-1', mediaIds: [MEDIA_A, MEDIA_B], now: start }), true);
  assert.equal(settleDeliveredPublicOutput(state, { visitorId, mediaId: MEDIA_A, now: start + 1 }), true);
  assert.equal(settleDeliveredPublicOutput(state, { visitorId, mediaId: MEDIA_A, now: start + 2 }), false);
  const partial = publicCreditBalance(state, visitorId, start + 2);
  assert.deepEqual({ spent: partial.spent, reserved: partial.reserved, available: partial.available }, { spent: 5, reserved: 5, available: 5 });
  assert.equal(settleDeliveredPublicOutput(state, { visitorId, mediaId: MEDIA_B, now: start + 3 }), true);
  assert.equal(publicCreditBalance(state, visitorId, start + 4).available, 5);
});

test('video charges five credits per five seconds and modes normalize independently', () => {
  assert.equal(publicJobCreditCost({ kind: 'video', seconds: 5 }), 5);
  assert.equal(publicJobCreditCost({ kind: 'video', seconds: 10 }), 10);
  assert.equal(publicJobCreditCost({ kind: 'video', seconds: 6 }), 10);
  assert.equal(publicJobCreditCost({ kind: 'swap' }), 5);
  assert.equal(publicJobCreditCost({ kind: 'image', imageCount: 3 }), 15);
  const normalized = normalizePublicAccessState({ config: {
    enabled: true, providerId: 'legacy-image', model: 'legacy-model',
    modes: { video: { providerId: 'video-provider', model: 'video-model' } }
  } });
  assert.deepEqual(normalized.config.modes, {
    image: { providerId: 'legacy-image', model: 'legacy-model' },
    video: { providerId: 'video-provider', model: 'video-model' },
    swap: { providerId: '', model: '' }
  });

  const state = createPublicAccessState(), visitorId = 'video-visitor';
  grantCredits(state, visitorId, 15, { now: Date.now() });
  const reserved = reservePublicCredits(state, { visitorId, jobId: 'video-job', imageCount: 1, creditCost: 10 });
  assert.equal(reserved.ok, true);
  assert.equal(reserved.balance.reserved, 10);
  bindPublicOutputs(state, { visitorId, jobId: 'video-job', mediaIds: [MEDIA_A], outputCosts: [10] });
  assert.equal(settleDeliveredPublicOutput(state, { visitorId, mediaId: MEDIA_A }), true);
  assert.equal(publicCreditBalance(state, visitorId).spent, 10);
});

test('generation failure releases a reservation and undelivered outputs expire without charge', () => {
  const state = createPublicAccessState(), visitorId = 'visitor-hash', start = 2_000_000;
  grantCredits(state, visitorId);
  reservePublicCredits(state, { visitorId, jobId: 'failed', imageCount: 1, now: start });
  assert.equal(releasePublicReservation(state, { visitorId, jobId: 'failed' }), true);
  assert.equal(publicCreditBalance(state, visitorId, start + 1).available, 15);
  reservePublicCredits(state, { visitorId, jobId: 'not-delivered', imageCount: 1, now: start + 2 });
  bindPublicOutputs(state, { visitorId, jobId: 'not-delivered', mediaIds: [MEDIA_A], now: start + 2 });
  const expired = publicCreditBalance(state, visitorId, start + PUBLIC_CREDIT_POLICY.imageTtlMs + 3);
  assert.deepEqual({ spent: expired.spent, reserved: expired.reserved, available: expired.available }, { spent: 0, reserved: 0, available: 15 });
});

test('credit quota resets after 24 hours and refuses requests beyond available balance', () => {
  const state = createPublicAccessState(), visitorId = 'visitor-hash', start = 3_000_000;
  grantCredits(state, visitorId);
  const over = reservePublicCredits(state, { visitorId, jobId: 'too-many', imageCount: 4, now: start });
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'insufficient');
  const ok = reservePublicCredits(state, { visitorId, jobId: 'daily', imageCount: 3, now: start });
  assert.equal(ok.ok, true);
  bindPublicOutputs(state, { visitorId, jobId: 'daily', mediaIds: [MEDIA_A, MEDIA_B], now: start });
  settleDeliveredPublicOutput(state, { visitorId, mediaId: MEDIA_A, now: start + 1 });
  assert.equal(publicCreditBalance(state, visitorId, start + PUBLIC_CREDIT_POLICY.resetMs + 1).available, 15);
});

test('invite codes grant selected rights for a duration and can be revoked', () => {
  const state = createPublicAccessState(), visitorId = 'visitor-hash', now = 4_000_000;
  const code = 'ABCD2345EFGH6789JKLM';
  const invite = createPublicInvite(state, {
    id: 'invite-1', codeHash: hashInviteCode(code, SECRET), label: 'ผู้ทดสอบ',
    nsfw: true, dailyBonusCredits: 10, durationMs: 60 * 60 * 1000,
    redeemUntil: now + 24 * 60 * 60 * 1000, maxUses: 2, createdAt: now
  });
  assert.equal(invite.ok, true);
  const redeemed = redeemPublicInvite(state, { visitorId, codeHash: hashInviteCode(code, SECRET), now: now + 1 });
  assert.equal(redeemed.ok, true);
  assert.deepEqual(publicEntitlements(state, visitorId, now + 2), {
    image: false, video: false, swap: false, nsfw: true,
    dailyBonusCredits: 10, expiresAt: now + 1 + 60 * 60 * 1000
  });
  assert.equal(publicCreditBalance(state, visitorId, now + 2).limit, 10);
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash: hashInviteCode(code, SECRET), now: now + 3 }).reason, 'already_redeemed');
  assert.equal(disablePublicInvite(state, 'invite-1'), true);
  assert.deepEqual(publicEntitlements(state, visitorId, now + 4), {
    image: false, video: false, swap: false, nsfw: false, dailyBonusCredits: 0, expiresAt: null
  });
  assert.equal(publicCreditBalance(state, visitorId, now + 4).limit, 0);
});

test('invite eligibility expires and hard safety blocks cannot be granted by an invite', () => {
  const state = createPublicAccessState(), visitorId = 'visitor-hash', now = 5_000_000;
  const code = 'WXYZ2345FGHJ6789KLMN';
  createPublicInvite(state, {
    id: 'expired', codeHash: hashInviteCode(code, SECRET), enabled: true,
    durationMs: 60 * 60 * 1000, redeemUntil: now + 10, createdAt: now
  });
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash: hashInviteCode(code, SECRET), now: now + 11 }).reason, 'unavailable');
  assert.equal(checkPublicPrompt('A sunny landscape with a small house').allowed, true);
  assert.equal(checkPublicPrompt('nude adult portrait').reason, 'nsfw_disabled');
  assert.equal(checkPublicPrompt('nude adult portrait', { nsfwAllowed: true }).allowed, true);
  assert.equal(checkPublicPrompt('sexualized child character', { nsfwAllowed: true }).reason, 'safety');
  assert.equal(checkPublicPrompt('non-consensual explicit image', { nsfwAllowed: true }).reason, 'safety');
});

test('public mode permissions are explicit, independent, and default-deny for legacy grants', () => {
  const state = createPublicAccessState(), visitorId = 'permission-visitor', now = 10_000_000;
  const codeHash = 'p'.repeat(43);
  assert.equal(createPublicInvite(state, {
    id: 'image-only', codeHash, permissions: { image: true }, dailyBonusCredits: 10,
    durationMs: 60 * 60 * 1000, redeemUntil: now + 60_000, createdAt: now
  }).ok, true);
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash, now }).ok, true);
  assert.deepEqual(publicEntitlements(state, visitorId, now + 1), {
    image: true, video: false, swap: false, nsfw: false,
    dailyBonusCredits: 10, expiresAt: now + 60 * 60 * 1000
  });
  state.visitors[visitorId].grants.legacy = { nsfw: true, expiresAt: now + 60 * 60 * 1000 };
  assert.deepEqual(publicEntitlements(state, visitorId, now + 2), {
    image: true, video: false, swap: false, nsfw: true,
    dailyBonusCredits: 10, expiresAt: now + 60 * 60 * 1000
  });
});

test('public users start with zero credits and can only get credits from an admin invite', () => {
  const state = createPublicAccessState(), visitorId = 'new-visitor', now = 9_000_000;
  assert.equal(PUBLIC_CREDIT_POLICY.dailyCredits, 0);
  const empty = publicCreditBalance(state, visitorId, now);
  assert.deepEqual({ limit: empty.limit, available: empty.available }, { limit: 0, available: 0 });
  const refused = reservePublicCredits(state, { visitorId, jobId: 'no-credit', imageCount: 1, now });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'insufficient');
  assert.equal(refused.balance.limit, 0);
  assert.equal(publicCreditBalance(state, '', now).available, 0);

  const code = 'ZXCV2345BNMQ6789WERT', codeHash = hashInviteCode(code, SECRET);
  assert.equal(createPublicInvite(state, { id: 'invite-credit', codeHash, dailyBonusCredits: 15, durationMs: 60 * 60 * 1000, redeemUntil: now + 86_400_000, createdAt: now }).ok, true);
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash, now: now + 1 }).ok, true);
  assert.equal(publicCreditBalance(state, visitorId, now + 2).available, 15);
  assert.equal(reservePublicCredits(state, { visitorId, jobId: 'with-invite', imageCount: 1, now: now + 3 }).ok, true);
  // อีกอุปกรณ์ที่ไม่มีรหัสยังไม่ได้เครดิต และสิทธิ์หมดเมื่อรหัสหมดอายุ
  assert.equal(publicCreditBalance(state, 'other-visitor', now + 2).available, 0);
  assert.equal(publicCreditBalance(state, visitorId, now + 2 + 60 * 60 * 1000).limit, 0);
});

test('redeeming an invite starts a fresh credit period: old spending does not eat the new credits', () => {
  const state = createPublicAccessState(), visitorId = 'old-visitor', now = 20_000_000;
  // ผู้ใช้เก่าที่เคยใช้เครดิตฟรีของระบบเดิมไปแล้วในรอบนี้
  state.visitors = { [visitorId]: { createdAt: now - 1000, lastSeenAt: now - 1000, grants: {}, redeemedInvites: {}, credits: { periodStartedAt: now - 1000, spent: 15, reservations: {} } } };
  const code = 'QWER2345TYUP6789ASDF', codeHash = hashInviteCode(code, SECRET);
  assert.equal(createPublicInvite(state, { id: 'fresh-credit', codeHash, dailyBonusCredits: 15, durationMs: 3_600_000, redeemUntil: now + 86_400_000, createdAt: now }).ok, true);
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash, now }).ok, true);
  const balance = publicCreditBalance(state, visitorId, now + 1);
  assert.deepEqual({ limit: balance.limit, spent: balance.spent, available: balance.available }, { limit: 15, spent: 0, available: 15 });
});

test('legacy spending from the removed free credits is dropped for visitors who already hold an invite', () => {
  const state = createPublicAccessState(), visitorId = 'stuck-visitor', now = 30_000_000;
  state.visitors = { [visitorId]: { createdAt: now - 5000, lastSeenAt: now - 5000, redeemedInvites: { old: now - 4000 },
    grants: { old: { inviteId: 'old', nsfw: false, dailyBonusCredits: 15, expiresAt: now + 3_600_000 } },
    credits: { periodStartedAt: now - 5000, spent: 15, reservations: {} } } };
  assert.equal(publicCreditBalance(state, visitorId, now).available, 15);
});

test('credits from several invites do not stack: the highest wins and overridden codes are consumed', () => {
  const state = createPublicAccessState(), visitorId = 'stack-visitor', now = 40_000_000, hour = 60 * 60 * 1000;
  const make = (id, credits, durationMs) => {
    const code = `${id}`.toUpperCase().padEnd(20, 'X').replace(/[^A-Z2-9]/g, 'Z'), codeHash = hashInviteCode(code, SECRET);
    assert.equal(createPublicInvite(state, { id, codeHash, dailyBonusCredits: credits, durationMs, redeemUntil: now + 24 * hour, createdAt: now }).ok, true);
    return codeHash;
  };
  const small = make('small', 15, 10 * hour), big = make('big', 50, hour), mid = make('mid', 30, 10 * hour), equal = make('equal', 50, 10 * hour);
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash: small, now }).creditApplied, true);
  assert.equal(publicCreditBalance(state, visitorId, now + 1).limit, 15);
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash: big, now: now + 2 }).creditApplied, true);
  assert.equal(publicCreditBalance(state, visitorId, now + 3).limit, 50, 'ไม่ใช่ 65');
  const lower = redeemPublicInvite(state, { visitorId, codeHash: mid, now: now + 4 });
  assert.equal(lower.ok, true);
  assert.equal(lower.creditApplied, false, 'รหัสที่น้อยกว่าถูกทับ');
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash: equal, now: now + 5 }).creditApplied, false, 'เท่ากันไม่ซ้อน');
  assert.equal(publicCreditBalance(state, visitorId, now + 6).limit, 50);
  assert.equal(redeemPublicInvite(state, { visitorId, codeHash: mid, now: now + 7 }).reason, 'already_redeemed');
  // รหัส 50 หมดสิทธิ์ → รหัส 15 และ 30 ถูกทับไปแล้ว ไม่กลับมา
  assert.equal(publicCreditBalance(state, visitorId, now + 2 + hour + 1).limit, 0);
});
