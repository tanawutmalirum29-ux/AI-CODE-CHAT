// Run inside the admin UI smoke test with its local session, never a real provider.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

export async function checkVaultContext(browser, base, storageState, png) {
  const page=await browser.newPage({storageState,viewport:{width:390,height:844},hasTouch:true});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const item={id:randomUUID(),name:'test.png',mime:'image/png',sizeBytes:png.length};
  const mp4=await readFile(new URL('../test/fixtures/blue.mp4',import.meta.url));
  const video={id:randomUUID(),name:'clip.mp4',mime:'video/mp4',sizeBytes:mp4.length};
  let items=[item];
  const imported=randomUUID();
  const gpu={id:'gpu',name:'Fake RunPod',type:'openai',gpuEndpoint:true,baseUrl:'https://testpod123-8001.proxy.runpod.net/v1',models:[],model:'',hasKey:true};
  const chat={id:'chat',name:'Mock GPT',type:'openai',model:'gpt-4o',chatOnly:true};
  const settings={providers:[chat,gpu],cur:0,amode:'off'};
  await page.route('**/api/providers/reconcile',r=>r.fulfill({json:settings}));
  await page.route('**/api/settings',r=>r.fulfill({json:settings}));
  const threads=Promise.withResolvers();
  await page.route('**/api/studio/items*',async r=>{
    await threads.promise;
    await r.fulfill({json:{items:[],threads:[{id:'one',name:'one'},{id:'two',name:'two'}]}});
  });
  let models=Promise.withResolvers();
  await page.route('**/api/models',async r=>r.fulfill({json:await models.promise}));
  let imports=0,sends=0,hold;
  await page.route('**/api/chat',r=>{sends++;return r.fulfill({body:'{}\n'});});
  await page.route('**/api/studio/vault/**',async r=>{
    const path=new URL(r.request().url()).pathname;
    if(path.endsWith('/storage'))return r.fulfill({json:{remainingBytes:5000,limitBytes:10000}});
    if(path.endsWith('/items'))return r.fulfill({json:{items}});
    if(path.endsWith('/import')){
      imports++;
      if(hold)await hold.promise;
      return r.fulfill({json:{id:imported,mime:'image/png',size:png.length}});
    }
    if (path.includes(video.id)) return r.fulfill({body:mp4,contentType:video.mime});
    return r.fulfill({body:png,contentType:'image/png'});
  });
  await page.route('**/api/studio/media/**',r=>r.fulfill({body:png,contentType:'image/png'}));
  const load=()=>page.goto(base+'/admin/coding',{waitUntil:'networkidle'});
  const confirm=()=>page.locator('.iv-foot .iv-main').click();
  const chooseChat=async()=>{
    await page.locator('#attach').click();
    await page.getByText('จาก Image Vault',{exact:true}).click();
    await page.locator('.iv-pick').click();
  };
  const chooseStudio=async()=>{
    if(await page.locator('#stOptionsPanel').isHidden())await page.locator('#stOptionsToggle').click();
    await page.locator('#stVaultOpen').click();
    await page.locator('.iv-pick').click();
  };
  const expectChange=async message=>{
    await page.locator('.iv-small .iv-msg').filter({hasText:message}).waitFor();
    assert.equal(await page.locator('.iv-browser[open]').count(),0);
    await page.locator('.iv-small .iv-main').click();
  };
  const refs=page.locator('#stRefs [data-id]');
  await load();
  await chooseChat();
  // A settings save replaces the provider with a fresh object for the same provider.
  await page.locator('#saveSys').evaluate(el=>el.onclick());
  await confirm();
  await page.locator('#chips b').waitFor();
  assert.equal(imports,0);

  // A different provider with the same model must not accept this selection.
  await chooseChat();
  settings.providers[0]={...chat,id:'other'};
  await page.locator('#saveSys').evaluate(el=>el.onclick());
  await confirm();
  await expectChange('เปิดคลังในแชทที่ต้องการ');
  settings.providers[0]=chat;
  await page.locator('#saveSys').evaluate(el=>el.onclick());

  await page.locator('#stOpen').click();
  // The plus button can be used before Studio resolves the default thread.
  await page.locator('#stAttach').click();
  await page.getByText('จาก Image Vault',{exact:true}).click();
  await page.locator('.iv-pick').click();
  threads.resolve();
  await page.locator('[data-thread="one"].on').waitFor();
  assert.equal(await page.locator('#stModel').inputValue(),'');
  assert.equal(await page.locator('.iv-foot span').textContent(),'เลือก 1 / 8');
  models.resolve({models:['qwen-rapid-aio-nsfw-v23']});
  await page.waitForFunction(()=>document.querySelector('#stModel').value==='qwen-rapid-aio-nsfw-v23');
  await confirm();
  await refs.waitFor();
  assert.equal(imports,1);
  await page.locator('#stRefs [data-rm]').click();

  // A deliberate model change must be detected before the first POST.
  await chooseStudio();
  await page.locator('#stModel').evaluate(el=>{el.value='gpt-image-1';el.dispatchEvent(new Event('change'));});
  await confirm();
  await expectChange('เลือกโมเดลใหม่');
  assert.equal(imports,1);

  // A late response must not append to a different conversation.
  await chooseStudio();
  hold=Promise.withResolvers();
  const started=page.waitForRequest(r=>r.url().endsWith('/import'));
  await confirm();
  await started;
  await page.locator('[data-thread="two"]').evaluate(el=>el.click());
  hold.resolve();
  await expectChange('เปิดคลังในแชทที่ต้องการ');
  assert.equal(await refs.count(),0);

  // A catalog refresh cannot invalidate a user selection during import.
  models=Promise.withResolvers();
  hold=Promise.withResolvers();
  await load();
  await page.locator('#stOpen').click();
  await chooseStudio();
  const inFlight=page.waitForRequest(r=>r.url().endsWith('/import'));
  await confirm();
  await inFlight;
  models.resolve({models:['gpt-image-1'],modelDetails:[{id:'gpt-image-1',supports_image_input:false}]});
  await page.waitForFunction(()=>document.querySelector('#stModel').value==='gpt-image-1');
  hold.resolve();
  await refs.waitFor();
  assert.equal(await refs.getAttribute('data-id'),imported);

  // With no provider, drafts work, but cannot be sent to a model.
  settings.providers=[];
  await load();
  await chooseChat();
  await confirm();
  await page.locator('#chips b').waitFor();
  await page.locator('#send').click();
  await page.locator('#toast').filter({hasText:'เลือกโมเดลปลายทาง'}).waitFor();
  assert.equal(sends,0);
  assert.equal(await page.locator('#chips b').count(),1);
  await page.locator('#stOpen').click();
  await chooseStudio();
  await confirm();
  await refs.waitFor();
  assert.equal(imports,4);

  // An explicitly text-only model must get the staged file.
  await page.locator('#stClose').click();
  settings.providers=[{...chat,model:'text-only',studioModelMetadata:[{id:'text-only',vision:false,supports_image_input:false}]}];
  await page.locator('#saveSys').evaluate(el=>el.onclick());
  await page.locator('#aMode').evaluate(el=>{el.value='off';});
  items=[video];
  await chooseChat();
  assert.equal(await page.locator('.iv-foot span').textContent(),'เลือก 1 / 7');
  await confirm();
  await page.locator('#chips b').nth(1).waitFor();
  const sent=page.waitForRequest(r=>r.url().endsWith('/api/chat'));
  await page.locator('#send').click();
  const payload=(await sent).postDataJSON();
  assert.equal(payload.provider.model,'text-only');
  assert.deepEqual(payload.messages.at(-1).images.map(a=>a.vaultId),[item.id,video.id]);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('Vault contexts passed: settings refresh, delayed thread and GPU catalog, text-only model, destination changes and drafts before connection.');
}
