import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {pairRunPod} from '../src/providers/runpod-pair.mjs';
import {resolveAI, retiredMali} from '../src/providers/ai-pair.mjs';
import {modelLabel,runpodProfiles} from '../public/runpod-profiles.mjs';

test('Mali is the visible name of the Qwen4 prompt assistant only',()=>{
  assert.equal(modelLabel('qwen4-prompt'),'มะลิ');
  for (const id of ['wut-friend','qwen4','unrelated','qwen4-prompt-other']) assert.equal(modelLabel(id),id);
  assert.deepEqual([...runpodProfiles].filter(([,p])=>p[0]==='มะลิ').map(([id])=>id),['qwen4']);
});

test('pairing Mali keeps the Qwen4 API ID and vision support without overwriting custom names',async()=>{
  let state={providers:[]};
  const pod='testpod42',port=8001;
  const token=randomBytes(32).toString('base64url'),key=randomBytes(36).toString('base64url');
  const pair=()=>pairRunPod(['AICC1',pod,port,token].join(':'),{
    load:async()=>state,save:async s=>{state=s;},
    fetchPod:async path=>Response.json(path.endsWith('/pair')?{pod,port,key,role:'chat'}:
      {data:[{id:'qwen4-prompt',type:'chat',vision:true}]})
  });
  assert.equal((await pair()).model,'qwen4-prompt');
  assert.equal(state.providers[0].name,'มะลิ · 8001');
  assert.deepEqual(state.providers[0].models,['qwen4-prompt']);
  assert.equal(state.providers[0].studioModelMetadata[0].vision,true);
  state.providers[0].name='My GPU';
  await pair();
  assert.equal(state.providers.length,1);
  assert.equal(state.providers[0].name,'My GPU');
});

test('retired built-in Mali sessions cannot serve chat or silently change models',()=>{
  for (const model of ['Qwen3-4B-Instruct-2507','Qwen3-4B-Instruct-2507-Uncensored','Qwen3-1.7B','Qwen3-0.6B']) {
    const saved={pairedAI:true,model,name:'มะลิ · ab_-12'};
    assert.equal(retiredMali(saved),true);
    assert.throws(()=>resolveAI(saved,saved),{status:410});
    assert.equal(retiredMali({...saved,name:'Local API'}),false);
    assert.equal(retiredMali({...saved,pairedAI:false}),false);
    assert.equal(retiredMali({...saved,model:'qwen4-prompt'}),false);
    assert.equal(saved.model,model);
  }
});
