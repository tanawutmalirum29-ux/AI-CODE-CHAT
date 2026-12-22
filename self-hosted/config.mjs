import fs from 'node:fs';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { resolve } from 'node:path';

export const root = resolve(process.env.AICC_HOME || homedir() + '/.aicc');
export const read = name => fs.readFileSync(root + '/' + name, 'utf8').trim();
export function write(name, data) {
  const file = root + '/' + name;
  fs.writeFileSync(file + '.tmp', data, {mode:0o600, flush:true});
  fs.renameSync(file + '.tmp', file);
}
export function preferences(input) {
  const {mode, wifiOnly} = input;
  if (!['always','smart','low'].includes(mode) || typeof wifiOnly !== 'boolean') throw Error('Invalid setting');
  const result = {mode, wifiOnly};
  for (const [key,min,max] of [['idle',30,86400],['concurrency',1,4],['interval',5,300],['upload',0,102400],['download',0,102400]]) {
    if (!Number.isInteger(input[key]) || input[key] < min || input[key] > max) throw Error('Invalid ' + key);
    result[key] = input[key];
  }
  return result;
}
function freePort(port = 0) {
  return new Promise((resolvePort,reject) => {
    const server = createServer();
    server.once('error', reject).listen(port,'127.0.0.1', () => {
      const actual = server.address().port;
      server.close(() => resolvePort(actual));
    });
  });
}
export async function initialize(password, tunnel, origin, token) {
  process.umask(0o077);
  fs.mkdirSync(root + '/data', {recursive:true, mode:0o700});
  const key = () => randomBytes(32).toString('hex');
  if (!fs.existsSync(root + '/credentials.json')) {
    if (password.trim().length < 14 || password.length > 256) throw Error('ใช้รหัสผ่าน 14–256 ตัวอักษร');
    write('credentials.json', JSON.stringify({ADMIN_PASSWORD:password, SESSION_SECRET:key(), DATA_KEY:key()}));
  }
  if (!fs.existsSync(root + '/config.json')) {
    if (!['managed','named','quick','local'].includes(tunnel)) throw Error('Invalid tunnel');
    if (tunnel === 'managed' && (!/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(origin) ||
        !/^[a-f0-9-]{36}$/.test(JSON.parse(read('tunnel.json')).TunnelID))) throw Error('Invalid tunnel');
    if (tunnel === 'named') {
      if (!/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(origin) || !/^[\w.+/=-]{32,4096}$/.test(token))
        throw Error('ต้องใช้ HTTPS hostname และ Tunnel Token เท่านั้น');
      write('tunnel.token',token);
    }
    const port = await freePort(Number(process.env.AICC_PORT) || 0);
    let metrics;
    do { metrics = await freePort(); } while (metrics === port);
    write('config.json', JSON.stringify({port, metrics, tunnel, origin:['named','managed'].includes(tunnel) ? origin : '', id:key(),
      mode:'smart', idle:300, interval:15, concurrency:2, upload:0, download:0, wifiOnly:false}));
  }
  return JSON.parse(read('config.json'));
}
