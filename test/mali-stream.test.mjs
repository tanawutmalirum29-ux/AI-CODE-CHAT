import test from 'node:test';
import assert from 'node:assert/strict';
import {startMaliJob} from '../src/providers/mali-stream.mjs';
import {chatEvents} from '../public/mali-reconnect.mjs';
import {sseData} from '../src/providers/provider-stream.mjs';
import {sanitizeRunpodDiagnostics} from '../src/runtime/diagnostics.js';
import {formatGpuDiagnostics} from '../public/studio-job-utils.mjs';

const id = '11111111-2222-3333-4444-111111111111';
const provider = {base:'https://pod.invalid/v1',key:'fake',maliOwner:'owner'};
const collect = async iterable => {const rows=[]; for await(const row of iterable) rows.push(row); return rows;};
const stream = (...frames)=>new Response(frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join(''));

test('lost job POST and SSE resume use same key, only complete frames move the cursor',async()=>{
  const calls=[], seen=[];
  const send=async(url,options)=>{
    calls.push({url,...options});
    assert.equal(options.headers['X-Bridge-Owner'],'owner');
    if(calls.length===1) throw new TypeError('lost reply');
    if(calls.length===2) return Response.json({id});
    if(url.endsWith('/events/0')) return stream({aicc_stage:'loading'},{aicc_stage:'resizing',tokens:16384},{aicc_stage:'context',tokens:16384},{text:'สวัสดี'});
    assert.ok(url.endsWith('/events/1'));
    return new Response('data: {"text":"ครับ"}\n\ndata: [DONE]\n\n');
  };
  const rows=await collect(await startMaliJob(provider,{},new AbortController().signal,o=>seen.push(o),sseData,send));
  assert.deepEqual(rows.map(row=>row==='[DONE]'?row:JSON.parse(row).text),['สวัสดี','ครับ','[DONE]']);
  assert.equal(calls.length,4);
  assert.equal(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key']);
  assert.equal(seen[0].maliJob,id);
  assert.ok(seen.some(o=>o.maliStage==='loading' && o.detail==='กำลังโหลดมะลิ'));
  assert.ok(seen.some(o=>o.maliStage==='resizing'));
  assert.ok(seen.some(o=>o.maliContext===16384));
});

test('closing a provider iterator early cancels the associated Pod job',async()=>{
  const methods=[];
  const send=async(url,options)=>{
    methods.push(options.method||'GET');
    return options.method ? Response.json({id}) : stream({choices:[]});
  };
  const rows=await startMaliJob(provider,{},new AbortController().signal,()=>{},sseData,send);
  await rows.next();
  await rows.return();
  assert.deepEqual(methods,['POST','GET','DELETE']);
});

test('after a browser disconnect only the missing suffix is requested, never a fresh inference',async()=>{
  const start=new Response(JSON.stringify({accepted:true,maliJob:id})+'\n{"t":"one","maliCursor":3}\n{"t":"par');
  const calls=[];
  const events=await collect(chatEvents(start,'pod','run',new AbortController().signal,async(url,opts)=>{
    calls.push([url,opts.method||'GET']);
    return new Response('{"t":"two","maliCursor":4}\n{"done":true,"reconnected":true}\n');
  }));
  assert.deepEqual(calls,[['/api/chat/mali/pod/run/'+id+'/3','GET']]);
  assert.equal(events.map(o=>o.t).join(''),'onetwo');
  assert.equal(events.at(-1).done,true);
});

test('browser explicitly stopping sends DELETE instead of reconnecting',async()=>{
  const ac=new AbortController(), methods=[];
  const iterator=chatEvents(new Response(JSON.stringify({accepted:true,maliJob:id})+'\n'),'pod','run',ac.signal,
    async(url,options)=>methods.push(options.method));
  await iterator.next();
  ac.abort();
  await iterator.return();
  assert.deepEqual(methods,['DELETE']);
});

test('GPU diagnostics only display measured counters, retaining unknown PID usage and redacting text',()=>{
  const diagnostics=sanitizeRunpodDiagnostics({gpuManager:{state:'PROCESSING',context:8192,promptTps:1.25,
    cache:'llama HIT',lastError:'private-value',evil:'sensitive',models:[{model:'mali',state:'READY',vramMiB:null,prompt:'ignored'}]}},
    'bridge',['private-value']);
  const text=formatGpuDiagnostics({status:'ok',diagnostics});
  assert.match(text,/8,192/);
  assert.match(text,/1\.25 โทเคน/);
  assert.match(text,/VRAM ของโปรเซส ไม่ทราบ/);
  assert.match(text,/llama HIT/);
  assert.doesNotMatch(JSON.stringify(diagnostics),/sensitive|ignored|private-value/);
});

test('gateway separates cgroup file cache, private RSS, KV and VRAM without leaking process details',()=>{
  const G=1024**3;
  const diagnostics=sanitizeRunpodDiagnostics({
    resources:{ram:{chargedBytes:21*G,anonBytes:2*G,fileBytes:18*G,inactiveCleanBytes:14*G},gpu:{name:'A40'}},
    gpuManager:{state:'RECOVERING',context:65536,slotBusy:true,firstTokenSeconds:null,models:[
      {model:'mali',state:'LOADING',vramMiB:19*1024,rssAnonBytes:G,rssFileBytes:6*G,cmdline:'secret'}]}
  },'gateway');
  const text=formatGpuDiagnostics({status:'ok',diagnostics});
  assert.match(text,/กำลังกู้คืนโมเดล/);
  assert.match(text,/ข้อมูลไฟล์ 18\.0 GiB/);
  assert.match(text,/ไฟล์ที่แมปไว้ 6\.0 GiB/);
  assert.match(text,/โทเคนแรก ยังไม่มีข้อมูล/);
  assert.doesNotMatch(JSON.stringify(diagnostics),/secret/);
});

test('browser NDJSON decodes byte-split Thai without duplicate replay or terminal emission',async()=>{
  const text = JSON.stringify({accepted:true,maliJob:id})+'\r\n'+
    '{"t":"สวัสดี","maliCursor":1}\r\n'+
    '{"t":"สวัสดี","maliCursor":1}\n'+
    '{"t":" ครับ","maliCursor":2}\n{"done":true}\n{"done":true}\n';
  const raw=new TextEncoder().encode(text);
  const response=new Response(new ReadableStream({start(c){for(const b of raw)c.enqueue(Uint8Array.of(b));c.close();}}));
  const events=await collect(chatEvents(response,'pod','run',new AbortController().signal,()=>{throw Error('unexpected replay');}));
  assert.equal(events.map(o=>o.t||'').join(''),'สวัสดี ครับ');
  assert.equal(events.filter(o=>o.done).length,1);
});

test('browser retains complete tokens when final NDJSON event is interrupted',async()=>{
  for(const tail of ['{"done":true','{"done":true}']){
    const seen=[];
    await assert.rejects(async()=>{
      for await(const event of chatEvents(new Response('{"t":"ข้อมูลเดิม"}\n'+tail),'other','run',new AbortController().signal)) seen.push(event);
    },e=>e.code==='ERR_INCOMPLETE_STREAM');
    assert.deepEqual(seen,[{t:'ข้อมูลเดิม'}]);
  }
});
