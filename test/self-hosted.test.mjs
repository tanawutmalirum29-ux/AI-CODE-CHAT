import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { createQueue } from '../self-hosted/jobs.mjs';
import { preferences } from '../self-hosted/config.mjs';
import { validateRelease } from '../self-hosted/release.mjs';
import { phoneOrigin } from '../cloudflare/phone-origin.mjs';

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(),'aicc-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
async function waitUntil(fn,timeout=15000) {
  const end = Date.now()+timeout;
  do {
    const value = await fn();
    if (value) return value;
    await sleep(80);
  } while (Date.now()<end);
  throw Error('Condition timed out');
}
const config = {mode:'smart',concurrency:2,idle:30,upload:0,download:0,wifiOnly:false,interval:5};
const envFor = t => ({SELF_HOSTED:'1', DATA_DIR:tmp(t),DATA_KEY:'test-only'});
const job = i => ({login:'shared',id:'job-id-'+i,chatId:'chat'+i,github:{repository:'owner/test',branch:'main'},
  provider:{model:'mock'},messages:[{role:'user',text:'private test instruction'}]});
const name = n => String(n).padStart(64,'0');
const start = (q,n=1) => q.command(name(n),{command:'start',input:job(n)});
const status = async (q,n=1) => q.command(name(n),{command:'status'}).json();
function services(model, publish = async()=>{}) {
  return {publish,prepare:async()=>({model,token:'fixture',overflow:()=>false,fetchImpl:async href=>{
    const path = new URL(href).pathname;
    if (path==='/repos/owner/test') return Response.json({default_branch:'main'});
    if (path.endsWith('/branches/main')) return Response.json({});
    return Response.json({sha:'a'.repeat(40), encoding:'base64',content:'eA=='});
  }})};
}
test('Node runs a large GitHub turn past the Worker budget and persists one result',async t=>{
  const env = envFor(t), q = createQueue(env);
  let calls=0, published=0;
  q.start(services(async()=>({
    text:'answer',toolCalls:++calls===1?Array.from({length:32},(_,i)=>({
      id:String(i),name:'github_read_file',input:{path:'file'+i,ref:'main'}
    })):[]
  }),async()=>{published++;}));
  q.configure({...config,online:true});
  assert.equal(start(q).status,200);
  assert.equal(start(q).status,200);
  assert.equal(q.command(name(1),{command:'start',input:{...job(1),chatId:'other'}}).status,409);
  await waitUntil(()=>published);
  const completed = await status(q);
  assert.equal(completed.status,'completed');
  assert.ok(completed.peak>24);
  assert.equal(calls,2);
  assert.equal(completed.tools,32);
  assert.equal((await q.command(name(1),{command:'tools'}).json()).items.length,4);
  const reboot = createQueue(env);
  reboot.start(services(()=>assert.fail('duplicate model')));
  reboot.configure({...config,online:true});
  assert.equal((await status(reboot)).id,job(1).id);
  assert.equal(reboot.status().queued,0);
  assert.equal(published,1);
  const dir=join(env.DATA_DIR,'jobs');
  for(const file of readdirSync(dir)) assert.equal(readFileSync(join(dir,file)).includes('private test instruction'),false);
  q.configure({...config,online:false}); reboot.configure({...config,online:false});
});
test('offline queue resumes after reboot and honors pause, cancel and low mode',async t=>{
  const env=envFor(t), first=createQueue(env);
  first.start(services(()=>assert.fail('offline')));
  first.configure({...config,online:false});
  for(const n of [1,2,3]) start(first,n);
  first.command(name(1),{command:'pause'});
  first.command(name(3),{command:'cancel'});
  const q=createQueue(env);
  let peak=0,calls=0,done=0;
  q.start(services(async()=>{
    peak=Math.max(peak,q.status().active); calls++;
    await sleep(100);
    return {text:'ok',toolCalls:[]};
  },async()=>{done++;}));
  assert.equal((await status(q)).status,'paused');
  q.command(name(1),{command:'resume'});
  q.configure({...config,mode:'low',online:true});
  await waitUntil(()=>done===3);
  q.configure({...config,online:false});
  assert.equal(peak,1); assert.equal(calls,2);
  assert.equal((await status(q,3)).status,'cancelled');
});
test('a crash after recording a provider intent never triggers a second dispatch',async t=>{
  const env=envFor(t), old=createQueue(env);
  let sent=0;
  old.start(services(()=>{sent++;return new Promise(()=>{});}));
  old.configure({...config,online:true});
  start(old);
  await waitUntil(()=>sent);
  const q=createQueue(env);
  q.start(services(()=>{sent++;}));
  q.configure({...config,online:true});
  await waitUntil(async()=>(await status(q)).code==='UNKNOWN_MODEL');
  q.configure({...config,online:false});
  assert.equal(sent,1);
});
test('edge forwards one request only to the configured HTTPS origin',async()=>{
  const req = new Request('https://web.example/api/agent-jobs/abc/status',{headers:{
    cookie:'sid=admin; cf_clearance=private',origin:'https://web.example','x-forwarded-for':'fake'
  }});
  let calls=0;
  const result=await phoneOrigin(req,'https://phone.example',async(url,opts)=>{
    calls++;
    assert.equal(url,'https://phone.example/api/agent-jobs/abc/status');
    assert.equal(opts.headers.get('cookie'),'sid=admin');
    assert.equal(opts.headers.get('origin'),'https://phone.example');
    assert.equal(opts.headers.get('x-forwarded-for'),null);
    return new Response('bad gateway',{status:502});
  });
  assert.equal(calls,1);assert.equal((await result.json()).offline,true);
  assert.equal((await phoneOrigin(req,'http://localhost:8080')).status,503);
  const cross=new Request(req,{headers:{origin:'https://evil.test'}});
  assert.equal((await phoneOrigin(cross,'https://phone.example')).status,403);
});
test('no moving branch, preview releases or arbitrary control arguments',()=>{
  const data={tag_name:'v1.63.0',target_commitish:'a'.repeat(40)};
  assert.equal(validateRelease(data).version,'1.63.0');
  for(const patch of [{target_commitish:'main'},{prerelease:true},{draft:true},{tag_name:'../bad'}])
    assert.throws(()=>validateRelease({...data,...patch}));
  assert.deepEqual(preferences({...config,cmd:'echo'}),config);
  for(const patch of [{concurrency:100},{interval:-1},{mode:'bogus'}]) assert.throws(()=>preferences({...config,...patch}));
  for(const file of ['service','manage','android/bootstrap']) execFileSync('bash',['-n','self-hosted/'+file+'.sh']);
});
test('gateway authorizes controls, respawns the backend, idles and buffers simultaneous wake requests',
  {timeout:80000,skip:process.platform==='win32'},async t=>{
    const root=mkdtempSync(join(tmpdir(),'aicc-')),env={...process.env,AICC_HOME:root,AICC_PORT:'0'};
    const password='test-password-long';
    for (let i=0;i<2;i++) execFileSync(process.execPath,['self-hosted/init.mjs','local'],{env,input:password+'\n'});
    assert.equal(statSync(root+'/credentials.json').mode & 0o077,0);
    const {port}=JSON.parse(readFileSync(root+'/config.json'));
    const base='http://127.0.0.1:'+port;
    const g=spawn(process.execPath,['self-hosted/gateway.mjs'],{env,stdio:['ignore','ignore','inherit']});
    t.after(async()=>{if(g.exitCode===null && !g.signalCode){g.kill();await once(g,'exit');} rmSync(root,{recursive:true,force:true});});
    const beginning=Date.now();
    const ping=()=>fetch(base+'/.well-known/aicc').then(r=>r.json()).catch(()=>({}));
    await waitUntil(async()=>(await ping()).status==='online');
    const boot=Date.now()-beginning;
    let cookie='';
    const post=(path,body={},origin=base)=>fetch(base+'/api/'+path,{method:'POST',
      headers:{cookie,origin,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await post('server/restart')).status,401);
    const login=await post('auth/admin/login',{password});
    cookie=login.headers.get('set-cookie').split(';')[0];
    assert.equal((await post('server/restart',{},'https://evil.test')).status,403);
    assert.equal((await post('server/shell')).status,409);
    assert.equal((await post('server/settings',config)).status,200);
    const stats=async()=> (await post('server/status')).json();
    const before=await stats();
    assert.ok(before.pid && before.rss);
    assert.ok(!JSON.stringify(before).includes(password));
    const crash=Date.now();
    process.kill(before.pid,'SIGKILL');
    await waitUntil(async()=>(await ping()).status==='recovering');
    await waitUntil(async()=>(await ping()).status==='online');
    const recovery=Date.now()-crash;
    assert.notEqual((await stats()).pid,before.pid);
    await waitUntil(async()=>(await ping()).status==='idle',42000);
    const wake=Date.now();
    const results=await Promise.all(Array.from({length:6},stats));
    assert.equal(new Set(results.map(s=>s.pid)).size,1);
    assert.ok(results[0].pid);
    const s=results[0];
    t.diagnostic(JSON.stringify({boot,recovery,wake:Date.now()-wake,idleGatewayRSS:s.gatewayRss,
      backendRSS:s.rss,upload:s.uploaded,download:s.downloaded,cpu:before.cpu+before.gatewayCpu}));
  });

test('release check works via the installed current symlink', {skip:process.platform==='win32'}, t=>{
  const root = tmp(t);
  symlinkSync(process.cwd(),join(root,'current'),'dir');
  const fixture = join(root,'mock.mjs');
  writeFileSync(fixture, "globalThis.fetch = async () => Response.json({tag_name:'v1.63.1',target_commitish:'b'.repeat(40)})");
  const output = execFileSync(process.execPath,['--import',fixture,join(root,'current/self-hosted/release.mjs')],{encoding:'utf8'});
  assert.equal(output.trim(),'1.63.1 '+'b'.repeat(40));
});

test('fixed Android address authenticates a new owner session and never forwards credentials to VPC', async()=>{
  const {default:edge}=await import('../cloudflare/android-edge.mjs');
  const {pairPhone,owner,mobile}=await import('../self-hosted/pair.mjs');
  const token='dummy-tunnel', sid=Buffer.from(JSON.stringify({i:Date.now()})).toString('base64url')+'.fixture';
  let logouts=0, phone=0;
  const env={TUNNEL_TOKEN:token,AUTH:{fetch:async(url,opts)=>{
    assert.equal(url,owner+'/api/me');
    assert.equal(opts.headers.cookie,'sid='+sid);
    return Response.json({loggedIn:true,role:'admin'});
  }},PHONE:{fetch:async(url,opts)=>{
    phone++;
    assert.equal(url,mobile.replace('https:','http:')+'/api/me');
    assert.equal(opts.headers.get('x-aicc-vpc').length,64);
    assert.ok(!JSON.stringify([...opts.headers]).includes(token));
    return Response.json({ok:true});
  }}};
  const client=async(url,opts)=>{
    assert.equal(opts.redirect,'error');
    if(url===owner+'/api/auth/admin/login')return Response.json({ok:true},{headers:{'set-cookie':'sid='+sid+'; HttpOnly'}});
    if(url===owner+'/api/auth/logout'){logouts++;return Response.json({ok:true});}
    assert.equal(url,mobile+'/.well-known/aicc-pair');
    return edge.fetch(new Request(url,opts),env);
  };
  assert.deepEqual(await pairPhone('fixture',client),{token,port:28763});
  assert.equal(logouts,1);
  env.AUTH.fetch=async()=>Response.json({loggedIn:false});
  await assert.rejects(pairPhone('fixture',client));
  assert.equal(logouts,2);
  assert.equal(phone,0);
  const response=await edge.fetch(new Request(mobile+'/api/me'),env);
  assert.equal(response.status,200);
  assert.equal(phone,1);
});
