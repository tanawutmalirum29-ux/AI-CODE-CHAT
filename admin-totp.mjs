import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function encodeBase32(bytes) {
  let bits = 0, value = 0, out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(value >>> bits) & 31]; }
  }
  if (bits) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
export function decodeTotpSecret(secret) {
  const s = String(secret || '').trim().toUpperCase().replace(/\s+/g, '').replace(/=+$/, '');
  if (!/^[A-Z2-7]{26,128}$/.test(s)) return null;
  let bits = 0, value = 0; const out = [];
  for (const char of s) {
    value = (value << 5) | ALPHABET.indexOf(char); bits += 5;
    if (bits >= 8) { bits -= 8; out.push((value >>> bits) & 255); }
  }
  const key = Buffer.from(out);
  return key.length >= 16 && encodeBase32(key) === s ? key : null;
}
export function totpAtCounter(key, counter) {
  const input = Buffer.alloc(8); input.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', key).update(input).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}
// RFC 6238: SHA-1, 6 digits, 30-second steps; tolerate one adjacent time step.
export function matchTotpCounter(key, code, now = Date.now()) {
  if (!key || typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const counter = Math.floor(now / 30000);
  const received = Buffer.from(code);
  let match = null;
  for (const c of [counter - 1, counter, counter + 1]) {
    if (c >= 0 && crypto.timingSafeEqual(received, Buffer.from(totpAtCounter(key, c)))) match = c;
  }
  return match;
}
// Persistent replay guard for the existing single-instance, single-process deployment.
// Do not store OTP values or the authenticator key on disk.
export function createTotpReplayGuard(dataDir, credentialId) {
  const filename = path.join(dataDir, 'admin-totp-replay.json');
  return counter => {
    let prior;
    try { prior = JSON.parse(fs.readFileSync(filename, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (prior && (!Number.isSafeInteger(prior.counter) || typeof prior.credentialId !== 'string')) throw new Error('Invalid replay state');
    if (prior?.credentialId === credentialId && prior.counter >= counter) return false;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const temporary = filename + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify({ credentialId, counter }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, filename);
    } finally { try { fs.unlinkSync(temporary); } catch {} }
    return true;
  };
}
