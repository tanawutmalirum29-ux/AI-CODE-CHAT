import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import express from 'express';
import {registerMaliPaint} from '../src/studio/mali-paint.mjs';
import {canResumePaint,followPaint,submitPaint} from '../public/mali-paint.mjs';
import {parseFocus} from '../public/duo-focus.mjs';
import {pairRunPod} from '../src/providers/runpod-pair.mjs';
import {isDuoProvider,modelLabel} from '../public/runpod-profiles.mjs';

test('paired Mali and Phukan receive only the current prompt and optional source on one owner-scoped Pod',async t=>{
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
  const app=express(),calls=[],turnId=randomUUID();
  app.use(express.json(),(req,res,next)=>{req.login='admin';req.admin=req.get('x-user')==='admin';next();});
  const image=Buffer.from('89504e470d0a1a0a','hex');
  registerMaliPaint(app,{
    secret:'local-secret',loadSettings:async()=>state,
    resolveProvider:p=>({key:p.apiKey,base:p.baseUrl,performanceMode:p.studioPerformanceMode,reserveGiB:p.studioReserveGiB}),assertPublic:async u=>assert.equal(u,saved.baseUrl),
    fetchPod:async (url,opts)=>{
      calls.push({url,...opts});
      if(url.endsWith('/mali/turn')) return Response.json({id:turnId,status:'planning',stage:'planning'});
      if(url.endsWith('/'+turnId)) return Response.json({id:turnId,status:'completed',image_count:0,reply:'ลองใช้สีน้ำค่ะ',key});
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
  const api=async (route,options)=>{
    const response=await fetch(new URL('/api/'+route,path),{...options,headers});
    assert.ok(response.ok);
    return response.json();
  };
  const p=await submitPaint(api,result.id,'ขอไอเดีย');
  assert.ok(canResumePaint(p));
  await followPaint(api,p,new AbortController().signal,()=>{});
  assert.deepEqual(p,{source:result.id,id:turnId,reply:'ลองใช้สีน้ำค่ะ'});
  assert.ok(!canResumePaint(p));
  assert.deepEqual(calls.slice(3).map(c=>c.url),['mali/turn',turnId].map(v=>saved.baseUrl+'/images/jobs/'+v));
  assert.deepEqual(JSON.parse(calls[3].body),{prompt:'ขอไอเดีย',model:result.image,size:'1024x1024'});
  const ref={name:'private.png',mime:'image/png',data:image.toString('base64')};
  await submitPaint(api,result.id,'วาดภาพนี้เป็นสีน้ำ',ref);
  const edit=calls.at(-1);
  assert.equal(edit.url,saved.baseUrl+'/images/jobs/mali/turn');
  assert.ok(edit.body instanceof FormData);
  assert.deepEqual([...edit.body.keys()],['model','prompt','size','image']);
  assert.equal(edit.body.get('size'),'auto');
  assert.equal(edit.body.get('prompt'),'วาดภาพนี้เป็นสีน้ำ');
  assert.equal(edit.body.get('image').name,'reference.png');
  assert.deepEqual(Buffer.from(await edit.body.get('image').arrayBuffer()),image);
  await assert.rejects(submitPaint(api,result.id,prompt,{mime:ref.mime}));
  await assert.rejects(submitPaint(api,result.id,prompt,{vaultId:'../bad-id'}));
  const request={key:randomUUID(),prompt,maliTurn:true,useReference:true};
  const uri='data:image/png;base64,'+ref.data;
  for(const invalid of [{},{images:[]},{images:[uri,uri]},{images:['https://example.com/photo']},
    {images:[uri],maliTurn:false},{images:[uri],useReference:false}]) {
    const response=await fetch(path,{headers,method:'POST',body:JSON.stringify({...request,...invalid})});
    assert.equal(response.status,400);
  }
  assert.equal(calls.length,6);
  saved.studioPerformanceMode='stability';
  await submitPaint(api,result.id,prompt,null);
  assert.equal(JSON.parse(calls.at(-1).body).performance_mode,'stability');
  saved.studioPerformanceMode='custom';
  saved.studioReserveGiB=4;
  await submitPaint(api,result.id,prompt,ref);
  assert.equal(calls.at(-1).body.get('performance_mode'),'custom');
  assert.equal(calls.at(-1).body.get('reserve_gib'),'4');
  const patch={...request,mode:'inpaint',review:true,images:[uri],mask:uri,fictionalAdultOnly:true};
  for(const invalid of [{fictionalAdultOnly:false},{mask:null},{mask:'https://example.org'},{mode:'direct'},{mode:'focus'}]) {
    const response=await fetch(path,{headers,method:'POST',body:JSON.stringify({...patch,...invalid})});
    assert.equal(response.status,400);
  }
  const accepted=await fetch(path,{headers,method:'POST',body:JSON.stringify(patch)});
  assert.equal(accepted.status,202);
  assert.ok(calls.at(-1).url.endsWith('/mali/choose'));
  assert.equal(calls.at(-1).headers['X-Mali-Mode'],'inpaint');
  assert.equal(calls.at(-1).headers['X-Fictional-Adult-Only'],'1');
  assert.equal(calls.at(-1).body.get('mask').name,'mask.png');
  await submitPaint(api,result.id,prompt,ref,false,{mode:'focus',review:false});
  assert.equal(calls.at(-1).headers['X-Mali-Mode'],'focus');
  assert.ok(!calls.at(-1).body.has('mask'));
  saved.models=[result.image];
  assert.equal((await fetch(path,{headers,body,method:'POST'})).status,404);
  const conflict=JSON.stringify({...request,phukanOnly:true,images:[uri]});
  assert.equal((await fetch(path,{headers,body:conflict,method:'POST'})).status,400);
  const direct=await submitPaint(api,result.id,prompt,null,true);
  assert.equal(direct.direct,true);
  assert.equal(calls.at(-1).url,saved.baseUrl+'/images/jobs');
  await submitPaint(api,result.id,prompt,ref,true);
  assert.equal(calls.at(-1).url,saved.baseUrl+'/images/jobs/edits');
  assert.deepEqual(Buffer.from(await calls.at(-1).body.get('image').arrayBuffer()),image);
  assert.equal((await fetch(path+'/'+job+'/content',{headers})).status,200);
  for(const request of calls){
    assert.equal(request.redirect,'error');
    assert.equal(request.headers.Authorization,'Bearer '+key);
    assert.match(request.headers['X-Bridge-Owner'],/^[0-9a-f]{64}$/);
    assert.equal(request.headers['X-Bridge-Owner'],calls[0].headers['X-Bridge-Owner']);
  }
});

test('region replies are finite bounded polygons in original image coordinates',()=>{
  const proposal={crop:[50,100,800,700],polygons:[[[120,140],[760,140],[500,660]]],prompt:'edit the hat'};
  const parse=change=>parseFocus(JSON.stringify({...proposal,...change}),300,100);
  assert.deepEqual(parse({}).rect,{x:15,y:10,w:225,h:60});
  assert.deepEqual(parse({}).strokes[0].points[2],[150,66]);
  for(const bad of [{crop:[2,3,5,6]},{polygons:[]},{polygons:[[[500,500],[500,500],[500,500]]]},
    {polygons:[[[110,120],[760.9,140],[200,650]]]},{prompt:' '},{prompt:{}},{crop:[0,0,1001,1000]}])
    assert.throws(()=>parse(bad));
  assert.throws(()=>parseFocus('<img src=x>',20,20));
});

test('missing local edit data and unexpected planning images never expose or save raw crops',async()=>{
  const signal=new AbortController().signal;
  const api=async()=>({status:'done'});
  for(const mode of ['focus','inpaint']) {
    const job={id:randomUUID(),source:'paired',mode};
    await assert.rejects(followPaint(api,job,signal,()=>{}),/ต้นฉบับ|พื้นที่/);
    assert.ok(!job.mediaId);
  }
});
