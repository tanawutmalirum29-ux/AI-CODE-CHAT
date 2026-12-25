import test from 'node:test';
import assert from 'node:assert/strict';
import {encode} from 'fast-png';
import {gameQueue,inspectMedia,videoPlayback} from '../src/game/game-queue.mjs';
import {station} from '../public/game-station.mjs';
import {command,newGame,active} from '../src/game/game-project.mjs';
import {digest} from '../src/game/game-store.mjs';

const fixtureImage=(width,height)=>Buffer.from(encode({width,height,data:new Uint8Array(width*height*4).fill(165),channels:4}));
const png=fixtureImage(768,1024),bg=fixtureImage(1344,768);
// Structural fixture only. A real decoded WebM is exercised in Chromium.
function box(name,payload) {
  const bytes=Buffer.alloc(8+payload.length);
  bytes.writeUInt32BE(bytes.length);bytes.write(name,4);bytes.write(payload,8);return bytes;
}
const mp4=Buffer.concat([box('ftyp','isom'),box('moov','trakvideostsd'),box('mdat','samples')]);
export function fixture() {
  let g=newGame('p');
  const bytes=new Map(),calls=[],submitted=[];
  const store={
    read:()=>structuredClone(g),
    update:(l,p,f)=>{const next=f(structuredClone(g)); if(next)g=structuredClone(next);return next;},
    bytes:(l,p,h)=>bytes.get(h),saveBytes:(l,p,b)=>{bytes.set(digest(b),b);return digest(b);}
  };
  const providerFor=async(l,m)=>{
    remote.resolve?.(m);
    return {type:'openai',gpuEndpoint:true,base:'https://private.example/v1',model:m.model,key:'private-key'};
  };
  const remote={status:'completed',offline:false,disconnect:false};
  async function fetchImpl(url,init) {
    const route=new URL(url).pathname.slice(3);
    calls.push(route);
    if(remote.offline) throw Error('offline');
    if(route==='/capabilities')return Response.json({object:'bridge.capabilities',protocol:'ai-code-chat.image-jobs.v1',image_jobs:{version:1}});
    if(route==='/models')return Response.json({data:[{id:'qwen',kind:'image'},{id:'wan',kind:'video'}]});
    if(route==='/diagnostics') return Response.json({queue:{freeSlots:1}});
    const id='job-'+submitted.length;
    if(route==='/images/jobs'||route==='/videos') {
      submitted.push({key:init.headers['Idempotency-Key'],body:init.body,owner:init.headers['X-Bridge-Owner']});
      if(remote.disconnect) throw Error('lost after submit');
      return Response.json({id:'job-'+submitted.length,status:'queued'});
    }
    if(route.endsWith('/content'))return new Response(mp4);
    if(route.endsWith('/result')) {
      const body=submitted.at(-1).body;
      const image=typeof body==='string' && JSON.parse(body).size==='1344x768' && !remote.wrongSize ? bg : png;
      return Response.json({data:Array(remote.count||1).fill({b64_json:image.toString('base64')})});
    }
    if(route.includes('/jobs/') || route.includes('/videos/')) return Response.json({id,status:remote.status});
    throw Error('unexpected route '+route);
  }
  const q=gameQueue({store,providerFor,fetchImpl,namespace:'test'});
  const send=a=>command(g,{revision:g.revision,...a});
  const configure=(mode,image=true)=>send({op:'configure',mode,permissions:{image,video:true},models:{image:{providerId:'local',model:'qwen'},video:{providerId:'local',model:'wan'}}});
  return {send,configure,step:()=>q.step('l','p'),remote,calls,submitted,read:store.read,store};
}
test('two tabs, offline recovery, same-key lookup, cleanup, no billing and exact reference bytes',async()=>{
  const f=fixture();
  f.send({op:'save',...station(),produce:true});
  await f.step(); f.configure('review'); await f.step();
  assert.equal(f.calls.length,0);
  f.configure('auto'); f.remote.offline=true;await f.step();
  assert.equal(f.submitted.length,0);
  Object.assign(f.remote,{offline:false,disconnect:true,status:'cleanup_pending'});
  await Promise.all([f.step(),f.step()]);
  assert.equal(f.submitted.length,1);
  assert.equal(JSON.parse(f.submitted[0].body).n,1);
  assert.equal(f.submitted[0].key,active(f.read()).key);
  f.remote.disconnect=false;
  await f.step(); await f.step();
  assert.ok(f.calls.includes('/images/jobs/by-key/'+f.submitted[0].key));
  assert.equal(f.submitted.length,1);
  f.remote.status='completed';
  await f.step();await f.step();await f.step();
  assert.deepEqual(f.read().jobs.map(j=>j.status),['Completed','Completed','Completed']);
  assert.equal(new Set(f.submitted.map(s=>s.key)).size,3);
  const form=f.submitted[2].body;
  assert.equal(form.get('n'),'1');
  assert.deepEqual(Buffer.from(await form.get('image').arrayBuffer()),png);
  assert.doesNotMatch(f.calls.join(' '),/credit|balance|billing/);
  assert.equal(f.read().jobs[2].refs[0].version,1);
  assert.equal(f.read().jobs[2].refs[0].id,'mina-calm');
  assert.ok(f.calls.indexOf('/images/jobs/job-1/result')<f.calls.indexOf('/images/jobs',f.calls.indexOf('/images/jobs')+1));
});
test('cancel waits for terminal confirmation, late images after edits become unselected versions',async()=>{
  const f=fixture();
  f.configure('auto'); f.send({op:'save',...station(),produce:true});
  f.remote.status='processing'; await f.step();
  f.send({op:'job',action:'cancel',job:active(f.read()).id});
  f.remote.status='cleanup_pending';await f.step();await f.step();
  assert.equal(f.submitted.length,1);
  f.remote.status='cancelled';await f.step();
  assert.equal(f.read().jobs[0].status,'Cancelled');
  f.remote.status='processing';await f.step();
  const data=station();data.story.chapters[0].scenes[0].shots[0].text='edited';
  f.send({op:'save',...data});
  f.remote.status='completed';await f.step();
  assert.equal(f.read().jobs[1].status,'Review');
  assert.equal(f.read().assets['mina-calm'].selected,undefined);
  await f.step();assert.equal(f.submitted.length,2);
  f.send({op:'select',asset:'mina-calm',version:1});
  assert.equal(f.read().jobs[1].status,'Approved');
  assert.equal(f.read().jobs[2].status,'Ready');
});
test('video uses only ready image version and permission removal stops future jobs',async()=>{
  const f=fixture(), data=station();
  data.plans.splice(1,2,{kind:'video',id:'clip',path:'assets/clip.mp4',refs:['station-rain'],prompt:'Slow push in'});
  for(const scene of data.story.chapters[0].scenes)for(const s of scene.shots)s.assets=['clip'];
  f.configure('auto',false);f.send({op:'save',...data,produce:true});await f.step();
  assert.equal(f.calls.length,0);
  f.configure('auto');await f.step(); await f.step();
  assert.equal(f.submitted[1].body.get('input_reference').size,bg.length);
  assert.equal(f.read().assets.clip.selected,undefined);
  assert.equal(f.read().jobs[1].status,'Review');
  const verify=a=>f.store.update('l','p',g=>videoPlayback(g,{asset:'clip',version:1,hash:digest(mp4),...a}));
  assert.throws(()=>verify({hash:'wrong',decoded:true}),{status:409});
  verify({decoded:false});
  assert.equal(f.read().assets.clip.selected,undefined);
  verify({decoded:true,width:640,height:480,seconds:2});
  assert.equal(f.read().assets.clip.selected,1);
  assert.equal(f.read().assets.clip.versions[0].seconds,2);
  assert.throws(()=>inspectMedia(mp4.subarray(0,-1),data.plans[1]));
  assert.throws(()=>inspectMedia(png.subarray(0,40),data.plans[0]));
});

test('reject an extra image, keep the independent job runnable and filter scene context',async()=>{
  const f=fixture();
  f.configure('auto');f.send({op:'save',...station(),produce:true});
  f.remote.count=2;await f.step();
  assert.equal(f.read().jobs[0].status,'Failed');
  assert.equal(f.read().assets['station-rain'],undefined);
  assert.doesNotMatch(JSON.parse(f.submitted[0].body).prompt,/ผมบ๊อบ/);
  f.remote.count=1;await f.step();
  assert.equal(f.read().jobs[1].status,'Completed');
  assert.match(JSON.parse(f.submitted[1].body).prompt,/ผมบ๊อบ/);
});
test('a changed reference during rendering saves the old result for review',async()=>{
  const f=fixture();
  f.configure('auto');f.send({op:'save',...station(),produce:true});
  f.send({op:'generate',count:2,asset:'mina-calm'});
  for (const j of f.read().jobs.slice(-2)) f.send({op:'job',action:'first',job:j.id});
  await f.step();await f.step();await f.step();
  f.remote.status='processing';await f.step();
  assert.equal(active(f.read()).refs[0].version,2);
  f.send({op:'select',asset:'mina-calm',version:1});
  f.remote.status='completed';await f.step();
  assert.equal(f.read().jobs.at(-1).status,'Review');
});

test('an approved upload replaces pending missing-art requests but keeps explicit variations',async()=>{
  const f=fixture();
  f.send({op:'save',...station(),produce:true});
  f.send({op:'generate',asset:'station-rain',count:2});
  const {bindVersion}=await import('../src/game/game-queue.mjs');
  f.store.update('l','p',g=>{
    bindVersion(g,g.plans[0],{hash:f.store.saveBytes('l','p',png),...inspectMedia(png,g.plans[0])},false);
    return g;
  });
  f.send({op:'select',asset:'station-rain',version:1});
  f.configure('auto');
  assert.deepEqual(f.read().jobs.map(j=>j.status),['Cancelled','Ready','Waiting for Dependency','Ready','Ready']);
  await f.step();
  assert.equal(f.read().jobs[1].version,1);
  assert.equal(f.read().assets['station-rain'].versions.length,1);
});

test('reject a PNG whose decoded dimensions differ from the requested image',async()=>{
  const f=fixture();f.configure('auto');f.send({op:'save',...station(),produce:true});
  f.remote.wrongSize=true;await f.step();
  const g=f.read();
  assert.equal(g.jobs[0].status,'Failed');
  assert.match(g.jobs[0].reason,/1344x768/);
  assert.equal(g.assets['station-rain'],undefined);
});

test('permission withdrawn between reservation and POST prevents dispatch',async()=>{
  const f=fixture();f.configure('auto');f.send({op:'save',...station(),produce:true});
  let reads=0;
  f.remote.resolve=()=>{if (++reads===2) f.configure('auto',false);};
  await f.step();await f.step();
  assert.equal(f.submitted.length,0);
  assert.equal(f.read().machine,null);
  assert.equal(f.read().permissions.image,false);
});
test('a failed image provider does not block an independent text-to-video job',async()=>{
  const f=fixture(),draft=station();
  draft.plans.push({id:'clip',kind:'video',prompt:'Rain on glass',refs:[],path:'assets/clip.mp4'});
  f.configure('auto');f.send({op:'save',...draft,produce:true});
  f.remote.resolve=m=>{if (m.model==='qwen') throw Error('image offline');};
  await f.step();await f.step();
  assert.equal(f.submitted.length,1);
  assert.equal(f.submitted[0].body.get('model'),'wan');
  assert.equal(f.read().jobs[0].status,'Ready');
  assert.equal(f.read().jobs.at(-1).status,'Review');
});
test('explicitly queued three versions finish in order, one PNG per key',async()=>{
  const f=fixture();f.configure('auto');f.send({op:'save',...station()});
  f.send({op:'generate',asset:'mina-calm',count:3});
  for (let i=0;i<3;i++) {
    f.remote.status='processing';await Promise.all([f.step(),f.step()]);
    assert.equal(f.submitted.length,i+1);
    assert.equal(JSON.parse(f.submitted[i].body).n,1);
    f.remote.status='completed';await f.step();
    assert.equal(f.read().assets['mina-calm'].selected,i+1);
  }
  const jobs=f.read().jobs;
  assert.equal(new Set(jobs.map(j=>j.key)).size,3);
  assert.ok(jobs.slice(1).every((job,i)=>job.remote.submissionStartedAt>=jobs[i].finished));
});
