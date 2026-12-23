// Also runs by itself on the old Termux installation. One authenticated
// loopback download, no shared storage, no shell or executable files imported.
import { createServer, get } from 'node:http';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile, appendFile } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

const proof = key => createHash('sha256').update(key).digest('hex');
const readJson = path => JSON.parse(readFileSync(path,'utf8'));
const mobile = 'https://ai-code-chat-android.tanawutmalirum29.workers.dev';
const allowed = name => ['config.json','credentials.json','tunnel.token'].includes(name) ||
  (name.startsWith('data/') && !name.includes('\\') && !name.includes('\0') &&
    name.split('/').every(n=>n && n!=='.' && n!=='..'));

async function* records(root, dir='') {
  for (const file of await readdir(join(root,dir),{withFileTypes:true})) {
    const path = dir ? dir+'/'+file.name : file.name;
    if (!dir && path!=='data' && !allowed(path)) continue;
    if (file.isDirectory() && (path==='data' || path.startsWith('data/'))) {
      yield* records(root,path);
    } else if (file.isFile() && allowed(path)) {
      yield JSON.stringify({path})+'\n';
      for await (const chunk of createReadStream(join(root,path))) yield chunk.toString('base64')+'\n';
    } else throw Error('Unsupported entry');
  }
}

export async function offer(root) {
  const config = readJson(join(root,'config.json'));
  if (!['local','named'].includes(config.tunnel) || config.tunnel==='named' && config.origin!==mobile)
    throw Error('รองรับโหมด local และโดเมนมือถือของเจ้าของเท่านั้น');
  const key = randomBytes(32);
  let used = false;
  const server = createServer(async(req,res)=>{
    if (used || req.method!=='GET' || req.url!=='/' || req.headers.authorization!==proof(key)) {
      res.writeHead(403).end();
      return;
    }
    used = true;
    server.close();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',key,iv);
    res.writeHead(200,{'content-type':'application/octet-stream','cache-control':'no-store',
      'x-iv':iv.toString('hex'),'trailer':'x-auth-tag','connection':'close'});
    try {
      await pipeline(records(root),cipher,res,{end:false});
      res.addTrailers({'x-auth-tag':cipher.getAuthTag().toString('hex')});
      res.end();
    } catch { res.destroy(); }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const timer = setTimeout(()=>server.close(),300000);
  server.on('close',()=>clearTimeout(timer));
  return {server,code:server.address().port+'.'+key.toString('base64url')};
}

export async function receive(root,code) {
  if (existsSync(root)) throw Error('Destination not empty');
  if (!/^\d{4,5}\.[\w-]{43}$/.test(code)) throw Error('Invalid code');
  const [port,password] = code.split('.');
  if (+port<1024 || +port>65535) throw Error('Invalid port');
  const key = Buffer.from(password,'base64url');
  const stage = root+'.incoming', file = root+'.transfer';
  await rm(stage,{recursive:true,force:true});
  await mkdir(join(stage,'data'),{recursive:true,mode:0o700});
  try {
    const request = get({host:'127.0.0.1',port,path:'/',headers:{authorization:proof(key)},
      signal:AbortSignal.timeout(300000)});
    const [res] = await once(request,'response');
    if (res.statusCode!==200) { res.destroy(); throw Error('Refused'); }
    const decipher = createDecipheriv('aes-256-gcm',key,Buffer.from(res.headers['x-iv'],'hex'));
    // Verify the entire stream in private scratch space before parsing paths.
    const out = createWriteStream(file,{mode:0o600});
    await pipeline(res,async function* (source) {
      for await (const data of source) yield decipher.update(data);
      decipher.setAuthTag(Buffer.from(res.trailers['x-auth-tag'],'hex'));
      yield decipher.final();
    },out);
    let target;
    for await (const line of createInterface({input:createReadStream(file)})) {
      if (line.startsWith('{')) {
        const {path} = JSON.parse(line);
        if (typeof path!=='string' || !allowed(path)) throw Error('Invalid path');
        target = join(stage,path);
        await mkdir(join(target,'..'),{recursive:true,mode:0o700});
        await writeFile(target,'',{flag:'wx',mode:0o600});
      } else await appendFile(target,Buffer.from(line,'base64'));
    }
    const config = readJson(join(stage,'config.json'));
    const credentials = readJson(join(stage,'credentials.json'));
    if (!credentials.ADMIN_PASSWORD || !credentials.DATA_KEY || !credentials.SESSION_SECRET ||
        !['local','named'].includes(config.tunnel) ||
        config.tunnel==='named' && (config.origin!==mobile || config.port!==28763 || !existsSync(join(stage,'tunnel.token'))))
      throw Error('Unsupported data');
    config.wifiOnly = false;
    config.mode = 'always';
    await writeFile(join(stage,'config.json'),JSON.stringify(config));
    await rename(stage,root);
  } finally {
    await rm(file,{force:true});
    await rm(stage,{recursive:true,force:true});
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const {code} = await offer(process.env.AICC_HOME || join(homedir(),'.aicc'));
  console.log('วางรหัสนี้ใน AI Code Chat Server ภายใน 5 นาที ห้ามส่งให้ผู้อื่น\n'+code);
}
