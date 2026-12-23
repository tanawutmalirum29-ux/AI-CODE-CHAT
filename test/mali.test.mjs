import test from 'node:test';
import assert from 'node:assert/strict';
import { bundledChat, standardId, uncensored, cpuContext } from '../ai-server/mali.mjs';

test('Mali retains the website system prompt and old history without replacing a stale selection',()=>{
  const messages=[
    {role:'system',content:'ตอบภาษาไทย'},
    {role:'assistant',content:'ฉันคือ Qwen'},
    {role:'user',content:'ชื่ออะไรเอ่ย'}
  ];
  const before=structuredClone(messages);
  const result=bundledChat({messages,model:standardId},[{id:uncensored.id}],'มะลิ');
  assert.equal(result.model,standardId);
  assert.equal(result.messages.filter(m=>m.role==='system').length,1);
  assert.match(result.messages[0].content,/ตอบภาษาไทย/);
  assert.match(result.messages[0].content,/ชื่อ “มะลิ”/);
  assert.deepEqual(result.messages.slice(1),messages.slice(1));
  assert.deepEqual(messages,before);
});

test('No model is silently replaced after a server profile change',()=>{
  const messages=[{role:'user',content:'Hello'}];
  const config=(model,id)=>bundledChat({model,messages},[{id}],'Test');
  assert.equal(config(standardId,uncensored.id).model,standardId);
  assert.equal(config('another',uncensored.id).model,'another');
  assert.equal(config(uncensored.id,standardId).model,uncensored.id);
  assert.match(config(standardId,standardId).messages[0].content,/ชื่อ “Test”/);
  assert.equal(messages.length,1);
});

test('CPU context uses GGUF KV geometry and currently free RAM',()=>{
  const header=Buffer.concat(Object.entries({context_length:131072,block_count:32,'attention.head_count_kv':8,
    'attention.key_length':128,'attention.value_length':128}).map(([key,value])=>{
    const field='qwen3.'+key, bytes=Buffer.alloc(field.length+16);
    bytes.writeBigUInt64LE(BigInt(field.length));
    bytes.write(field,8);
    bytes.writeUInt32LE(4,field.length+8);
    bytes.writeUInt32LE(value,field.length+12);
    return bytes;
  }));
  assert.equal(cpuContext(header,2*1024**3,32*1024**3),131072);
  assert.equal(cpuContext(header,2*1024**3,4*1024**3),12288);
  assert.equal(cpuContext(Buffer.alloc(0),2*1024**3,4*1024**3),undefined);
});
