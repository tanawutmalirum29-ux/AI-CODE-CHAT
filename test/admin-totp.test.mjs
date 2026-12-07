import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { encodeBase32, decodeTotpSecret, totpAtCounter, matchTotpCounter, createTotpReplayGuard } from '../admin-totp.mjs';

test('Base32 enrollment uses strong canonical keys and rejects invalid keys', () => {
  const key = randomBytes(20), encoded = encodeBase32(key);
  assert.match(encoded, /^[A-Z2-7]{32}$/);
  assert.deepEqual(decodeTotpSecret(encoded), key);
  assert.deepEqual(decodeTotpSecret(encoded.toLowerCase().match(/.{4}/g).join(' ')), key);
  for (const invalid of ['', 'abc', '0'.repeat(32), 'A'.repeat(27)]) assert.equal(decodeTotpSecret(invalid), null);
});

test('TOTP matches RFC 6238 SHA-1 vectors reduced to six digits', () => {
  const key = Buffer.from('12345678901234567890');
  for (const [seconds, code] of [[59,'287082'],[1111111109,'081804'],[1111111111,'050471'],[1234567890,'005924'],[2000000000,'279037'],[20000000000,'353130']]) {
    assert.equal(totpAtCounter(key, Math.floor(seconds / 30)), code);
    assert.equal(matchTotpCounter(key, code, seconds * 1000), Math.floor(seconds / 30));
  }
});

test('accept adjacent clock steps only, reject malformed OTP and missing secret', () => {
  const key = Buffer.from('12345678901234567890'), now = 1234567890000, c = Math.floor(now / 30000);
  for (const offset of [-1,0,1]) assert.equal(matchTotpCounter(key, totpAtCounter(key, c+offset), now), c+offset);
  assert.equal(matchTotpCounter(key, totpAtCounter(key, c-2), now), null);
  assert.equal(matchTotpCounter(key, totpAtCounter(key, c+2), now), null);
  for (const invalid of [undefined, 123456, '12345', '1234567', 'ABCDEF', '123 456']) assert.equal(matchTotpCounter(key, invalid, now), null);
  assert.equal(matchTotpCounter(null, '123456', now), null);
});

test('replay guard persists across process-style reinitialization and supports key rotation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-totp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const accept = createTotpReplayGuard(dir, 'credential-one');
  assert.equal(accept(100), true);
  assert.equal(accept(100), false);
  assert.equal(accept(99), false);
  const restarted = createTotpReplayGuard(dir, 'credential-one');
  assert.equal(restarted(100), false);
  assert.equal(restarted(101), true);
  assert.equal(createTotpReplayGuard(dir, 'credential-two')(100), true);
  assert.equal(fs.statSync(path.join(dir, 'admin-totp-replay.json')).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(dir, 'admin-totp-replay.json'), '{broken');
  assert.throws(() => restarted(102));
});

test('both UI login forms submit OTP and both API login paths use the same handler', () => {
  const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');
  const server = read('server.js');
  assert.match(server, /NODE_ENV === 'production' \|\| Boolean\(process\.env\.ADMIN_TOTP_SECRET\)/);
  assert.match(server, /if \(!adminConfigured\) return null/);
  assert.match(server, /matchTotpCounter\(ADMIN_TOTP_KEY, req\.body\?\.otp\)/);
  assert.match(server, /app\.post\('\/api\/auth\/admin\/login', adminLogin\)/);
  assert.match(server, /app\.post\('\/api\/auth\/password', \(req, res\) => adminLogin/);
  assert.match(server, /!ADMIN_TOTP_REQUIRED && LEGACY_PASSWORD_LOGIN/);
  assert.match(read('public/admin.html'), /id="otp"[^>]*autocomplete="one-time-code"/);
  assert.match(read('public/admin.js'), /otp: \$\('otp'\)\.value/);
  assert.match(read('public/index.html'), /id="accessOtp"[^>]*autocomplete="one-time-code"/);
  assert.match(read('public/index.html'), /otp: otp\.value/);
});
