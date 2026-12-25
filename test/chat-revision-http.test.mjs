import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

const PASSWORD='fixture-revision-test-password';
async function exercise(t,driver,database='') {
  const dir=await mkdtemp(path.join(tmpdir(),'aicc-revision-'));
  const legacy={id:'legacy',title:'legacy',updated:1,history:[],view:[],runs:[]};
  if(driver==='file')await writeFile(path.join(dir,'db.json'),JSON.stringify({chats:{shared:{legacy}}}));
  let child;
  const stop=async()=>{if(child&&child.exitCode===null){const done=once(child,'exit');child.kill('SIGTERM');await done;}};
  t.after(async()=>{await stop();await rm(dir,{recursive:true,force:true});});
  async function start(){
    // Real workerPool and request-scoped DB connections; the Node HTTP
    // shim stands in for Cloudflare's httpServerHandler in this fixture.
    const worker=driver==='worker';
    const entry=worker ? "import {createServer} from 'node:http';import {app,initializeWorkerApplication} from './server.js';import {workerRequest} from './src/runtime/worker-runtime.mjs';const server=createServer((req,res)=>workerRequest(async()=>{await initializeWorkerApplication(process.env);await new Promise(resolve=>{res.once('finish',resolve);app(req,res)});return new Response(null)},process.env));server.listen(0,'127.0.0.1',function(){process.send({port:this.address().port})});" :
      "import {app} from './server.js';app.listen(0,'127.0.0.1',function(){process.send({port:this.address().port})});";
    child=spawn(process.execPath,['--input-type=module','-e',entry],{
      env:{...process.env,NODE_ENV:'test',STORAGE_DRIVER:worker?'postgres':driver,CLOUDFLARE_WORKER:worker?'1':'0',CF_LOCAL_TEST:worker?'1':'0',DATABASE_URL:worker?database+'?sslmode=disable':database,DATA_DIR:dir,LOCAL_WORKSPACE_DIR:path.join(dir,'ws'),SESSION_SECRET:'fixture-secret-'.repeat(4),ADMIN_PASSWORD:PASSWORD,APP_PASSWORD:'',LOCAL_RUN_ENABLED:'0',DATABASE_CA_CERT:'',DATABASE_CA_FILE:''},stdio:['ignore','ignore','inherit','ipc']});
    const [{port}]=await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw Error('server exited before ready');})]);
    const base='http://127.0.0.1:'+port;
    const login=await fetch(base+'/api/auth/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:PASSWORD})});
    assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
    return (id,method='GET',body,headers={})=>fetch(base+'/api/chats/'+id,{method,headers:{cookie,'content-type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
  }
  let request=await start();
  const id='two-tabs-'+Date.now();
  const snapshot=(rev,text)=>({title:text,updated:Date.now(),history:[{role:'user',text}],view:[{r:'u',text}],runs:[],expectedRevision:rev});
  const first=await request(id,'PUT',snapshot(0,'first'));assert.equal(first.status,200,await first.clone().text());
  assert.equal((await first.json()).revision,1);
  const [tabA,tabB]=await Promise.all([request(id).then(r=>r.json()),request(id).then(r=>r.json())]);
  assert.equal(tabA.revision,1);assert.equal(tabB.revision,1);
  const writes=await Promise.all([request(id,'PUT',snapshot(tabA.revision,'A')),request(id,'PUT',snapshot(tabB.revision,'B'))]);
  assert.deepEqual(writes.map(r=>r.status).sort(),[200,409]);
  const latest=await request(id).then(r=>r.json());
  assert.equal(latest.revision,2);assert.equal(latest.history[0].text,writes[0].status===200?'A':'B');
  assert.equal((await request(id,'PUT',snapshot(undefined,'legacy overwrite'))).status,409);
  const rename=await request(id,'PATCH',{title:'renamed',expectedRevision:2});assert.equal(rename.status,200);assert.equal((await rename.json()).revision,3);
  assert.equal((await request(id,'PUT',snapshot(2,'stale rename'))).status,409);
  assert.equal((await request(id,'DELETE',{expectedRevision:2})).status,409);
  assert.equal((await request(id,'DELETE',{expectedRevision:3})).status,200);
  assert.equal((await request(id)).status,404);
  assert.equal((await request(id,'PUT',snapshot(0,'resurrect'))).status,409);
  assert.equal((await request(id,'PUT',snapshot(undefined,'legacy resurrect'))).status,409);
  // Explicitly allow old clients one creation, reject later blind overwrite.
  const legacyId='compat-'+Date.now();
  assert.equal((await request(legacyId,'PUT',snapshot(undefined,'new legacy'))).status,200);
  assert.equal((await request(legacyId,'PUT',snapshot(undefined,'stale legacy'))).status,409);
  if(driver==='file'){
    const old=await request('legacy').then(r=>r.json());assert.equal(old.revision,1);
    assert.equal((await request('legacy','PUT',snapshot(1,'migrated'))).status,200);
  }
  // Same offline job UUID may be retransmitted after its acknowledgement was lost.
  const jobId='job-'+Date.now(),jobChat='offline-'+Date.now();
  const job={...snapshot(0,'job'),runs:[{id:jobId,status:'background',background:true,agentMode:'local'}]};
  const headers={'x-job-snapshot':jobId};
  const accepted=await request(jobChat,'PUT',job,headers);assert.equal(accepted.status,200,await accepted.clone().text());
  const duplicate=await request(jobChat,'PUT',job,headers);assert.equal(duplicate.status,200);assert.equal((await duplicate.json()).revision,1);
  // Legacy migration is receipt-based, never an overwrite and never a
  // resurrection. Lost replies may be retried with expectedRevision=0.
  const migrationId='legacy-import-'+Date.now(),source={...snapshot(0,'ข้อมูลเก่า'),legacyMigration:true};
  const imported=await request(migrationId,'PUT',source);assert.equal(imported.status,200,await imported.clone().text());
  const receipt=await imported.json();assert.match(receipt.legacyImportDigest,/^[a-f0-9]{64}$/);
  assert.equal((await request(migrationId).then(r=>r.json())).legacyImportDigest,receipt.legacyImportDigest);
  const repeated=await request(migrationId,'PUT',source);assert.equal(repeated.status,200);
  assert.equal((await repeated.json()).revision,receipt.revision);
  assert.equal((await request(migrationId,'PUT',snapshot(1,'new edit'))).status,200);
  assert.equal((await request(migrationId,'PUT',source)).status,200);
  const after=await request(migrationId).then(r=>r.json());assert.equal(after.history[0].text,'new edit');assert.equal(after.legacyImportDigest,receipt.legacyImportDigest);
  assert.equal((await request(migrationId,'PUT',{...snapshot(0,'changed local source'),legacyMigration:true})).status,409);
  const exactId='legacy-match-'+Date.now();assert.equal((await request(exactId,'PUT',snapshot(0,'identical'))).status,200);
  assert.equal((await request(exactId,'PUT',{...snapshot(0,'identical'),legacyMigration:true,legacyVerifyOnly:true})).status,200);
  assert.match((await request(exactId).then(r=>r.json())).legacyImportDigest,/^[a-f0-9]{64}$/);
  assert.equal((await request('missing-legacy-'+Date.now(),'PUT',{...source,legacyVerifyOnly:true})).status,409);
  assert.equal((await request(migrationId,'DELETE',{expectedRevision:2})).status,200);
  assert.equal((await request(migrationId,'PUT',source)).status,409);
  await stop();request=await start();
  assert.equal((await request(migrationId,'PUT',source)).status,409);
  assert.equal((await request(id)).status,404);assert.equal((await request(id,'PUT',snapshot(0,'after restart'))).status,409);
  assert.equal((await request(jobChat).then(r=>r.json())).revision,1);
}
test('File store: concurrent tabs, revision, rename, delete, offline retry and restart', {timeout:30000},t=>exercise(t,'file'));
test('PostgreSQL: concurrent tabs, revision, rename, delete, offline retry and restart', {skip:!process.env.AICC_CHAT_TEST_DATABASE_URL,timeout:40000},t=>exercise(t,'postgres',process.env.AICC_CHAT_TEST_DATABASE_URL));

test('Worker request scope and PostgreSQL adapter: revision and tombstone integration', {skip:!process.env.AICC_CHAT_TEST_DATABASE_URL,timeout:40000},t=>exercise(t,'worker',process.env.AICC_CHAT_TEST_DATABASE_URL));
