import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {digest,directory,readDeployedAssets} from './worker-assets.mjs';
const origin = 'https://ai-code-chat.tanawutmalirum29.workers.dev';
const expected = JSON.parse(await readFile(new URL('build.json',directory)));
const sha = process.env.GITHUB_SHA || expected.sha;
assert.equal(expected.sha,sha);
async function get(path) {
  const response = await fetch(origin+path,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)});
  assert.equal(response.status,200,path);
  assert.match(response.headers.get('cache-control'),/no-store/,path);
  return response;
}
let deployed;
for (let attempt=0; attempt<48; attempt++) {
  try {
    const response = await get('/build.json?rev='+sha+'&attempt='+attempt);
    const actual = await response.json();
    assert.equal(actual.sha,sha);
    assert.deepEqual(actual.assets,expected.assets);
    deployed=response.headers.get('x-worker-version');
    assert.ok(deployed);
    break;
  } catch(error) {
    if (attempt===47) throw error;
    console.log('Waiting for Workers Builds',error.message.slice(0,120));
    await sleep(10000);
  }
}
const chatFiles = ['chat-render-utils.mjs','coding-workspace.css','runpod-share-ui.mjs','mali-paint.mjs','duo-focus.mjs','mali-reconnect.mjs','context-meter.mjs','paint-settings.mjs'];
const routes = [['/','home.html'],['/admin/coding','index.html'],['/admin/studio','home.html'],
    ...['vault-picker.js','studio-utils.mjs','studio-upload.mjs','runpod-vision.mjs','share-profiles.mjs',...chatFiles].map(file=>['/'+file+'?v='+sha,file])];
const verified = await readDeployedAssets(routes,expected.assets,deployed,get,sleep);
console.log('Production Worker',deployed,'commit',sha);
for (const [route,file,content] of verified) {
  if (file==='index.html') {
    for (const name of chatFiles) assert.ok(content.includes('/'+name+'?v='+sha));
    for (const mode of ['paint:image','paint:duo']) assert.ok(content.includes(mode));
  }
  if (file.endsWith('.html')) assert.ok(content.includes('/vault-picker.js?v='+sha));
  if (file==='vault-picker.js') assert.ok(content.includes('/studio-utils.mjs?v='+sha));
  console.log(route,digest(content));
}
// Run only trusted checkout code, after checking its exact digest on production.
const {vaultInputs} = await import('../.worker-assets/studio-utils.mjs');
for (const model of ['qwen4-prompt','unknown','gpt-4o']) {
  const p=vaultInputs({kind:'chat',model,meta:{vision:false,supports_image_input:false}});
  assert.ok(p.max>0 && p.types.includes('video/mp4') && p.types.includes('image/png'));
}
