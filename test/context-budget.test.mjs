import test from 'node:test';
import assert from 'node:assert/strict';
import {modelLimits,tokenBudget} from '../src/context/context-budget.mjs';

const messages=[{role:'user',text:'ทดสอบ context'}];
test('Runtime window beats training length, no fixed low cap and manual limits are respected',()=>{
  const limits=modelLimits({context_length:262144,runtime_context_length:131072});
  const budget=tokenBudget({autoTokens:true,limits,maxTokens:65536},'system',messages);
  assert.equal(budget.context,131072);
  assert.equal(budget.inputEstimate+budget.maxTokens+16,131072);
  assert.ok(budget.maxTokens>65536);
  assert.equal(tokenBudget({limits,maxTokens:2000},'',messages).maxTokens,2000);
  const next=tokenBudget({limits},'system',[...messages,{role:'tool',results:[{content:'long result'.repeat(200)}]}],[{name:'search'}]);
  assert.ok(next.maxTokens<budget.maxTokens);
});
test('Providers with separate limits, incomplete catalog data, huge prompts and multimedia remain callable',()=>{
  const limits=modelLimits({inputTokenLimit:1000000,outputTokenLimit:8192,context_length:-1,max_tokens:'no'});
  assert.deepEqual(limits,{max_input_tokens:1000000,max_output_tokens:8192});
  assert.equal(tokenBudget({limits},'',messages).maxTokens,8192);
  assert.equal(tokenBudget({autoTokens:true},'',messages).maxTokens,undefined);
  const media=[{...messages[0],images:[{mime:'video/mp4',data:'A'.repeat(1000000)}]}];
  const estimate=tokenBudget({limits:{context_length:128}},'',media);
  assert.equal(estimate.media,1);
  assert.ok(estimate.inputEstimate<2000);
  assert.equal(estimate.maxTokens,undefined);
  assert.equal(modelLimits({top_provider:{context_length:250000,max_completion_tokens:65000}}).max_output_tokens,65000);
});
