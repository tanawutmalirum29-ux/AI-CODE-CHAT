import test from 'node:test';
import assert from 'node:assert/strict';
import {retiredModel,visibleProvider} from '../public/runpod-profiles.mjs';

test('Retired chat IDs cannot enter a mixed image, video and coder picker',()=>{
  const old=['ai-code-chat-fiction','wut-friend:latest','wut-friend','hf.co/mradermacher/Qwen3-14B-abliterated-GGUF:Q4_K_M',
    'Qwen3-32B-abliterated.Q4_K_M.gguf','huihui_ai/qwen3.5-abliterated:27b','mali4u','mali06','mali17','mali4'];
  const active=['qwen4-prompt','qwen3-coder-30b','qwen3-coder-next-80b','qwen25-coder-14b','qwen-rapid-aio-nsfw-v23','wan-2.2-ti2v-5b','sulphur-2-ltx-2.3','custom'];
  assert.ok(old.every(retiredModel));
  const provider={model:old[0],models:[...old,...active],id:'unchanged'};
  const result=visibleProvider(provider);
  assert.deepEqual(result.models,active);
  assert.equal(result.model,'');
  assert.equal(provider.model,old[0]);
  assert.equal(result.id,provider.id);
});
