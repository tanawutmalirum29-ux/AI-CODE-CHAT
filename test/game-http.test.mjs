import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {encode} from 'fast-png';
import {station,stationPrompt} from '../public/game-station.mjs';

test('authenticated API, simulated director and Coding tools, cross-project isolation and offline ZIP',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'game-studio-'));
  Object.assign(process.env,{NODE_ENV:'test',STORAGE_DRIVER:'file',DATA_DIR:dir,LOCAL_WORKSPACE_DIR:path.join(dir,'workspaces'),
    ADMIN_PASSWORD:'fixture-game-password',SESSION_SECRET:'game-session'.repeat(4),ALLOW_PRIVATE_URLS:'1',
    NVIDIA_API_KEY:'',GITHUB_TOKEN:'',RUNPOD_IMAGE_API_KEY:'',RUNPOD_IMAGE_BASE_URL:''});
  const requests=[];
  const ai=createServer(async(req,res)=>{
    let raw='';for await (const chunk of req) raw+=chunk;
    const body=JSON.parse(raw);requests.push(body);
    let delta={content:JSON.stringify(station())};
    if (body.tools) delta=body.messages.some(m=>m.role==='tool') ? {content:'queued'} : {
      tool_calls:[{index:0,id:'generate',type:'function',function:{name:'game_generate',arguments:JSON.stringify({revision:2,asset:'mina-calm',count:2})}}]};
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
  assert.equal((await call('settings',{providers:[provider],cur:0,sys:'',amode:'local'},'PUT')).status,200);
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
  assert.equal((await (await call(base)).json()).jobs.length,5);
  const image=Buffer.from(encode({width:2,height:2,data:new Uint8Array(16),channels:4}));
  const upload=await call(base+'/upload',{revision:3,asset:'mina-calm',data:image.toString('base64'),approve:true});
  assert.equal(upload.status,200,await upload.clone().text());
  const src='/assets/mina-calm/1';
  assert.deepEqual(Buffer.from(await (await call(base+src)).arrayBuffer()),image);
  assert.equal((await call('games/'+other+src)).status,404);
  assert.equal((await call(base,{op:'pause',revision:0})).status,409);
  const zip=await call(base+'/download');
  assert.equal(zip.status,200);
  assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0,2).toString(),'PK');
});
