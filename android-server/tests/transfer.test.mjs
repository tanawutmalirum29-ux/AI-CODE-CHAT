import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { offer, receive } from '../../self-hosted/transfer.mjs';

test('one-time migration preserves private files, rejects bad codes and refuses to overwrite',async t=>{
  const root=mkdtempSync(join(tmpdir(),'aicc-test-')), dest=join(root,'state');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'data/jobs'),{recursive:true});
  const database=randomBytes(140000);
  writeFileSync(join(root,'data/jobs/test.sqlite'),database);
  writeFileSync(join(root,'credentials.json'),JSON.stringify({ADMIN_PASSWORD:'test',DATA_KEY:'test',SESSION_SECRET:'id'}));
  writeFileSync(join(root,'config.json'),JSON.stringify({tunnel:'local',wifiOnly:true}));
  writeFileSync(join(root,'current'),'never copied');
  const {code,server}=await offer(root);
  t.after(()=>server.close());
  await assert.rejects(receive(dest,code.split('.')[0]+'.'+'A'.repeat(43)));
  assert.equal(existsSync(dest),false);
  await receive(dest,code);
  assert.deepEqual(readFileSync(join(dest,'data/jobs/test.sqlite')),database);
  assert.equal(existsSync(join(dest,'current')),false);
  assert.equal(JSON.parse(readFileSync(join(dest,'config.json'))).wifiOnly,false);
  await assert.rejects(receive(dest,code),/not empty/);
  await assert.rejects(receive(dest+'2',code));
});
