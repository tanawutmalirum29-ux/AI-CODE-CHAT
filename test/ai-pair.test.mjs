import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { pairAI, resolveAI, revokeAI } from '../src/providers/ai-pair.mjs';
import { createAIQueue, digest } from '../src/providers/ai-queue.mjs';

const random = () => randomBytes(32).toString('base64url');
const origin = 'https://chat.example';
const offer = (seconds=600) => 'AICC2:'+(Math.floor(Date.now()/1000)+seconds)+':'+random();

test('invalid, expired and URL codes never create an outbound job', async()=>{
  for (const code of ['https://example.com/', 'AICC2:127.0.0.1:'+random(),offer(-1),offer(1200),offer()+'\n']) {
    await assert.rejects(pairAI(code,{origin,dispatch:()=>assert.fail()}),e=>[400,410].includes(e.pairStatus));
  }
});

test('admin exchange is site-bound, one use, models checked, multiple devices, re-pair rotates the key in place',async()=>{
  const dispatch = createAIQueue();
  let state = {sys:'keep',providers:[]};
  const options = {dispatch,origin,load:()=>state,save:value=>{state=value;}};
  const pair = async device => {
    const code = offer(), key = random(), proof = 'Pair '+digest(origin+'\n'+code);
    const result = pairAI(code,options);
    assert.equal((await dispatch('poll','Pair '+digest('https://other.example\n'+code),{})).status,204);
    const request = await (await dispatch('poll',proof,{})).json();
    assert.equal(request.payload.code,code);
    const answer = (auth,id,data) => dispatch('reply',auth,{id,seq:0,done:true,chunk:JSON.stringify(data)});
    assert.equal((await answer(proof,request.id,{device,key,name:'มะลิ'})).status,204);
    await new Promise(done=>setImmediate(done));
    const auth = 'Bearer '+key;
    const catalog = await (await dispatch('poll',auth,{})).json();
    assert.equal(catalog.kind,'models');
    await answer(auth,catalog.id,{data:[{id:'qwen'},{id:key},{id:'image',kind:'image'},{id:'example:2'}]});
    const paired = await result;
    assert(!JSON.stringify(paired).includes(key));
    await assert.rejects(pairAI(code,options),{pairStatus:410});
    return paired;
  };
  const device=random(), a=await pair(device);
  const original=state.providers[0];
  await pair(random());
  assert.equal((await pair(device)).id,a.id);
  assert.equal(state.providers.length,2);
  assert.equal(state.cur,0);
  assert.equal(state.sys,'keep');
  const saved=state.providers[0];
  assert.notEqual(saved.apiKey,original.apiKey);
  assert.deepEqual(saved.models,['qwen','example:2']);
  assert.equal(resolveAI({...saved,model:'example:2'},saved).model,'example:2');
  assert.throws(()=>resolveAI({...saved,baseUrl:'https://example.com/v1'},saved));
  assert.throws(()=>resolveAI(saved,{...saved,apiKey:''}));
  assert.equal((await dispatch('submit','Bearer '+original.apiKey,{kind:'models',payload:{}})).status,410);
});

test('only a matching agent can take jobs, stream sequential chunks and observe revocation',async()=>{
  const dispatch = createAIQueue(), apiKey=random(), auth='Bearer '+apiKey, bad='Bearer '+random();
  const stream=dispatch('submit',auth,{kind:'chat',payload:{model:'qwen'}});
  assert.equal((await dispatch('poll',bad,{})).status,204);
  const {id}=await (await dispatch('poll',auth,{})).json();
  const chunk = {id,seq:0,chunk:'data: สวัสดี\n\n'};
  assert.equal((await dispatch('reply',bad,chunk)).status,410);
  assert.equal((await dispatch('reply',auth,chunk)).status,204);
  const reader=(await stream).body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value),chunk.chunk);
  assert.equal((await dispatch('reply',auth,chunk)).status,409);
  await dispatch('reply',auth,{id,seq:1,chunk:'data: [DONE]\n\n',done:true});
  assert.equal(new TextDecoder().decode((await reader.read()).value),'data: [DONE]\n\n');
  assert((await reader.read()).done);
  const waiting = dispatch('poll',auth,{});
  await revokeAI(dispatch,{pairedAI:true,apiKey});
  assert.deepEqual(await (await waiting).json(),{kind:'revoke'});
});

test('opt-in Cloudflare phone proxy preserves only scoped worker credentials and the actual site',async()=>{
  const {phoneOrigin}=await import('../cloudflare/phone-origin.mjs');
  const auth='Pair '+random();
  for (const path of ['worker','pair']) {
    const url=origin+'/api/ai/'+path;
    const req=new Request(url,{method:'POST',headers:{authorization:auth,'x-aicc-pair-origin':'https://untrusted.example'}});
    const r=await phoneOrigin(req,'https://mobile.example',async (dest,opts)=>{
      assert.equal(dest,'https://mobile.example/api/ai/'+path);
      assert.equal(opts.headers.get('authorization'),path==='worker'?auth:null);
      assert.equal(opts.headers.get('x-aicc-pair-origin'),path==='pair'?origin:null);
      assert.equal(opts.redirect,'manual');
      return new Response(null,{status:204});
    });
    assert.equal(r.status,204);
  }
});
