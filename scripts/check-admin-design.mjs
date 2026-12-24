import assert from 'node:assert/strict';

// Called from check-admin-lock with a disposable, local admin account.
export async function checkAdminDesign(browser, base, storageState) {
  const page = await browser.newPage({storageState,viewport:{width:1280,height:712},hasTouch:true});
  page.setDefaultTimeout(8500);
  const errors = [], writes = [];
  const settings = {cur:0,amode:'off',providers:[
    {id:'alpha',name:'Sample chat',type:'openai',model:'gpt-4o',hasKey:true,keyTail:'demo',chatOnly:true},
    {id:'beta',name:'Sample images',type:'openai',model:'gpt-image-1',models:['gpt-image-1'],hasKey:true,keyTail:'demo',studioModelsFetchedAt:Date.now()},
    {id:'gamma',name:'Example',type:'anthropic',model:'sample'}
  ]};
  const by = selector => page.locator(selector);
  const show = selector => by(selector).waitFor({state:'visible'});
  const click = selector => by(selector).click();
  const fit = async selector => {
    const diff = await by(selector).evaluate(n=>n.scrollWidth - n.clientWidth);
    assert.ok(diff <= 2,selector+' overflows by '+diff+'px');
  };
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/api/providers/reconcile',r=>r.fulfill({json:settings}));
  await page.route('**/api/settings',r=>{
    if (r.request().method()==='PUT') writes.push(r.request().postDataJSON());
    return r.fulfill({json:settings});
  });
  await page.route('**/api/models',r=>r.fulfill({json:{models:['gpt-image-1']}}));
  await page.route('**/api/studio/vault/storage',r=>r.fulfill({json:{remainingBytes:1000,limitBytes:2000}}));
  let quickRequests = 0;
  await page.route('**/api/quick-key',r=>{
    quickRequests++;
    return r.fulfill({status:400,json:{error:'Test key rejected'}});
  });
  try {
    await page.goto(base+'/admin');
    await show('[data-section="overview"]');
    await click('#adminMain [data-jump]');
    await by('.admin-hub input[type="search"]').fill('RunPod');
    assert.equal(await by('.admin-hub nav a').first().getAttribute('href'),'/admin/coding#gpu');
    await by('.admin-hub input[type="search"]').fill('นักพัฒนา AI');
    assert.equal(await by('.admin-hub nav a').first().getAttribute('href'),'/admin/developer');
    await page.keyboard.press('Escape');
    for (const route of ['studio-models','providers','system']) {
      await click('#adminNav [data-page="'+route+'"]');
      await show('[data-section="'+route+'"]');
      assert.equal(await by('[data-section]:visible').count(),1);
      await fit('#adminMain');
    }
    assert.equal(await by('#adminNav [data-page=public],#adminNav [data-page=safety],#adminNav [data-page=invites]').count(),0);
    await page.goto(base+'/admin/coding');
    await show('#chatPane');
    await click('#projectPaneBtn');
    await show('#githubWorkspace');
    assert.ok(await by('#chatPane').isHidden());
    await click('#chatPaneBtn');
    await by('#msg').fill('Draft in coding');
    await click('#stOpen');
    await show('#stModelTab');
    await show('#stQuickVault');
    await show('#stThreadList button:first-child');
    for (const [mode,text] of [['video','เริ่มสร้างวิดีโอ'],['image','เริ่มสร้างภาพ'],['swap','เลือกภาพเพื่อสลับหน้า'],['image','เริ่มสร้างภาพ']]) {
      await click('#stKind [data-k="'+mode+'"]');
      assert.equal(await by('#stFeed .st-hint b').innerText(),text);
      if (mode==='swap') await show('#stConsent');
    }
    await click('.st-ideas button:first-child');
    const draft = await by('#stPrompt').inputValue();
    assert.ok(draft.length>10);
    await click('#stOptionsTab');
    await show('#stInspector #stAspect');
    await by('#stCount').selectOption('2');
    await click('#stModelTab');
    await click('#stGpuLink');
    await show('#gpuBox');
    await by('#gpuBox [data-field="name"]').first().fill('Draft endpoint');
    await click('.cfg-sidebar [href="#providers"]');
    await show('#cfgList');
    assert.equal(await by('.kc:visible').count(),3);
    await by('#findProvider').fill('image-1');
    assert.equal(await by('.kc:visible').count(),1);
    await click('.kc:visible [data-a="edit"]');
    await show('#pSave');
    assert.equal(await by('#pSel').inputValue(),'1');
    await by('#pModel').fill('draft-only');
    await click('[data-settings="manual"] > a');
    assert.equal(writes.length,0);
    await by('#findProvider').fill('');
    await by('#providerFilter').selectOption('missing');
    assert.equal(await by('.kc:visible').count(),1);
    await click('#cfgAdd');
    await by('#qKey').fill('sample-not-a-key');
    await by('#qKey').dispatchEvent('paste');
    await page.waitForTimeout(125);
    assert.equal(quickRequests,0);
    await click('#qSubmit');
    await page.waitForFunction(()=>document.querySelector('#qOut').textContent.includes('Test key rejected'));
    assert.equal(quickRequests,1);
    await click('.manual-link');
    await show('#pAdd');
    assert.equal(await by('#qKey').inputValue(),'');
    await by('#pName').fill('Example connection');
    await by('#pType').selectOption('openai');
    await by('#pModel').fill('sample');
    await click('#pAdd');
    await show('#cfgAdd');
    assert.equal(writes.length,1);
    assert.equal(writes[0].providers.at(-1).name,'Example connection');
    assert.equal(writes[0].providers[1].model,'gpt-image-1');
    await click('.cfg-sidebar [href="#gpu"]');
    await show('#gpuBox');
    assert.equal(await by('#gpuBox [data-field="name"]').first().inputValue(),'Draft endpoint');
    await click('#cfgClose');
    await show('#stPrompt');
    assert.equal(await by('#stPrompt').inputValue(),draft);
    assert.equal(await by('#stCount').inputValue(),'2');
    for (const [width,height] of [[390,844],[820,1080],[1024,768],[1280,712],[1440,940]]) {
      await page.setViewportSize({width,height});
      await page.waitForFunction(w=>document.querySelector('#stOptionsPanel').parentElement.id===(w>=1024?'stInspector':'stComposer'),width);
      await click('#stOptionsToggle');
      await show('#stAspect');
      await fit('#stOptionsPanel');
      await click('#stOptionsToggle');
      await fit('#studio');
      await fit('#stComposer');
      const button = await by('#stSend').boundingBox();
      assert.ok(button.x>=0 && button.x+button.width <= width && button.y+button.height<=height);
      const lock = await by('#adminQuickLock').boundingBox();
      assert.ok(lock.x>=button.x+button.width || lock.y+lock.height<button.y || lock.y>button.y+button.height);
    }
    await click('#stClose');
    await show('#msg');
    assert.equal(await by('#msg').inputValue(),'Draft in coding');
    await page.setViewportSize({width:390,height:844});
    for (const route of ['providers','gpu','manual','diagnostics','instructions']) {
      await page.goto(base+'/admin/coding#'+route);
      await show('[data-settings="'+route+'"]');
      await fit('#cfgBody');
      assert.equal(await by('[data-settings]:visible').count(),1);
    }
    await page.goto(base+'/admin/manga');
    await click('#welcomeCreate');
    await by('#newProjectName').fill('Fictional story');
    await click('#createProjectSubmit');
    for (const name of ['assets','scenes','settings','gallery']) {
      await click('[data-tab="'+name+'"]');
      await show('#'+name+'Tab');
      assert.equal(await by('.tab-panel:visible').count(),1);
      await fit('#projectView');
    }
    await page.goto(base+'/admin/studio');
    await show('#threadQuery');
    await click('#threadRunning');
    assert.equal(await by('#threadRunning').getAttribute('aria-pressed'),'true');
    await click('#adminThreadNew');
    await show('#adminThreadName');
    await click('[data-mode="video"]');
    await click('[data-mode="swap"]');
    await click('#adminThreadBack');
    await show('#threadQuery');
    assert.deepEqual(errors,[]);
    console.log('Admin workspaces passed: isolated pages, credentials, draft retention, Studio modes and responsive layouts.');
  } finally { await page.close(); }
}
