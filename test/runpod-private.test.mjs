import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runpodProfiles} from '../public/runpod-profiles.mjs';
import {installCommand,} from '../public/runpod-install-ui.mjs';
import {canResumePaint,submitPaint} from '../public/mali-paint.mjs';

test('README and private installer picker agree for every RunPod profile',()=>{
  const readme=readFileSync(new URL('../README.md',import.meta.url),'utf8');
  for(const id of runpodProfiles.keys()){
    const cmd=installCommand(id,'local');
    assert.ok(readme.includes(cmd),id);
    assert.match(cmd,/--qr --local /);
    assert.doesNotMatch(cmd,/--share/);
  }
  assert.match(installCommand('coder48','local',32768),/--context=32768 coder48$/);
  assert.throws(()=>installCommand('coder48','local',65536));
  assert.throws(()=>installCommand('$(bad)','local'));
});

test('paint requires saved private source and cannot submit into retired queue',async()=>{
  let calls=0;
  await assert.rejects(submitPaint(()=>{calls++;},'', 'test'),/QR/);
  assert.equal(calls,0);
  assert.equal(canResumePaint({id:'12345678-1234-1234-1234-123456789abc'}),false);
  const job=await submitPaint(async(path,{body})=>{
    calls++;
    assert.equal(path,'studio/duo/pod-id');
    const value=JSON.parse(body);
    assert.equal(value.prompt,'test');
    assert.equal(value.phukanOnly,true);
    assert.ok(value.key);
    assert.equal('allowExternal' in value,false);
    return {id:'12345678-1234-1234-1234-123456789abc'};
  },'pod-id','test',null,true);
  assert.equal(job.source,'pod-id');
  assert.equal(calls,1);
});
