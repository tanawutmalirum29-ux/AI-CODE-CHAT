import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Return the explicitly configured session secret, or generate it once and
 * persist it under DATA_DIR. This removes the need to enter server secrets
 * for a simple Elastic Beanstalk ZIP deployment.
 */
export function loadSessionSecret({ env = process.env, dataDir = env.DATA_DIR || './data' } = {}) {
  const configured = String(env.SESSION_SECRET || '').trim();
  if (configured) return configured;

  const dir = path.resolve(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secretPath = path.join(dir, '.session-secret');

  const readExisting = () => {
    const value = fs.readFileSync(secretPath, 'utf8').trim();
    if (value.length < 32) {
      throw new Error(`ไฟล์ SESSION_SECRET ที่ ${secretPath} ไม่ถูกต้อง; เก็บไฟล์เดิมไว้และตรวจสอบก่อนเริ่มระบบ`);
    }
    return value;
  };

  try {
    return readExisting();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const generated = crypto.randomBytes(48).toString('base64url');
  let fd;
  try {
    fd = fs.openSync(secretPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${generated}\n`, 'utf8');
    fs.fsyncSync(fd);
    return generated;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readExisting();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
