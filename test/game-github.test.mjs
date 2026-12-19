import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {station} from '../public/game-station.mjs';
import {newGame,command} from '../game-project.mjs';
import {gameGithub} from '../game-github.mjs';
import {digest} from '../game-store.mjs';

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
