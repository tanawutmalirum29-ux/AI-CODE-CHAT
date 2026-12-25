import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseUpload, existingUpload } from '../src/studio/studio-upload.mjs';
import { prepareImage, uploadFailure } from '../public/studio-upload.mjs';

const jpeg = Buffer.from('ffd8ffe000104a4649460001010000010001','hex');

test('upload validation checks bytes, declared MIME, request ID, limits and base64 before storage',async()=>{
  const heic = await readFile(new URL('./fixtures/oriented.heic',import.meta.url));
  const encoded = jpeg.toString('base64');
  for(const [body,code] of [
    [{data:'data:image/png;base64,'+encoded}, 'UPLOAD_MIME'],
    [{data:heic,slot:'target'},'UPLOAD_TYPE'],
    [{data:Buffer.from('89504e470000000000000000','hex')},'UPLOAD_TYPE'],
    [{data:encoded.slice(0,-1)+'$'},'UPLOAD_ENCODING'],
    [{data:'abcde'},'UPLOAD_ENCODING'],
    [{data:encoded,requestId:'../../../bad'},'UPLOAD_ID']
  ]) assert.throws(()=>parseUpload(body,false),{code});
  assert.throws(()=>parseUpload({data:Buffer.alloc(65*1024*1024+1)},false),{status:413});
  const file = new File([jpeg],'IMG_0001.HEIC',{type:''});
  const actual = await prepareImage(file,1024);
  assert.equal(actual.type,'image/jpeg');
  assert.deepEqual(Buffer.from(await actual.arrayBuffer()),jpeg);
  await assert.rejects(prepareImage(file,5),/ขนาด/);
});

test('one owner can retry binary and legacy uploads with the same ID but cannot reuse it for another purpose',()=>{
  const input={name:'test.jpg',data:jpeg,requestId:'client-id-123',slot:'reference'};
  const saved={...parseUpload(input,false).record,id:'server-id'};
  const state={uploads:[saved]};
  const legacy=parseUpload({...input,data:'data:image/jpeg;base64,'+jpeg.toString('base64')},false);
  assert.equal(existingUpload(state,legacy.record),saved);
  assert.equal(existingUpload({uploads:[]},legacy.record),undefined);
  assert.throws(()=>existingUpload(state,parseUpload({...input,slot:'face'},false).record),{status:409});
});

test('browser errors distinguish scanner configuration, transient failures, lock contention and Cloudflare HTML',()=>{
  const fixed = uploadFailure(503,JSON.stringify({error:'scanner config',code:'UPLOAD_SCANNER_CONFIG',retryable:false}),'123-HKG');
  assert.match(fixed.message,/scanner config.*503.*123-HKG/);
  assert.equal(fixed.retryable,false);
  assert.equal(uploadFailure(503,'{"configurationRequired":true}').retryable,false);
  assert.equal(uploadFailure(503,'{}',null,'4').hint,4000);
  assert.equal(uploadFailure(409,'{"code":"STUDIO_MEDIA_BUSY"}').retryable,true);
  for(const status of [401,403,409,413,415,422]) assert.equal(uploadFailure(status,'{}').retryable,false);
  const edge = uploadFailure(503,'<html>error code: 1102 private-details</html>','abc-ICN');
  assert.match(edge.message,/1102.*abc-ICN/);
  assert.doesNotMatch(edge.message,/html|private-details/);
  assert.equal(edge.retryable,false);
});
