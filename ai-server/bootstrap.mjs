import { availableParallelism, cpus, freemem, homedir, totalmem } from 'node:os';
import { createReadStream, statfsSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { open } from 'node:fs/promises';
import { standardId, uncensored, cpuContext } from './mali.mjs';

process.umask(0o077);
const root = resolve(process.env.AICC_AI_HOME || homedir()+'/.aicc-ai');
mkdirSync(root,{recursive:true,mode:0o700});
const pod = Boolean(process.env.RUNPOD_POD_ID);
const share = process.argv.includes('--share');
if (share && (!pod || process.env.AICC_UPSTREAM || process.argv.includes('--renew')))
  throw Error('ใช้ --share กับมะลิที่ติดตั้งใน Runpod เท่านั้น');
let installedProfile;
const modelDir = pod ? resolve(process.env.AICC_LOCAL_ROOT || '/opt/aicc', 'mali/models') : root;
const GiB = 1024**3;
const disk = () => { const {bavail,bsize} = statfsSync(root); return bavail*bsize; };
const memory = Math.min(freemem(),process.availableMemory?.() || Infinity);
const threads = Math.min(12,availableParallelism());
function probe(program,args) {
  try { return execFileSync(program,args,{encoding:'utf8',timeout:6000,stdio:['ignore','pipe','ignore']}).trim(); }
  catch { return ''; }
}
const gpu = probe('nvidia-smi',['--query-gpu=name,memory.free','--format=csv,noheader,nounits']).split('\n')[0];
const vram = Number(gpu.split(',').pop()) || 0;
const apple = process.platform === 'darwin' && process.arch === 'arm64';
const format = n => (n/GiB).toFixed(1)+' GiB';
console.log('CPU',cpus()[0]?.model || process.arch,threads,'threads · GPU',gpu || (apple ? 'Metal' : 'CPU mode'));
console.log('RAM ว่าง',format(memory),'จาก',format(totalmem()),'· พื้นที่ว่าง',format(disk()));

const models = [
  [standardId,2497281120,5, 'a06e946bb6b655725eafa393f4a9745d460374c9','3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597'],
  ['Qwen3-1.7B',1107409472,2.5,'d7f544eead698dbd1f15126ef60b45a1e1933222','b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897'],
  ['Qwen3-0.6B',396705472,1.2,'50968a4468ef4233ed78cd7c3de230dd1d61a56b','ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a']
];
async function matches(path,hash) {
  if (!existsSync(path)) return false;
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(path)) sum.update(chunk);
  return sum.digest('hex') === hash;
}
async function download(url,path,hash) {
  if (await matches(path,hash)) return;
  console.log('กำลังดาวน์โหลด',path);
  execFileSync('curl',['-fL','--proto','=https','--proto-redir','=https','--retry','3','-o',path+'.part',url],{stdio:'inherit'});
  if (!await matches(path+'.part',hash)) throw Error('SHA-256 ไม่ตรงกับรุ่นที่กำหนด');
  renameSync(path+'.part',path);
}
const release = 'b13604';
const variants = {
  'ubuntu-x64':'67a0d80fd05b0deaaf26825eeae23508dc96aef8083047dd6e8029b0a859fd49',
  'ubuntu-arm64':'caa9179d780f9f4fd2929691932b6db68e987056422945ebb2b7d4d2bf343b5a',
  'macos-arm64':'6f1b5a131eb41899f116b56f26fb7d41853b9eafc8d960d6f9e5231b8c109b9a',
  'ubuntu-cuda-12.8-x64':'b77186bc392700b68f9311bb98b4b8ae6fdd4d204137d0604b86e8c51fd3b33f'
};
async function binary() {
  if (process.env.AICC_LLAMA_SERVER) return process.env.AICC_LLAMA_SERVER;
  if (process.platform === 'android' || existsSync('/system/bin/getprop')) return 'llama-server';
  const cuda = process.arch === 'x64' && vram > 4600 && /libcudart\.so\.12/.test(probe('ldconfig',['-p']));
  const variant = apple ? 'macos-arm64' : cuda ? 'ubuntu-cuda-12.8-x64' : 'ubuntu-'+process.arch;
  if (!variants[variant] || !apple && process.platform !== 'linux') throw Error('ตั้งค่า AICC_LLAMA_SERVER หรือใช้ Linux / WSL2');
  const dir = root+'/'+variant;
  const path = dir+'/llama-'+release+'/llama-server';
  if (!existsSync(path)) {
    mkdirSync(dir,{recursive:true});
    const file = 'llama-'+release+'-bin-'+variant+'.tar.gz';
    await download('https://github.com/ggml-org/llama.cpp/releases/download/'+release+'/'+file,dir+'/'+file,variants[variant]);
    execFileSync('tar',['xzf',dir+'/'+file,'-C',dir]);
  }
  return path;
}
async function launch() {
  const profile = root+'/mali-variant';
  const selected = share && process.env.AICC_MALI_PROFILE;
  const variant = selected ? (selected === 'mali4u' ? 'uncensored' : 'standard') : process.env.AICC_MALI_VARIANT || (existsSync(profile) ? readFileSync(profile,'utf8').trim() : 'standard');
  if (!['uncensored','standard'].includes(variant)) throw Error('AICC_MALI_VARIANT ต้องเป็น standard หรือ uncensored');
  const candidates = variant === 'uncensored'
    ? [[uncensored.id,uncensored.bytes,5,uncensored.revision,uncensored.hash,uncensored.repo]] : models;
  const profiles = new Map([[standardId,'mali4'],[uncensored.id,'mali4u'],['Qwen3-1.7B','mali17'],['Qwen3-0.6B','mali06']]);
  const bin = await binary();
  const model = candidates.find(([id,size,min])=>{
    if (selected && profiles.get(id) !== selected) return false;
    const path = modelDir+'/'+id+'-Q4_K_M.gguf';
    return memory >= min*GiB && disk() > 350*1024**2+(existsSync(path) && statSync(path).size===size ? 0 : size);
  });
  if (!model) throw Error('RAM หรือพื้นที่ว่างไม่พอสำหรับ Qwen3');
  const [id,,,revision,hash,repo='unsloth/'+id+'-GGUF'] = model, file=id+'-Q4_K_M.gguf';
  if (pod) {
    const profile = profiles.get(id);
    installedProfile = profile;
    if (!profile) throw Error('เพิ่มโมเดลใน Runpod catalog ก่อน');
    const installer = execFileSync('curl',['-fsSL','--retry','3','https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh']);
    execFileSync('bash',[],{input:installer,stdio:['pipe','inherit','inherit'],
      env:{...process.env,AICC_MODEL:profile,AICC_PLAN:'0',AICC_REMOVE:'',AICC_REF:'main'}});
    if (!await matches(modelDir+'/'+file,hash)) throw Error('Runpod model verification failed');
    if (share && process.env.AICC_BACKUP === '1') {
      const script = resolve(process.env.AICC_LOCAL_ROOT || '/opt/aicc', 'runpod/source/runpod/pod_ports.py');
      try {
        process.env.AICC_BACKUP_PORTS = execFileSync('python3',[script,'--backup-ports'],
          {encoding:'utf8',env:{...process.env,AICC_PROFILE:profile},stdio:['ignore','pipe','inherit']}).trim();
      } catch { process.env.AICC_BACKUP_PORTS = ''; }
    }
    for (const name of ['RUNPOD_API_KEY','AICC_RUNPOD_READ_KEY','HF_TOKEN','HUGGING_FACE_HUB_TOKEN']) delete process.env[name];
  } else {
    await download('https://huggingface.co/'+repo+'/resolve/'+revision+'/'+file,root+'/'+file,hash);
  }
  const key = root+'/llama.key';
  if (!existsSync(key)) writeFileSync(key,randomBytes(32).toString('hex')+'\n',{mode:0o600,flag:'wx'});
  const args=['--host','127.0.0.1','--port','19190','--no-webui','--api-key-file',key,
    '--alias',id,'-m',modelDir+'/'+file,'-t',String(threads),'-np','1','--jinja'];
  if ((apple || vram) && probe(bin,['--help']).includes('--fit-target')) {
    args.push('--fit','on','--fit-target','1024');
  } else {
    const handle=await open(modelDir+'/'+file,'r');
    try {
      const {buffer,bytesRead}=await handle.read(Buffer.alloc(1024*1024),0,1024*1024,0);
      const context=cpuContext(buffer.subarray(0,bytesRead),model[1],Math.min(freemem(),process.availableMemory?.() || Infinity));
      if (context) args.push('-c',String(context));
    } finally { await handle.close(); }
  }
  if (!id.includes('Instruct')) args.push('--reasoning','off');
  console.log('กำลังเปิด',id);
  const child = spawn(bin,args,{stdio:'inherit'});
  const stop = () => child.kill('SIGTERM');
  process.once('exit',stop);
  process.once('SIGINT',()=>process.exit(130));
  process.once('SIGTERM',()=>process.exit(143));
  child.once('exit',code=>{console.error('llama-server หยุดแล้ว');process.exit(code || 1);});
  for (let i=0;i<180;i++) {
    await sleep(1000);
    const ok = await fetch('http://127.0.0.1:19190/health',{redirect:'error',signal:AbortSignal.timeout(1500)})
      .then(r=>r.ok).catch(()=>false);
    if (ok) {
      if (process.env.AICC_MALI_VARIANT) {
        writeFileSync(profile+'.tmp',variant+'\n',{mode:0o600,flush:true});
        renameSync(profile+'.tmp',profile);
      }
      return;
    }
  }
  throw Error('หมดเวลารอ llama-server');
}
if (!process.argv.includes('--renew') && !process.env.AICC_UPSTREAM) await launch();
if (share) {
  const local = resolve(process.env.AICC_LOCAL_ROOT || '/opt/aicc');
  const worker = spawn('bash',[local+'/runpod/source/runpod/start-share.sh',installedProfile,'19190'],
    {stdio:'inherit',env:{...process.env,AICC_SHARE:'1',AICC_LOCAL_ROOT:local,AICC_AI_HOME:root}});
  const stop = () => worker.kill('SIGTERM');
  process.once('exit',stop);
  process.once('SIGHUP',()=>process.exit(129));
  worker.once('exit',code=>process.exit(code ?? 1));
} else await import('./server.mjs');
