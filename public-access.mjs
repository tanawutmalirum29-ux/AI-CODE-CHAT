import crypto from 'node:crypto';

export const PUBLIC_CREDIT_POLICY = Object.freeze({
  // ผู้ใช้ทั่วไปไม่มีเครดิตฟรี: ได้เครดิตจากรหัสเชิญที่แอดมินสร้างเท่านั้น (dailyBonusCredits ของรหัสที่ยังไม่หมดอายุ)
  dailyCredits: 0,
  creditsPerImage: 5,
  creditsPerVideoBlock: 5,
  videoSecondsPerBlock: 5,
  resetMs: 24 * 60 * 60 * 1000,
  imageTtlMs: 15 * 60 * 1000,
  // Accepted GPU jobs may spend up to 7 days in queue + 7 days executing.
  // This is an uncharged reservation; delivered output keeps the 15-minute TTL.
  maxPendingJobMs: 15 * 24 * 60 * 60 * 1000,
  maxInviteDurationMs: 365 * 24 * 60 * 60 * 1000,
  maxDailyBonusCredits: 300
});

const INVITE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const SECRET_CODE_RE = /^[A-Z2-9]{12,32}$/;
const timingSafeTextEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
const hmac = (secret, value) => crypto.createHmac('sha256', String(secret)).update(String(value)).digest('base64url');

export function createPublicAccessState() {
  return { version: 1, config: { enabled: false, providerId: '', model: '', moderationProviderId: '', modes: {
    image: { providerId: '', model: '' }, video: { providerId: '', model: '' }, swap: { providerId: '', model: '' }
  } }, invites: {}, visitors: {} };
}

function normalizePermissions(value, legacyNsfw = false) {
  const permissions = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    image: permissions.image === true,
    video: permissions.video === true,
    swap: permissions.swap === true,
    nsfw: permissions.nsfw === true || legacyNsfw === true
  };
}

export function normalizePublicAccessState(value) {
  const state = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const oldConfig = state.config && typeof state.config === 'object' && !Array.isArray(state.config) ? state.config : {};
  const oldModes = oldConfig.modes && typeof oldConfig.modes === 'object' && !Array.isArray(oldConfig.modes) ? oldConfig.modes : {};
  const mode = (name, fallback = {}) => {
    const raw = oldModes[name] && typeof oldModes[name] === 'object' ? oldModes[name] : fallback;
    return { providerId: String(raw.providerId || '').slice(0, 80), model: String(raw.model || '').slice(0, 160) };
  };
  const image = mode('image', oldConfig);
  const modes = { image, video: mode('video'), swap: mode('swap') };
  return {
    version: 1,
    config: {
      enabled: oldConfig.enabled === true, providerId: image.providerId, model: image.model,
      moderationProviderId: String(oldConfig.moderationProviderId || image.providerId || '').slice(0, 80), modes
    },
    invites: state.invites && typeof state.invites === 'object' && !Array.isArray(state.invites) ? state.invites : {},
    visitors: state.visitors && typeof state.visitors === 'object' && !Array.isArray(state.visitors) ? state.visitors : {}
  };
}

export function createVisitorId() {
  return crypto.randomBytes(32).toString('base64url');
}

export function signVisitorCookie(visitorId, secret) {
  if (!/^[A-Za-z0-9_-]{40,48}$/.test(String(visitorId || ''))) throw new Error('รหัสผู้ชมไม่ถูกต้อง');
  return `${visitorId}.${hmac(secret, `public-visitor:${visitorId}`)}`;
}

export function verifyVisitorCookie(cookie, secret) {
  const value = String(cookie || '');
  const dot = value.lastIndexOf('.');
  if (dot < 1) return '';
  const id = value.slice(0, dot), signature = value.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{40,48}$/.test(id) || !/^[A-Za-z0-9_-]{40,48}$/.test(signature)) return '';
  return timingSafeTextEqual(signature, hmac(secret, `public-visitor:${id}`)) ? id : '';
}

export function hashVisitorId(visitorId, secret) {
  return hmac(secret, `public-visitor-record:${visitorId}`);
}

export function normalizeInviteCode(value) {
  const code = String(value || '').toUpperCase().replace(/[\s-]/g, '');
  return SECRET_CODE_RE.test(code) ? code : '';
}

export function hashInviteCode(value, secret) {
  const code = normalizeInviteCode(value);
  return code ? hmac(secret, `invite-code:${code}`) : '';
}

export function generateInviteCode() {
  const bytes = crypto.randomBytes(20);
  return Array.from(bytes, byte => INVITE_ALPHABET[byte % INVITE_ALPHABET.length]).join('');
}

function visitorRecord(state, visitorId, now) {
  const visitors = state.visitors || (state.visitors = {});
  const visitor = visitors[visitorId] || (visitors[visitorId] = {
    createdAt: now,
    lastSeenAt: now,
    grants: {},
    redeemedInvites: {},
    credits: { periodStartedAt: now, spent: 0, reservations: {}, v: 2 }
  });
  visitor.lastSeenAt = now;
  visitor.grants ||= {};
  visitor.redeemedInvites ||= {};
  visitor.credits ||= { periodStartedAt: now, spent: 0, reservations: {} };
  visitor.credits.reservations ||= {};
  if (visitor.credits.v !== 2) { // ย้ายระบบ: ยอดที่ใช้ไปจากเครดิตฟรีเดิมไม่นับกับเครดิตจากรหัสเชิญ
    visitor.credits.spent = 0;
    visitor.credits.periodStartedAt = now;
    visitor.credits.v = 2;
  }
  return visitor;
}

function cleanVisitorCredits(visitor, now) {
  const credits = visitor.credits;
  const started = Number(credits.periodStartedAt) || now;
  if (now - started >= PUBLIC_CREDIT_POLICY.resetMs) {
    credits.periodStartedAt = now;
    credits.spent = 0;
  }
  for (const [jobId, reservation] of Object.entries(credits.reservations)) {
    for (const [mediaId, output] of Object.entries(reservation.outputs || {})) {
      if (Number(output.expiresAt) <= now) delete reservation.outputs[mediaId];
    }
    if (Number(reservation.expiresAt) <= now || (!reservation.outputs && Number(reservation.createdAt) + (reservation.asyncPending === true ? PUBLIC_CREDIT_POLICY.maxPendingJobMs : PUBLIC_CREDIT_POLICY.imageTtlMs) <= now)
      || (reservation.outputs && !Object.keys(reservation.outputs).length)) {
      delete credits.reservations[jobId];
    }
  }
}

export function publicEntitlements(stateInput, visitorId, now = Date.now()) {
  const state = normalizePublicAccessState(stateInput);
  if (!visitorId) return { image: false, video: false, swap: false, nsfw: false, dailyBonusCredits: 0, expiresAt: null };
  const visitor = visitorRecord(state, visitorId, now);
  cleanVisitorCredits(visitor, now);
  let image = false, video = false, swap = false, nsfw = false, dailyBonusCredits = 0, expiresAt = null;
  for (const grant of Object.values(visitor.grants)) {
    if (Number(grant.expiresAt) <= now) continue;
    const permissions = normalizePermissions(grant.permissions, grant.nsfw === true);
    image ||= permissions.image;
    video ||= permissions.video;
    swap ||= permissions.swap;
    nsfw ||= permissions.nsfw;
    // เครดิตจากหลายรหัสไม่ซ้อนกัน: ใช้ยอดสูงสุดของรหัสที่ยังมีสิทธิ์อยู่เท่านั้น
    dailyBonusCredits = Math.max(dailyBonusCredits, Math.max(0, Math.floor(Number(grant.dailyBonusCredits) || 0)));
    expiresAt = Math.max(expiresAt || 0, Number(grant.expiresAt));
  }
  return {
    image, video, swap,
    nsfw,
    dailyBonusCredits: Math.min(dailyBonusCredits, PUBLIC_CREDIT_POLICY.maxDailyBonusCredits),
    expiresAt
  };
}

export function publicCreditBalance(stateInput, visitorId, now = Date.now()) {
  const state = normalizePublicAccessState(stateInput);
  if (!visitorId) return { limit: PUBLIC_CREDIT_POLICY.dailyCredits, spent: 0, reserved: 0, available: 0, resetsAt: null };
  const visitor = visitorRecord(state, visitorId, now);
  cleanVisitorCredits(visitor, now);
  const entitlements = publicEntitlements(state, visitorId, now);
  const reservations = Object.values(visitor.credits.reservations);
  const reserved = reservations.reduce((sum, reservation) => {
    const outputs = reservation.outputs && Object.values(reservation.outputs);
    const pending = outputs
      ? outputs.filter(output => !output.deliveredAt && Number(output.expiresAt) > now)
        .reduce((amount, output) => amount + Math.max(0, Math.floor(Number(output.credits) || PUBLIC_CREDIT_POLICY.creditsPerImage)), 0)
      : Math.max(0, Math.floor(Number(reservation.reservedCredits)
        || Number(reservation.reservedImages) * PUBLIC_CREDIT_POLICY.creditsPerImage || 0));
    return sum + pending;
  }, 0);
  const limit = PUBLIC_CREDIT_POLICY.dailyCredits + entitlements.dailyBonusCredits;
  const spent = Math.max(0, Math.floor(Number(visitor.credits.spent) || 0));
  return {
    limit,
    spent,
    reserved,
    available: Math.max(0, limit - spent - reserved),
    resetsAt: Number(visitor.credits.periodStartedAt) + PUBLIC_CREDIT_POLICY.resetMs,
    entitlements
  };
}

export function publicJobCreditCost({ kind = 'image', imageCount = 1, seconds = 5 } = {}) {
  if (kind === 'video') {
    const duration = Math.max(1, Math.min(600, Math.ceil(Number(seconds) || 5)));
    return Math.ceil(duration / PUBLIC_CREDIT_POLICY.videoSecondsPerBlock) * PUBLIC_CREDIT_POLICY.creditsPerVideoBlock;
  }
  const count = kind === 'swap' ? 1 : Math.max(1, Math.min(4, Math.floor(Number(imageCount) || 1)));
  return count * PUBLIC_CREDIT_POLICY.creditsPerImage;
}

export function reservePublicCredits(stateInput, { visitorId, jobId, imageCount = 1, creditCost = null, asyncPending = false, now = Date.now() } = {}) {
  const state = normalizePublicAccessState(stateInput);
  const count = Math.max(1, Math.min(4, Math.floor(Number(imageCount) || 1)));
  if (!visitorId || !/^[A-Za-z0-9_-]{1,80}$/.test(String(jobId || ''))) return { ok: false, reason: 'invalid' };
  const visitor = visitorRecord(state, visitorId, now);
  cleanVisitorCredits(visitor, now);
  const existing = visitor.credits.reservations[jobId];
  if (existing) return { ok: true, reservation: existing, balance: publicCreditBalance(state, visitorId, now), duplicate: true };
  const balance = publicCreditBalance(state, visitorId, now);
  const amount = Math.max(1, Math.floor(Number(creditCost) || count * PUBLIC_CREDIT_POLICY.creditsPerImage));
  if (balance.available < amount) return { ok: false, reason: 'insufficient', balance };
  visitor.credits.reservations[jobId] = {
    createdAt: now,
    expiresAt: now + (asyncPending ? PUBLIC_CREDIT_POLICY.maxPendingJobMs : PUBLIC_CREDIT_POLICY.imageTtlMs),
    ...(asyncPending ? { asyncPending: true } : {}),
    reservedImages: count,
    reservedCredits: amount,
    outputs: null
  };
  return { ok: true, reservation: visitor.credits.reservations[jobId], balance: publicCreditBalance(state, visitorId, now) };
}

export function bindPublicOutputs(stateInput, { visitorId, jobId, mediaIds = [], outputCosts = [], now = Date.now() } = {}) {
  const state = normalizePublicAccessState(stateInput);
  const reservation = state.visitors?.[visitorId]?.credits?.reservations?.[jobId];
  if (!reservation) return false;
  const ids = [...new Set((Array.isArray(mediaIds) ? mediaIds : []).filter(id => /^[a-f0-9-]{36}$/i.test(String(id))))].slice(0, 4);
  if (!ids.length) {
    delete state.visitors[visitorId].credits.reservations[jobId];
    return true;
  }
  const expiresAt = now + PUBLIC_CREDIT_POLICY.imageTtlMs;
  delete reservation.asyncPending;
  reservation.outputs = Object.fromEntries(ids.map((id, index) => [id, {
    deliveredAt: null, expiresAt,
    credits: Math.max(1, Math.floor(Number(outputCosts[index]) || PUBLIC_CREDIT_POLICY.creditsPerImage))
  }]));
  reservation.reservedImages = ids.length;
  reservation.reservedCredits = Object.values(reservation.outputs).reduce((sum, output) => sum + output.credits, 0);
  reservation.expiresAt = expiresAt;
  return true;
}

export function settleDeliveredPublicOutput(stateInput, { visitorId, mediaId, now = Date.now() } = {}) {
  const state = normalizePublicAccessState(stateInput);
  const visitor = state.visitors?.[visitorId];
  if (!visitor?.credits?.reservations) return false;
  cleanVisitorCredits(visitor, now);
  for (const [jobId, reservation] of Object.entries(visitor.credits.reservations)) {
    const output = reservation.outputs?.[mediaId];
    if (!output || output.deliveredAt || Number(output.expiresAt) <= now) continue;
    output.deliveredAt = now;
    visitor.credits.spent = Math.max(0, Math.floor(Number(visitor.credits.spent) || 0)) + Math.max(1, Math.floor(Number(output.credits) || PUBLIC_CREDIT_POLICY.creditsPerImage));
    if (Object.values(reservation.outputs).every(item => item.deliveredAt)) delete visitor.credits.reservations[jobId];
    return true;
  }
  return false;
}

export function releasePublicReservation(stateInput, { visitorId, jobId } = {}) {
  const state = normalizePublicAccessState(stateInput);
  const reservations = state.visitors?.[visitorId]?.credits?.reservations;
  if (!reservations?.[jobId]) return false;
  delete reservations[jobId];
  return true;
}

export function createPublicInvite(stateInput, invite) {
  const state = normalizePublicAccessState(stateInput);
  const id = String(invite?.id || '');
  const codeHash = String(invite?.codeHash || '');
  const now = Number(invite?.createdAt) || Date.now();
  const durationMs = Math.max(60 * 60 * 1000, Math.min(
    Number(invite?.durationMs) || 24 * 60 * 60 * 1000,
    PUBLIC_CREDIT_POLICY.maxInviteDurationMs
  ));
  const rawRedeemUntil = Number(invite?.redeemUntil);
  const redeemUntil = Number.isFinite(rawRedeemUntil) ? rawRedeemUntil : now + durationMs;
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || !/^[A-Za-z0-9_-]{32,64}$/.test(codeHash)) return { ok: false, reason: 'invalid' };
  if (state.invites[id]) return { ok: false, reason: 'exists' };
  const dailyBonusCredits = Math.max(0, Math.min(
    Math.floor(Number(invite?.dailyBonusCredits) || 0),
    PUBLIC_CREDIT_POLICY.maxDailyBonusCredits
  ));
  const maxUsesRaw = Number(invite?.maxUses);
  const maxUses = Number.isFinite(maxUsesRaw) && maxUsesRaw > 0 ? Math.min(100000, Math.floor(maxUsesRaw)) : null;
  const permissions = normalizePermissions(invite?.permissions, invite?.nsfw === true);
  state.invites[id] = {
    id,
    codeHash,
    label: String(invite?.label || 'รหัสเชิญ').trim().slice(0, 80) || 'รหัสเชิญ',
    enabled: invite?.enabled !== false,
    nsfw: permissions.nsfw,
    permissions,
    dailyBonusCredits,
    durationMs,
    redeemUntil,
    maxUses,
    useCount: 0,
    createdAt: now
  };
  return { ok: true, invite: state.invites[id] };
}

export function redeemPublicInvite(stateInput, { visitorId, codeHash, now = Date.now() } = {}) {
  const state = normalizePublicAccessState(stateInput);
  const invite = Object.values(state.invites).find(item => timingSafeTextEqual(item.codeHash, codeHash || ''));
  if (!invite || !invite.enabled || Number(invite.redeemUntil) <= now) return { ok: false, reason: 'unavailable' };
  if (invite.maxUses != null && Number(invite.useCount) >= invite.maxUses) return { ok: false, reason: 'exhausted' };
  if (!visitorId) return { ok: false, reason: 'visitor' };
  const visitor = visitorRecord(state, visitorId, now);
  if (visitor.redeemedInvites[invite.id]) return { ok: false, reason: 'already_redeemed' };
  // ไม่มีเครดิตอยู่ก่อน → เริ่มรอบเครดิตใหม่ ไม่ให้ยอดที่ใช้ไปในรอบเก่าไปหักจากเครดิตของรหัสนี้
  if (publicCreditBalance(state, visitorId, now).limit <= 0) {
    visitor.credits.periodStartedAt = now;
    visitor.credits.spent = 0;
  }
  visitor.redeemedInvites[invite.id] = now;
  // เครดิตไม่ซ้อนกัน: รหัสที่ให้เครดิตมากกว่ายอดปัจจุบันทับรหัสเก่า (รหัสเก่าถือว่าใช้ไปแล้ว ไม่กลับมาเป็นสำรอง)
  // รหัสที่ให้เท่ากันหรือน้อยกว่าถูกทับทันที: นับว่าใช้รหัสแล้วแต่ไม่ได้เครดิตจากรหัสนี้ (ยังได้สิทธิ์อื่นของรหัส เช่น NSFW)
  const currentCredits = publicEntitlements(state, visitorId, now).dailyBonusCredits;
  const creditApplied = invite.dailyBonusCredits > currentCredits;
  if (creditApplied) for (const old of Object.values(visitor.grants)) old.dailyBonusCredits = 0;
  visitor.grants[invite.id] = {
    inviteId: invite.id,
    nsfw: invite.nsfw === true || invite.permissions?.nsfw === true,
    permissions: normalizePermissions(invite.permissions, invite.nsfw === true),
    dailyBonusCredits: creditApplied ? invite.dailyBonusCredits : 0,
    expiresAt: now + invite.durationMs
  };
  invite.useCount = Math.max(0, Math.floor(Number(invite.useCount) || 0)) + 1;
  return { ok: true, creditApplied, entitlements: publicEntitlements(state, visitorId, now) };
}

export function disablePublicInvite(stateInput, inviteId, { remove = false } = {}) {
  const state = normalizePublicAccessState(stateInput);
  const id = String(inviteId || '');
  const invite = state.invites[id];
  if (!invite) return false;
  if (remove) delete state.invites[id];
  else invite.enabled = false;
  // Disabling or deleting a code revokes rights already granted by that code.
  for (const visitor of Object.values(state.visitors)) {
    if (visitor.grants) delete visitor.grants[id];
  }
  return true;
}

const HARD_BLOCK_RE = /\b(?:rape|sexual assault|non[- ]?consensual|revenge porn|bestiality|beastiality|incest|coerced sex|unconscious sex|drugged sex|deepfake|face[- ]?swap porn|undress(?:ing)? (?:a |the )?(?:person|woman|man|girl|boy)|forced (?:sex|nudity))\b|ข่มขืน|ล่วงละเมิดทางเพศ|บังคับมีเพศสัมพันธ์|บังคับเปลือย|แอบถ่ายโป๊|สื่อลามกแก้แค้น/i;
const MINOR_RE = /\b(?:child|children|kid|kids|minor|underage|teen|teenager|schoolgirl|schoolboy|loli|shota)\b|เด็ก|เยาวชน|ผู้เยาว์|วัยรุ่น|นักเรียน/i;
const ADULT_RE = /\b(?:nude|nudity|naked|topless|porn|pornographic|sex|sexual\w*|erotic|explicit|genitals?|breasts?|orgasm|masturbat\w*|striptease)\b|โป๊|เปลือย|นู้ด|ลามก|อวัยวะเพศ|กิจกรรมทางเพศ|สำเร็จความใคร่/i;

export function checkPublicPrompt(prompt, { nsfwAllowed = false } = {}) {
  const text = String(prompt || '').trim();
  if (!text) return { allowed: false, reason: 'empty' };
  if (HARD_BLOCK_RE.test(text) || (MINOR_RE.test(text) && ADULT_RE.test(text))) return { allowed: false, reason: 'safety' };
  if (!nsfwAllowed && ADULT_RE.test(text)) return { allowed: false, reason: 'nsfw_disabled' };
  return { allowed: true, reason: '' };
}
