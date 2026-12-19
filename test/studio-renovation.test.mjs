import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const read = file => readFileSync(new URL('../public/'+file, import.meta.url),'utf8');
const index = read('index.html'), home = read('home.html'), css = read('studio-renovation.css');
test('both Studio pages load scoped responsive canvas-first layout without duplicating control IDs', () => {
  for (const html of [index,home]) {
    assert.match(html,/href="\/studio-renovation\.css"/);
    const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'');
    const ids = [...markup.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
    assert.equal(new Set(ids).size, ids.length);
  }
  assert.match(index, /id="stOptionsPanel" hidden[\s\S]*id="stConsent"[\s\S]*id="stAdv"[\s\S]*id="stEditScope"/);
  assert.match(index, /id="stPrompt" rows="1"[\s\S]*id="stOptionsToggle"[\s\S]*id="stSend"/);
  assert.match(home, /id="homeSettings"[\s\S]*id="referenceFile"[\s\S]*id="swapConsent"/);
  assert.match(css, /#studio #stComposer\s*\{[^}]*overflow:visible/);
  assert.match(css, /\.studio-home \.gallery-panel\s*\{[^}]*order:1/);
});
test('coding Studio view-only and options toggles preserve draft and update accessible state', () => {
  const nodes = new Map();
  const $ = id => { if (!nodes.has(id)) { const classes=new Set(); nodes.set(id,{hidden:false,open:false,value:'draft',textContent:'',attrs:{},style:{setProperty(){}},setAttribute(k,v){this.attrs[k]=v},classList:{toggle(k,on){on?classes.add(k):classes.delete(k)},contains:k=>classes.has(k)},getBoundingClientRect:()=>({top:300}),blur(){},focus(){},addEventListener(){}}); } return nodes.get(id); };
  $('#stOptionsPanel').hidden=true;
  const src=index.slice(index.indexOf('function stFitOptions()'),index.indexOf('function stSetKind(k)'));
  vm.runInNewContext(src,{$,stWide:{matches:false},stPlaceOptions(){},ResizeObserver:class {observe(){}},window:{addEventListener(){}}});
  $('#stOptionsToggle').onclick(); assert.equal($('#stOptionsPanel').hidden,false); assert.equal($('#stOptionsToggle').attrs['aria-expanded'],'true');
  $('#stViewToggle').onclick(); assert.equal($('#stOptionsPanel').hidden,true); assert.equal($('#studio').classList.contains('st-view-only'),true);
  $('#stViewToggle').onclick(); assert.equal($('#studio').classList.contains('st-view-only'),false); assert.equal($('#stPrompt').value,'draft');
});
test('collapsed options do not remove archive or consent pathways',()=>{
  assert.match(index,/if \(!body\.consent\) \{ stSetOptions\(true\)/);
  assert.match(index,/if \(body\.maskId && !\$\('#stEditScope'\)\.checked\) \{ stSetOptions\(true\)/);
  assert.match(index,/stArchiveButton\(o\.id, o\.mime\)/);
  assert.match(home,/state\.admin && archiveMime\(output\.mime\)/);
  assert.match(home,/homeViewStatus/);
  assert.match(css,/\.studio-home\.home-view-only #homeViewStatus:not\(:empty\)/);
});
