import test from 'node:test';
import assert from 'node:assert/strict';
import {saveFileSnapshot,savePgSnapshot} from '../src/context/project-snapshot-store.mjs';

const project={id:'p',name:'Project',created:1,updated:1,activeVersion:null,latestVersion:null,lastExportedVersion:null,versionCount:0};
const candidate=(n,extra={})=>({sha256:'sha-'+n,manifest:[{path:'a',sha256:'file-'+n}],bytes:20,label:'version '+n,reason:'manual',encryptedZip:()=> 'encrypted-'+n,...extra});
const createFixture=()=>({projects:{u:{p:structuredClone(project)}},projectVersions:{u:{p:{}}}});

test('FileStore snapshots allocate unique IDs in one metadata commit, preserve data and high-water mark',async()=>{
  const db=createFixture(), committed=[];
  const save=c=>saveFileSnapshot(db,()=>committed.push(structuredClone(db)),'u','p',c);
  const batch=await Promise.all(Array.from({length:12},(_,i)=>Promise.resolve().then(()=>save(candidate(i)))));
  assert.deepEqual(batch.map(r=>r.version.id),Array.from({length:12},(_,i)=>'v'+(i+1)));
  assert.equal(committed.length,12);assert.equal(db.projects.u.p.latestVersion,'v12');
  assert.equal(db.projectVersions.u.p.v1.encryptedZip,'encrypted-0');
  assert.equal(db.projectVersions.u.p.v12.parentVersion,'v11');
  const duplicate=save(candidate(11,{encryptedZip:()=>assert.fail('duplicate must not encrypt'),exported:true}));
  assert.equal(duplicate.version.id,'v12'); assert.equal(duplicate.version.encryptedZip,'encrypted-11');
  assert.equal(db.projects.u.p.lastExportedVersion,'v12');
  delete db.projectVersions.u.p.v12;db.projects.u.p.activeVersion='v11';
  assert.equal(save(candidate(99)).version.id,'v13');
});
test('FileStore failed metadata commit leaves prior version and project intact',()=>{
  const db=createFixture(),save=c=>saveFileSnapshot(db,()=>{},'u','p',c);
  save(candidate(1));
  const before=structuredClone(db);
  assert.throws(()=>saveFileSnapshot(db,()=>{throw Error('disk');},'u','p',candidate(2)),/disk/);
  assert.deepEqual(db,before);
  assert.throws(()=>save(candidate(2,{quotaLimit:30})),{status:413});
  assert.deepEqual(db,before);
});

// Simulate PostgreSQL's row-level transaction locking and rollback, with
// concurrent independent clients. The adapter itself executes the SQL below;
// fixture rejects unsupported queries so unlocked allocation can't pass.
function transactionalPool() {
  let state=createFixture(),tail=Promise.resolve(),failNext=false;
  const calls=[];
  return {calls,get state(){return structuredClone(state);},fail(){failNext=true;},async connect(){
    let local, unlock, locked=false;
    return {
      async query(sql,params=[]){
        calls.push(sql);
        if(sql==='begin')return {rows:[]};
        if(sql==='commit'){
          assert.ok(locked);state=local;unlock();locked=false;return {rows:[]};
        }
        if(sql==='rollback'){if(locked)unlock();locked=false;return {rows:[]};}
        if(sql.startsWith('select data from project_registry')){
          assert.match(sql,/for update$/);
          const predecessor=tail;
          tail=new Promise(resolve=>{unlock=resolve;});
          await predecessor;locked=true;local=structuredClone(state);
          await new Promise(resolve=>setImmediate(resolve));
          return {rows:[{data:JSON.stringify(local.projects.u.p)}]};
        }
        assert.ok(locked,'version queries require project lock');
        if(sql.startsWith('select data from project_versions')){
          return {rows:Object.values(local.projectVersions.u.p).map(({encryptedZip,...meta})=>({data:JSON.stringify(meta)}))};
        }
        if(sql.startsWith('select encrypted_zip')){
          return {rows:[{encrypted_zip:local.projectVersions.u.p[params[2]].encryptedZip}]};
        }
        if(sql.startsWith('insert into project_versions')){
          assert.doesNotMatch(sql,/on conflict/i);
          assert.ok(!local.projectVersions.u.p[params[2]],'must never overwrite existing snapshot');
          local.projectVersions.u.p[params[2]]={...JSON.parse(params[9]),encryptedZip:params[6]};
          return {rows:[]};
        }
        if(sql.startsWith('update project_versions set data')){
          const old=local.projectVersions.u.p[params[2]];
          local.projectVersions.u.p[params[2]]={...JSON.parse(params[3]),encryptedZip:old.encryptedZip};
          return {rows:[]};
        }
        if(sql.startsWith('update project_registry set')){
          if(failNext){failNext=false;throw Error('metadata write failed');}
          local.projects.u.p=JSON.parse(params[3]);return {rows:[]};
        }
        assert.fail('Unexpected SQL: '+sql);
      },
      release(){assert.ok(!locked,'transaction leaked a project lock');}
    };
  }};
}
test('PostgreSQL/Worker adapter serializes concurrent allocations and rolls back partial version insertion',async()=>{
  const pool=transactionalPool(),save=c=>savePgSnapshot(pool,'u','p',c);
  const results=await Promise.all(Array.from({length:8},(_,i)=>save(candidate(i))));
  const ids=results.map(r=>Number(r.version.id.slice(1))).sort((a,b)=>a-b);
  assert.deepEqual(ids,[1,2,3,4,5,6,7,8]);
  assert.equal(Object.keys(pool.state.projectVersions.u.p).length,8);
  const last=pool.state.projects.u.p.activeVersion,old=pool.state.projectVersions.u.p[last];
  const again=await save({...candidate(0),sha256:old.sha256,exported:true,encryptedZip:()=>assert.fail('must not encrypt existing zip')});
  assert.equal(again.version.id,last);assert.equal(pool.state.projectVersions.u.p[last].encryptedZip,old.encryptedZip);
  assert.equal(pool.state.projectVersions.u.p[last].exported,true);
  assert.equal(pool.state.projects.u.p.lastExportedVersion,last);
  const before=pool.state;
  pool.fail();await assert.rejects(save(candidate(10)),/metadata write failed/);
  assert.deepEqual(pool.state,before);
  assert.equal((await save(candidate(11))).version.id,'v9');
});

test('real FileStore HTTP concurrent writes produce separate readable snapshots without deadlock',async t=>{
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'snapshot-http-'));
  Object.assign(process.env,{NODE_ENV:'test',STORAGE_DRIVER:'file',DATA_DIR:dir,LOCAL_WORKSPACE_DIR:join(dir,'workspace'),
    ADMIN_PASSWORD:'isolated-test-password',SESSION_SECRET:'test-snapshot-secret'.repeat(3),LOCAL_RUN_ENABLED:'0'});
  const {app}=await import('../server.js');
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port+'/api/';
  let cookie='';
  const request=async(url,body,method=body?'POST':'GET')=>{
    const response=await fetch(base+url,{method,headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
    const result=await response.json();
    assert.ok(response.ok,JSON.stringify(result));
    if(url==='auth/admin/login')cookie=response.headers.get('set-cookie').split(';')[0];
    return result;
  };
  await request('auth/admin/login',{password:process.env.ADMIN_PASSWORD});
  const {project:p}=await request('projects',{name:'Concurrency'});
  const saves=await Promise.all(['first edit','second edit'].map(content=>request('local/save',{projectId:p.id,path:'index.txt',content})));
  assert.deepEqual(saves.map(r=>r.version.id).sort(),['v1','v2']);
  const versions=await request('projects/'+p.id+'/versions');
  assert.equal(versions.project.versionCount,2);
  const actual=await Promise.all(saves.map(r=>request('projects/'+p.id+'/file?version='+r.version.id+'&path=index.txt')));
  assert.deepEqual(actual.map(r=>r.content),['first edit','second edit']);
  const snapshots=await Promise.all([1,2].map(()=>request('projects/'+p.id+'/snapshot',{label:'Same bytes'})));
  assert.deepEqual(snapshots.map(r=>r.version.id),['v2','v2']);
});

test('real isolated PostgreSQL concurrent allocations, dedup, immutable bytes and failed commit rollback',{
  skip:!process.env.AICC_SNAPSHOT_TEST_DATABASE_URL,timeout:30000
},async t=>{
  const {default:pg}=await import('pg');
  const {randomUUID}=await import('node:crypto');
  const url=process.env.AICC_SNAPSHOT_TEST_DATABASE_URL;
  assert.equal(new URL(url).hostname,'127.0.0.1','use loopback fixture only');
  const schema='snapshot_'+randomUUID().replaceAll('-','');
  const admin=new pg.Client({connectionString:url,ssl:false});await admin.connect();
  await admin.query('create schema '+schema);
  const pool=new pg.Pool({connectionString:url,ssl:false,max:8,options:'-c search_path='+schema});
  t.after(async()=>{await pool.end();await admin.query('drop schema '+schema+' cascade');await admin.end();});
  await pool.query(`create table project_registry(login text not null,id text not null,updated bigint not null,data text not null,primary key(login,id));
    create table project_versions(login text not null,project_id text not null,version_id text not null,created bigint not null,label text not null,reason text not null,encrypted_zip text not null,sha256 text not null,manifest text not null,data text not null,primary key(login,project_id,version_id))`);
  await pool.query('insert into project_registry values($1,$2,$3,$4)',['u','p',1,JSON.stringify(project)]);
  const save=c=>savePgSnapshot(pool,'u','p',c);
  const results=await Promise.all(Array.from({length:12},(_,i)=>save(candidate(i))));
  assert.deepEqual(results.map(r=>Number(r.version.id.slice(1))).sort((a,b)=>a-b),Array.from({length:12},(_,i)=>i+1));
  const rows=(await pool.query('select version_id,encrypted_zip,sha256 from project_versions')).rows;
  assert.equal(rows.length,12);
  for(const result of results)assert.equal(rows.find(r=>r.version_id===result.version.id).sha256,result.version.sha256);
  const current=JSON.parse((await pool.query('select data from project_registry')).rows[0].data);
  const last=rows.find(r=>r.version_id===current.activeVersion);
  const dedup=await save({...candidate(99),sha256:last.sha256,exported:true,encryptedZip:()=>assert.fail('do not replace duplicate payload')});
  assert.equal(dedup.version.id,last.version_id);
  assert.equal((await pool.query('select encrypted_zip from project_versions where version_id=$1',[last.version_id])).rows[0].encrypted_zip,last.encrypted_zip);
  await assert.rejects(save(candidate(98,{quotaLimit:1})),{status:413});
  assert.equal((await pool.query('select count(*)::int n from project_versions')).rows[0].n,12);
  await pool.query("alter table project_registry add constraint fixture_fail check ((data::jsonb->>'latestVersion') <> 'v13')");
  await assert.rejects(save(candidate(99)),/fixture_fail/);
  assert.equal((await pool.query("select count(*)::int n from project_versions where version_id='v13'")).rows[0].n,0);
  await pool.query('alter table project_registry drop constraint fixture_fail');
  assert.equal((await save(candidate(100))).version.id,'v13');
});
