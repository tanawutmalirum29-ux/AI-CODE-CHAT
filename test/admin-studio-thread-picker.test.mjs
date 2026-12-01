import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const home = readFileSync(new URL('../public/home.html',import.meta.url),'utf8');
const css = readFileSync(new URL('../public/studio-renovation.css',import.meta.url),'utf8');
test('admin Studio starts in text-only thread picker; public stays in its workspace',()=>{
  assert.match(home,/id="adminThreadPicker"[^>]*hidden/);
  assert.match(home,/if \(adminRoute\) \{[^}]*homeWorkspace[^}]*classList\.add\('hidden'\)/);
  assert.match(home,/if \(state\.admin && !state\.threadId\) \{ gallery\.replaceChildren\(\); renderThreadPicker\(\); return; \}/);
  assert.match(css,/\.studio-home\.home-admin-picker \.mode-tabs \{ display:none; \}/);
  const list=home.slice(home.indexOf('function renderThreadPicker()'),home.indexOf('function openThread('));
  assert.doesNotMatch(list,/createElement\('img'\)|\/media\//);
});
test('thread filtering is real and public remains unfiltered',()=>{
  const code=home.slice(home.indexOf('  const activeItems ='),home.indexOf('  const draftFields ='));
  const state={admin:true,threadId:'a',items:[{threadId:'a',id:1},{threadId:'b',id:2}],threads:[{id:'a'},{id:'b'}]};
  const get=vm.runInNewContext(code+'\n({activeItems,activeThread})',{state});
  assert.deepEqual(get.activeItems().map(x=>x.id),[1]);state.threadId='b';assert.deepEqual(get.activeItems().map(x=>x.id),[2]);state.threadId=null;assert.equal(get.activeItems().length,0);state.admin=false;assert.equal(get.activeItems().length,2);
});
test('admin thread creation, rename and deletion reuse server routes; generation explicitly binds selected thread',()=>{
  assert.match(home,/request\('\/api\/studio\/threads', \{ method: 'POST'/);
  assert.match(home,/body\.threadId = jobThreadId/);
  assert.match(home,/const jobThreadId = state\.threadId/);
  assert.match(home,/if \(state\.admin\) return; \/\/ Account-wide delete/);
  assert.match(home,/state\.drafts\.set\(state\.threadId/);
  assert.match(home,/state\.drafts\.get\(id\)/);
  assert.match(home,/state\.admin && archiveMime\(output\.mime\)/);
});
