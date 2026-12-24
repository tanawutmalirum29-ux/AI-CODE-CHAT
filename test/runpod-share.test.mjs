import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {createSharePool,registerShareWorker,registerShareAdmin} from '../runpod-share.mjs';
import {shareProfiles} from '../public/share-profiles.mjs';
import {shareCommand} from '../public/runpod-share-ui.mjs';

const prompt={kind:'chat',prompt:'say hello',allowExternal:true};
const jpeg='data:image/jpeg;base64,/9j/2Q==';
const denied=(fn,shareStatus)=>assert.throws(fn,{shareStatus});
function pool() {
  let time=100;
  const p=createSharePool({now:()=>time,longPoll:60});
  const act=(key,action,params={})=>p.worker(key,'fixture',{action,...params});
  const join=(key,profile='qwen4')=>act(key,'join',{profile,consent:true});
  return {p,join,act,tick:ms=>time+=ms};
}

test('only explicitly shared input is routed to matching profiles, with no provider options',async()=>{
  const {p,join,act}=pool();
  denied(()=>act('a','join',{profile:'qwen4'}),400);
  denied(()=>join('a','evil'),400);
  const peer=join('a');
  assert.deepEqual(join('a'),peer);
  denied(()=>join('a','duo'),409);
  denied(()=>p.submit({...prompt,allowExternal:false}),400);
  denied(()=>p.submit({...prompt,prompt:' '}),400);
  denied(()=>p.submit({...prompt,profile:'duo'}),409);
  denied(()=>p.submit({...prompt,kind:'image'}),409);
  denied(()=>p.submit({...prompt,kind:'vision',images:['file:///etc/hosts']}),400);
  denied(()=>p.submit({...prompt,kind:'swap',images:[jpeg,jpeg]}),400);
  denied(()=>p.submit({...prompt,kind:'tool'}),400);
  const receipt=p.submit({...prompt,system:'private',messages:[{}],tools:[{}],url:'https://example.invalid',apiKey:'secret'});
  assert.equal(receipt.peer,peer.id);
  const task=await act('a','poll');
  assert.deepEqual(task,{id:receipt.id,action:'run',kind:'chat',prompt:'say hello',profile:'',images:[],faceConsent:false});
  denied(()=>act('a','poll'),409);
  denied(()=>p.submit(prompt),409);
  join('b');
  denied(()=>p.result('b',task.id,Buffer.from('fake')),409);
  denied(()=>act('b','fail',{id:task.id}),409);
  denied(()=>act('b','beat',{id:task.id}),409);
  assert.equal(p.read(task.id).status,'running');
  p.result('a',task.id,Buffer.from('hi'));
  denied(()=>p.result('a',task.id,Buffer.from('twice')),409);
  assert.equal(p.read(task.id).bytes.toString(),'hi');
  assert.equal(p.list().length,2);
  assert.deepEqual(Object.keys(p.list()[0]).sort(),['ago','busy','id','profile']);
});

test('Phukan accepts text on existing image workers and routes photos only to edit-capable workers',async()=>{
  const {p,join,act}=pool();
  const direct={...prompt,kind:'image',profile:'image'};
  const edit={...direct,images:[jpeg],useReference:true};
  join('old','image');
  denied(()=>p.submit(edit),409);
  denied(()=>p.submit({...edit,images:[]}),400);
  denied(()=>p.submit({...edit,profile:'duo'}),400);
  denied(()=>p.submit({...edit,maliTurn:true}),400);
  const {id}=p.submit(direct);
  assert.equal((await act('old','poll')).id,id);
  const image=Buffer.from('ffd8ffd9','hex');
  p.result('old',id,image);
  assert.deepEqual(p.read(id).bytes,image);
  act('new','join',{profile:'image',consent:true,imageEdit:true});
  assert.equal(p.list().filter(w=>w.imageEdit).length,1);
  const second=p.submit(edit), task=await act('new','poll');
  assert.equal(second.id,task.id);
  assert.deepEqual(task.images,[jpeg]);
  assert.equal(task.maliTurn,undefined);
  p.result('new',second.id,image);
  assert.deepEqual(p.read(second.id).bytes,image);
});

test('Mali image chat only goes to capable duo workers and text replies never become images',async()=>{
  const {p,join,act}=pool();
  const turn={...prompt,kind:'image',profile:'duo',maliTurn:true};
  join('legacy','duo');
  denied(()=>p.submit(turn),409);
  denied(()=>p.submit({...turn,kind:'chat'}),400);
  denied(()=>p.submit({...turn,profile:''}),400);
  act('new','join',{profile:'duo',consent:true,maliTurn:true});
  const edit={...turn,useReference:true,images:[jpeg]};
  for(const invalid of [{images:[]},{images:[jpeg,jpeg]},{images:['https://example.org/ref']},
    {profile:'image'},{allowExternal:false},{useReference:false},{maliTurn:false}])
    denied(()=>p.submit({...edit,...invalid}),400);
  const {id}=p.submit({...edit,name:'private.jpg',messages:['secret'],tools:['run']});
  const task=await act('new','poll');
  assert.equal(task.maliTurn,true);
  assert.equal(task.useReference,true);
  assert.deepEqual(task.images,[jpeg]);
  assert.equal(task.name,undefined);
  assert.equal(task.tools,undefined);
  assert.equal(task.messages,undefined);
  act('new','beat',{id,stage:'planning'});
  assert.equal(p.read(id).stage,'planning');
  const answer=reply=>Buffer.from(JSON.stringify({reply,apiKey:'discard'})+'\n');
  p.result('new',id,answer('สวัสดี'));
  const row=p.read(id);
  assert.equal(row.reply,'สวัสดี');
  assert.equal(row.status,'done');
  assert.equal(row.bytes,undefined);
  assert.equal(row.apiKey,undefined);
  denied(()=>p.result('new',id,answer('again')),409);
  for(const bad of [answer(' '),answer('a'.repeat(6001)),Buffer.concat([answer('text'),Buffer.from('ffd8ff','hex')])]){
    const job=p.submit(turn);
    await act('new','poll');
    denied(()=>p.result('new',job.id,bad),422);
  }
  const image=p.submit({...turn,maliTurn:false});
  await act('legacy','poll');
  denied(()=>p.result('legacy',image.id,answer('only text')),422);
});

test('concurrent polls get one job per worker, take turns and wake on revoke',async()=>{
  const {p,join,act}=pool();
  const a=join('a','duo'),b=join('b','duo');
  const first=act('a','poll'),second=act('b','poll');
  denied(()=>act('a','poll'),409);
  assert.equal(p.submit(prompt).peer,a.id);
  const job=await first;
  p.result('a',job.id,Buffer.from('hi'));
  assert.equal(p.submit(prompt).peer,b.id);
  const other=await second;
  const image=p.submit({...prompt,kind:'image'});
  assert.equal(image.peer,a.id);
  denied(()=>p.submit(prompt),409);
  p.revoke(b.id);
  assert.equal(p.read(other.id).status,'failed');
  denied(()=>join('b'),403);
  denied(()=>p.result('b',other.id,Buffer.from('late')),403);
  const task=await act('a','poll');
  denied(()=>p.result('a',task.id,Buffer.from('<html>')),422);
  assert.equal(p.read(task.id).status,'failed');
  const last=act('a','poll');
  p.revoke(a.id);
  assert.equal((await last).action,'stop');
  assert.deepEqual(p.list(),[]);
});

test('deadlines, disconnects and lost deliveries never silently reassign work',async()=>{
  const {p,join,act,tick}=pool();
  join('a');
  const pending=p.submit(prompt);
  tick(45000);
  assert.equal(p.read(pending.id).status,'failed');
  const {id}=p.submit(prompt);
  await act('a','poll');
  for(let i=0;i<30;i++) {
    tick(59500);
    act('a','beat',{id});
  }
  tick(15001);
  assert.equal(p.read(id).status,'failed');
  tick(60000);
  assert.equal(p.list().length,0);
  denied(()=>act('a','poll'),410);
  join('b');
  const abandoned=p.submit(prompt);
  await act('b','poll');
  act('b','leave');
  assert.equal(p.read(abandoned.id).status,'failed');
  tick(300000);
  denied(()=>p.read(abandoned.id),404);
  join('c');
  assert.equal((await act('c','poll')).action,'wait');
  assert.equal(p.list()[0].busy,false);
});

test('custom context only accepts bounded numeric values for Mali commands',()=>{
  assert.match(shareCommand('duo','global',12288),/--local --context=12288 duo$/);
  assert.match(shareCommand('qwen4','',32768),/--context=32768 qwen4$/);
  assert.throws(()=>shareCommand('duo','','9000 && false'));
  assert.throws(()=>shareCommand('qwen4','',0));
  assert.doesNotMatch(shareCommand('video','',12288),/--context/);
  assert.match(shareCommand('coder48','local',32768),/--context=32768 coder48$/);
  assert.throws(()=>shareCommand('coder48','',65536));
});

test('README has exactly one combined command per profile matching the GPU page',()=>{
  const readme=readFileSync(new URL('../README.md',import.meta.url),'utf8');
  const listed=readme.split('\n').filter(line=>line.startsWith('curl ') && line.includes('--share'));
  for (const id of ['duo','qwen4','image','coder14','coder30','coder48','video','sulphur','hyperswap'])
    assert.equal(shareCommand(id,''),'curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr --local '+id);
  assert.deepEqual(listed.sort(),[...shareProfiles.keys()].map(profile=>shareCommand(profile,'')).sort());
});

test('all 9 installer choices generate allowlisted shell commands and accept their supported outputs',async()=>{
  assert.equal(shareProfiles.size,9);
  assert.deepEqual(shareProfiles.get('qwen4'),['มะลิ','chat','vision']);
  for (const id of ['14','32','vl','combo','mali4','mali4u','mali17','mali06']) {
    assert.throws(()=>shareCommand(id,''));
    denied(()=>pool().join('a',id),400);
  }
  for (const [profile,[,...kinds]] of shareProfiles) {
    const {p,join,act}=pool();
    join('a',profile);
    for (const storage of ['','local','network','global']) {
      const cmd=shareCommand(profile,storage);
      assert.match(cmd,/bootstrap\.sh \| bash -s -- --share --qr --local [a-z0-9]+$/);
      assert.ok(cmd.endsWith(' '+profile));
      assert.doesNotMatch(cmd,/--global|--network/);
    }
    for(const kind of kinds) {
      const images=kind==='vision'?[jpeg]:kind==='swap'?[jpeg,jpeg]:[];
      const {id}=p.submit({...prompt,kind,profile,faceConsent:true,images});
      assert.equal((await act('a','poll')).id,id);
      const bytes=kind==='video'?Buffer.from('0000ftypvideo'):['swap','image'].includes(kind)?Buffer.from('ffd8ffd9','hex'):Buffer.from('ok');
      if(profile==='duo' && kind==='image'){
        act('a','beat',{id,stage:'reviewing'});
        assert.equal(p.read(id).stage,'reviewing');
        const meta=Buffer.from(JSON.stringify({expanded:'a red fox',report:'สุนัขจิ้งจอกสีแดง',apiKey:'discard'})+'\n');
        p.result('a',id,Buffer.concat([meta,bytes]));
        assert.equal(p.read(id).report,'สุนัขจิ้งจอกสีแดง');
        assert.equal(p.read(id).apiKey,undefined);
        assert.deepEqual(p.read(id).bytes,bytes);
      } else p.result('a',id,bytes);
      assert.equal(p.read(id).status,'done');
    }
  }
  assert.throws(()=>shareCommand('$(echo bad)','global'));
  assert.throws(()=>shareCommand('image','global && env'));
});

test('HTTP rejects browser registration, unknown credentials, excessive joins and worker access to admin data',async t=>{
  const app=express(),{p}=pool();
  registerShareWorker(app,()=>p);
  registerShareAdmin(app,()=>p);
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/api/runpod/share';
  const headers={authorization:'Bearer '+'X'.repeat(43),'content-type':'application/json'};
  const call=async (h={},action='join')=>(await fetch(url+'/worker',{method:'POST',headers:{...headers,...h},
    body:JSON.stringify({action,profile:'qwen4',consent:true})})).status;
  assert.equal(await call({cookie:'sid=x'}),401);
  assert.equal(await call({origin:'https://example.com'}),401);
  assert.equal(await call({authorization:'Bearer short'}),401);
  assert.equal(await call({},'poll'),410);
  assert.equal(await call(),200);
  assert.equal((await fetch(url,{headers})).status,403);
  assert.equal((await fetch(url+'/jobs',{headers,method:'POST',body:JSON.stringify(prompt)})).status,403);
  assert.equal((await fetch(url+'/worker/result/unknown',{headers,method:'POST'})).status,409);
  for(let i=1;i<=12;i++) assert.equal(await call({authorization:'Bearer '+String(i).padStart(43,'a')}),i===12?429:200);
});

test('upload limits check ownership and separate text from media before reading a body',async()=>{
  const {p,join,act}=pool(), uploads=[];
  for(const key of ['a','b','c','d']) {
    join(key,'duo');
    const kind=key==='b'?'image':'chat';
    const {id}=p.submit({...prompt,kind});
    await act(key,'poll');
    denied(()=>p.startUpload('x',id),410);
    if(key==='d'){
      denied(()=>p.startUpload(key,id),429);
      uploads.shift().release();
    }
    const upload=p.startUpload(key,id);
    assert.equal(upload.text,kind==='chat');
    denied(()=>p.startUpload(key,id),409);
    uploads.push(upload);
  }
  for(const upload of uploads)upload.release();
});


test('duo options require an updated peer and cancellation waits for worker acknowledgement',async()=>{
  const {p,act}=pool();
  act('a','join',{profile:'duo',consent:true,maliTurn:true});
  const task={...prompt,profile:'duo',kind:'image',maliTurn:true,mode:'direct',review:false};
  denied(()=>p.submit(task),409);
  act('b','join',{profile:'duo',consent:true,maliTurn:true,paintOptions:true});
  denied(()=>p.submit({...task,mode:'arbitrary'}),400);
  const {id}=p.submit(task);
  const received=await act('b','poll');
  assert.equal(received.mode,'direct');
  assert.equal(received.review,false);
  assert.equal(p.cancel(id).status,'running');
  assert.equal(p.read(id).stage,'cleanup_pending');
  assert.equal(act('b','beat',{id}).action,'cancel');
  denied(()=>p.submit(task),409);
  act('b','fail',{id,cancelled:true});
  assert.equal(p.read(id).status,'cancelled');
  assert.ok(p.submit(task).id);
});

test('duo region jobs never go to a legacy worker or silently drop a mask',async()=>{
  const {p,act}=pool();
  const options={profile:'duo',consent:true,maliTurn:true,paintOptions:true};
  act('a','join',options);
  const task={...prompt,profile:'duo',kind:'image',maliTurn:true,mode:'focus',review:false,useReference:true,images:[jpeg]};
  const edit={...task,mode:'inpaint',mask:'data:image/png;base64,iVBORw0KGgo=',fictionalAdultOnly:true};
  denied(()=>p.submit(task),409);
  denied(()=>p.submit(edit),409);
  act('b','join',{...options,duoFocus:true});
  for(const bad of [{mask:jpeg},{mask:undefined},{mode:'direct'},{fictionalAdultOnly:false},{useReference:false,images:[]}])
    denied(()=>p.submit({...edit,...bad}),400);
  const {id}=p.submit(task);
  assert.equal((await act('b','poll')).mode,'focus');
  p.result('b',id,Buffer.from('{"reply":"selection"}\n'));
  p.submit(edit);
  const job=await act('b','poll');
  assert.equal(job.mask,edit.mask);
  assert.equal(job.fictionalAdultOnly,true);
});

test('only reported chat job stages cross the Share boundary and cancellation is confirmed by the same Pod',()=>{
  const {p,act}=pool();
  act('a','join',{profile:'duo',consent:true,chatJobs:true});
  const {id}=p.submit(prompt);
  assert.equal(act('a','poll').id,id);
  act('a','beat',{id,stage:'waiting_first'});
  assert.equal(p.read(id).stage,'waiting_first');
  act('a','beat',{id,stage:'private text'});
  assert.equal(p.read(id).stage,'waiting_first');
  assert.equal(p.cancel(id).status,'running');
  assert.equal(act('a','beat',{id}).action,'cancel');
  act('a','fail',{id,cancelled:true});
  assert.equal(p.read(id).status,'cancelled');
});
