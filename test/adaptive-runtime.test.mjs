import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import http from 'node:http';
import {once} from 'node:events';
import path from 'node:path';
import {fixture} from '../scripts/benchmark-context.mjs';

const dir=await mkdtemp(path.join(tmpdir(),'memory-session-'));
Object.assign(process.env,{NODE_ENV:'test',DATA_DIR:dir,STORAGE_DRIVER:'file',LOCAL_WORKSPACE_DIR:path.join(dir,'ws'),
  ADMIN_PASSWORD:'test-admin-local-password',ADMIN_TOTP_SECRET:'',SESSION_SECRET:'local-test-secret-for-projection-123'});
const {runAgent,app}=await import('../server.js');
const {workspace}=await import('../src/agent/local-workspace.js');
let seen=[],replies=[];
const provider=http.createServer(async(req,res)=>{
  let text='';
  for await (const chunk of req) text+=chunk;
  const body=JSON.parse(text);
  seen.push(body);
  const next=replies.shift();
  if (next?.error) return res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify(next));
  if (!next) return res.writeHead(400).end('extra request');
  const delta=typeof next==='string'?{content:next}:{tool_calls:[next]};
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.write('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\n\n');
  res.end('data: [DONE]\n\n');
}).listen(0,'127.0.0.1');
await once(provider,'listening');
const server=app.listen(0,'127.0.0.1');
await once(server,'listening');
test.after(async()=>{
  server.close();provider.close();
  await new Promise(resolve=>setTimeout(resolve,600));
  await rm(dir,{recursive:true,force:true});
});
const base='http://127.0.0.1:'+server.address().port;
const p={model:'fixture',type:'openai',key:'test',base:'http://127.0.0.1:'+provider.address().port,maxTokens:1024,limits:{context_length:8192}};
async function chat(messages,mode='off',options={}) {
  const events=[];
  await runAgent({p,system:'sys',messages,mode,ctx:{login:'owner',workspaceLogin:'owner',chatId:'room',...options},
    signal:AbortSignal.timeout(25000),send:o=>events.push(o),creditRate:null});
  return events;
}

test('provider overflow reduces a real HTTP request once and preserves source prompts',async()=>{
  replies=[{error:{message:'context length exceeded'}},'answered'];
  seen=[];
  const messages=fixture(100), copy=structuredClone(messages);
  const result=await chat(messages);
  assert.equal(seen.length,2);
  assert.ok(seen[1].max_tokens<seen[0].max_tokens);
  assert.ok(result.some(e=>e.t==='answered'));
  assert.deepEqual(messages,copy);
});

test('checkpoint resume cannot repeat a completed write with a new tool call id',async()=>{
  const op=id=>({index:0,id,type:'function',function:{name:'local_write_files',
    arguments:JSON.stringify({files:[{path:'marker.txt',content:'written'}]})}});
  const messages=[{role:'user',text:'write marker.txt'}];
  seen=[]; replies=[op('first'),'done'];
  const first=await chat(messages,'local',{runId:'run-owner-1'});
  assert.ok(first.some(e=>e.res?.ok),JSON.stringify(first.find(e=>e.res)));
  const snapshot=first.find(e=>e.contextCheckpoint)?.contextState;
  assert.match(JSON.stringify(snapshot),/marker.txt/);
  workspace.write('owner',[{path:'marker.txt',content:'edited since checkpoint'}]);
  replies=[op('another-id'),'stopped'];
  const next=await chat(messages,'local',{runId:'run-owner-2',resumeFromRunId:'run-owner-1',effectRoot:'run-owner-1',contextState:snapshot});
  assert.ok(next.some(e=>e.res && !e.res.ok && e.res.out.includes('เคยเริ่ม')));
  assert.match(String(workspace.read('owner','marker.txt')),/edited since checkpoint/);
});

test('personal memory is private, filtered, and erasable independently of chat history',async()=>{
  const url=base+'/api/context/user';
  assert.equal((await fetch(url)).status,401);
  const login=await fetch(base+'/api/auth/admin/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({password:process.env.ADMIN_PASSWORD})});
  assert.equal(login.status,200);
  const headers={cookie:login.headers.get('set-cookie').split(';')[0],'content-type':'application/json'};
  const put=async notes=>fetch(url,{method:'PUT',headers,body:JSON.stringify({notes})});
  assert.ok((await put('ตอบภาษาไทย\npassword=my-secret-value')).ok);
  const value=await (await fetch(url,{headers})).json();
  assert.match(value.notes,/ตอบภาษาไทย/);
  assert.doesNotMatch(value.notes,/my-secret-value/);
  assert.ok((await put('')).ok);
  assert.equal((await (await fetch(url,{headers})).json()).notes,'');
});
