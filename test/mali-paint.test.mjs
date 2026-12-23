import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import express from 'express';
import {registerMaliPaint} from '../mali-paint.mjs';
import {pairRunPod} from '../runpod-pair.mjs';
import {isDuoProvider,modelLabel} from '../public/share-profiles.mjs';

test('paired Mali and Phukan use one owner-scoped Pod and only the typed text',async t=>{
  const pod='duotest123', port=8001, job=randomUUID(), key=randomBytes(36).toString('base64url');
  const token=randomBytes(32).toString('base64url');
  const pair={pod,port,key,role:'combo'};
  let state={};
  const data=[{id:'qwen4-prompt',type:'chat',vision:true},{id:'qwen-rapid-aio-nsfw-v23',kind:'image'}];
  const result=await pairRunPod(['AICC1',pod,port,token].join(':'),{
    load:async()=>state,save:async saved=>{state=saved;},
    fetchPod:async url=>Response.json(url.endsWith('/models')?{data}:pair)
  });
  const saved=state.providers[0];
  assert.equal(saved.name,'มะลิ + พู่กัน · 8001');
  assert.equal(modelLabel(result.image),'พู่กัน');
  assert.ok(isDuoProvider(saved));
  assert.ok(!isDuoProvider({...saved,models:[result.image]}));
  assert.ok(!isDuoProvider({...saved,baseUrl:'https://example.com/v1'}));
  const app=express(),calls=[];
  app.use(express.json(),(req,res,next)=>{req.login='admin';req.admin=req.get('x-user')==='admin';next();});
  const image=Buffer.from('89504e470d0a1a0a','hex');
  registerMaliPaint(app,{
    secret:'local-secret',loadSettings:async()=>state,
    resolveProvider:p=>({key:p.apiKey,base:p.baseUrl}),assertPublic:async u=>assert.equal(u,saved.baseUrl),
    fetchPod:async (url,opts)=>{
      calls.push({url,...opts});
      if(url.endsWith('/content/0')) return new Response(image);
      return Response.json({id:job,status:opts.method==='POST'?'queued':'completed',expanded:'a tree',report:'ต้นไม้',key});
    }
  });
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const path='http://127.0.0.1:'+server.address().port+'/api/studio/duo/'+result.id;
  const headers={'content-type':'application/json','x-user':'admin'};
  const prompt='ต้นไม้',requestId=randomUUID();
  const body=JSON.stringify({key:requestId,prompt,provider:{baseUrl:'https://other.invalid'},tools:['edit'],messages:['secret']});
  assert.equal((await fetch(path,{method:'POST',body})).status,403);
  assert.equal((await fetch(path+'/bad-id',{headers})).status,400);
  assert.equal((await fetch(path+'other',{headers,body,method:'POST'})).status,404);
  assert.equal(calls.length,0);
  const response=await fetch(path,{headers,body,method:'POST'});
  assert.equal(response.status,202);
  assert.deepEqual(await response.json(),{id:job,status:'running'});
  const info=await (await fetch(path+'/'+job+'?info=1',{headers})).json();
  assert.deepEqual(info,{id:job,status:'done',expanded:'a tree',report:'ต้นไม้'});
  assert.deepEqual(Buffer.from(await (await fetch(path+'/'+job+'/content',{headers})).arrayBuffer()),image);
  assert.deepEqual(calls.map(c=>c.url),['mali',job,job+'/content/0'].map(v=>saved.baseUrl+'/images/jobs/'+v));
  assert.equal(calls[0].headers['Idempotency-Key'],requestId);
  assert.deepEqual(JSON.parse(calls[0].body),{prompt,model:result.image,size:'1024x1024'});
  for(const request of calls){
    assert.equal(request.redirect,'error');
    assert.equal(request.headers.Authorization,'Bearer '+key);
    assert.match(request.headers['X-Bridge-Owner'],/^[0-9a-f]{64}$/);
    assert.equal(request.headers['X-Bridge-Owner'],calls[0].headers['X-Bridge-Owner']);
  }
});
