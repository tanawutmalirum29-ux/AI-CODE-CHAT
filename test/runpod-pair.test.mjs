import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { pairRunPod } from '../runpod-pair.mjs';

const pod='testpod42', key=randomBytes(36).toString('base64url'), token=randomBytes(32).toString('base64url');
for (const [role,port] of [['studio',8001],['combo',8001],['chat',8000],['chat',9008]]) {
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
      return Response.json({data:[{id:'wut-friend',type:'chat'},{id:'picture',kind:'image'},{id:'film',kind:'video'}]});
    }};
    const data=await pairRunPod(code,deps);
    assert.equal(data.port,port);
    assert.equal(data.role,role);
    assert.equal(data.model,role==='studio'?'picture':'wut-friend');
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
