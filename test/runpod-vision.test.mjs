import test from 'node:test';
import assert from 'node:assert/strict';
import { savedAttachments, visionMessages } from '../public/runpod-vision.mjs';
import { explainProviderFailure } from '../public/activity-utils.mjs';

const provider = {baseUrl:'https://testpod42-8001.proxy.runpod.net/v1',model:'qwen4-prompt'};
const id = '12345678-aaaa-bbbb-cccc-123456789012';
const runs = [{id:'old',userMessageIndex:0},{id:'failed',userMessageIndex:2},{id:'resume',userMessageIndex:2,resumedFromRunId:'failed'}];
const view = [
  {r:'u',attachments:[{mediaId:'different'}]},{r:'a',runId:'old'},
  {r:'u',attachments:[{mediaId:id}]},{r:'a',runId:'failed'},
  {r:'u'},{r:'a',runId:'resume'}
];

test('resume uses the matching original turn, never a neighbouring photo', () => {
  assert.deepEqual(savedAttachments(2,runs,view),[{mediaId:id}]);
  assert.deepEqual(savedAttachments(2,runs.slice(-1),view),[]);
  assert.deepEqual(savedAttachments(2,runs,view.filter(v=>v.runId!=='failed')),[]);
});

test('missing data and malformed attachment IDs fail locally without fetching arbitrary URLs', async t => {
  t.mock.method(globalThis,'fetch',()=>{throw new Error('unexpected fetch');});
  const messages = [{role:'user',images:[{mime:'image/jpeg',payloadStored:false}]}];
  const bad = [{r:'u',attachments:[{mediaId:'../../private'}]},{r:'a',runId:'old'}];
  await assert.rejects(visionMessages(provider,messages,0,runs,bad),/ไฟล์ที่ 1/);
  assert.equal(fetch.mock.callCount(),0);
  for (const other of [{...provider,model:'other'},{...provider,baseUrl:'https://example.org'}]) {
    await assert.rejects(visionMessages(other,messages,0,runs,bad),/ไฟล์ที่ 1/);
    assert.equal(fetch.mock.callCount(),0);
  }
  assert.equal(await visionMessages(provider,messages,1,runs,bad),messages);
  await assert.rejects(visionMessages(provider,messages,0,runs,bad,AbortSignal.abort()),{name:'AbortError'});
});

test('the upstream HTTP 400 media error explains how to resend the attachment',()=>{
  assert.match(explainProviderFailure({},'HTTP 400 Bad Request: Failed to load image or audio file'),/HTTP 400.*JPEG.*PNG/);
  assert.equal(explainProviderFailure({},'HTTP 400 Bad Request: invalid model'),'HTTP 400 Bad Request: invalid model');
});
