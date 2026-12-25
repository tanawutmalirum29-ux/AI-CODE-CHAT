import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

// Only the local, throwaway database provided by the Cloudflare CI job.
const url=process.env.CF_FREE_TEST_DATABASE_URL;
test('Worker Vault imports serialize briefly, retry safely and preserve unrelated media and live jobs', {skip:!url,timeout:30000}, async t=>{
  assert.equal(new URL(url).hostname,'127.0.0.1');
  process.env.CLOUDFLARE_WORKER='1';
  process.env.CF_LOCAL_TEST='1';
  const {workerRequest,prepareMedia}=await import('../src/runtime/worker-runtime.mjs');
  const {createStudio}=await import('../src/studio/studio.js');
  const env={DATABASE_URL:url+'?sslmode=disable'};
  const client=new pg.Client({connectionString:url});
  await client.connect();
  t.after(async()=>{await client.query('rollback');await client.end();});
  const login='fixture-'+randomUUID(),owner=createHash('sha256').update(login).digest('hex').slice(0,32);
  const key='studio/'+owner+'/state.json', other='manga/'+owner+'/fixture.png';
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mOsWHCCgYGBiYGBgYGBAQAWWgHks5ChOwAAAABJRU5ErkJggg==','base64');
  const job={id:randomUUID(),status:'running',bridgeJob:{id:randomUUID()}};
  const first=randomUUID(), second=randomUUID(), third=randomUUID();
  const lock='select pg_advisory_xact_lock(7426032,hashtext($1))';
  let downloads=0,etag='"fixture-1"';
  const studio=createStudio({dataDir:'/tmp/ai-code-chat',imageVaultService:{async fetch(url){
    assert.ok(url.startsWith('https://image-vault.internal/internal/v1/users/'+owner+'/images/'));
    const id=url.split('/').at(-2);
    if(url.endsWith('/info'))return Response.json({id,mime:'image/png',sizeBytes:png.length,etag});
    downloads++;
    await delay(35);
    return new Response(png,{headers:{etag,'content-type':'image/png','content-length':String(png.length)}});
  }}});
  const run=(id,slot='reference')=>workerRequest(async()=>Response.json(await studio.vaultImport(login,id,slot)),env);
  const success=async response=>{
    const data=await response.json();
    assert.equal(response.status,200,JSON.stringify(data));
    return data;
  };
  // Simulate a pre-existing job and a file outside the Studio upload directory.
  // Use the Worker's transaction-scoped schema lock even when another test
  // process is starting against the same empty PostgreSQL database.
  await success(await workerRequest(async()=>{
    await prepareMedia(login,randomUUID());
    return Response.json({ready:true});
  },env));
  await client.query('insert into cf_original_media_files values($1,$2,$3),($1,$4,$5)',[owner,key,Buffer.from(JSON.stringify({items:[job],uploads:[]})),other,png]);
  const read=async path=>(await client.query('select data from cf_original_media_files where owner=$1 and path=$2',[owner,path])).rows[0].data;
  await client.query('begin');
  await client.query(lock,[owner]);
  const imports=Promise.all([run(first),run(first,'face'),run(second,'target')]);
  await delay(350);
  await client.query('commit');
  const [a,b,c]=await Promise.all((await imports).map(success));
  assert.equal(a.id,b.id);
  assert.notEqual(a.id,c.id);
  assert.deepEqual(await read('studio/'+owner+'/'+a.id+'.png'),png);
  const before=downloads;
  assert.deepEqual(await success(await run(first)),a);
  assert.equal(downloads,before,'ETag revalidation uses info only');
  etag='"fixture-2"';
  assert.notEqual((await success(await run(first))).id,a.id);
  const original=await read(key);
  assert.deepEqual(JSON.parse(original).items,[job]);
  assert.equal(JSON.parse(original).uploads.length,3);
  await client.query('begin');
  await client.query(lock,[owner]);
  const busy=await run(third);
  assert.equal(busy.status,409);
  assert.match((await busy.json()).error,/Studio/);
  await client.query('commit');
  assert.deepEqual(await read(key),original);
  await success(await run(third));
  assert.deepEqual(await read(other),png);
  assert.deepEqual(JSON.parse(await read(key)).items,[job]);
  const locks=await client.query("select count(*)::int n from pg_locks where locktype='advisory' and classid=7426032 and objid=hashtext($1)::oid",[owner]);
  assert.equal(locks.rows[0].n,0);
});
