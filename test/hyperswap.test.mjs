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
