import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {readJsonState} from '../src/runtime/json-state.mjs';
import {createStudioStore} from '../src/studio/studio.js';
import {fileGames} from '../src/game/game-store.mjs';

const temp=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'safe-storage-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};

test('missing JSON can initialize; malformed and unreadable files fail closed without replacing original',t=>{
  const dir=temp(t),file=path.join(dir,'db.json');
  assert.deepEqual(readJsonState(file,{chats:{}}),{chats:{}});
  fs.writeFileSync(file,'{"chats":');
  assert.throws(()=>readJsonState(file,{chats:{}}),{code:'STATE_CORRUPT'});
  assert.equal(fs.readFileSync(file,'utf8'),'{"chats":');
  fs.rmSync(file);fs.mkdirSync(file);
  assert.throws(()=>readJsonState(file,{}),{code:'STATE_READ_FAILED'});
  fs.rmdirSync(file);fs.writeFileSync(file,'{"chats":{"u":{"old":{}}}}');
  assert.deepEqual(readJsonState(file,{chats:{}}).chats,{u:{old:{}}});
});

test('real server fileStore refuses corrupt db.json and keeps the original',t=>{
  const dir=temp(t),file=path.join(dir,'db.json');
  fs.writeFileSync(file,'{"chats":');
  const child=spawnSync(process.execPath,['server.js'],{cwd:process.cwd(),encoding:'utf8',timeout:8000,
    env:{...process.env,NODE_ENV:'test',STORAGE_DRIVER:'file',DATA_DIR:dir,ADMIN_PASSWORD:'fake-test-password',SESSION_SECRET:'test-secret'.repeat(4),LOCAL_RUN_ENABLED:'0'}});
  assert.notEqual(child.status,0);
  assert.match(child.stderr,/ข้อมูล JSON เสียหาย/);
  assert.equal(fs.readFileSync(file,'utf8'),'{"chats":');
});

test('studio metadata failure never caches empty replacement or removes media, recovery can use same store',t=>{
  const dir=temp(t),first=createStudioStore({dataDir:dir}),entry=first.load('u');
  const id=first.writeMedia(entry,Buffer.from('original'),'image/png');
  entry.state.uploads.push({id,mime:'image/png'});first.persist(entry);
  const valid=fs.readFileSync(entry.file);
  fs.writeFileSync(entry.file,'{bad');
  const reopened=createStudioStore({dataDir:dir});
  assert.throws(()=>reopened.load('u'),{code:'STATE_CORRUPT'});
  assert.equal(fs.readFileSync(entry.file,'utf8'),'{bad');
  assert.equal(fs.readFileSync(first.mediaFile(entry,id,'image/png'),'utf8'),'original');
  fs.writeFileSync(entry.file,valid);
  assert.equal(reopened.load('u').state.uploads[0].id,id);
});

test('studio failed metadata commit restores state; referenced files survive; pending cleanup retries after restart',t=>{
  const dir=temp(t),store=createStudioStore({dataDir:dir}),entry=store.load('u');
  const id=store.writeMedia(entry,Buffer.from('original'),'image/png'),filename=store.mediaFile(entry,id,'image/png');
  entry.state.items.push({id:'a',status:'done',outputs:[{id,mime:'image/png'}]});
  entry.state.items.push({id:'b',status:'done',refIds:[id],outputs:[]});
  store.persist(entry);
  const original=fs.readFileSync(entry.file);
  // Force the atomic temp write to fail without changing committed bytes.
  fs.mkdirSync(entry.file+'.tmp');
  entry.state.items.shift();store.removeMedia(entry,id,'image/png');
  assert.throws(()=>store.persist(entry),{code:'STUDIO_PERSISTENCE_FAILED'});
  assert.deepEqual(fs.readFileSync(entry.file),original);
  assert.equal(entry.state.items.length,2);
  assert.ok(fs.existsSync(filename));
  fs.rmdirSync(entry.file+'.tmp');
  entry.state.items.shift();store.removeMedia(entry,id,'image/png');store.persist(entry);
  assert.ok(fs.existsSync(filename),'other job reference prevents deletion');
  // Deliberately fail unlink after successful metadata write; leave a durable
  // cleanup record and recover in a new store instance.
  const unlink=fs.unlinkSync;
  fs.unlinkSync=(f,...args)=>{if(f===filename)throw Object.assign(Error('disk error'),{code:'EACCES'});return unlink(f,...args);};
  try { entry.state.items=[];store.persist(entry); } finally { fs.unlinkSync=unlink; }
  assert.ok(fs.existsSync(filename));
  assert.equal(JSON.parse(fs.readFileSync(entry.file,'utf8')).mediaCleanup.length,1);
  createStudioStore({dataDir:dir}).load('u');
  assert.ok(!fs.existsSync(filename));
  assert.doesNotThrow(()=>createStudioStore({dataDir:dir}).load('u'));
});

test('game assets remain when metadata write fails and deferred cleanup can retry after reopening',t=>{
  const dir=temp(t),db={projects:{u:{p:{}}}},codec={seal:x=>x,unseal:x=>x};
  let fail=false;
  const touch=()=>{if(fail)throw Error('disk full');};
  const games=fileGames(db,dir,touch,codec);
  games.update('u','p',()=>({}));
  const hash=games.saveBytes('u','p',Buffer.from('asset'));
  fail=true;
  assert.throws(()=>games.remove('u','p'),/disk full/);
  assert.equal(games.bytes('u','p',hash).toString(),'asset');
  assert.deepEqual(games.read('u','p'),{});
  fail=false;
  games.remove('u','p',{defer:true});delete db.projects.u.p;touch();
  assert.equal(games.bytes('u','p',hash).toString(),'asset');
  const reopened=fileGames(structuredClone(db),dir,touch,codec);
  reopened.cleanup();assert.throws(()=>reopened.bytes('u','p',hash));
  assert.doesNotThrow(()=>reopened.cleanup());
});

test('R2 cleanup retries failed deletes and never removes a relinked object',async()=>{
  const {drainR2Cleanup}=await import('../src/studio/studio-r2.mjs');
  const owner='a'.repeat(32),row={path:'studio/'+owner+'/00000000-0000-0000-0000-000000000001.png',sha256:'b'.repeat(64),size:5};
  let queued=true,live=false,fail=true,calls=0;
  const db={async query(sql){
    if(sql.startsWith('select c.path'))return {rows:queued&&!live?[row]:[]};
    if(sql.startsWith('delete from cf_studio_r2_cleanup where'))queued=false;
    else if(sql.startsWith('delete from cf_studio_r2_cleanup c')&&live)queued=false;
    return {rows:[]};
  }};
  const binding={async fetch(){calls++;return new Response(null,{status:fail?503:204});}};
  await drainR2Cleanup(db,binding,owner);assert.ok(queued);assert.equal(calls,1);
  fail=false;await drainR2Cleanup(db,binding,owner);assert.equal(queued,false);assert.equal(calls,2);
  await drainR2Cleanup(db,binding,owner);assert.equal(calls,2);
  queued=true;live=true;await drainR2Cleanup(db,binding,owner);assert.equal(calls,2);assert.equal(queued,false);
});
