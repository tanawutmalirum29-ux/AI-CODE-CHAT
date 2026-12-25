import crypto from 'node:crypto';

const deriveKey = value => crypto.createHash('sha256').update('data:' + String(value || '')).digest();

/**
 * AES-256-GCM data-at-rest encryption with v1.19 compatibility.
 * New records use DATA_KEY when supplied. Existing v1.19 records were
 * encrypted from SESSION_SECRET, so unseal transparently falls back to it.
 */
export function createDataCrypto({ dataKey = '', sessionSecret = '' } = {}) {
  if (!dataKey && !sessionSecret) throw new Error('ต้องกำหนด DATA_KEY หรือ SESSION_SECRET เพื่อเข้ารหัสข้อมูล');
  const primaryKey = deriveKey(dataKey || sessionSecret);
  const legacyKey = deriveKey(sessionSecret);
  const sameKey = primaryKey.equals(legacyKey);

  const seal = value => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', primaryKey, iv);
    const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
  };

  const decryptWith = (encoded, key) => {
    const packed = Buffer.from(String(encoded || ''), 'base64');
    if (packed.length < 28) throw new Error('ข้อมูลเข้ารหัสสั้นหรือไม่สมบูรณ์');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
  };

  const unseal = encoded => {
    try { return decryptWith(encoded, primaryKey); }
    catch (primaryError) {
      if (sameKey) throw primaryError;
      try { return decryptWith(encoded, legacyKey); }
      catch { throw primaryError; }
    }
  };

  return Object.freeze({ seal, unseal });
}


export function redactSensitiveText(value) {
  return String(value ?? '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_SECRET]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED_SECRET]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|token)\s*[:=]\s*)([\"']?)[^\s\"',;]+/gi, '$1$2[REDACTED_SECRET]')
    .replace(/(postgres(?:ql)?:\/\/[^:/\s]+:)[^@\s]+(@)/gi, '$1[REDACTED_SECRET]$2');
}
