import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const section=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)));
function harness(admin=true){
  const button={dataset:{stArchive:'img-1'}}, second={dataset:{stArchive:'img-2'}}, light={}, status={}, calls=[], messages=[];
  let resolve,reject;
  const context=vm.createContext({stArchiveAdmin:admin,esc:String,stMedia:id=>'/media/'+id,stFmtSec:()=>'',document:{querySelectorAll:()=>[button,second]},$:id=>id==='#stLightArchive'?light:status,toast:m=>messages.push(m),stVault:{refresh(){},archive(id){calls.push([`studio/media/${id}/archive`,'POST']);return new Promise((r,j)=>{resolve=r;reject=j;});}}});
  vm.runInContext(section("let stLightId = '';",'const stProviders =')+section('function stItemHtml(it)','function stRender()'),context);
  const run=code=>vm.runInContext(code,context);
  return {run,button,second,light,status,calls,messages,resolve:(v)=>resolve(v),reject:(e)=>reject(e)};
}
test('Coding Studio renders archive next to download per image, including video, but not public session',()=>{
  for(const admin of [true,false]){
    const h=harness(admin);
    const output=h.run(`stItemHtml({kind:'image',status:'done',prompt:'dog',outputs:[{id:'img-1',mime:'image/png'},{id:'img-2',mime:'image/webp'},{id:'vid-1',mime:'video/mp4'}]})`);
    assert.equal((output.match(/data-st-archive=/g)||[]).length,admin?3:0);
    if(admin){assert.match(output,/⬇<\/button><\/a><button[^>]+data-st-archive="img-1"[^>]*>☁ เก็บบนคลาวด์/);assert.match(output,/data-st-archive="img-2"/);}
    if(admin) assert.match(output,/data-st-archive="vid-1"/); else assert.doesNotMatch(output,/data-st-archive="vid-1"/);
  }
});
test('Coding archive click sends only selected ID, disables duplicate, keeps retry and lightbox synchronized',async()=>{
  const h=harness();h.run("stLightId='img-1'; stArchiveUi()");
  assert.equal(h.run("stArchiveClick({target:{closest:()=>({dataset:{stArchive:'img-1'}})},preventDefault(){},stopPropagation(){}})"),true);
  assert.equal(h.button.disabled,true);assert.equal(h.second.disabled,false);assert.equal(h.light.disabled,true);
  await h.run("stArchiveImage('img-1')");assert.deepEqual(h.calls,[['studio/media/img-1/archive','POST']]);
  h.reject(new Error('คลังภาพไม่พร้อม'));await new Promise(setImmediate);assert.equal(h.button.disabled,false);assert.equal(h.status.textContent,'คลังภาพไม่พร้อม');
  const work=h.run("stArchiveImage('img-1')");h.resolve({ok:true,id:'img-1'});await work;assert.match(h.button.textContent,/เก็บแล้ว/);assert.match(h.status.textContent,/สำเร็จ/);assert.equal(h.second.textContent,'☁ เก็บบนคลาวด์');
  const publicUser=harness(false);await publicUser.run("stArchiveImage('img-1')");assert.equal(publicUser.calls.length,0);
});
test('All three Coding Studio containers wire the shared click handler; uploaded refs and image slots render archive',()=>{
  for(const id of ['stFeed','stRefs','stSwap']) assert.match(html,new RegExp(`\\$\\('#${id}'\\)\\.onclick = (?:async )?e => \\{\\s*if \\(stArchiveClick\\(e\\)\\) return;`));
  assert.match(html,/r\.busy \? '' : stArchiveButton\(r\.id, r\.mime\)/);
  assert.match(html,/stArchiveButton\(v\.id, v\.mime\)/);
  assert.match(html,/me\.loggedIn === true && me\.role === 'admin'/);
});
