import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';

// Browser-only simulated private Pod responses; backend authorization is tested separately.
export async function privatePaintFixture(page) {
  const jobs=new Map(), queued=[];
  await page.route(/\/api\/studio\/duo\/test-gpu(?:[/?]|$)/,async route=>{
    const url=new URL(route.request().url()), tail=url.pathname.split('/').slice(5);
    if(!tail.length && route.request().method()==='POST'){
      const task={...route.request().postDataJSON(),id:randomUUID()};
      jobs.set(task.id,{status:'pending'});queued.push(task);
      return route.fulfill({status:202,json:{id:task.id}});
    }
    const job=jobs.get(tail[0]);
    if(!job)return route.fulfill({status:404,json:{error:'job missing'}});
    if(route.request().method()==='DELETE'){job.status='cancelled';return route.fulfill({json:job});}
    if(tail[1]==='content')return route.fulfill({contentType:'image/png',body:job.bytes});
    const {bytes,...info}=job;return route.fulfill({json:info});
  });
  return async function action(name,data={}){
    if(name==='poll'){
      for(let i=0;i<100 && !queued.length;i++)await new Promise(r=>setTimeout(r,30));
      assert.ok(queued.length,'private request arrived');return queued.shift();
    }
    const job=jobs.get(data.id);assert.ok(job);
    if(name==='beat'){Object.assign(job,{status:'running',stage:data.stage});return;}
    if(name==='result'){
      const bytes=Buffer.from(data.output);
      if(bytes[0]===123){const nl=bytes.indexOf(10);Object.assign(job,JSON.parse(bytes.subarray(0,nl).toString()));job.bytes=bytes.subarray(nl+1);}
      else job.bytes=bytes;
      job.status='done';return;
    }
    throw new Error('unknown fixture action');
  };
}
