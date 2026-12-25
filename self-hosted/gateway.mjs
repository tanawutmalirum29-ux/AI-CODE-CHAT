import http from 'node:http';
import fs from 'node:fs';
import { fork, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { mobile } from './pair.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { root, read, write, preferences } from './config.mjs';
import { forward } from './proxy.mjs';
import { getAppVersionInfo } from '../src/runtime/app-version.js';
import { latestRelease } from './release.mjs';

process.umask(0o077);
const execute = promisify(execFile);
const apk = process.env.AICC_CONNECTOR ? await (await import('./apk.mjs')).androidHost() : null;
const config = JSON.parse(read('config.json'));
preferences(config);
const version = getAppVersionInfo().version;
const history = fs.existsSync(root + '/events') ? JSON.parse(read('events')) : [];
function log(event) {
  history.unshift({at:Date.now(), event});
  history.length = Math.min(history.length, 80);
  write('events',JSON.stringify(history));
}
const vpcProof = config.origin === mobile && config.tunnel === 'named'
  ? createHash('sha256').update('aicc-vpc:'+read('tunnel.token')).digest('hex') : null;
const local = config.tunnel === 'local';
const loopback = 'http://127.0.0.1:' + config.port;
function site() {
  if (local) return loopback;
  if (config.origin) return config.origin;
  try {
    const url = read('quick.url');
    if (url !== 'https://api.trycloudflare.com' && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url)) return url;
  } catch {}
  return '';
}
let health, child, socketPath, pendingStart, stopping, retryAt = 0, failures = 0;
let checked = 0, used = Date.now(), requests = 0, maintenance = false, restart = false;
let online = local, wifi = null, tunnel = local ? 'local' : 'connecting', tunnelFailures = 0;
let uploaded = 0, downloaded = 0, lastNetwork = 0, lastTunnelStart = 0, syncing = false;
let cpuAt = Date.now(), cpuMark = process.cpuUsage(), gatewayCpu = 0;
const state = () => maintenance ? 'maintenance' : stopping || restart || Date.now() < retryAt ? 'recovering' :
  !child ? 'idle' : !health ? 'starting' : !online ? 'offline' : 'online';
function status() {
  return {status:state(), apk:!!apk, version, url:site(), tunnel, wifi, online, checked, settings:preferences(config),
    ...health, gatewayRss:process.memoryUsage().rss, gatewayCpu, gatewayUptime:process.uptime(),
    uploaded, downloaded, history, pid:child?.pid};
}
async function sv(command) {
  if (apk) return apk.tunnel(command);
  await execute('sv', [command, root + '/services/tunnel'], {timeout:15000});
}
async function battery() {
  if (!process.env.PREFIX) return null;
  try {
    const info = JSON.parse((await execute('termux-battery-status',[],{timeout:3000})).stdout);
    return {percent:info.percentage, temperature:info.temperature};
  } catch { return null; }
}
async function network(force = false) {
  if (syncing || (!force && Date.now() - lastNetwork < config.interval * 1000)) return;
  syncing = true;
  lastNetwork = Date.now();
  try {
    if (config.wifiOnly) {
      let connected = apk ? apk.wifi() : false;
      if (!apk) try {
        const info = JSON.parse((await execute('termux-wifi-connectioninfo',[],{timeout:4000})).stdout);
        connected = info.supplicant_state === 'COMPLETED' && !!info.ip && info.ip !== '0.0.0.0';
      } catch {}
      wifi = connected;
    } else wifi = null;
    if (wifi === false) {
      online = false;
      if (!local && tunnel !== 'wifi-blocked') await sv('down');
      tunnel = 'wifi-blocked';
      return;
    }
    if (local) { online = true; tunnel = 'local'; return; }
    if (tunnel === 'wifi-blocked' || !lastTunnelStart) {
      await sv('up');
      lastTunnelStart = Date.now();
    }
    const ok = await fetch('http://127.0.0.1:' + config.metrics + '/ready',
      {signal:AbortSignal.timeout(2500),redirect:'error'}).then(async r => {
        const body = await r.json();
        return r.ok && body.readyConnections > 0;
      }).catch(() => false);
    online = ok || await fetch('https://www.cloudflare.com/cdn-cgi/trace',
      {method:'HEAD',signal:AbortSignal.timeout(4000),redirect:'error'}).then(r=>r.ok).catch(()=>false);
    tunnel = ok ? 'online' : online ? 'reconnecting' : 'offline';
    if (ok) tunnelFailures = 0;
    else if (online && Date.now() - lastTunnelStart > Math.min(600000, 60000 * 2 ** tunnelFailures)) {
      lastTunnelStart = Date.now();
      tunnelFailures++;
      log('tunnel-restart');
      await sv('force-restart');
    }
  } catch { tunnel = 'error'; }
  finally { syncing = false; }
}
function check() {
  if (child?.connected && !stopping) child.send({kind:'check',options:{
    mode:config.mode, concurrency:config.concurrency, online:online && (!config.wifiOnly || wifi === true),
    draining:maintenance || restart
  }});
}
async function action(command, body) {
  switch (command) {
    case 'status': return {...status(), battery:await battery()};
    case 'check': {
      const previous = checked;
      await network(true);
      check();
      for (let i=0; i<50 && checked===previous; i++) await sleep(80);
      if (checked===previous) throw Error('No health response');
      return status();
    }
    case 'recover': check(); return status();
    case 'restart': restart = true; used = Date.now(); check(); log('restart-requested'); return {ok:true};
    case 'tunnel':
      if (local || config.wifiOnly && wifi !== true) throw Error();
      log('tunnel-restart');
      setTimeout(() => sv('force-restart').catch(()=>log('tunnel-error')), 1000);
      return {ok:true};
    case 'settings': {
      const values = preferences(body);
      if (!apk && values.wifiOnly && !config.wifiOnly) {
        const result = await execute('termux-wifi-connectioninfo',[],{timeout:4000});
        if (!JSON.parse(result.stdout).supplicant_state) throw Error('Wi-Fi permission unavailable');
      }
      Object.assign(config,values);
      write('config.json', JSON.stringify(config));
      if (values.wifiOnly) online = false;
      check();
      await network(true);
      check();
      return status();
    }
    case 'release': if (online && !apk) return await latestRelease(); break;
    case 'update':
      if (apk || !online || maintenance || !fs.existsSync(root + '/current')) throw Error();
      log('update-requested');
      spawn('bash', [root + '/current/self-hosted/manage.sh','update'],
        {detached:true, stdio:'ignore',env:{...process.env,AICC_HOME:root}}).unref();
      return {ok:true};
    default: break;
  }
  throw Error('Invalid action');
}
function shutdown() {
  if (child && !stopping) {
    const target = child;
    stopping = new Promise(resolve => {
      const timeout = setTimeout(() => target.kill('SIGKILL'), 7000);
      target.once('exit', () => { clearTimeout(timeout); stopping = null; resolve(); });
      target.kill('SIGTERM');
    });
  }
  return stopping;
}
async function wake() {
  if (pendingStart) return pendingStart;
  pendingStart = start().finally(() => { pendingStart = null; });
  return pendingStart;
}
async function start() {
  await stopping;
  if (health) return;
  if (retryAt > Date.now()) await sleep(retryAt - Date.now());
  if (maintenance && !fs.existsSync(root + '/validating')) throw Error('Maintenance');
  const started = Date.now();
  socketPath = root + '/' + randomBytes(5).toString('hex') + '.sock';
  if (Buffer.byteLength(socketPath) > 103) throw Error('AICC_HOME path too long');
  const current = child = fork(new URL('./backend.mjs', import.meta.url), [], {
    env:{ AICC_HOME:root, AICC_SOCKET:socketPath, PATH:process.env.PATH, HOME:process.env.HOME,
      PREFIX:process.env.PREFIX, TMPDIR:process.env.TMPDIR, LD_PRELOAD:process.env.LD_PRELOAD,
      LD_LIBRARY_PATH:process.env.LD_LIBRARY_PATH, AICC_APK:apk?'1':undefined, NODE_OPTIONS:apk?'--use-bundled-ca':undefined, NODE_ENV:'production' },
    execArgv:config.mode === 'low' ? ['--max-old-space-size=384'] : [],
    stdio:['ignore','ignore','ignore','ipc']
  });
  log('backend-start');
  current.on('error', () => log('backend-ipc-error'));
  current.on('exit', () => {
    fs.rmSync(socketPath, {force:true});
    health = child = null;
    if (!stopping) {
      log('backend-crash');
      retryAt = Date.now() + Math.min(60000,1000 * 2 ** failures++);
      if (!maintenance) setTimeout(() => wake().catch(()=>{}), retryAt - Date.now());
    } else log('backend-stop');
  });
  current.on('message', async msg => {
    if (msg.kind === 'health') {
      if (!health) check();
      health = msg;
      checked = Date.now();
      if (checked - started > 60000) failures = 0;
    }
    if (msg.kind === 'control') {
      const reply = {kind:'reply', id:msg.id};
      try { reply.data = await action(msg.action, msg.body); }
      catch { reply.error = 'คำสั่งไม่สำเร็จ ตรวจการตั้งค่าหรือเครือข่าย'; }
      if (current.connected) current.send(reply);
    }
  });
  while (!health && current === child && Date.now() - started < 25000) await sleep(40);
  if (!health) {
    if (child === current) current.kill('SIGKILL');
    throw Error('Start failed');
  }
}
const safe = () => !requests && !pendingStart && (!child || (health && !health.active && !health.busy && checked > used));
async function tick() {
  const now = Date.now();
  const cpu = process.cpuUsage(cpuMark);
  gatewayCpu = (cpu.user + cpu.system) / Math.max(1,now-cpuAt) / 10;
  cpuMark = process.cpuUsage();
  cpuAt = now;
  if (!maintenance) network();
  if (health && now - checked > 30000) {
    log('backend-timeout');
    child.kill('SIGKILL');
    return;
  }
  if (safe() && !maintenance) {
    if (restart) {
      await shutdown();
      restart = false;
      await wake();
    } else if (health && config.mode !== 'always' && !health.queued && now - used >= config.idle * 1000) {
      await shutdown();
    }
  }
  if (!child && !maintenance && config.mode === 'always') await wake();
  if (child && (!health || now - checked >= (config.mode === 'low' ? 12000 : 5000) || checked <= used || restart || maintenance)) check();
}
function json(res, code, data) {
  res.writeHead(code,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  res.end(JSON.stringify(data));
}
const server = http.createServer(async (req,res) => {
  const origin = site();
  if (vpcProof) {
    if (req.headers['x-aicc-vpc'] !== vpcProof) return json(res,403,{error:'ต้องเชื่อมผ่าน Gateway'});
    delete req.headers['x-aicc-vpc'];
    req.headers.host = new URL(origin).host;
    req.headers['x-forwarded-proto'] = 'https';
  }
  if (!origin || req.headers.host !== new URL(origin).host || !/^\/(?!\/)/.test(req.url))
    return json(res,403,{error:'ชื่อเว็บไซต์ไม่ตรงกับเซิร์ฟเวอร์'});
  if (!local && req.headers['x-forwarded-proto'] !== 'https') return json(res,403,{error:'ใช้ HTTPS เท่านั้น'});
  if (req.url.split('?')[0] === '/.well-known/aicc') return json(res,200,{id:config.id,status:state(),version});
  if (maintenance || restart || requests >= 64 || config.wifiOnly && wifi !== true)
    return json(res,503,{error:'กำลังกู้คืนเซิร์ฟเวอร์หรือรอ Wi-Fi กรุณาลองใหม่'});
  requests++;
  used = Date.now();
  res.on('close', () => { requests--; used = Date.now(); });
  try {
    await wake();
    if (res.destroyed) return;
    forward(req,res,socketPath,config,(up,down) => { uploaded+=up; downloaded+=down; });
  } catch { json(res,503,{error:'กำลังปลุก Backend โปรดเชื่อมต่อใหม่ หากยังไม่สำเร็จให้ตรวจแอปเซิร์ฟเวอร์'}); }
});
server.maxConnections = 96;
server.listen(config.port, '127.0.0.1', async () => {
  log('gateway-start');
  maintenance = fs.existsSync(root + '/validating');
  if (!maintenance) await network(true);
  await wake();
  // A responding process is insufficient. Exercise the actual Express router
  // and session middleware before accepting this build during an upgrade.
  await new Promise((resolve,reject) => {
    const probe = http.get({socketPath,path:'/api/me',signal:AbortSignal.timeout(5000)}, response => {
      let data = '';
      response.on('data',part=>{data+=part;});
      response.on('end',()=>{
        if (response.statusCode===200 && JSON.parse(data).configured) resolve();
        else reject(Error('Invalid backend'));
      });
    });
    probe.on('error',reject);
  });
  const control = root + '/control.sock';
  fs.rmSync(control,{force:true});
  http.createServer(async (req,res) => {
    if (req.url === '/drain' && !maintenance) { maintenance = true; used = Date.now(); check(); }
    else if (req.url === '/resume') { maintenance = false; check(); }
    else if (req.url === '/restart') { restart = true; used = Date.now(); check(); }
    else if (!['/status','/drain'].includes(req.url)) return json(res,404,{});
    json(res,200,{...status(), safe:Boolean(safe()), id:config.id});
  }).listen(control);
  setInterval(() => tick().catch(()=>log('backend-unavailable')), 1000);
  if (apk) apk.monitor(status, () => network(true));
  else console.log('AI Code Chat', version, state(), site());
});
process.once('SIGTERM', async () => {
  maintenance = true;
  await Promise.all([shutdown(), apk?.tunnel('down')]);
  process.exit(0);
});
