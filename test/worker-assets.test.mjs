import test from 'node:test';
import assert from 'node:assert/strict';
import {digest,readDeployedAssets} from '../scripts/worker-assets.mjs';

const routes = [['/admin/coding','index.html'],['/chat-render-utils.mjs?v=new','chat-render-utils.mjs']];
const assets = {'index.html':digest('page'),'chat-render-utils.mjs':digest('script')};
const response = (body, version='new') => new Response(body,{headers:{'x-worker-version':version}});

test('a stale asset during rollout forces verification of the entire set again',async()=>{
  const requests = [];
  const verified = await readDeployedAssets(routes, assets, 'new', async path=>{
    requests.push(path);
    if (path==='/admin/coding') return response('page');
    return response(requests.length===2 ? 'old script' : 'script');
  }, async()=>{});
  assert.deepEqual(requests,[...routes,...routes].map(([path])=>path));
  assert.deepEqual(verified,[[...routes[0],'page'],[...routes[1],'script']]);
});

test('neither a wrong hash nor a different Worker can pass production verification',async()=>{
  for (const [body,version] of [['old script','new'],['script','old']]) {
    let pauses = 0;
    await assert.rejects(readDeployedAssets(routes,assets,'new',async path=>
      path==='/admin/coding' ? response('page') : response(body,version),
    async()=>{pauses++;}),/chat-render-utils.*SHA-256/);
    assert.equal(pauses,3);
  }
});
