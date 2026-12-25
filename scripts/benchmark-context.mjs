// Reproducible offline input benchmark. No credentials, inference or model timing.
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import {prepareContext} from '../src/context/adaptive-context.mjs';
import {tokenBudget} from '../src/context/context-budget.mjs';

export function fixture(size) {
  const history=Array.from({length:size},(_,i)=>({role:i%2?'assistant':'user',
    text:'working update '+i+' general inspection '.repeat(8)}));
  history[0].text='เป้าหมายคือรองรับภาษาไทย ห้ามลบไฟล์ต้นฉบับ KEEP_ORIGINAL';
  history[2].text='We selected the lunar codename Selene for the deployment.';
  history[size-2].text='Which lunar codename did we choose?';
  return history;
}
export function benchmark(size) {
  const messages=fixture(size), p={type:'openai',model:'test',autoTokens:true,limits:{context_length:4096}};
  const before=process.memoryUsage().heapUsed;
  const start=performance.now();
  const baseline=tokenBudget(p,'',messages).inputEstimate;
  const mark=performance.now();
  const first=prepareContext({p,messages,scope:'test'});
  const end=performance.now();
  const next=prepareContext({p,messages,state:first.state,scope:'test'});
  const stop=performance.now();
  const text=JSON.stringify(first.messages);
  return {size,input_tokens_estimate_before:baseline,input_tokens_estimate_after:first.meter.inputEstimate,
    selected_source_count:first.notes.length,usage_percent_estimate:first.meter.usedPercent,
    instruction_retained:text.includes('KEEP_ORIGINAL'),fact_recalled:text.includes('Selene'),
    incremental_count:next.state.count-first.state.count,
    baseline_ms:+(mark-start).toFixed(2),initial_ms:+(end-mark).toFixed(2),incremental_ms:+(stop-end).toFixed(2),
    heap_delta_bytes:process.memoryUsage().heapUsed-before,
    output_tokens:null,api_cost:null,inference_latency:null,vram:null};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  for (const size of [100,1000,10000]) console.log(JSON.stringify(benchmark(size)));
}
