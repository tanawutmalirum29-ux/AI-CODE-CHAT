import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { saveR2, readStoredMedia } from '../studio-r2.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mOsWHCCgYGBiYGBgYGBAQAWWgHks5ChOwAAAABJRU5ErkJggg==','base64');
const hash=data=>createHash('sha256').update(data).digest('hex');
const url=process.env.CF_FREE_TEST_DATABASE_URL;

function binding() {
  const objects=new Map(),calls=[];
  return {objects,calls,async fetch(url,opts) {
    const {method,body}=opts;
    calls.push(method);
    if(this.offline)return new Response(null,{status:this.offline});
    if(method==='PUT'){
      const sha256=hash(body);
      assert.ok(url.endsWith('/'+sha256));
      assert.equal(opts.headers['x-studio-size'],String(body.length));
      assert.equal(opts.headers['content-type'],'image/png');
      objects.set(url,Buffer.from(body));
      return Response.json({sha256:this.badReceipt?'incorrect':sha256,size:body.length});
    }
    if(method==='DELETE'){objects.delete(url);return new Response(null,{status:204});}
    const data=objects.get(url);
    if(!data)return new Response(null,{status:404});
    return new Response(this.damaged?Buffer.alloc(data.length):data,{headers:{
      'content-length':String(data.length),'content-type':'image/png','x-studio-sha256':hash(data)
    }});
  }};
}

test('R2 requires an owner-scoped key, validated bytes, a binding and a verified write receipt',async()=>{
  const owner=hash('fixture').slice(0,32),path='studio/'+owner+'/'+randomUUID()+'.png';
  const service=binding(),db={query:()=>assert.fail('a failed write cannot publish an index row')};
  await assert.rejects(saveR2(db,service,owner,path.replace(owner,'a'.repeat(32)),png),{code:'STUDIO_R2_INTEGRITY'});
  await assert.rejects(saveR2(db,service,owner,path,Buffer.from('invalid')),{code:'STUDIO_R2_INTEGRITY'});
  await assert.rejects(saveR2(db,null,owner,path,png),{code:'STUDIO_R2_BINDING'});
  assert.deepEqual(service.calls,[]);
  service.badReceipt=true;
  await assert.rejects(saveR2(db,service,owner,path,png),{code:'STUDIO_R2_INTEGRITY'});
  for (const [status,code] of [[507,'STUDIO_R2_FULL'],[503,'STUDIO_R2_UNAVAILABLE'],[403,'STUDIO_R2_BINDING']]) {
    service.offline=status;
    await assert.rejects(saveR2(db,service,owner,path,png),{code,retryable:status===503});
  }
});

test('R2 migration is owner-scoped, bounded, repeatable and reversible without altering history', {skip:!url,timeout:30000}, async t=>{
  assert.equal(new URL(url).hostname,'127.0.0.1');
  process.env.CLOUDFLARE_WORKER='1';
  process.env.CF_LOCAL_TEST='1';
  const {workerRequest,studioStorage,workerStudioUpload}=await import('../worker-runtime.mjs');
  const service=binding(),env={DATABASE_URL:url+'?sslmode=disable',STUDIO_STORAGE:'r2',IMAGE_VAULT:service};
  const db=new pg.Client({connectionString:url});
  await db.connect();
  t.after(()=>db.end());
  const login='r2-test-'+randomUUID(),owner=hash(login).slice(0,32);
  const prefix='studio/'+owner+'/',manga='manga/'+owner+'/';
  const op=fn=>workerRequest(async()=>Response.json(await fn()),env);
  const stats=(action='status',offset=0)=>op(()=>studioStorage(login,action,offset));
  const success=async response=>{
    const row=await response.json();
    assert.equal(response.status,200,JSON.stringify(row));
    return row;
  };
  assert.equal((await success(await stats())).r2Files,0);
  const originals=new Map([
    [prefix+'state.json',Buffer.from(JSON.stringify({ownerLogin:login,threads:[{id:randomUUID()}],items:[],uploads:[]}))],
    [manga+'state.json',Buffer.from('{"projects":[]}')],
    [manga+'projects/'+randomUUID()+'/media/'+randomUUID()+'.png',png],
    [prefix+'unrecognized.bin',Buffer.from('keep me')]
  ]);
  for(let i=0;i<7;i++)originals.set(prefix+randomUUID()+'.png',png);
  for(const [path,bytes] of originals)await db.query('insert into cf_original_media_files values($1,$2,$3)',[owner,path,bytes]);
  assert.equal((await success(await stats())).remaining,8);
  assert.deepEqual(service.calls,[]);
  assert.equal((await stats('verify',-1)).status,400);
  service.damaged=true;
  assert.equal((await (await stats('migrate')).json()).code,'STUDIO_R2_INTEGRITY');
  assert.equal((await success(await stats())).r2Files,0);
  service.damaged=false;
  const first=await success(await stats('migrate'));
  assert.equal(first.processed,6);
  assert.equal(first.remaining,2);
  assert.equal(first.unrecognizedFiles,1);
  const second=await success(await stats('migrate'));
  assert.equal(second.remaining,0);
  assert.equal(second.r2Files,8);
  assert.equal(second.r2Bytes,8*png.length);
  assert.equal((await success(await stats('migrate'))).processed,0);
  assert.equal(service.objects.size,8);
  const part=await success(await stats('verify'));
  assert.equal(part.next,6);
  assert.equal((await success(await stats('verify',part.next))).processed,2);
  assert.equal((await success(await op(()=>studioStorage('other-'+login)))).r2Files,0);
  const oldPath=[...originals.keys()].at(-1);
  service.damaged=true;
  assert.deepEqual(await readStoredMedia(db,service,owner,oldPath),png);
  assert.equal((await stats('verify')).status,502);
  service.damaged=false;
  const rows=async()=>new Map((await db.query('select path,data from cf_original_media_files where owner=$1',[owner])).rows.map(r=>[r.path,r.data]));
  assert.deepEqual(await rows(),originals);
  const record={size:png.length,name:'test.png',mime:'image/png',uploadRequestId:randomUUID(),uploadFingerprint:hash(png)};
  const put=()=>op(()=>workerStudioUpload(login,record,'png',png));
  service.offline=507;
  assert.equal((await put()).status,507);
  assert.deepEqual(await rows(),originals);
  service.offline=0;
  const [a,b]=await Promise.all([put(),put()]);
  const uploaded=await success(a);
  assert.deepEqual(await success(b),uploaded);
  assert.equal((await success(await stats())).r2Files,9);
  const path=prefix+uploaded.id+'.png';
  assert.equal((await rows()).has(path),false,'new images live only in R2');
  assert.deepEqual(await readStoredMedia(db,service,owner,path),png);
  const before=service.calls.length;
  await assert.rejects(readStoredMedia(db,service,owner,path,png.length-1),{code:'STUDIO_INPUT_LIMIT'});
  assert.equal(service.calls.length,before,'the input budget is enforced before fetching bytes');
  service.damaged=true;
  await assert.rejects(readStoredMedia(db,service,owner,path),{code:'STUDIO_R2_INTEGRITY'});
  assert.ok(!service.calls.includes('DELETE'));
});
