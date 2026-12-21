import assert from 'node:assert/strict';

// Hold each DELETE open until the UI has already reacted. No live account,
// external models or network timing assumptions are required.
export async function checkResponsiveDeletes(browser, base, storageState, png) {
  const page = await browser.newPage({storageState, viewport:{width:1440,height:940}});
  page.setDefaultTimeout(6500);
  const errors = [], requests = [], holds = new Map();
  page.on('pageerror', e => errors.push(e.message));
  const by = selector => page.locator(selector);
  const click = selector => by(selector).click();
  const gone = selector => by(selector).waitFor({state:'detached'});
  const hold = path => {
    const release = Promise.withResolvers();
    holds.set(path, release);
    return {
      fail: () => release.resolve({status:409, json:{error:'fixture conflict'}}),
      ok: (json = {ok:true}) => release.resolve({json})
    };
  };
  const settings = {cur:0, amode:'off', providers:['alpha','beta'].map(id => ({
    id, name:id, type:'openai', model:'gpt-4o', chatOnly:true, hasKey:true, keyTail:'demo'
  }))};
  const chat = {id:'chat1', title:'existing chat', history:[{role:'user',content:'hi'}], view:[{r:'u',text:'hi'}]};
  const threads = [{id:'one',name:'First'},{id:'two',name:'Second'}];
  const items = ['a','b'].map((id,i) => ({id, threadId:'one', status:'done', kind:'image', prompt:id, createdAt:2-i,
    refIds:[], outputs:[{id:id+'-img',mime:'image/png'}]}));
  await page.route('**/api/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    requests.push(req.method()+' '+path);
    if (req.method() === 'DELETE') {
      const action = holds.get(path);
      if (!action) { errors.push('unexpected delete '+path); return route.abort(); }
      return route.fulfill(await action.promise);
    }
    const json = data => route.fulfill({json:data});
    if (path === '/api/me') return json({loggedIn:true,admin:true,role:'admin',login:'fixture'});
    if (path === '/api/public/me') return json({config:{modes:{}},credits:{},entitlements:{}});
    if (path === '/api/providers/reconcile' || path === '/api/settings') return json(settings);
    if (path === '/api/chats') return json([chat]);
    if (path === '/api/chats/chat1') return json(chat);
    if (path.endsWith('/studio/items')) return json({threads, items});
    if (path.includes('/media/')) return route.fulfill({contentType:'image/png',body:png});
    if (path === '/api/admin/public-config') return json({config:{modes:{}},providers:[]});
    return json({projects:[],items:[],files:[]});
  });
  try {
    await page.goto(base+'/admin/coding');
    await by('#chatRows button').filter({hasText:chat.title}).click();
    await by('#log .user').waitFor();
    await click('.history-tools > summary');
    const chatDelete = hold('/api/chats/chat1');
    await click('#cDel'); await click('#dlgOk');
    await gone('#log .user');
    assert.ok(!(await by('#chatRows').innerText()).includes(chat.title));
    await by('#msg').fill('new draft');
    chatDelete.fail();
    await by('#toast').filter({hasText:'fixture conflict'}).waitFor();
    assert.equal(await by('#msg').inputValue(),'new draft');
    assert.ok((await by('#chatRows').innerText()).includes(chat.title));
    assert.equal(requests.filter(r=>r==='GET /api/chats').length,1);

    await click('#cfgOpen');
    const alpha = hold('/api/providers/alpha/key'), beta = hold('/api/providers/beta/key');
    for (const id of ['alpha','beta']) {
      const card = '#cfgList [data-id="'+id+'"]';
      await click(card+' summary'); await click(card+' [data-a=delkey]'); await click('#dlgOk');
      await gone(card+' [data-a=delkey]');
      assert.ok(!(await by(card).innerText()).includes('demo'));
    }
    assert.equal(requests.filter(r=>r==='DELETE /api/providers/beta/key').length,0);
    alpha.fail();
    await by('#cfgList [data-id=alpha] [data-a=delkey]').waitFor({state:'attached'});
    beta.ok({...settings, providers:[settings.providers[0],{...settings.providers[1],hasKey:false,keyTail:''}]});
    await by('#toast').filter({hasText:'ลบคีย์แล้ว'}).waitFor();
    assert.equal(await by('#cfgList [data-a=delkey]').count(),1);
    const provider = hold('/api/providers/beta');
    await click('#cfgList [data-id=beta] summary'); await click('#cfgList [data-id=beta] [data-a=delprov]'); await click('#dlgOk');
    await gone('#cfgList [data-id=beta]');
    provider.ok({...settings,providers:settings.providers.slice(0,1)});
    await by('#toast').filter({hasText:'ลบรายการแล้ว'}).waitFor();

    const keys = hold('/api/keys');
    await click('.cfg-danger summary'); await click('#cfgDelAll'); await click('#dlgOk');
    await gone('#cfgList [data-a=delkey]');
    keys.fail();
    await by('#cfgList [data-a=delkey]').waitFor({state:'attached'});

    await page.goto(base+'/admin/coding#studio');
    const embedded = hold('/api/studio/items/a');
    await click('.st-turn[data-id=a] [data-act=del]'); await click('#dlgOk');
    await gone('.st-turn[data-id=a]');
    embedded.fail();
    await by('.st-turn[data-id=a]').waitFor();
    assert.deepEqual(await by('.st-turn').evaluateAll(rows=>rows.map(r=>r.dataset.id)), ['a','b']);
    await by('#stPrompt').fill('retain draft');
    const embeddedThread = hold('/api/studio/threads/one');
    await click('#stThreadDel'); await click('#dlgOk');
    await gone('[data-thread=one]');
    assert.equal(await by('#stPrompt').inputValue(),'');
    embeddedThread.fail();
    await click('[data-thread=one]');
    assert.equal(await by('#stPrompt').inputValue(),'retain draft');

    await page.goto(base+'/admin/studio');
    const thread = hold('/api/studio/threads/two');
    await click('[data-thread-delete=two]'); await click('.uik-btn.danger');
    await gone('[data-thread-open=two]');
    assert.ok(await by('[data-thread-delete=one]').isDisabled());
    await click('[data-thread-open=one]');
    thread.fail();
    await by('#status').filter({hasText:'fixture conflict'}).waitFor({state:'attached'});
    const image = hold('/api/studio/items/a');
    await click('[data-del=a]'); await click('.uik-btn.danger');
    await gone('[data-item-id=a]');
    await by('[data-item-id=b]').waitFor();
    assert.equal(await by('#galleryCount').innerText(),'1');
    image.fail();
    await by('[data-item-id=a]').waitFor();
    assert.deepEqual(await by('.turn-card').evaluateAll(cards=>cards.map(c=>c.dataset.itemId)),['a','b']);
    await click('#adminThreadBack');
    await by('[data-thread-open=two]').waitFor();

    await page.goto(base+'/');
    const clear = hold('/api/public/studio/items');
    await click('#clearAll'); await click('.uik-btn.danger');
    await gone('[data-item-id]');
    clear.ok({ok:true,removed:1,skippedRunning:1,removedIds:['a']});
    await by('[data-item-id=b]').waitFor();
    assert.equal(await by('[data-item-id=a]').count(),0);
    assert.equal(requests.filter(r=>r==='GET /api/public/studio/items').length,1);
    assert.deepEqual(errors,[]);
    console.log('Responsive chat, provider, key, Studio thread, item and bulk deletes passed.');
  } finally {
    for (const action of holds.values()) action.resolve({status:409,json:{}});
    await page.close();
  }
}
