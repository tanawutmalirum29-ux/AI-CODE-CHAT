import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import edge from '../cloudflare/android-edge.mjs';
import { mobile } from '../self-hosted/pair.mjs';

const script = readFileSync('self-hosted/android/bootstrap.sh','utf8');
test('both published installer commands pin the version and digest of the tested bootstrap',async()=>{
  // Android uses the last published immutable GitHub release, independently of main.
  const {androidBootstrapVersion:version}=JSON.parse(readFileSync('package.json','utf8'));
  assert.match(version,/^\d+\.\d+\.\d+$/);
  const digest=createHash('sha256').update(script).digest('hex');
  const config=JSON.parse(readFileSync('cloudflare/wrangler.android.jsonc','utf8'));
  const wrapper=await (await edge.fetch(new Request(mobile+'/install'),config.vars)).text();
  assert.equal(config.vars.INSTALL_SHA256,digest);
  for(const text of [wrapper,readFileSync('README.md','utf8')]){
    assert.ok(text.includes('/v'+version+'/self-hosted/android/bootstrap.sh'));
    assert.ok(text.includes(digest+'  $f'));
  }
  assert.ok(script.includes('version='+version+'\n'));
  assert.equal(spawnSync('bash',['-n'],{input:wrapper}).status,0);
});

test('Termux runtime upgrade precedes Node, retries a linker failure once and stops on other errors', t=>{
  const dir=mkdtempSync(join(tmpdir(),'termux-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const start=script.indexOf('pkg update -y'), end=script.indexOf('cd "$AICC_HOME"',start);
  assert.ok(start>0 && end>start);
  // Exercise only the package preflight, with no Android device, network
  // dependency or system-level package changes on the test host.
  const harness = `set -euo pipefail
dpkg() { return 1; }
pkg() {
  if [[ $1 == update ]]; then touch updated; return; fi
  [[ -f updated && " $* " == *" nodejs-lts "* && " $* " == *" libc++ "* && " $* " == *" libsqlite "* ]]
  touch installed
}
cloudflared() { :; }
runsv() { :; }
sv() { :; }
apt-get() {
  [[ " $* " == *" --no-remove "* && " $* " == *" --reinstall "* && " $* " == *" libc++ "* ]]
  echo repair >> repairs
}
node() {
  [[ -f installed ]] || return 1
  if [[ $scenario == sqlite ]]; then echo "No such built-in module: node:sqlite" >&2; return 1; fi
  if [[ $scenario == broken || ( $scenario == repair && ! -e repairs ) ]]; then
    echo 'CANNOT LINK EXECUTABLE "node": cannot locate symbol "_ZNSt6__ndk113__hash_memoryEPKvm"' >&2
    return 1
  fi
  command node "$@"
}
`+script.slice(start,end);
  for(const scenario of ['fresh','repair','broken','sqlite']){
    const cwd=mkdtempSync(join(dir,'run-'));
    const result=spawnSync('bash',['-c',harness],{cwd,encoding:'utf8',env:{...process.env,scenario}});
    assert.equal(result.status,['fresh','repair'].includes(scenario)?0:1,result.stderr);
    if(['repair','broken'].includes(scenario)) assert.equal(readFileSync(join(cwd,'repairs'),'utf8'),'repair\n');
    else assert.doesNotMatch(result.stdout,/ซ่อมแพ็กเกจ/);
    if(scenario==='broken') assert.match(result.stderr,/__hash_memory/);
    if(scenario==='sqlite') assert.match(result.stderr,/node:sqlite/);
  }
});
