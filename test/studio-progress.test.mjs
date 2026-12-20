import test from 'node:test';
import assert from 'node:assert/strict';
import { pollStudioProgress, watchStudioJob } from '../public/studio-job-utils.mjs';
import { createBridgeImageClient, BRIDGE_IMAGE_PROTOCOL } from '../bridge-image-jobs.js';
import { createHttp } from '../studio.js';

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
