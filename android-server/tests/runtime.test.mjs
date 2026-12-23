import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mobile } from '../../self-hosted/pair.mjs';

const home = mkdtempSync(join(tmpdir(),'aicc-apk-'));
process.env.AICC_HOME = home;
const read = file => JSON.parse(readFileSync(join(home,file)));
const { provision } = await import('../../self-hosted/apk.mjs');
test.after(() => rmSync(home,{recursive:true,force:true}));

test('owner pairing is explicit, preserves the database identity and never stores the web password',async () => {
  await provision({action:'start'});
  const config = read('config.json');
  const credentials = read('credentials.json');
  assert.equal(config.mode,'always');
  assert.equal(config.tunnel,'local');
  assert.ok(credentials.ADMIN_PASSWORD.length>=20);
  const input = {action:'pair',password:'never-persist-this'};
  await assert.rejects(provision(input,async()=>({port:28763,token:'invalid'})));
  await assert.rejects(provision(input,async()=>({port:80,token:'x'.repeat(50)})));
  assert.deepEqual(read('config.json'),config);
  await provision(input,async pwd=>{
    assert.equal(pwd,input.password);
    return {port:28763,token:'X'.repeat(50)};
  });
  await provision({action:'start'},()=>assert.fail('duplicate login'));
  assert.equal(read('config.json').origin,mobile);
  assert.equal(read('config.json').port,28763);
  assert.deepEqual(read('credentials.json'),credentials);
  assert.equal(readFileSync(join(home,'tunnel.token'),'utf8'),'X'.repeat(50));
  await provision({action:'local'});
  assert.equal(read('config.json').id,config.id);
  assert.ok(!existsSync(join(home,'tunnel.token')));
  rmSync(home,{recursive:true});
});

test('real gateway, web assets, SQLite, login, supervisor loss and restart', {timeout:55000},async t=>{
  async function boot() {
    const child = spawn(process.execPath,['self-hosted/gateway.mjs'], {
      env:{...process.env,AICC_CONNECTOR:'/must-not-run-in-local-mode'},stdio:['pipe','pipe','inherit']
    });
    t.after(()=>{if (child.exitCode===null) child.kill();});
    const lines = createInterface({input:child.stdout});
    child.stdin.write('{"action":"start","wifi":true}\n');
    const [line] = await once(lines,'line',{signal:AbortSignal.timeout(18000)});
    assert.match(line,/^AICC /);
    const s = JSON.parse(line.slice(5));
    assert.ok(!line.includes(read('credentials.json').ADMIN_PASSWORD));
    assert.equal(s.tunnel,'local');
    assert.equal(s.status,'online');
    assert.ok(s.rss>0);
    return {url:s.url,exit:async()=>{
      const exited=once(child,'exit');
      child.stdin.end();
      assert.equal((await exited)[0],0);
    }};
  }
  const first=await boot();
  const password=read('credentials.json').ADMIN_PASSWORD;
  const identity=await (await fetch(first.url+'/.well-known/aicc')).json();
  assert.equal(identity.id,read('config.json').id);
  assert.match(await (await fetch(first.url+'/admin/coding')).text(),/name="app-version"/);
  const login=await fetch(first.url+'/api/auth/admin/login',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})
  });
  assert.equal(login.status,200);
  assert.match(login.headers.get('set-cookie'),/sid=/);
  await first.exit();
  const next=await boot();
  assert.equal(next.url,first.url);
  assert.equal(read('credentials.json').ADMIN_PASSWORD,password);
  await next.exit();
});

test('APK GitHub import limits streamed size and never sends a token to a redirect',async()=>{
  const {downloadArchive}=await import('../../self-hosted/clone.mjs');
  async function get(url,limit) {
    return downloadArchive('owner/repo','fix/api','fixture',limit,async (target,options)=>{
      assert.equal(options.redirect,'manual');
      if (target.startsWith('https://api.github.com/')) {
        assert.ok(target.endsWith('/fix%2Fapi'));
        assert.equal(options.headers.authorization,'Bearer fixture');
        return Response.redirect(url);
      }
      assert.equal(target,'https://codeload.github.com/test');
      assert.equal(options.headers,undefined);
      return new Response('example');
    });
  }
  await assert.rejects(get('https://example.com/archive',100),/host/);
  await assert.rejects(get('https://codeload.github.com/test',5),/large/);
  assert.equal((await get('https://codeload.github.com/test',100)).toString(),'example');
});
