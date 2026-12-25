import { lookup } from 'node:dns';
import { Agent, setGlobalDispatcher } from 'undici';
import { isPrivateHost, isPrivateIp } from '../src/runtime/guards.js';

// Check the address actually used to connect, even after DNS changes.
// The phone has no reason to send provider credentials over plaintext HTTP.
export function protectNetwork(allowed) {
  setGlobalDispatcher(new Agent({
    connections: 4,
    connect: { lookup(name, options, callback) {
      lookup(name, options, (err, result, family) => {
        if (err) return callback(err);
        const addresses = Array.isArray(result) ? result.map(r => r.address) : [result];
        if (addresses.some(a => isPrivateIp(a) || (a.includes(':') && !/^[23]/i.test(a))))
          return callback(Error('Private address'));
        callback(null, result, family);
      });
    } }
  }));
  const original = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input.url || input);
    if (!allowed() || url.protocol !== 'https:' || url.username || url.password || isPrivateHost(url.hostname))
      throw Error('เครือข่ายหรือ URL ไม่ได้รับอนุญาต');
    return original(input, { ...options, redirect: options?.redirect === 'manual' ? 'manual' : 'error' });
  };
}
