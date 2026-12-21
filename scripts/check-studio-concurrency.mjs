import assert from 'node:assert/strict';

// No live provider or user account. Exercise real browser CORS, Blob uploads,
// album picker and confirmation dialog while a fake GPU remains occupied.
export async function checkStudioConcurrency(browser, base, storageState, png) {
  const page=await browser.newPage({storageState,viewport:{width:1180,height:820}});
  const errors=[], downloads=[], posts=[];
  const gpu='https://fixture-8001.proxy.runpod.net/v1';
  const grant='a'.repeat(43), watch='b'.repeat(43), result='c'.repeat(43);
  const command=JSON.stringify({prompt:'ภูเขา',model:'example'});
  const thread={id:'studio',name:'Studio',createdAt:Date.now()};
  const job={id:'current',kind:'image',threadId:thread.id,status:'running',prompt:'ภูเขา',refIds:['photo'],outputs:[],createdAt:Date.now()};
  const done=id=>({...job,id,refIds:[],status:'done',outputs:[{id:id+'-png',mime:'image/png'}]});
  const previous=[done('archive'),done('remove')];
  const saving=Promise.withResolvers();
  let sent=false,deleted=false,complete=false,readResult=false;
  const cors={'access-control-allow-origin':base};
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(15000);
  try {
    await page.route('**/api/admin/public-config',r=>r.fulfill({json:{
      config:{modes:{image:{providerId:'gpu',model:'example'}}},
      providers:[{type:'openai',id:'gpu',baseUrl:gpu,hasKey:true}]
    }}));
    await page.route('**/api/studio/**',async r=>{
      const req=r.request(),path=new URL(req.url()).pathname;
      const json=value=>r.fulfill({json:value});
      if(path.endsWith('/items')){
        const items=previous.filter(row=>!deleted || row.id!=='remove');
        if(sent)items.push(complete?done(job.id):job);
        return json({threads:[thread],items});
      }
      if(path.endsWith('/upload'))return json({id:'photo',mime:'image/png',size:png.length});
      if(path.endsWith('/generate')){
        posts.push(req.headers()['x-studio-direct']);
        return json({item:job,monitor:{base:gpu,ticket:grant,command}});
      }
      if(path.endsWith('/items/remove') && req.method()==='DELETE'){deleted=true;return json({ok:true});}
      if(path.endsWith('/archive-png/archive')){
        await saving.promise;
        return json({id:'archive-png',ok:true});
      }
      if(path.includes('/media/')){
        downloads.push(path);
        return r.fulfill({contentType:'image/png',body:png});
      }
      return json({items:[],remainingBytes:100000,limitBytes:100000});
    });
    await page.route(gpu+'/**',r=>{
      const req=r.request(),headers=req.headers(),url=req.url();
      if(headers.origin!==base || headers.authorization || headers.cookie || req.method()!=='POST')errors.push('unsafe Pod request');
      if(url.endsWith('/direct')){
        if(!req.postDataBuffer()?.equals(Buffer.concat([Buffer.from(grant+command),png])))errors.push('wrong payload');
        sent=true;
        return r.fulfill({status:202,headers:cors,json:{ticket:watch}});
      }
      if(url.endsWith('/progress') && req.postData()===watch)
        return r.fulfill({headers:cors,json:complete?{status:'completed',image_count:1,content_ticket:result}:{status:'processing',progress:30}});
      if(url.endsWith('/content/0') && req.postData()===result){
        readResult=true;
        return r.fulfill({headers:{...cors,'content-length':String(png.length)},contentType:'image/png',body:png});
      }
      errors.push('unexpected Pod route');
      return r.abort();
    });
    await page.goto(base+'/admin/studio');
    await page.locator('[data-thread-open]').first().click();
    await page.locator('#referenceFile').setInputFiles({name:'original.png',mimeType:'image/png',buffer:png});
    await page.locator('#prompt').fill(job.prompt);
    await page.locator('#generate').click();
    await page.locator('[data-item-id=current]').waitFor();
    assert.ok(sent);
    assert.ok(await page.locator('#referenceFile').isEnabled());
    await page.locator('#prompt').fill('ร่างถัดไป');
    assert.ok(await page.locator('#generate').isEnabled());
    await page.locator('[data-archive-id=archive-png]').click();
    await page.locator('.iv-small .iv-main').click();
    await page.locator('[data-del=remove]').click();
    const deletion = page.waitForResponse(r => r.url().endsWith('/items/remove') && r.request().method()==='DELETE');
    await page.locator('.uik-btn.danger').click();
    await page.locator('[data-item-id=remove]').waitFor({state:'detached'});
    assert.ok((await deletion).ok());
    assert.ok(await page.locator('[data-archive-id=archive-png]').isDisabled());
    saving.resolve();
    await page.locator('[data-archive-id=archive-png]').filter({hasText:'เก็บแล้ว'}).waitFor();
    complete=true;
    await page.locator('[data-item-id=current] .turn-media img').waitFor();
    assert.ok(readResult);
    assert.deepEqual(posts,['1']);
    assert.ok(!downloads.some(path=>path.endsWith('/current-png') || path.endsWith('/photo')));
    assert.equal(await page.locator('#prompt').inputValue(),'ร่างถัดไป');
    assert.deepEqual(errors,[]);
    console.log('Studio direct upload and PNG, simultaneous archive/delete, and next draft passed.');
  } finally { saving.resolve(); await page.close(); }
}
