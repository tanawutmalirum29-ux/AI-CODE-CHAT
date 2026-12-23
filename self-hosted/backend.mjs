import { createServer } from 'node:http';
import { readFileSync, statfsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createQueue } from './jobs.mjs';
import { protectNetwork } from './network.mjs';
import { cloneArchive, downloadArchive } from './clone.mjs';

process.umask(0o077);
if (!process.send) throw Error('Start with the gateway');
process.once('disconnect', () => process.exit(1));
const root = process.env.AICC_HOME;
const secrets = JSON.parse(readFileSync(root + '/credentials.json'));
if (!secrets.ADMIN_PASSWORD || !secrets.DATA_KEY || !secrets.SESSION_SECRET) throw Error('Missing credentials');
Object.assign(process.env, {
  SELF_HOSTED:'1', STORAGE_DRIVER:'file', DATA_DIR:root + '/data',
  LOCAL_WORKSPACE_DIR:root + '/data/workspaces', LOCAL_RUN_ENABLED:'0',
  ALLOW_PRIVATE_URLS:'0', JSON_BODY_LIMIT:'32mb', LOCAL_WORKSPACE_MAX_ZIP_MB:'16',
  LOCAL_WORKSPACE_MAX_TOTAL_MB:'48', PROJECT_VAULT_MAX_MB:'24'
});
const env = { ...process.env, ...secrets };
let settings = {online:false, draining:false, concurrency:1};
protectNetwork(() => settings.online);
const queue = createQueue(env);
const pending = new Map();
let cloning = false;
async function clone(...args) {
  if (!settings.online || cloning) throw Error('Unavailable');
  cloning = true;
  try { return await (process.env.AICC_APK ? downloadArchive : cloneArchive)(...args); } finally { cloning = false; }
}
function control(action, body) {
  if (action === 'recover') queue.recover();
  const id = randomUUID();
  return new Promise((resolve,reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(Error('Timeout')); }, 20000);
    pending.set(id, reply => {
      clearTimeout(timer);
      pending.delete(id);
      if (reply.error) reject(Object.assign(Error(), { publicMessage: reply.error }));
      else resolve(reply.data);
    });
    process.send({kind:'control', action, id, body});
  });
}
const { createApplication } = await import('../server.js');
const { app, busy } = await createApplication(env, {queue, control, clone});
let previous = process.cpuUsage(), at = Date.now();
function report() {
  const usage = process.cpuUsage(previous);
  const cpu = (usage.user + usage.system) / Math.max(1, Date.now() - at) / 10;
  previous = process.cpuUsage();
  at = Date.now();
  const {bavail, bsize} = statfsSync(env.DATA_DIR);
  if (!queue.check() || !bavail) throw Error('Storage unavailable');
  process.send({kind:'health', ...queue.status(), busy:busy() || cloning, cpu, free:bavail*bsize,
    rss:process.memoryUsage().rss, uptime:process.uptime()});
}
process.on('message', message => {
  if (message.kind === 'reply') pending.get(message.id)?.(message);
  if (message.kind === 'check') {
    settings = message.options;
    queue.configure(settings);
    report();
  }
});
createServer(app).listen(process.env.AICC_SOCKET, report);
