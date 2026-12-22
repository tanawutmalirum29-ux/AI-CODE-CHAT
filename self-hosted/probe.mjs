import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { root } from './config.mjs';

const command = process.argv[2] || 'status';
const until = Date.now() + Number(process.argv[3] || 1)*1000;
function local() {
  return new Promise((resolve,reject) => {
    const path = ['/drain','/resume','/restart'].includes('/'+command) ? '/'+command : '/status';
    const req = request({socketPath:root+'/control.sock',path,signal:AbortSignal.timeout(3000)},res=>{
      let text = '';
      res.on('data',chunk=>{text+=chunk;});
      res.on('end',()=>{ try { resolve(JSON.parse(text)); } catch(e) { reject(e); } });
    });
    req.on('error',reject);
    req.end();
  });
}
async function verify(s) {
  if (!s.url || !['online','idle'].includes(s.status)) return false;
  const opts = {redirect:'error',signal:AbortSignal.timeout(8000),cache:'no-store'};
  const response = await fetch(s.url+'/.well-known/aicc?at='+Date.now(),opts);
  if (!response.ok || (await response.json()).id !== s.id) return false;
  const page = await fetch(s.url+'/admin/coding',opts);
  return page.ok && (await page.text()).includes('name="app-version" content="'+s.version+'"');
}
let last, ok = false;
do {
  try {
    last = await local();
    ok = command === 'drain' ? last.safe : command === 'verify' ? await verify(last) :
      command === 'validate' ? last.checked && last.status === 'maintenance' : true;
    if (ok) break;
  } catch {}
  await sleep(1000);
} while (Date.now()<until);
console.log('AI Code Chat',last?.version || '',last?.status || 'offline','· Tunnel',last?.tunnel || '—');
if (last?.url) console.log(last.url + '/admin');
if (!ok) {
  console.error('ยังไม่พร้อม ตรวจ Termux, Wi-Fi, Tunnel และปลายทาง Gateway แล้วลอง aicc repair');
  process.exitCode = 1;
}
