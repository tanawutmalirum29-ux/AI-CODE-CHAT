import test from 'node:test';
import assert from 'node:assert/strict';
import { createDataCrypto, redactSensitiveText } from '../src/runtime/data-crypto.js';

test('AES-256-GCM: เข้ารหัส/ถอดรหัสข้อมูลปกติและภาษาไทย', () => {
  const crypto = createDataCrypto({ dataKey: 'stable-data-key-for-test', sessionSecret: 'stable-session-secret-for-test' });
  const plain = 'โปรเจกต์ v1.20 — private test data';
  const encrypted = crypto.seal(plain);
  assert.notEqual(encrypted, plain);
  assert.equal(crypto.unseal(encrypted), plain);
});

test('AES-256-GCM: ถอดรหัสข้อมูล v1.19 เดิมได้เมื่อเพิ่ม DATA_KEY ใหม่', () => {
  const legacy = createDataCrypto({ sessionSecret: 'same-session-secret-used-in-v1.19' });
  const upgraded = createDataCrypto({ dataKey: 'new-long-lived-data-key-for-v1.20', sessionSecret: 'same-session-secret-used-in-v1.19' });
  const oldCiphertext = legacy.seal('old provider settings + legacy credential');
  assert.equal(upgraded.unseal(oldCiphertext), 'old provider settings + legacy credential');
  const newCiphertext = upgraded.seal('new version snapshot');
  assert.equal(upgraded.unseal(newCiphertext), 'new version snapshot');
  assert.throws(() => legacy.unseal(newCiphertext));
});

test('AES-256-GCM: ตรวจจับ ciphertext ที่ถูกแก้ไข', () => {
  const c = createDataCrypto({ dataKey: 'data-key', sessionSecret: 'session-secret' });
  const encrypted = Buffer.from(c.seal('important'), 'base64');
  encrypted[encrypted.length - 1] ^= 0xff;
  assert.throws(() => c.unseal(encrypted.toString('base64')));
});


test('Project Memory redaction: ปกปิดคีย์ Token, Bearer, AWS, Private Key และรหัสผ่านใน connection string', () => {
  const source = [
    'api_key=sk-abcdefghijklmnopqrstuvwxyz0123456789',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.ghijk',
    'github_pat_abcdefghijklmnopqrstuvwxyz0123456789',
    'AWS AKIA1234567890ABCDEF',
    'password=super-secret-value',
    'postgres://dbuser:db-password@db.example.com:5432/app',
    '-----BEGIN PRIVATE KEY-----\nPRIVATE CONTENT\n-----END PRIVATE KEY-----'
  ].join('\n');
  const clean = redactSensitiveText(source);
  assert.ok(!clean.includes('abcdefghijklmnopqrstuvwxyz0123456789'));
  assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!clean.includes('AKIA1234567890ABCDEF'));
  assert.ok(!clean.includes('super-secret-value'));
  assert.ok(!clean.includes('db-password'));
  assert.ok(!clean.includes('PRIVATE CONTENT'));
  assert.match(clean, /REDACTED_SECRET/);
});
