// Private stdio channel between the foreground service and the gateway. No
// Android control API on TCP and no credentials in arguments or diagnostics.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { root, initialize, read, write } from './config.mjs';
import { mobile, pairPhone } from './pair.mjs';

const send = data => process.stdout.write('AICC ' + JSON.stringify(data) + '\n');

export async function provision(command, pair = pairPhone) {
  const {action} = command;
  if (action === 'transfer') {
    const {receive} = await import('./transfer.mjs');
    await receive(root,command.password);
    return;
  }
  if (!['start','local','pair'].includes(action)) throw Error('Invalid mode');
  const pairing = action === 'pair' ? await pair(command.password) : null;
  const fresh = !existsSync(root + '/config.json');
  const config = await initialize(randomBytes(18).toString('base64url'), 'local');
  if (fresh) config.mode = 'always';
  if (action === 'pair') {
    const {port,token} = pairing;
    if (!/^[\w.+/=-]{32,4096}$/.test(token) || typeof token !== 'string' || port !== 28763)
      throw Error('Unexpected pairing');
    write('tunnel.token',token);
    Object.assign(config, {port,tunnel:'named',origin:mobile});
  } else if (action === 'local') {
    Object.assign(config, {tunnel:'local',origin:''});
  }
  if (config.tunnel !== 'local' && !(config.tunnel === 'named' && config.origin === mobile))
    throw Error('Unsupported tunnel');
  write('config.json', JSON.stringify(config));
  if (action === 'local') rmSync(root + '/tunnel.token',{force:true});
}

export async function androidHost() {
  const input = createInterface({input:process.stdin});
  input.on('close', () => process.kill(process.pid,'SIGTERM'));
  let wifi = false, connector, changed;
  let command;
  try {
    command = JSON.parse((await once(input,'line'))[0]);
    wifi = command.wifi === true;
    input.on('line', line => {
      if (line === 'wifi' || line === 'mobile') {
        wifi = line === 'wifi';
        changed?.();
      }
    });
    if (command.action === 'transfer') send({progress:'transfer'});
    await provision(command);
  } catch {
    send({error:command?.action === 'pair' ? 'pair' : command?.action === 'transfer' ? 'transfer' : 'config'});
    process.exit(2);
  }
  command = null;
  const config = JSON.parse(read('config.json'));
  async function tunnel(action) {
    if (action !== 'up' && connector) {
      const previous = connector;
      const done = once(previous,'exit');
      previous.kill();
      const timer = setTimeout(()=>previous.kill('SIGKILL'), 2500);
      await done.finally(()=>clearTimeout(timer));
    }
    if (action === 'down' || connector) return;
    const child = connector = spawn(process.env.AICC_CONNECTOR, [
      'tunnel','--no-autoupdate','--metrics','127.0.0.1:'+config.metrics,
      '--protocol','http2','run','--token-file',root+'/tunnel.token'
    ], {stdio:'ignore'});
    const reset = () => { if (connector === child) connector = null; };
    child.once('exit',reset);
    child.once('error',reset);
    await once(child,'spawn');
  }
  return {
    wifi:()=>wifi, tunnel,
    monitor(status, refresh) {
      changed = refresh;
      const beat = () => {
        const s = status();
        send({status:s.status, url:s.url, tunnel:s.tunnel, version:s.version,
          cpu:Math.round((s.cpu||0)+s.gatewayCpu), rss:(s.rss||0)+s.gatewayRss,
          queued:s.queued||0, active:s.active||0, uptime:Math.floor(s.gatewayUptime)});
      };
      beat();
      setInterval(beat,5000);
    }
  };
}
