import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import pg from 'pg';
import { createBackup, verifyBackup, planRestore, restoreBackup, operatorConfig } from '../src/runtime/backup-restore.mjs';

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'aicc-backup-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const dataDir=path.join(dir,'data'),workspaceDir=path.join(dir,'workspace');
  await fs.mkdir(path.join(dataDir,'studio','abc'),{recursive:true});
  await fs.mkdir(path.join(dataDir,'games','hash'),{recursive:true});
  await fs.mkdir(path.join(dataDir,'manga','abc'),{recursive:true});
  await fs.mkdir(workspaceDir);
  await fs.writeFile(path.join(dataDir,'db.json'),JSON.stringify({chats:{owner:{old:{title:'original'}}},games:{}}));
  await fs.writeFile(path.join(dataDir,'.session-secret'),'fixture-session-secret-12345678901234567890');
  await fs.writeFile(path.join(dataDir,'studio','abc','state.json'),'{"items":[]}');
  await fs.writeFile(path.join(dataDir,'studio','abc','image.png'),Buffer.from([0,255,16]));
  await fs.writeFile(path.join(dataDir,'games','hash','asset'),Buffer.from([0,1,2,3]));
  await fs.writeFile(path.join(dataDir,'manga','abc','state.json'),'{}');
  await fs.writeFile(path.join(workspaceDir,'project.sh'),'#!/bin/sh\n',{mode:0o700});
  return {dir,dataDir,workspaceDir,env:{},offline:true};
}
test('file backup round-trip retains media, external workspaces and originals; plan does not mutate',async t=>{
  const current=await fixture(t),backup=path.join(current.dir,'backup'),targetData=path.join(current.dir,'restored'),preRestoreBackup=path.join(current.dir,'before');
  await assert.rejects(createBackup({...current,destination:backup,offline:false}),/offline/);
  await createBackup({...current,destination:backup});
  const {manifest}=await verifyBackup(backup);assert.equal(manifest.driver,'file');assert.equal(manifest.workspace.kind,'external');
  await fs.writeFile(path.join(current.dataDir,'db.json'),'{"chats":{"owner":{"new":{"title":"current"}}}}');
  const plan=await planRestore({backup,targetData});
  assert.equal(plan.targetData,targetData);await assert.rejects(fs.stat(targetData),{code:'ENOENT'});
  await assert.rejects(restoreBackup({backup,targetData,current,preRestoreBackup,offline:true}),/original-keys/);
  const result=await restoreBackup({backup,targetData,current,preRestoreBackup,offline:true,secretsConfirmed:true});
  assert.equal(result.targetWorkspace,path.join(targetData,'.aicc-restored-workspace'));
  assert.equal(JSON.parse(await fs.readFile(path.join(targetData,'db.json'),'utf8')).chats.owner.old.title,'original');
  assert.equal(JSON.parse(await fs.readFile(path.join(current.dataDir,'db.json'),'utf8')).chats.owner.new.title,'current');
  assert.equal(JSON.parse(await fs.readFile(path.join(preRestoreBackup,'data','db.json'),'utf8')).chats.owner.new.title,'current');
  assert.deepEqual(await fs.readFile(path.join(targetData,'studio','abc','image.png')),Buffer.from([0,255,16]));
  assert.deepEqual(await fs.readFile(path.join(targetData,'games','hash','asset')),Buffer.from([0,1,2,3]));
  assert.equal(await fs.readFile(path.join(targetData,'manga','abc','state.json'),'utf8'),'{}');
  assert.equal((await fs.stat(path.join(result.targetWorkspace,'project.sh'))).mode&0o100,0o100);
  assert.equal(await fs.readFile(path.join(targetData,'.session-secret'),'utf8'),'fixture-session-secret-12345678901234567890');
  await assert.rejects(planRestore({backup,targetData}),/ปลายทางมีอยู่/);
});
test('checksum mismatch, traversal and symlink are refused without overwriting originals',async t=>{
  const current=await fixture(t), backup=path.join(current.dir,'backup'),targetData=path.join(current.dir,'restored');
  await createBackup({...current,destination:backup});
  const file=path.join(backup,'data','studio','abc','image.png');
  await fs.writeFile(file,'tampered');
  await assert.rejects(planRestore({backup,targetData}),/checksum/);
  await assert.rejects(fs.stat(targetData),{code:'ENOENT'});
  const mf=path.join(backup,'manifest.json'),manifest=JSON.parse(await fs.readFile(mf,'utf8'));
  manifest.files[0].path='../escape';await fs.writeFile(mf,JSON.stringify(manifest));
  await assert.rejects(verifyBackup(backup),/path/);
  await fs.symlink(path.join(current.dir,'workspace'),path.join(current.dataDir,'link'));
  await assert.rejects(createBackup({...current,destination:path.join(current.dir,'bad')}),/symlink/);
  await assert.rejects(fs.stat(path.join(current.dir,'bad')),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(path.join(current.dataDir,'studio','abc','image.png')),Buffer.from([0,255,16]));
});
test('corrupt Metadata, backup nested in live data and nonempty target fail closed',async t=>{
  const current=await fixture(t),dest=path.join(current.dir,'backup');
  await assert.rejects(createBackup({...current,destination:path.join(current.dataDir,'nested')}),/DATA_DIR/);
  await fs.writeFile(path.join(current.dataDir,'studio','abc','state.json'),'{bad');
  await assert.rejects(createBackup({...current,destination:dest}),/Metadata JSON/);
  await assert.rejects(fs.stat(dest),{code:'ENOENT'});
  assert.equal(await fs.readFile(path.join(current.dataDir,'studio','abc','state.json'),'utf8'),'{bad');
  assert.throws(()=>operatorConfig({CLOUDFLARE_WORKER:'1'}),/Worker\/R2/);
});
const source=process.env.AICC_TEST_BACKUP_PG_SOURCE_URL,target=process.env.AICC_TEST_BACKUP_PG_TARGET_URL;
test('isolated PostgreSQL native custom backup/restore round-trip', {skip:!source||!target},async t=>{
  // Explicit test DB pair only; reject any URL that isn't on loopback.
  for(const url of [source,target])assert.ok(['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname));
  assert.notEqual(source,target);
  const current=await fixture(t),backup=path.join(current.dir,'backup'),targetData=path.join(current.dir,'restored'),preRestoreBackup=path.join(current.dir,'before');
  const c=new pg.Client({connectionString:source,ssl:false});
  await c.connect();
  try{
    await c.query("create table settings(login text primary key,data text); create table chats(id text primary key,data text); create table game_assets(hash text primary key, data bytea)");
    await c.query("insert into settings values('owner','encrypted'); insert into chats values('chat','snapshot')");
    await c.query('insert into game_assets values($1,$2)',['media',Buffer.from([0,1,255])]);
  }finally{await c.end();}
  current.dbUrl=source;
  await createBackup({...current,destination:backup,dedicatedDb:true});
  assert.equal((await verifyBackup(backup)).manifest.driver,'postgres');
  await planRestore({backup,targetData,targetDbUrl:target,dedicatedDb:true});
  await restoreBackup({backup,targetData,current,preRestoreBackup,targetDbUrl:target,offline:true,dedicatedDb:true,secretsConfirmed:true});
  const r=new pg.Client({connectionString:target,ssl:false});await r.connect();
  try{
    assert.equal((await r.query('select data from chats')).rows[0].data,'snapshot');
    assert.deepEqual((await r.query('select data from game_assets')).rows[0].data,Buffer.from([0,1,255]));
  }finally{await r.end();}
  await assert.rejects(planRestore({backup,targetData:path.join(current.dir,'another'),targetDbUrl:target,dedicatedDb:true}),/ไม่ว่าง/);
});
