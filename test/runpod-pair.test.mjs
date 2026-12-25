import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { pairRunPod } from '../src/providers/runpod-pair.mjs';

const pod='testpod42', key=randomBytes(36).toString('base64url'), token=randomBytes(32).toString('base64url');
for (const [role,port] of [['studio',8001],['combo',8001],['chat',8000],['chat',9008],['chat',8001],['studio',80],['combo',8000],['combo',8188],['studio',65535]]) {
  test('pair '+role+' on port '+port+' without exposing credentials',async()=>{
    const url='https://'+pod+'-'+port+'.proxy.runpod.net/v1';
    const code=['AICC1',pod,port,token].join(':');
    let state={providers:[{id:'existing',baseUrl:'https://example.org',apiKey:'existing-key'}],sys:'keep',cur:0};
    const deps={load:async()=>state,save:async s=>{state=s;},fetchPod:async(path,opts)=>{
      assert.equal(opts.redirect,'error');
      if (path===url+'/pair') {
        assert.equal(opts.method,'POST');
        assert.equal(opts.headers.authorization,'Pair '+token);
        return Response.json({key,pod,port,role});
      }
      assert.equal(path,url+'/models');
      assert.equal(opts.headers.authorization,'Bearer '+key);
      return Response.json({data:[{id:'qwen4-prompt',type:'chat'},{id:'picture',kind:'image'},{id:'film',kind:'video'}]});
    }};
    const data=await pairRunPod(code,deps);
    assert.equal(data.port,port);
    assert.equal(data.role,role);
    assert.equal(data.model,role==='studio'?'picture':'qwen4-prompt');
    assert.equal(JSON.stringify(data).includes(key),false);
    assert.equal(JSON.stringify(data).includes(token),false);
    await pairRunPod(code,deps);
    assert.equal(state.providers.length,2);
    assert.equal(state.providers[1].apiKey,key);
    assert.equal(state.providers[1].gpuEndpoint,role!=='chat');
    assert.equal(state.cur,role==='studio'?0:1);
    assert.equal(state.sys,'keep');
    assert.equal(state.providers[0].apiKey,'existing-key');
  });
}
test('reject foreign URLs, invalid ports, redirects, replay and empty catalogs before saving',async()=>{
  const code='AICC1:'+pod+':8001:'+token;
  let calls=0;
  for (const bad of ['https://example.org/',code.replace(pod,'localhost@evil'),code.replace('8001','65536'),code+'\n',null]) {
    await assert.rejects(pairRunPod(bad,{fetchPod:()=>calls++}),{pairStatus:400});
  }
  assert.equal(calls,0);
  for (const reply of [new Response(null,{status:401}),new Response(null,{status:307}),Response.json({pod,port:8001,key,role:'studio'})]) {
    await assert.rejects(pairRunPod(code,{fetchPod:async path=>path.endsWith('/pair')?reply:Response.json({data:[]}),save:()=>calls++}));
  }
  assert.equal(calls,0);
});

test('only expose recognized installation fields, never private Pod files or keys', async()=>{
  const {installationStatus}=await import('../src/providers/runpod-pair.mjs');
  const info=installationStatus({status:'ok',installation:{phase:'ready',mode:'global',verified:['vl','qwen4','duo','image',key],
    key, token, path:'/private', percent:111, budget:-1, gpuRate:1.23, gpu:'invalid\nname', cacheBytes:120}});
  assert.deepEqual(info,{status:'online',phase:'ready',mode:'global',verified:['image','qwen4','duo'],percent:100,gpuRate:1.23,cacheBytes:120});
});

test('HyperSwap pairing uses the two-image provider and requires consent on inference',async()=>{
  let state={providers:[]};
  const deps={load:async()=>state,save:async s=>{state=s;},fetchPod:async path=>path.endsWith('/pair')
    ? Response.json({pod,port:12041,key,role:'hyperswap'})
    : Response.json({data:[{type:'face_swap',id:'hyperswap_1a_256'}]})};
  const result=await pairRunPod('AICC1:'+pod+':12041:'+token,deps);
  const provider=state.providers[0];
  assert.equal(provider.type,'facefusion');
  assert.equal(provider.model,'hyperswap_1a_256');
  assert(!JSON.stringify(result).includes(key));
  const {createAdapters,createHttp}=await import('../src/studio/studio.js');
  let calls=0;
  const adapters=createAdapters(createHttp({fetchImpl:async(url,request)=>{
    calls++;
    assert.equal(url,provider.baseUrl+'/images/face-swap');
    assert.equal(request.headers.Authorization,'Bearer '+key);
    const body=JSON.parse(request.body);
    assert.equal(body.consent,true);
    assert.notEqual(body.source_image,body.target_image);
    return Response.json({ai_modified:true,data:[{b64_json:'eA=='}]});
  }}));
  const refs=['a','b'].map(text=>({mime:'image/png',buffer:Buffer.from(text)}));
  const p={...provider,key,base:provider.baseUrl};
  await assert.rejects(adapters.run('swap',p,{refs}));
  assert.equal(calls,0);
  assert.deepEqual(await adapters.run('swap',p,{refs,consent:true}),[Buffer.from('x')]);
  assert.equal(calls,1);
});

test('Global Volume status exposes bounded names, byte counts and probe results only',async()=>{
  const {installationStatus}=await import('../src/providers/runpod-pair.mjs');
  const state={mode:'global',connected:true,volumeId:'cmxxeunli000007kx7du8h9ye',mountPath:'/models/data',
    inventory:{qwen4:{bytes:123,complete:true}},reused:['qwen4'],damaged:1};
  const info=installationStatus({installation:{...state,inventory:{...state.inventory,
    unknown:{bytes:99},image:{bytes:-1},wan:{bytes:1.2}},reused:['qwen4',key]}});
  assert.deepEqual(info,{status:'online',...state});
  const other={...state,volumeId:'gsb_team-Blue7'};
  assert.deepEqual(installationStatus({installation:{...other,podId:'internal'}}),{status:'online',...other});
  for (const volumeId of ['../other','abc def','a'.repeat(33),key,token,1234]) {
    assert.equal(installationStatus({...state,volumeId}).volumeId,undefined);
  }
  assert.deepEqual(installationStatus({installation:{mode:'global',mountPath:'/../../secret',
    volumeId:key,storageError:token}}),{status:'online',mode:'global'});
});

test('temporary and network model status never borrow a Global Volume identity',async()=>{
  const {installationStatus}=await import('../src/providers/runpod-pair.mjs');
  const payload={status:'installing',mode:'ephemeral',reused:['image'],inventory:{image:{bytes:42,complete:true}}};
  assert.deepEqual(installationStatus({...payload,connected:true,volumeId:'cmxxeunli000007kx7du8h9ye',
    mountPath:'/private',token}),payload);
  const net={...payload,mode:'network',volumeId:'vol_123',mountPath:'/shared',connected:true};
  assert.deepEqual(installationStatus(net),net);
  assert.equal(installationStatus({...net,volumeId:key}).volumeId,undefined);
});
