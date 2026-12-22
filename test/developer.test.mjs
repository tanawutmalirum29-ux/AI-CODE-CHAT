import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {developer} from '../developer.mjs';
import {developerStore} from '../developer-store.mjs';
import {createDataCrypto} from '../data-crypto.js';

const token='github_pat_'+'X'.repeat(42),base='1'.repeat(40),commit='2'.repeat(40);
const task={repository:'example/project',branch:'main',mode:'fix',model:'qwen25-coder-14b',
  task:'Correct the sum',rounds:12,minutes:2,rate:1,budget:.1};
const snapshot={plan:['Fix sum','Test'],files:[{path:'math.js',content:'exports.add=(a,b)=>a+b;'}],tests:[{command:'node --test',code:0,current:true}],
  diff:'+exports.add',reviewed:true,inspected:true,tokens:432,round:3,summary:'Corrected the sum',risks:'Review CI'};

async function fixture(t) {
  let now=100000,settings={github:{token}};
  const db={},calls=[];
  const store=developerStore({db,touch(){},...createDataCrypto({sessionSecret:'secret for isolated test'})});
  const service=developer({store,login:'shared',now:()=>now,loadSettings:()=>settings,env:{},
    fetchImpl:async(url,options)=>{
      assert.equal(options.redirect,'manual');
      assert.equal(options.headers.authorization,'Bearer '+token);
      assert.equal(url,'https://api.github.com/repos/example/project/zipball/'+base);
      return new Response(null,{status:302,headers:{location:'https://codeload.github.com/example/project/zip/'+base}});
    },
    clientFactory:({token:credential,beforeMutation})=>{
      assert.equal(credential,token);
      return {
        repository:async()=>({private:true}),
        async request(method,url,options) {
          if (url.endsWith('/branches/main')) return {data:{commit:{sha:base}}};
          if (url.includes('/git/ref/heads/aicc/')) return {data:{object:{sha:commit}}};
          if (url.endsWith('/pulls')) {
            if (method==='GET') return {data:[]};
            await beforeMutation();
            calls.push(options.body);
            return {data:{number:13,head:{sha:commit}}};
          }
          if (url.endsWith('/actions/runs')) {
            assert.equal(options.query.head_sha,commit);
            return {data:{workflow_runs:[{head_sha:base,id:1,conclusion:'success'},{head_sha:commit,id:3,name:'CI',status:'queued'}]}};
          }
          throw new Error(url);
        },
        async commitFiles(repo,input) {
          await beforeMutation();
          calls.push(input);
          return {commit,createdBranch:true};
        }
      };
    }});
  const app=express();
  app.use(express.json());
  app.post('/api/developer/worker',service.worker);
  service.register(app);
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const api=async (url,body,secret,status=200)=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/developer'+url,{method:body?'POST':'GET',
      headers:{'content-type':'application/json',authorization:'Bearer '+secret},body:JSON.stringify(body)});
    const result=await res.json();
    assert.equal(res.status,status,JSON.stringify(result));
    assert(!JSON.stringify(result).includes(token));
    return result;
  };
  const {code}=await api('/pair',{});
  const {secret}=await api('/worker',{action:'pair'},code);
  await api('/worker',{action:'pair'},code,401);
  const worker=(input,status)=>api('/worker',input,secret,status);
  const claim=()=>worker({action:'claim',model:task.model,context:8192,gpu:'CPU test'});
  return {api,worker,claim,calls,db,tick:ms=>{now+=ms;},revoke:()=>{settings={};}};
}

test('worker credentials, exclusive queue, encrypted checkpoint, pause, fencing, restart and stop',async t=>{
  const {api,worker,claim,db,tick}=await fixture(t);
  await api('/worker',{action:'claim'},'invalid',401);
  const {id}=await api('/jobs',task);
  await api('/jobs',task,undefined,409);
  const [{job:a},{job:b}]=await Promise.all([claim(),claim()]);
  assert(!a!==!b);
  const {lease}=a||b;
  const pinned=await worker({id,lease,action:'archive'});
  assert.equal(new URL(pinned.url).hostname,'codeload.github.com');
  tick(3000);
  await worker({id,lease,action:'save',data:snapshot,log:'test '+token});
  const detail=await api('/jobs/'+id);
  assert(!JSON.stringify(detail).includes(lease));
  assert(!JSON.stringify(db).includes('exports.add'));
  assert.equal(detail.job.elapsed,3000);
  await api('/jobs/'+id+'/pause',{});
  await worker({id,lease,action:'save',data:snapshot},409);
  assert.equal((await claim()).job,null);
  tick(120000);
  await api('/jobs/'+id+'/resume',{});
  const restored=await claim();
  assert.equal(restored.job.elapsed,3000);
  assert.deepEqual(restored.data.files,snapshot.files);
  assert.equal(restored.job.tokens,432);
  tick(31000);
  const next=await claim();
  assert.notEqual(next.job.lease,restored.job.lease);
  assert.deepEqual(next.data.files,snapshot.files);
  await worker({id,lease:restored.job.lease,action:'pulse'},409);
  await api('/jobs/'+id+'/stop',{});
  await worker({id,lease:next.job.lease,action:'finish'},409);
  assert.equal((await api('/jobs/'+id)).job.status,'stopped');
});

test('read-only policy, evidence gate, task branch, draft PR and commit-specific Actions',async t=>{
  const {api,worker,claim,calls}=await fixture(t);
  await api('/jobs',{...task,mode:'review'});
  const review=(await claim()).job;
  const r={id:review.id,lease:review.lease};
  await worker({...r,action:'save',data:snapshot},400);
  await worker({...r,action:'save',data:{...snapshot,files:[],tests:[]}});
  await worker({...r,action:'finish'});
  assert.equal(calls.length,0);
  await api('/jobs',task);
  const {job:{id,lease}}=await claim();
  const save=(data,status)=>worker({id,lease,action:'save',data},status);
  for (const path of ['.git/config','.github/workflows/x.yml','../outside','/etc/x','.env']) {
    await save({...snapshot,files:[{path,content:'danger'}]},400);
  }
  await save({...snapshot,tests:[{command:'npm test',code:0,current:false}]});
  await worker({id,lease,action:'finish'},409);
  assert.equal(calls.length,0);
  await save(snapshot);
  await worker({id,lease,action:'finish'});
  const {job,handoff}=await api('/jobs/'+id);
  assert.equal(calls.length,2);
  assert.equal(calls[0].base_sha,base);
  assert.equal(calls[0].branch,'aicc/'+id);
  assert.equal(calls[0].create_branch_from,'main');
  assert.equal(calls[1].draft,true);
  assert.equal(job.status,'submitted');
  assert.equal(job.checks.length,1);
  assert.equal(job.checks[0].state,'queued');
  for (const expected of [commit,job.pr,'math.js','node --test','Correct the sum']) assert(handoff.includes(expected));
  await worker({id,lease,action:'finish'},409);
});

test('budget, loop limits and revoked GitHub connection fence publication',async t=>{
  const {api,worker,claim,calls,tick,revoke}=await fixture(t);
  await api('/jobs',{...task,rounds:0},undefined,400);
  await api('/jobs',{...task,budget:.01,rate:6});
  const {job}=await claim();
  assert.equal(job.remainingMs,6000);
  const send=(data,status)=>worker({id:job.id,lease:job.lease,action:'save',data},status);
  await send({...snapshot,round:13},400);
  await send(snapshot);
  revoke();
  await worker({id:job.id,lease:job.lease,action:'finish'},409);
  tick(6200);
  await send(snapshot,409);
  assert.equal((await api('/jobs/'+job.id)).job.status,'failed');
  assert.equal(calls.length,0);
});

test('public site and Pod cannot access admin queue and admin cannot bypass worker pairing',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'developer-'));
  Object.assign(process.env,{NODE_ENV:'test',STORAGE_DRIVER:'file',DATA_DIR:directory,ADMIN_PASSWORD:'test-only-password',
    SESSION_SECRET:'x'.repeat(48),LOCAL_WORKSPACE_DIR:directory});
  const {app}=await import('../server.js');
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.close();await rm(directory,{force:true,recursive:true});});
  const request=(path,body,cookie='')=>fetch('http://127.0.0.1:'+server.address().port+path,
    {method:body?'POST':'GET',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await request('/api/developer')).status,401);
  assert.equal((await request('/api/developer/pair',{})).status,401);
  const login=await request('/api/auth/admin/login',{password:process.env.ADMIN_PASSWORD});
  const cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/developer',undefined,cookie)).status,200);
  assert.equal((await request('/api/developer/worker',{action:'claim'},cookie)).status,401);
});
