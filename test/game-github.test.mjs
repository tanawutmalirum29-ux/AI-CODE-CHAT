import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {station} from '../public/game-station.mjs';
import {newGame,command} from '../src/game/game-project.mjs';
import {gameGithub} from '../src/game/game-github.mjs';
import {digest} from '../src/game/game-store.mjs';

function setup(){
  let g=newGame('p'),head='a'.repeat(40),commits=0,prs=0;
  const bytes=Buffer.from('from asset library');
  const target={repository:'owner/game',branch:'story',base:'main'};
  const permissions={edit:true,push:true,upload:true,read:true,pr:true};
  const send=a=>command(g,{revision:g.revision,...a});
  send({op:'configure',target,permissions,mode:'auto'});
  send({op:'save',...station()});
  g.assets['mina-calm']={kind:'image',selected:1,versions:[{version:1,approved:true,mime:'image/png',hash:digest(bytes)}]};
  const store={read:()=>structuredClone(g),update:(l,p,f)=>{g=f(structuredClone(g));return store.read();},bytes:()=>bytes};
  const tree=new Map();
  const gh={
    repository:()=>({full_name:target.repository}),
    tree:()=>({sha:head,entries:[...tree].map(([path,data])=>({path,type:'blob',mode:'100644',
      sha:createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex')}))}),
    readFile:(r,{path})=>({content:tree.get(path).toString()}),
    async commitFiles(repo,{base_sha,files,branch}){
      assert.equal(base_sha,head);assert.equal(repo,target.repository);assert.equal(branch,target.branch);
      if(gh.fail) throw Error('upload failed');
      for(const f of files)if(f.delete)tree.delete(f.path);else tree.set(f.path,Buffer.from(f.content,f.base64?'base64':'utf8'));
      head=String(++commits).repeat(40);
      if(gh.disconnect)throw Error('lost reply');
      return {commit:head};
    },
    request:(m,path)=>({data:m==='POST'?{number:++prs}:prs?[{number:prs}]:[]})
  };
  const api=gameGithub({store,clientFor:()=>gh});
  const publish=()=>api.publish('owner','p',store.read(),{pr:true});
  return {gh,send,tree,store,publish,api,counts:()=>[commits,prs]};
}
test('upload retry, lost commit reply, verified rename with shared external references and same PR',async()=>{
  const f=setup();
  f.gh.fail=true;await assert.rejects(f.publish(),/upload/);
  f.gh.fail=false;f.gh.disconnect=true;await assert.rejects(f.publish(),/lost/);
  f.gh.disconnect=false;await f.publish();
  assert.deepEqual(f.counts(),[1,1]);
  const path='assets/characters/mina-calm.png';
  assert.equal(f.tree.get('game/'+path).toString(),'from asset library');
  f.tree.set('game/preload.js',Buffer.from('load("'+path+'")'));
  f.send({op:'rename',asset:'mina-calm',path:'assets/new.png'});
  await f.publish();
  assert.equal(f.tree.get('game/preload.js').toString(),'load("assets/new.png")');
  assert.equal(f.tree.has('game/'+path),false);
  assert.deepEqual(f.counts(),[2,1]);
  f.tree.set('game/index.html',Buffer.from('someone else'));
  await assert.rejects(f.publish(),{status:409});
  assert.equal(f.tree.get('game/index.html').toString(),'someone else');
});
test('game tool scope enforces repository, branch, generic requests and latest permissions',async()=>{
  const f=setup(),g=f.store.read();
  for(const [name,args] of [['github_tree',{repository:'another/game'}],['github_request',{path:'pulls/1/merge',method:'PUT'}],
    ['github_commit_files',{branch:'main'}],['github_commit_files',{files:[{path:'game/../x.js'}]}]])
    await assert.rejects(f.api.tool('owner','p',g,name,args),{status:403});
  f.send({op:'configure',mode:'auto',target:g.target,permissions:{read:true}});
  await assert.rejects(f.api.publish('owner','p',g),{status:403});
});

test('import pinned Git blobs into a blank project without trusting remote code or settings',async()=>{
  const {encode}=await import('fast-png');
  const {gameFiles}=await import('../src/game/game-export.mjs');
  const {bindVersion}=await import('../src/game/game-queue.mjs');
  const f=setup();
  const original=f.store.read(),png=Buffer.from(encode({width:2,height:2,channels:4,data:new Uint8Array(16)}));
  original.assets['mina-calm'].versions[0].hash=digest(png);
  original.assets['mina-calm'].versions[0].version=4;
  original.assets['mina-calm'].selected=4;
  for (const file of await gameFiles({bytes:()=>png},'owner',original)) f.tree.set(file.path,file.bytes);
  f.tree.set('game/game.js',Buffer.from('throw Error("custom")'));
  f.gh.request=async(m,path)=>{
    const file=f.gh.tree().entries.find(e=>path.endsWith(e.sha));
    return {data:{content:f.tree.get(file.path).toString('base64'),encoding:'base64'}};
  };
  const local=newGame('empty');
  local.target=original.target;
  f.store.update('owner','empty',()=>local);
  f.store.bytes=()=>png;f.store.saveBytes=()=>digest(png);
  const restored=await f.api.restore('owner','empty',f.store.read());
  assert.equal(restored.assets['mina-calm'].selected,4);
  assert.equal(restored.git.files['game/game.js'],undefined);
  assert.deepEqual(restored.story,original.story);
  assert.equal(restored.mode,'plan');
  assert.equal(bindVersion(restored,original.plans[1],{hash:digest(png)},true),5);
  await assert.rejects(f.api.restore('owner','empty',f.store.read()),{status:409});
});

test('refresh HEAD on a known race, preserve unrelated files and stop on an edited managed path',async()=>{
  const f=setup(),original=f.gh.commitFiles;
  await f.publish();
  let attempts=0;
  f.gh.commitFiles=async(repo,request)=>{
    if (++attempts===1) {
      await original(repo,{...request,files:[{path:'other.txt',content:'unrelated'}]});
      throw Object.assign(Error('updated'),{code:'HEAD_CHANGED'});
    }
    return original(repo,request);
  };
  f.send({op:'rename',asset:'mina-calm',path:'assets/portrait.png'});
  await f.publish();
  assert.equal(f.tree.get('other.txt').toString(),'unrelated');
  assert.equal(attempts,2);
  f.gh.commitFiles=async(repo,request)=>{
    await original(repo,{...request,files:[{path:'game/assets/portrait.png',content:'changed by owner'}]});
    throw Object.assign(Error('updated'),{code:'HEAD_CHANGED'});
  };
  f.send({op:'rename',asset:'mina-calm',path:'assets/calm.png'});
  await assert.rejects(f.publish(),{status:409});
  assert.equal(f.tree.get('game/assets/portrait.png').toString(),'changed by owner');
});
test('same bytes with distinct asset IDs use the correct path after a move',async()=>{
  const f=setup();
  f.store.update('owner','p',g=>{
    g.assets['station-rain']=structuredClone(g.assets['mina-calm']);return g;
  });
  await f.publish();
  f.tree.set('game/preload.js',Buffer.from('load("assets/characters/mina-calm.png")'));
  f.send({op:'rename',asset:'mina-calm',path:'assets/portrait.png'});
  await f.publish();
  assert.equal(f.tree.get('game/preload.js').toString(),'load("assets/portrait.png")');
});
test('safe GitHub status requests stay pinned and exclude unrelated jobs',async()=>{
  const f=setup();
  await f.publish();
  const g=f.store.read();
  let query;
  f.gh.request=async(m,path,opts)=>{query=opts?.query;return {data:{head_sha:'unrelated'}};};
  await f.api.tool('owner','p',g,'github_request',{path:'commits',query:{sha:'main'}});
  assert.equal(query.sha,'story');
  await assert.rejects(f.api.tool('owner','p',g,'github_request',{path:'commits/main'}),{status:403});
  await assert.rejects(f.api.tool('owner','p',g,'github_job_logs',{job_id:42}),{status:403});
});
