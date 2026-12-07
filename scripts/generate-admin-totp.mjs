import crypto from 'node:crypto';
import { encodeBase32 } from '../admin-totp.mjs';
// Run privately, once per enrollment; never commit the printed key.
console.log(encodeBase32(crypto.randomBytes(20)));
