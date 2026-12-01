import crypto from 'node:crypto';

export const SHARED_LOGIN = 'shared';

const digest = value => crypto.createHash('sha256').update(value).digest();

export function passwordMatches(candidate, configuredPassword) {
  if (typeof candidate !== 'string' || candidate.length > 256 || typeof configuredPassword !== 'string' || !configuredPassword) return false;
  return crypto.timingSafeEqual(digest(candidate), digest(configuredPassword));
}
