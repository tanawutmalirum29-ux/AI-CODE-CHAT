import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { podUrl } from '../hyperswap.mjs';

const pod = 'https://integration-test-8001.proxy.runpod.net/v1';
test('HyperSwap accepts only HTTPS RunPod port 8001, without query or embedded credentials', () => {
  assert.equal(podUrl(pod+'/'),pod);
  assert.equal(podUrl(pod.slice(0,-3)),pod);
  for(const url of ['http://localhost:8001',pod+'/x',pod+'?body=1',pod.replace('8001','8000'),
    pod.replace('https://','https://key@'),pod.replace('.net','.net.example.org')]) assert.equal(podUrl(url),'');
});

test('the real Express gateway authenticates each request, binds jobs to a session and streams byte ranges', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'swap-http-'));
  const password=randomUUID(), key='sk-'+randomUUID();
  Object.assign(process.env,{ADMIN_PASSWORD:password,ADMIN_TOTP_SECRET:'',DATA_DIR:dir,
    SESSION_SECRET:randomUUID(),STORAGE_DRIVER:'file',NODE_ENV:'test'});
  const original=globalThis.fetch, calls=[];
  // Only the Pod transport is a fixture. This test must never call an external service.
  globalThis.fetch=async (url,options)=>{
    assert.ok(url.startsWith(pod+'/'));
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.authorization,'Bearer '+key);
    calls.push({url,options});
    if (url.endsWith('/capabilities')) return Response.json({
      protocol:'hyperswap.v1',model:'hyperswap_1a_256',features:['image','video','reference','detect']
    });
    if (url.endsWith('/result')) return new Response(new Uint8Array([1,2,3]),{
      status:206,headers:{'content-type':'video/mp4','content-range':'bytes 0-2/10','accept-ranges':'bytes'}
    });
    return Response.json({jobs:[]});
  };
  const {app}=await import('../server.js');
  globalThis.fetch=original;
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{server.closeAllConnections();server.close();await rm(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  async function login(){
    const response=await original(base+'/api/auth/admin/login',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({password})});
    assert.equal(response.status,200);
    return response.headers.getSetCookie().map(row=>row.split(';')[0]).join('; ');
  }
  const api=base+'/api/face-swap';
  assert.equal((await original(api+'/config')).status,401);
  const cookie=await login(), headers={cookie,'content-type':'application/json'};
  const config={method:'PUT',headers,body:JSON.stringify({url:pod,key})};
  assert.equal((await original(api+'/config',{...config,headers:{...headers,origin:'https://example.invalid'}})).status,403);
  assert.equal(calls.length,0);
  const reply=await original(api+'/config',config);
  assert.equal(reply.status,200);
  const saved=await reply.json();
  assert.equal(saved.url,pod);
  assert.ok(saved.connection);
  for (const url of [api+'/config',base+'/api/settings',base+'/api/admin/public-config']) {
    const body=await (await original(url,{headers})).text();
    assert.ok(!body.includes(key));
  }
  const uploadPath=api+'/uploads/'+'b'.repeat(32)+'?offset=0';
  const chunk={method:'PUT',headers:{cookie,'content-type':'application/octet-stream','x-bridge-owner':'attacker'},
    body:new Uint8Array([0,255,1,2])};
  assert.equal((await original(uploadPath,chunk)).status,409);
  chunk.headers['x-swap-connection']=saved.connection;
  assert.equal((await original(uploadPath,chunk)).status,200);
  assert.deepEqual([...calls.at(-1).options.body],[0,255,1,2]);
  const owner=calls.at(-1).options.headers['x-bridge-owner'];
  assert.notEqual(owner,'attacker');
  assert.equal(owner,calls[0].options.headers['x-bridge-owner']);
  const result=await original(api+'/jobs/'+'c'.repeat(32)+'/result',{headers:{cookie,range:'bytes=0-2'}});
  assert.equal(result.status,206);
  assert.equal(calls.at(-1).options.headers.range,'bytes=0-2');
  assert.equal(result.headers.get('content-range'),'bytes 0-2/10');
  assert.deepEqual([...new Uint8Array(await result.arrayBuffer())],[1,2,3]);
  await original(api+'/jobs',{headers:{cookie:await login()}});
  assert.notEqual(calls.at(-1).options.headers['x-bridge-owner'],owner);
  assert.equal((await original(api+'/config',{method:'DELETE',headers:{cookie,'x-swap-connection':saved.connection}})).status,200);
  assert.deepEqual(await (await original(api+'/config',{headers})).json(),{});
});

test('QR for HyperSwap stores only a verified private connection, never a general provider',async()=>{
  const {pairRunPod}=await import('../runpod-pair.mjs');
  const key='sk-'+randomUUID(),code='AICC1:integration-test:8001:'+'a'.repeat(43);
  const creds={role:'hyperswap',pod:'integration-test',port:8001,key};
  const fetchPod=async path=>Response.json(path.endsWith('/pair')?creds:{data:[{id:'hyperswap_1a_256',type:'face_swap'}]});
  const result=await pairRunPod(code,{fetchPod,saveSwap:async (url,secret)=>{
    assert.equal(url,pod);
    assert.equal(secret,key);
    return {connection:randomUUID()};
  }});
  assert.equal(result.role,'hyperswap');
  assert(!JSON.stringify(result).includes(key));
  await assert.rejects(pairRunPod(code,{fetchPod, saveSwap:async()=>({error:'wrong_model'})}),{pairStatus:422});
});

test('private Sites keys are scoped to one approved origin and neither credential can be reflected', async t=>{
  const {default:express}=await import('express');
  const {registerHyperSwap}=await import('../hyperswap.mjs');
  const pin='https://user-swap.workspace-123.chatgpt.site';
  const oldPin=process.env.HYPERSWAP_SITES_ORIGIN;
  process.env.HYPERSWAP_SITES_ORIGIN=pin;
  t.after(()=>{if(oldPin===undefined)delete process.env.HYPERSWAP_SITES_ORIGIN;else process.env.HYPERSWAP_SITES_ORIGIN=oldPin;});
  const gate=randomUUID(), client='sk-'+randomUUID(), key='hs1.'+gate+'.'+client;
  let saved, calls=0, result={jobs:[]};
  const web=express();
  web.use(express.json());
  web.use((req,res,next)=>{Object.assign(req,{admin:true,login:'test',swapOwner:'only-this-session'});next();});
  const configure=registerHyperSwap(web,{
    store:{getSettings:async()=>saved,putSettings:async(_,v)=>{saved=v;}},
    seal:v=>v,unseal:v=>v,
    fetchPod:async(url,options)=>{
      calls++;
      assert.ok(url.startsWith(pin+'/v1/'));
      assert.equal(options.redirect,'error');
      assert.equal(options.headers.authorization,'Bearer '+client);
      assert.equal(options.headers['oai-sites-authorization'],'Bearer '+gate);
      assert.equal(options.headers['x-bridge-owner'],'only-this-session');
      return Response.json(url.endsWith('/capabilities')?
        {protocol:'hyperswap.v1',model:'hyperswap_1a_256',features:['image','video','detect','reference']}:result);
    }
  });
  const req={login:'test',swapOwner:'only-this-session'};
  for (const url of [pod,pin+'.attacker.com',pin.replace('123','456'),pin+'/v1?foo',pin+':443',pin.replace('https','http'),
    pin.replace('https://','https://user@'),pin+'/v1/../v1',pin+'/v1#access']) {
    assert.equal((await configure(req,url,key)).error,'invalid_connection');
  }
  assert.equal((await configure(req,pin,client)).error,'invalid_connection');
  assert.equal(calls,0);
  assert.equal((await configure(req,pin+'/v1/',key)).url,pin+'/v1');
  const server=web.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const api='http://127.0.0.1:'+server.address().port+'/api/face-swap';
  const config=await (await fetch(api+'/config')).text();
  assert.ok(!config.includes(gate)&&!config.includes(client));
  assert.equal((await fetch(api+'/jobs')).status,200);
  for (const secret of [client,gate]){
    result={jobs:[{leak:secret}]};
    const response=await fetch(api+'/jobs');
    assert.equal(response.status,502);
    assert.ok(!(await response.text()).includes(secret));
  }
  process.env.HYPERSWAP_SITES_ORIGIN=pin.replace('123','456');
  assert.equal((await fetch(api+'/jobs')).status,502);
  assert.equal(calls,4);
});
