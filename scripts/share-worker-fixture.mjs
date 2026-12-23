// Exercise the public worker protocol without a browser session or a real Pod.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';

export function shareWorkerFixture(base) {
  const authorization='Bearer '+randomBytes(32).toString('base64url');
  const path=base+'/api/runpod/share/worker';
  return async (action,fields={})=>{
    const result=action==='result';
    const response=await fetch(path+(result?'/result/'+fields.id:''),{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(28000),
      headers:{authorization,'content-type':result?'application/octet-stream':'application/json'},
      body:result?Buffer.from(fields.output):JSON.stringify({action,...fields})
    });
    const text=await response.text();
    assert.equal(response.status,200,action+' '+text);
    return JSON.parse(text);
  };
}
