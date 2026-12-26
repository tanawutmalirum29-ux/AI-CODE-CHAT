// Test-only adapter. Use real Git objects, commits and refs in a disposable
// repository. Emulate just the REST calls made by our normal GitHub client.
// There is no account, token exchange, push or real pull request here.
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import assert from 'node:assert/strict';

export function gameGitFixture(repo,acceptPath=path=>path.startsWith('game/')) {
  mkdirSync(repo);
  const run=(args,input)=>execFileSync('git',args,{cwd:repo,input,stdio:['pipe','pipe','pipe'],maxBuffer:16*1024*1024});
  const git=(...args)=>run(args).toString().trim();
  git('init','-q','--initial-branch=main');
  git('config','user.name','Local game test');
  git('config','user.email','game@example.invalid');
  git('commit','--allow-empty','-qm','Start local test repository');
  const target={repository:'example/game',branch:'game/story',base:'main'};
  const prefix='/repos/'+target.repository;
  const ref='refs/heads/'+target.branch;
  const pulls=[];
  const resolve=branch=>{
    assert.ok([target.branch,target.base].includes(branch)||/^[0-9a-f]{40}$/.test(branch));
    try {return git('rev-parse','--verify',branch+'^{commit}');} catch {return null;}
  };
  const missing=()=>Response.json({message:'Not Found'},{status:404});
  const fetchImpl=async(url,{method,body})=>{
    const u=new URL(url),path=decodeURIComponent(u.pathname);
    assert.equal(u.origin,'https://api.github.com');
    assert.ok(path===prefix||path.startsWith(prefix+'/'));
    const route=path.slice(prefix.length),data=body?JSON.parse(body):null;
    const ok=value=>Response.json(value,{status:method==='POST'?201:200});
    if (method==='GET') {
      if (!route) return ok({full_name:target.repository,default_branch:'main',private:true});
      if (route==='/pulls') {
        assert.equal(u.searchParams.get('head'),'example:'+target.branch);
        assert.equal(u.searchParams.get('base'),target.base);return ok(pulls);
      }
      if (route==='/git/ref/heads/'+target.branch) {
        const sha=resolve(target.branch);return sha?ok({object:{sha}}):missing();
      }
      if (route.startsWith('/commits/') && route.endsWith('/check-runs')) {
        assert.equal(route,'/commits/'+resolve(target.branch)+'/check-runs');
        return ok({total_count:1,check_runs:[{name:'local fixture',status:'completed',conclusion:'success'}]});
      }
      if (route.startsWith('/commits/')) {
        const sha=resolve(route.slice('/commits/'.length));
        return sha?ok({sha,commit:{tree:{sha:git('rev-parse',sha+'^{tree}')}}}):missing();
      }
      if (route.startsWith('/git/commits/')) {
        const sha=resolve(route.split('/').at(-1));
        return ok({sha,tree:{sha:git('rev-parse',sha+'^{tree}')}});
      }
      if (route.startsWith('/git/trees/')) {
        const args=['ls-tree','-lz',...(u.searchParams.has('recursive')?['-r','-t']:[]),route.split('/').at(-1)];
        const tree=run(args).toString().split('\0').filter(Boolean).map(line=>{
          const [meta,path]=line.split('\t'),[mode,type,sha,size]=meta.trim().split(/\s+/);
          return {mode,type,sha,size:Number(size)||0,path};
        });
        return ok({tree,truncated:false});
      }
      if (route.startsWith('/git/blobs/')||route.startsWith('/contents/')) {
        const sha=route.startsWith('/contents/')?
          git('rev-parse',resolve(u.searchParams.get('ref'))+':'+route.slice('/contents/'.length)):route.split('/').at(-1);
        return ok({sha,type:'file',encoding:'base64',content:run(['cat-file','blob',sha]).toString('base64')});
      }
    }
    if (method==='POST') {
      if (route==='/git/blobs') {
        assert.equal(data.encoding,'base64');
        return ok({sha:run(['hash-object','-w','--stdin'],Buffer.from(data.content,'base64')).toString().trim()});
      }
      if (route==='/git/trees') {
        git('read-tree',data.base_tree);
        for (const entry of data.tree) {
          assert.ok(acceptPath(entry.path));
          if (entry.sha) git('update-index','--add','--cacheinfo',entry.mode,entry.sha,entry.path);
          else git('update-index','--force-remove','--',entry.path);
        }
        return ok({sha:git('write-tree')});
      }
      if (route==='/git/commits') {
        assert.equal(data.parents.length,1);
        return ok({sha:git('commit-tree',data.tree,'-p',data.parents[0],'-m',data.message)});
      }
      if (route==='/git/refs') {
        assert.equal(data.ref,ref);git('update-ref',ref,data.sha,'0'.repeat(40));return ok({object:{sha:data.sha}});
      }
      if (route==='/pulls') {
        assert.equal(data.head,target.branch);assert.equal(data.base,target.base);
        pulls.push({...data,number:pulls.length+1});return ok(pulls.at(-1));
      }
    }
    if (method==='PATCH' && route==='/git/refs/heads/'+target.branch) {
      assert.equal(data.force,false);
      git('update-ref',ref,data.sha,git('rev-parse',data.sha+'^'));return ok({object:{sha:data.sha}});
    }
    throw Error('Unexpected local REST fixture call '+method+' '+route);
  };
  // Install only in disposable test processes. All GitHub requests stay local.
  const original=globalThis.fetch;
  globalThis.fetch=(url,init)=>new URL(url).hostname==='api.github.com'?fetchImpl(url,init):original(url,init);
  return {target,pulls,git,head:()=>resolve(target.branch),restore:()=>{globalThis.fetch=original;}};
}
