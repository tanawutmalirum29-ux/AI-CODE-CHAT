import test from 'node:test';
import assert from 'node:assert/strict';
import { bundledChat, standardId, uncensored } from '../ai-server/mali.mjs';

test('Mali retains the website system prompt and old history while using the installed model',()=>{
  const messages=[
    {role:'system',content:'ตอบภาษาไทย'},
    {role:'assistant',content:'ฉันคือ Qwen'},
    {role:'user',content:'ชื่ออะไรเอ่ย'}
  ];
  const before=structuredClone(messages);
  const result=bundledChat({messages,model:standardId},[{id:uncensored.id}],'มะลิ');
  assert.equal(result.model,uncensored.id);
  assert.equal(result.messages.filter(m=>m.role==='system').length,1);
  assert.match(result.messages[0].content,/ตอบภาษาไทย/);
  assert.match(result.messages[0].content,/ชื่อ “มะลิ”/);
  assert.deepEqual(result.messages.slice(1),messages.slice(1));
  assert.deepEqual(messages,before);
});

test('Only the legacy 4B ID maps to the installed Uncensored model',()=>{
  const messages=[{role:'user',content:'Hello'}];
  const config=(model,id)=>bundledChat({model,messages},[{id}],'Test');
  assert.equal(config('another',uncensored.id).model,'another');
  assert.equal(config(uncensored.id,standardId).model,uncensored.id);
  assert.match(config(standardId,standardId).messages[0].content,/ชื่อ “Test”/);
  assert.equal(messages.length,1);
});
