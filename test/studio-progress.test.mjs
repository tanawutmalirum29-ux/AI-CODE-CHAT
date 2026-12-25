import test from 'node:test';
import assert from 'node:assert/strict';
import { pollStudioProgress, watchStudioJob } from '../public/studio-job-utils.mjs';
import { createBridgeImageClient, BRIDGE_IMAGE_PROTOCOL } from '../src/studio/bridge-image-jobs.js';
import { createHttp } from '../src/studio/studio.js';

const base = 'https://example-8001.proxy.runpod.net/v1';
const ticket = 'a'.repeat(43);
const origin = 'https://studio.example';

test('RunPod monitor stays out of persisted job state and sends only a ticket to the configured Pod', async () => {
  const state = {id:'job',owner:'alice',protocol:BRIDGE_IMAGE_PROTOCOL,key:'stable-id'};
  const http = createHttp({fetchImpl: async (url, init) => {
    assert.equal(url, base+'/images/jobs/job');
    assert.equal(init.headers['X-Studio-Progress-Origin'],origin);
    assert.equal(init.headers.authorization, 'Bearer api-key');
    return Response.json({id:'job',status:'processing',progress:30,progress_ticket:ticket});
  }});
  let monitor;
  await assert.rejects(createBridgeImageClient(http).run({base,key:'api-key'}, {}, {
    state, pollOnce:true, persist:async()=>{}, monitor:{origin,receive:value=>{monitor=value;}}
  },()=>{}), {code:'BRIDGE_JOB_PENDING'});
  assert.deepEqual(monitor,{base,ticket});
  assert.equal(JSON.stringify(state).includes(ticket),false);

  const item = {id:'local', status:'running'};
  watchStudioJob({item,monitor},base+'/');
  let sent;
  assert.equal(await pollStudioProgress([item],async (url,opts)=>{
    sent={url,opts};
    return Response.json({status:'processing',progress:78});
  }),true);
  assert.equal(item.progress,78);
  assert.equal(sent.url,base+'/images/progress');
  assert.equal(sent.opts.credentials,'omit');
  assert.equal(sent.opts.redirect,'error');
  assert.equal(sent.opts.body,ticket);
  assert.equal(await pollStudioProgress([item],async()=>Response.json({status:'completed'})),false);
  assert.equal(item.status,'running','Only a server-confirmed result may complete the job');
  assert.equal(await pollStudioProgress([item],async()=>Response.json({status:'processing'})),false);
});

test('old, unavailable, unexpected or expired progress grants fall back to normal status checks', async()=>{
  const item = {id:'local',status:'running'};
  let count=0;
  const request = async()=>{ count++; return new Response(null,{status:403}); };
  for (const monitor of [undefined, {base:'https://wrong.proxy.runpod.net/v1',ticket}, {base,ticket:'bad'}]) {
    watchStudioJob({item,monitor},base);
    assert.equal(await pollStudioProgress([item],request),false);
  }
  assert.equal(count,0);
  watchStudioJob({item,monitor:{base,ticket}},base);
  assert.equal(await pollStudioProgress([item],request),false);
  assert.equal(await pollStudioProgress([item],request),false);
  assert.equal(count,1);
});

test('private direct send uses the original, confirms on the server, and reuses PNG results without another download', async()=>{
  const {localFile,localThumbnail,rememberPreview} = await import('../public/studio-upload.mjs');
  const {directHeaders,reconcileStudioOutputs} = await import('../public/studio-job-utils.mjs');
  const png = Buffer.from('89504e470d0a1a0a010203', 'hex');
  const original = new Blob([png],{type:'image/png'});
  const mask = new Blob([png, 'mask'],{type:'image/png'});
  const preview = new Blob(['thumb'],{type:'image/webp'});
  rememberPreview('ref',original,preview);
  rememberPreview('mask',mask);
  assert.equal(await (await fetch(localThumbnail('ref'))).text(),'thumb');
  const item = {id:'local',status:'running',kind:'image',refIds:['ref'],maskId:'mask'};
  const body = {...item,provider:{baseUrl:base}};
  assert.deepEqual(directHeaders(body),{'X-Studio-Direct':'1'});
  assert.deepEqual(directHeaders({...body,refIds:['other']}),{});
  assert.deepEqual(directHeaders({...body,provider:{baseUrl:base+'.invalid'}}),{});
  assert.deepEqual(directHeaders({...body,kind:'video'}),{});
  const command = JSON.stringify({prompt:'แนวภูเขา 🏔️',model:'gpu'});
  const progress = 'p'.repeat(43), content = 'c'.repeat(43);
  let sent;
  await watchStudioJob({item, monitor:{base,ticket,command}},base, async (url,opts)=>{
    sent={url,opts};
    return Response.json({ticket:progress},{status:202});
  });
  assert.equal(sent.url,base+'/images/direct');
  assert.equal(sent.opts.credentials,'omit');
  assert.equal(sent.opts.redirect,'error');
  assert.equal(sent.opts.body.type,'');
  assert.deepEqual(Buffer.from(await sent.opts.body.arrayBuffer()),Buffer.concat([Buffer.from(ticket+command),png,png,Buffer.from('mask')]));
  const received=[];
  assert.equal(await pollStudioProgress([item],async (url,opts)=>{
    received.push([url,opts.body,opts.credentials,opts.redirect]);
    if(url.endsWith('/progress'))return Response.json({status:'completed',content_ticket:content,image_count:1});
    return new Response(png,{headers:{'content-type':'image/png','content-length':String(png.length)}});
  }),false);
  assert.deepEqual(received,[[base+'/images/direct/progress',progress,'omit','error'],[base+'/images/direct/content/0',content,'omit','error']]);
  assert.equal(item.status,'running');
  await reconcileStudioOutputs([item]);
  assert.equal(localFile('result'),undefined);
  await reconcileStudioOutputs([{...item,status:'done',outputs:[{id:'result',mime:'image/png'}]}]);
  assert.deepEqual(Buffer.from(await localFile('result').arrayBuffer()),png);
});

test('lost browser acknowledgement falls back to Studio, never repeating a Pod dispatch',async()=>{
  const {sendStudioIntent,pendingStudioRequest} = await import('../public/studio-job-utils.mjs');
  const body={kind:'image',prompt:'a landscape',provider:{baseUrl:base}};
  const pending=await pendingStudioRequest(body,'private',null);
  assert.equal((await pendingStudioRequest(body,'private',null)).id,pending.id);
  const posts=[];
  const response=await sendStudioIntent(async opts=>{
    posts.push(opts);
    if (posts.length===1) throw new TypeError('connection lost');
    return {item:{id:'accepted',kind:'image',status:'running'},monitor:{ticket,base,command:'{}'}};
  },{...body,requestId:pending.id});
  assert.equal(posts.length,2);
  assert.equal(posts[0].body,posts[1].body);
  assert.equal(JSON.parse(posts[0].body).requestId,pending.id);
  pending.clear();
  let dispatches=0;
  await watchStudioJob(response,base,async()=>{dispatches++;throw new TypeError('after acceptance');});
  assert.equal(await pollStudioProgress([response.item]),false);
  assert.equal(dispatches,1);
  await watchStudioJob(response,'https://other.proxy.runpod.net/v1',async()=>{dispatches++;});
  assert.equal(dispatches,1);
});

test('server claims a direct upload before fallback and never starts a cancelled or expired job',async()=>{
  const calls=[], options={prompt:'city',refs:[],n:1,params:{}};
  const client=createBridgeImageClient(createHttp({fetchImpl:async(url,init)=>{
    calls.push([url,init.headers['Idempotency-Key']]);
    if(url.endsWith('/claim'))return Response.json({job:null});
    return Response.json({id:'accepted',status:'processing'});
  }}));
  const run=state=>client.run({base,key:'secret'},options,{pollOnce:true,state,persist:async()=>{}},()=>{});
  const original={direct:true,key:'one-stable-key',owner:'alice',submissionStartedAt:Date.now(),protocol:BRIDGE_IMAGE_PROTOCOL};
  await assert.rejects(run({...original,cancelRequested:true}),{code:'BRIDGE_CANCELLED'});
  await assert.rejects(run({...original,retryUntil:1}),{code:'BRIDGE_KEY_EXPIRED'});
  assert.equal(calls.length,2);
  const state={...original};
  await assert.rejects(run(state),{code:'BRIDGE_JOB_PENDING'});
  assert.equal(state.id,'accepted');
  assert.deepEqual(calls.slice(0,4),[
    ...Array(3).fill([base+'/images/direct/claim',original.key]),[base+'/images/jobs',original.key]
  ]);
});

test('one tab can follow several jobs independently and reconcile only when needed',async()=>{
  const items=['first','second'].map(id=>({id,status:'running'}));
  for(const [index,item] of items.entries())await watchStudioJob({item,monitor:{base,ticket:String(index).repeat(43)}},base);
  const read=async (_url,opts)=>Response.json({status:'processing',progress:opts.body[0]==='0'?12:85});
  assert.equal(await pollStudioProgress(items,read),true);
  assert.deepEqual(items.map(item=>item.progress),[12,85]);
  items[0].cancelRequested=true;
  assert.equal(await pollStudioProgress(items,read),false);
  assert.equal(await pollStudioProgress([items[1]],read),true);
  assert.equal(await pollStudioProgress([],read),false);
});

test('a Worker collects multi-image PNG results in order without Base64 JSON',async()=>{
  const calls=[];
  const client=createBridgeImageClient(createHttp({fetchImpl:async url=>{
    calls.push(url);
    if(url.endsWith('/job'))return Response.json({id:'job',status:'completed',image_count:2});
    return new Response(Buffer.from([Number(url.slice(-1))]),{headers:{'content-type':'image/png'}});
  }}));
  const state={id:'job',key:'stable-key',owner:'one',protocol:BRIDGE_IMAGE_PROTOCOL};
  const images=await client.run({base,key:'key'},{n:2},{state,pollOnce:true,persist:async()=>{}},()=>{});
  assert.deepEqual(images.map(image=>image[0]),[0,1]);
  assert.deepEqual(calls.map(url=>url.slice(base.length)),['/images/jobs/job','/images/jobs/job/content/0','/images/jobs/job/content/1']);
});
