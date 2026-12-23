import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Local authenticated browser, real upload/storage/preview. The HEIC fixture
// is a synthetic 40x32 solid color with orientation metadata, not a user photo.
export async function checkDeviceUploads(browser, base, storageState, png) {
  const page = await browser.newPage({storageState, viewport:{width:390,height:844},hasTouch:true});
  const errors = [], uploads = [];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(15000);
  try {
    await page.route('**/api/studio/upload',async route=>{
      const response = await route.fetch();
      const body = await response.json();
      uploads.push({body,key:route.request().headers()['x-upload-id'],status:response.status()});
      // Lose the acknowledgement after the first successful commit.
      if (uploads.length===1) return route.abort('connectionreset');
      await route.fulfill({response});
    });
    await page.goto(base+'/admin/studio');
    await page.locator('[data-thread-open]').first().click();
    const files = [
      {name:'ต้นฉบับ.png',mimeType:'image/png',buffer:png},
      {name:'IMG_0101.HEIC',mimeType:'image/heic',buffer:await readFile(new URL('../test/fixtures/oriented.heic',import.meta.url))}
    ];
    for (const mimeType of ['image/jpeg','image/webp']) {
      const encoded = await page.evaluate(type=>document.createElement('canvas').toDataURL(type).split(',')[1],mimeType);
      files.push({name:'image.'+mimeType.split('/')[1],mimeType,buffer:Buffer.from(encoded,'base64')});
    }
    await page.locator('#referenceFile').setInputFiles(files);
    await page.waitForFunction(()=>!document.getElementById('referenceFile').disabled);
    assert.equal(uploads.length,5,JSON.stringify([uploads,await page.locator('#referenceStatus').textContent(),errors]));
    assert.deepEqual(uploads[0],uploads[1]);
    assert.equal(new Set(uploads.map(x=>x.key)).size,4);
    assert.deepEqual(uploads.slice(1).map(x=>x.body.mime),['image/png','image/jpeg','image/jpeg','image/webp']);
    assert.equal(uploads[1].body.name,files[0].name);
    assert.equal(uploads[2].body.name,'IMG_0101.jpg');
    for (const [index,{body,status}] of uploads.slice(1).entries()) {
      assert.equal(status,200);
      const media = await page.request.get(base+'/api/studio/media/'+body.id);
      assert.equal(media.status(),200);
      if (index===1) assert.equal((await media.body()).subarray(0,3).toString('hex'),'ffd8ff');
      else assert.deepEqual(await media.body(), files[index].buffer);
    }
    assert.equal(await page.locator('#referenceUpload .iv-refs img').count(),4);
    const previews = await page.locator('#referenceUpload .iv-refs img').evaluateAll(images =>
      Promise.all(images.map(async image => { await image.decode(); return image.src.startsWith('blob:'); })));
    assert.ok(previews.every(Boolean),'Render selected images from the device without downloading them again');
    await page.locator('#prompt').fill('Do not submit the wrong images');
    await page.locator('#referenceFile').setInputFiles({name:'bad.png',mimeType:'image/png',buffer:Buffer.from('not an image')});
    await page.waitForFunction(()=>document.querySelector('[data-accept-upload]'));
    assert.equal(await page.locator('#generate').isDisabled(),true);
    assert.equal(uploads.length,5,'reject malformed files before sending');
    await page.locator('[data-mode="swap"]').click();
    assert.match(await page.locator('#swapNotice').innerText(),/ภาพเป้าหมาย/);
    assert.ok(await page.locator('#faceFile').isEnabled());
    assert.ok(await page.locator('#generate').isDisabled(),'No credentials/consent for swap');
    const clip={name:'blue.mp4',mimeType:'video/mp4',buffer:await readFile(new URL('../test/fixtures/blue.mp4',import.meta.url))};
    await page.locator('#faceFile').setInputFiles(clip);
    await page.waitForFunction(()=>!document.getElementById('faceFile').disabled);
    assert.equal(uploads.at(-1).body.mime,'video/mp4');
    const video = await page.request.get(base+'/api/studio/media/'+uploads.at(-1).body.id);
    assert.deepEqual(await video.body(),clip.buffer);
    await page.setViewportSize({width:820,height:1180});
    await page.goto(base+'/admin/coding',{waitUntil:'networkidle'});
    let sent;
    await page.route('**/api/chat',route=>{
      sent=route.request().postDataJSON();
      return route.fulfill({contentType:'application/x-ndjson',body:'{"delta":"fixture"}\n{"done":true}\n'});
    });
    await page.locator('#file').setInputFiles([...files,clip]);
    await page.locator('#chips b').nth(4).waitFor();
    await page.locator('#msg').fill('Check the attached images');
    await page.locator('#send').click();
    await page.waitForFunction(()=>!document.querySelector('#send.stop'));
    const last=sent?.messages?.at(-1);
    assert.match(last?.text || '',/Check the attached images/);
    assert.deepEqual(last.images.map(i=>i.mime),['image/png','image/jpeg','image/jpeg','image/webp','video/mp4']);
    assert.deepEqual(Buffer.from(last.images.at(-1).data,'base64'),clip.buffer);
    assert.ok(last.images.every(i=>i.data));
    assert.equal(uploads.length,6,'Code Chat must keep inline inputs independent of Studio storage');
    // Advertise the same R2 capability returned by the production Worker.
    // Use the real authenticated app routes for upload, readback and chat saves.
    await page.route('**/api/me',async route=>{
      const response=await route.fetch();
      await route.fulfill({response,json:{...await response.json(),studioStorage:'r2'}});
    });
    await page.reload({waitUntil:'networkidle'});
    await page.locator('#file').setInputFiles(files.slice(0,2));
    await page.locator('#chips b').nth(1).waitFor();
    assert.equal(uploads.length,8);
    await page.locator('#msg').fill('Keep these two images for history');
    const saved=page.waitForResponse(r=>r.request().method()==='PUT' && r.url().includes('/api/chats/') && r.request().postData()?.includes('Keep these two images'));
    await page.locator('#send').click();
    assert.ok((await saved).ok());
    await page.waitForFunction(()=>!document.querySelector('#send.stop'));
    const msg=sent.messages.at(-1);
    assert.ok(msg.images.length===2 && msg.images.every(i=>i.data && !i.mediaId));
    await page.reload({waitUntil:'networkidle'});
    await page.waitForFunction(()=>document.querySelectorAll('.chat-photos img').length===2);
    const links=await page.locator('.chat-photos img').evaluateAll(async images=>Promise.all(images.map(async img=>{await img.decode();return img.getAttribute('src');})));
    assert.deepEqual(links,uploads.slice(-2).map(i=>'/api/studio/media/'+i.body.id));
    assert.deepEqual(errors,[]);
    console.log('Device upload, lost response, private readback, HEIC conversion, multi-image Code Chat passed.');
  } finally { await page.close(); }
}
