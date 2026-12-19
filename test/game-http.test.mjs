import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {encode} from 'fast-png';
import {station,stationPrompt} from '../public/game-station.mjs';
import {gameGitFixture} from '../scripts/game-git-fixture.mjs';

test('authenticated API, simulated director and Coding tools, cross-project isolation and offline ZIP',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'game-studio-'));
  Object.assign(process.env,{NODE_ENV:'test',STORAGE_DRIVER:'file',DATA_DIR:dir,LOCAL_WORKSPACE_DIR:path.join(dir,'workspaces'),
    ADMIN_PASSWORD:'fixture-game-password',SESSION_SECRET:'game-session'.repeat(4),ALLOW_PRIVATE_URLS:'1',
    NVIDIA_API_KEY:'',GITHUB_TOKEN:'local-test-only',RUNPOD_IMAGE_API_KEY:'',RUNPOD_IMAGE_BASE_URL:''});
  const local=gameGitFixture(path.join(dir,'repository'));
  t.after(()=>local.restore());
  const requests=[],gpu=[];
  let unadvertised=false;
  const pattern=(width,height,value)=>Buffer.from(encode({width,height,data:new Uint8Array(width*height*4).fill(value),channels:4}));
  const calm=pattern(768,1024,80),worried=pattern(768,1024,160),background=pattern(1344,768,120);
  const model='qwen-rapid-aio-nsfw-v23';
  const ai=createServer(async(req,res)=>{
    let raw='';for await (const chunk of req) raw+=chunk;
    if (req.url!=='/v1/chat/completions') {
      const json=value=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
      if(req.url==='/v1/capabilities')return json({object:'bridge.capabilities',protocol:'ai-code-chat.image-jobs.v1',image_jobs:{version:1}});
      if(req.url==='/v1/models')return json({data:[{id:model,kind:'image'}]});
      if(req.url==='/v1/diagnostics')return json({queue:{freeSlots:1}});
      if(req.url==='/v1/images/jobs') {
        gpu.push({raw,key:req.headers['idempotency-key']});
        return json({id:'fixture-'+gpu.length,status:'queued'});
      }
      if(req.url.endsWith('/result'))return json({data:[{b64_json:(gpu.length===1?background:gpu.length===2?calm:worried).toString('base64')}]});
      if(req.url.startsWith('/v1/images/jobs/'))return json({id:req.url.split('/').at(-1),status:'completed'});
      res.writeHead(404);return res.end();
    }
    const body=JSON.parse(raw);requests.push(body);
    if (body.model==='no-tools') {
      res.writeHead(400,{'content-type':'application/json'});
      return res.end(JSON.stringify({error:{message:'This model does not support tools'}}));
    }
    let delta={content:JSON.stringify(station())};
    if (body.tools) delta=body.messages.some(m=>m.role==='tool') ? {content:'queued'} : {
      tool_calls:[
        {index:0,id:'generate',type:'function',function:{name:'game_generate',arguments:JSON.stringify({revision:2,asset:'mina-calm',count:2})}},
        ...(unadvertised?[{index:1,id:'not-advertised',type:'function',function:{name:'project_restore_version',arguments:'{}'}}]:[])
      ]};
    if (body.model==='fallback') delta={content:'fallback model answered'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve=>ai.listen(0,'127.0.0.1',resolve));
  const {app}=await import('../server.js');
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{server.close();ai.close();await rm(dir,{recursive:true,force:true});});
  let cookie='';
  const call=(url,body,method=body?'POST':'GET')=>fetch('http://127.0.0.1:'+server.address().port+'/api/'+url,{
    method,headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await call('games/default')).status,401);
  const login=await call('auth/admin/login',{password:process.env.ADMIN_PASSWORD});
  cookie=login.headers.get('set-cookie').split(';')[0];
  const provider={id:'model',type:'openai',name:'Fixture',baseUrl:'http://127.0.0.1:'+ai.address().port+'/v1',model:'fixture',apiKey:'fake-private-test-key'};
  const bridge={...provider,id:'bridge',gpuEndpoint:true,model,name:'Local fixture'};
  assert.equal((await call('settings',{providers:[provider,bridge],cur:0,sys:'',amode:'local'},'PUT')).status,200);
  async function create(name) {return (await (await call('projects',{name})).json()).project.id;}
  const p=await create('Game'), other=await create('Other'), base='games/'+p;
  await call(base,{op:'configure',revision:0,models:{director:{providerId:'model',model:'fixture'}},mode:'plan',permissions:{read:true,edit:true}});
  const response=await call(base,{op:'director',prompt:stationPrompt,revision:1});
  const data=await response.json();
  assert.equal(data.jobs?.length,3,JSON.stringify(data));
  assert.equal(data.events.at(-1).actor,'director/fixture');
  const chat=await call('chat',{provider,agent:'local',projectId:p,messages:[{role:'user',text:'queue two versions'}]});
  const text=await chat.text();
  assert.match(text,/"ok":true/);
  assert.ok(requests[1].tools.some(t=>t.function.name==='game_generate'));
  assert.doesNotMatch(JSON.stringify(requests),/fake-private-test-key/);
  unadvertised=true;
  const denied=await call('chat',{provider,agent:'local',projectId:p,messages:[{role:'user',text:'use unavailable tool'}]});
  assert.match(await denied.text(),/unavailable in this run/);
  assert.equal((await (await call(base)).json()).jobs.length,5);
  const image=Buffer.from(encode({width:2,height:2,data:new Uint8Array(16),channels:4}));
  const upload=await call(base+'/upload',{revision:3,asset:'mina-calm',data:image.toString('base64'),approve:true});
  assert.equal(upload.status,200,await upload.clone().text());
  const src='/assets/mina-calm/1';
  assert.deepEqual(Buffer.from(await (await call(base+src)).arrayBuffer()),image);
  assert.match((await call(base+src)).headers.get('cache-control'),/no-store/);
  assert.equal((await call('games/'+other+src)).status,404);
  assert.equal((await call(base,{op:'pause',revision:0})).status,409);
  const zip=await call(base+'/download');
  assert.equal(zip.status,200);
  assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0,2).toString(),'PK');

  const second='games/'+other;
  assert.equal(gpu.length,0);
  const configured=await call(second,{op:'configure',revision:0,mode:'auto',
    models:{director:{providerId:'model',model:'fixture'},image:{providerId:'bridge',model}},
    target:local.target,autoPublish:true,autoPr:true,
    permissions:{read:true,edit:true,image:true,pr:true,push:true,upload:true}});
  assert.equal(configured.status,200,await configured.clone().text());
  const started=await call(second,{op:'director',prompt:stationPrompt,revision:1});
  assert.equal(started.status,200,await started.clone().text());
  async function publishStep() {
    const res=await call(second+'/auto',{}),output=await res.json();
    assert.equal(res.status,200,output.error);
    assert.ok(output.git.commit);assert.equal(output.git.commit,local.head());
    return output;
  }
  const initial=await publishStep();
  assert.equal(local.pulls.length,0);
  assert.equal(Object.keys(initial.git.files).length,5);
  let completed;
  for(let i=0;i<3;i++) {
    await call(second+'/tick',{});
    completed=await publishStep();
    assert.equal(Object.keys(completed.git.files).length,6+i);
    assert.equal(local.pulls.length,i===2?1:0);
  }
  assert.equal(local.git('rev-list','--count','main..'+local.target.branch),'4');
  assert.equal(completed.git.pr,1);
  const checked=await (await call(second+'/github',{op:'checks',revision:2})).json();
  assert.equal(checked.git.checks[0].conclusion,'success');
  assert.deepEqual(completed.jobs.map(j=>j.status),['Completed','Completed','Completed'],JSON.stringify(completed.jobs));
  assert.equal(new Set(gpu.map(j=>j.key)).size,3);
  assert.match(gpu[2].raw,/name="image"/);
  assert.deepEqual(Buffer.from(await (await call(second+'/assets/mina-calm/1')).arrayBuffer()),calm);
  assert.deepEqual(Buffer.from(await (await call(second+'/assets/mina-worried/1')).arrayBuffer()),worried);
  assert.notEqual(completed.git.files['game/assets/characters/mina-calm.png'],completed.git.files['game/assets/characters/mina-worried.png']);
  assert.equal((await call(second+'/upload',{revision:2,asset:'mina-worried',studioId:'not-owned'})).status,400);
  const item=await call('studio/generate',{provider:bridge,kind:'image',model,prompt:'test image'});
  assert.equal(item.status,200,await item.clone().text());
  const {item:{id}}=await item.json();
  let output;
  for(let i=0;!output && i<50;i++) {
    const items=(await (await call('studio/items')).json()).items;
    output=items.find(item=>item.id===id).outputs[0];
    if (!output) await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.ok(output?.id);
  const reused=await (await call(second+'/upload',{revision:2,asset:'mina-worried',studioId:output.id})).json();
  assert.equal(reused.assets['mina-worried'].versions[1].approved,false);
  assert.equal(reused.assets['mina-worried'].selected,1);
  const fallback=await call(base,{op:'configure',revision:4,mode:'plan',permissions:{read:true,edit:true},
    models:{coding:{providerId:'model',model:'no-tools'},fallback:{providerId:'model',model:'fallback'}}});
  assert.equal(fallback.status,200);
  const answer=await call('chat',{provider,agent:'local',projectId:p,messages:[{role:'user',text:'inspect the game'}]});
  assert.match(await answer.text(),/fallback model answered/);
  assert.deepEqual(requests.slice(-2).map(r=>r.model),['no-tools','fallback']);
  const otherTarget=await call('chat',{provider,agent:'local',projectId:other,
    gameTarget:{...local.target,branch:'different'},messages:[{role:'user',text:'inspect'}]});
  assert.equal(otherTarget.status,409);
});
