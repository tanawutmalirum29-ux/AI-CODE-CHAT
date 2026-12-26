import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {spawnSync,execFileSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {encode} from 'fast-png';
import {gameGitFixture} from '../scripts/game-git-fixture.mjs';
import {createGithubClient} from '../src/agent/github-agent.mjs';
import {change,createMovie,importMedia,versionInfo} from '../src/movie/movie-project.mjs';
import {movieGithub} from '../src/movie/movie-github.mjs';
import {renderPlan,renderStep,outputFile} from '../src/movie/movie-render.mjs';
import {verifyImages} from '../src/movie/movie-studio.mjs';
import {gameQueue} from '../src/game/game-queue.mjs';
import {fileGames,digest} from '../src/game/game-store.mjs';
import {sampleMovie,emptyMovie,shots,selected,outdated} from '../public/movie-model.mjs';

const png=(n=70,w=64,h=64)=>Buffer.from(encode({width:w,height:h,channels:4,data:new Uint8Array(w*h*4).fill(n)}));
function temp(t) {
  const dir=mkdtempSync(path.join(os.tmpdir(),'movie-test-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  return dir;
}
const storeAt=dir=>fileGames({},dir,()=>{},{seal:x=>x,unseal:x=>x},true);
const ingest=(store,g,k,bytes,ext='png')=>importMedia(g,k,bytes,ext,store.saveBytes('l',g.pid,bytes));
const approve=(g,asset,version=1)=>change(g,{op:'approve',asset,version});
test('film integrity gate rejects incomplete, unapproved, missing and pending media',async t=>{
  const store=storeAt(temp(t)),g=createMovie(sampleMovie());
  for (const [n,s] of shots(g.movie).entries()) {
    const key='image-'+s.id;
    ingest(store,g,key,png(n+50));
    await assert.rejects(verifyImages(store,'l',g),/ยังไม่อนุมัติ/);
    approve(g,key);
  }
  assert.match(await verifyImages(store,'l',g),/^[a-f0-9]{64}$/);
  await assert.rejects(verifyImages({...store,bytes:()=>png(2)},'l',g),/ตรวจภาพ/);
  g.models.video={model:'wan-2.2-i2v-a14b'};
  change(g,{op:'generate',batch:'video'});
  assert.equal(g.jobs.length,3);
  assert.deepEqual(g.jobs[2].plan.refVersions,{'image-SH3':1});
  await assert.rejects(verifyImages(store,'l',g),/คิว/);
  assert.throws(()=>change(g,{op:'generate',asset:'video-SH3'}),/คิว/);
  const alternate=structuredClone(g.movie);
  shots(alternate)[1].videoPrompt='Turn around';
  change(g,{op:'save',movie:alternate});
  assert.deepEqual(g.jobs.map(j=>j.status),['Ready','Cancelled','Ready']);
  assert.throws(()=>createMovie({...g.movie,id:'../other'}));
});

test('Tiwa edit sends three approved PNGs to a simulated bridge, persists candidates and reuses previous versions',async t=>{
  const store=storeAt(temp(t)),g=createMovie(sampleMovie());
  for (const id of ['front-CHR-001','design-CST-001','design-LOC-001']) {
    ingest(store,g,id,png());approve(g,id);
  }
  g.models={image:{model:'qwen-image-2512'},edit:{model:'qwen-image-edit-2511'}};
  const key='image-SH2';
  change(g,{op:'generate',asset:key,count:2});
  const result=png(80,1536,864),requests=[];
  const fetchImpl=async(url,init)=>{
    const route=new URL(url).pathname;
    if (route==='/v1/capabilities') return Response.json({object:'bridge.capabilities',protocol:'ai-code-chat.image-jobs.v1',image_jobs:{version:1}});
    if (route==='/v1/models') return Response.json({data:[{id:'qwen-image-edit-2511',kind:'image'}]});
    if (route==='/v1/diagnostics') return Response.json({queue:{freeSlots:1}});
    if (route==='/v1/images/jobs') {
      requests.push(init.body);
      return Response.json({id:'fixture-job',status:'queued'});
    }
    if (route.endsWith('/result')) return Response.json({data:[{b64_json:result.toString('base64')}]});
    return Response.json({id:'fixture-job',status:'completed'});
  };
  store.update('l',g.pid,()=>g);
  for (let i=0;i<8;i++) {
    const queue=gameQueue({store,fetchImpl,namespace:'fixture',reviewOutputs:true,versionMetadata:versionInfo,
      providerFor:async(l,m)=>({...m,type:'openai',gpuEndpoint:true,key:'test-only',base:'https://fixture.local/v1'})});
    await queue.step('l',g.pid);
  }
  const state=store.read('l',g.pid);
  assert.equal(requests.length,2,JSON.stringify(state.jobs));
  assert.equal(requests[0].getAll('image[]').length,3);
  assert.equal(requests[0].get('model'),'qwen-image-edit-2511');
  assert.equal(state.assets[key].versions.length,2);
  assert.equal(selected(state.assets,key),undefined);
  approve(state,key,2);approve(state,key,1);
  assert.equal(selected(state.assets,key).version,1);
});

test('GitHub round trip with real local Git objects preserves other films, blocks public pushes and conflicts',async t=>{
  const dir=temp(t),local=gameGitFixture(path.join(dir,'git'),p=>/^(studio.json|movies.json|movies\/)/.test(p));
  t.after(()=>local.restore());
  const {repository,branch}=local.target;
  local.git('branch',branch);
  const client=createGithubClient({token:'fake-movie-token'});
  const env={MOVIE_REPOSITORY:repository,MOVIE_BRANCH:branch};
  const gh=movieGithub({clientFor:async()=>client,env});
  const publicRepo=movieGithub({clientFor:async()=>({...client,repository:async()=>({full_name:repository,private:false})}),env});
  const g=createMovie(sampleMovie()),store=storeAt(dir);
  ingest(store,g,'image-SH1',png());approve(g,'image-SH1');
  ingest(store,g,'image-SH1',png(32));
  await assert.rejects(publicRepo.push('l',g,false),/สาธารณะ/);
  g.git=await gh.push('l',g,false);
  assert.equal(g.git.commit,local.head());
  const other=createMovie(emptyMovie('second','อีกเรื่อง'));
  await gh.push('l',other,false);
  const state=await gh.pull('l',g.pid);
  assert.deepEqual(state.movie,g.movie);
  assert.equal(state.assets['image-SH1'].versions.length,1);
  assert.equal((await gh.snapshot('l')).movies.length,2);
  state.movie.story='ฉบับแก้ไข';
  await gh.push('l',state,false);
  g.movie.story='obsolete';
  await assert.rejects(gh.push('l',g,false),/GitHub เปลี่ยน/);
  assert.equal((await gh.pull('l',other.pid)).movie.title,'อีกเรื่อง');
});

test('owner HTTP routes enforce revisions, isolate film bytes and keep drafts out of archives',async t=>{
  const dir=temp(t);
  Object.assign(process.env,{NODE_ENV:'test',STORAGE_DRIVER:'file',DATA_DIR:dir,LOCAL_WORKSPACE_DIR:path.join(dir,'workspaces'),
    ADMIN_PASSWORD:'movie-test-pw',SESSION_SECRET:'session-secret'.repeat(3),GITHUB_TOKEN:''});
  const {app}=await import('../server.js');
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>server.close());
  let cookie='';
  const call=(route,body)=>fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{headers:{cookie,'content-type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'},
    method:body?'POST':'GET',body:Buffer.isBuffer(body)?body:JSON.stringify(body)});
  assert.equal((await call('movies')).status,401);
  const login=await call('auth/admin/login',{password:process.env.ADMIN_PASSWORD});
  cookie=login.headers.get('set-cookie').split(';')[0];
  for (const id of ['abc','def']) assert.equal((await call('movies',{movie:emptyMovie(id,id)})).status,200);
  const api='movies/abc';
  assert.equal((await call(api,{op:'save',revision:0})).status,409);
  const upload=await call(api+'/upload/image-SH1?revision=1&ext=png',png());
  assert.equal(upload.status,200,await upload.clone().text());
  assert.equal((await call('movies/def/file/image-SH1/1')).status,400);
  assert.equal((await call(api+'/file/image-SH1/1')).status,200);
  assert.equal((await call(api,{op:'verify',revision:2})).status,400);
  assert.equal((await call(api,{op:'approve',revision:2,asset:'image-SH1',version:1})).status,200);
  assert.equal((await (await call(api,{op:'verify',revision:3})).json()).verified,true);
  assert.equal((await call(api+'/archive')).headers.get('content-type'),'application/zip');
});

test('real FFmpeg cut with Thai captions, audio mix, stale warning and MP4 export',async t=>{
  if (spawnSync('ffmpeg',['-version']).status!==0) return t.skip('FFmpeg unavailable');
  const dir=temp(t),store=storeAt(dir),env={DATA_DIR:dir};
  const g=createMovie(emptyMovie('film','หนัง'));
  const clip=path.join(dir,'clip.mp4'),audio=path.join(dir,'voice.wav');
  execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','color=c=teal:s=320x180:r=24:d=1','-c:v','libx264',clip]);
  execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','1',audio]);
  shots(g.movie)[0].seconds=1;Object.assign(g.movie.timeline[0],{fade:0.1,caption:'สวัสดี'});
  ingest(store,g,'image-SH1',png());approve(g,'image-SH1');
  const bytes=readFileSync(clip);
  ingest(store,g,'video-SH1',bytes,'mp4');
  change(g,{op:'approve',asset:'video-SH1',version:1,hash:digest(bytes),width:320,height:180,seconds:1});
  ingest(store,g,'sound-SH1',readFileSync(audio),'wav');approve(g,'sound-SH1');
  ingest(store,g,'image-SH1',png(42));approve(g,'image-SH1',2);
  assert.ok(outdated(g.assets,'SH1'));
  assert.throws(()=>renderPlan(g,240),/อนุมัติ/);
  approve(g,'image-SH1');
  g.render=renderPlan(g,240);
  store.update('l',g.pid,()=>g);
  await renderStep({store,env,scrub:String},'l',g.pid);
  const state=store.read('l',g.pid);
  assert.ok(state.exports.length,state.render?.error);
  const result=outputFile(env,'l',g.pid,state.exports[0].id);
  const streams=JSON.parse(execFileSync('ffprobe',['-loglevel','error','-show_streams','-of','json',result])).streams;
  assert.equal(streams[0].height,240);assert.equal(streams[1].codec_name,'aac');
});

test('Weha resumes the saved video job after reconnect and sends the approved frame only once',async t=>{
  const dir=temp(t),store=storeAt(dir),g=createMovie(emptyMovie('reconnect','ภาคต่อ'));
  const shot=shots(g.movie)[0];
  shot.videoPrompt='Wind through pines';
  const frame=png(37);
  ingest(store,g,'image-SH1',frame);approve(g,'image-SH1');
  g.models.video={model:'wan-2.2-i2v-a14b'};
  g.checked=await verifyImages(store,'l',g);
  change(g,{op:'generate',batch:'video'});
  store.update('l',g.pid,()=>g);
  const requests=[];
  let polls=0;
  const fetchImpl=async(url,init)=>{
    switch (new URL(url).pathname) {
      case '/v1/capabilities':return Response.json({object:'bridge.capabilities',protocol:'ai-code-chat.image-jobs.v1',image_jobs:{version:1}});
      case '/v1/models':return Response.json({data:[{id:'wan-2.2-i2v-a14b',kind:'video',max_seconds:6}]});
      case '/v1/diagnostics':return Response.json({queue:{freeSlots:1}});
      case '/v1/videos':requests.push(init.body);return Response.json({id:'clip1',status:'queued'});
      case '/v1/videos/clip1':
        if (!polls++) throw Error('network temporarily offline');
        return Response.json({id:'clip1',status:'in_progress'});
      default:throw Error('unexpected request');
    }
  };
  for (let i=0;i<2;i++) {
    const queue=gameQueue({store,fetchImpl,namespace:'fixture',reviewOutputs:true,versionMetadata:versionInfo,
      providerFor:async(l,m)=>({...m,type:'openai',gpuEndpoint:true,key:'test-only',base:'https://fixture.local/v1'})});
    await queue.step('l',g.pid);
  }
  const state=store.read('l',g.pid);
  assert.equal(requests.length,1,JSON.stringify(state.jobs));
  assert.equal(requests[0].get('model'),'wan-2.2-i2v-a14b');
  assert.equal(requests[0].get('size'),'1280x720');
  assert.equal(requests[0].get('seconds'),'6');
  assert.deepEqual(Buffer.from(await requests[0].get('input_reference').arrayBuffer()),frame);
  assert.equal(state.jobs[0].remote.id,'clip1');
  assert.equal(state.jobs[0].remote.remoteStatus,'in_progress');
  assert.equal(polls,2);
  ingest(store,g,'image-SH1',png(40));approve(g,'image-SH1',2);
  assert.equal(g.checked,undefined);
  assert.equal(g.jobs[0].status,'Cancelled');
});
