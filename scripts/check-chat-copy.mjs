import assert from 'node:assert/strict';

// The mock stream controls token timing. The clipboard, renderer and saved chat are real.
export async function checkChatCopy(browser, base, storageState) {
  const context = await browser.newContext({storageState, hasTouch:true, viewport:{width:1024,height:768}});
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const first = 'ก่อนกรอบ\n\n> **VIDEO PROMPT**\n>\n> แสงเช้า & `sky` <blue>\n> บรรทัดถัดไป\n\nหลังกรอบ';
  const second = '> **อีกกรอบ**\n> [คู่มือ](https://example.com)\n\n```sh\necho hello\n```';
  const result = 'line one\n  <i>literal</i> & value\n';
  const read = () => page.evaluate(() => navigator.clipboard.readText());
  const quotes = page.locator('#log blockquote .block-copy');
  try {
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:base});
    await page.goto(base+'/admin/coding',{waitUntil:'networkidle'});
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = (url,options) => {
        if (url!=='/api/chat') return original(url,options);
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) {
            window.pushChatEvent = event => event
              ? controller.enqueue(new TextEncoder().encode(JSON.stringify(event)+'\n'))
              : controller.close();
          }
        })));
      };
    });
    await page.locator('#msg').fill('ทดสอบคัดลอกทีละส่วน');
    await page.locator('#send').click();
    await page.waitForFunction(()=>window.pushChatEvent!==undefined);
    await page.evaluate(text=>window.pushChatEvent({t:text}),first);
    await quotes.first().tap();
    assert.equal(await read(),'VIDEO PROMPT\n\nแสงเช้า & sky <blue>\nบรรทัดถัดไป');
    const saved = page.waitForResponse(r=>r.request().method()==='PUT' && r.url().includes('/api/chats/') &&
      r.request().postData()?.includes('อีกกรอบ'));
    await page.evaluate(({second,result})=>{
      window.pushChatEvent({tool:{id:'test',name:'local_run',sum:'example command'}});
      window.pushChatEvent({res:{id:'test',ok:true,out:result,exitCode:0}});
      window.pushChatEvent({t:second});
      window.pushChatEvent({done:true,model:'fixture'});
      window.pushChatEvent(null);
    },{second,result});
    const response=await saved;
    assert.ok(response.ok());
    await quotes.nth(1).tap();
    assert.equal(await read(),'อีกกรอบ\nคู่มือ');
    await page.locator('#log .tool > summary').tap();
    await page.locator('#log .tool-output .block-copy').tap();
    assert.equal(await read(),result);
    await page.locator('#log .code [data-a="copy"]').tap();
    assert.equal(await read(),'echo hello\n');
    await page.locator('#log .assistant .message-copy').tap();
    assert.equal(await read(),first+'\n\n'+second);

    await page.setViewportSize({width:375,height:750});
    await page.reload({waitUntil:'networkidle'});
    await quotes.nth(1).waitFor();
    assert.equal(await quotes.count(),2);
    assert.ok(await quotes.evaluateAll(buttons=>buttons.every(button=>{
      const r=button.getBoundingClientRect();
      return r.left>=0 && r.right<=innerWidth && r.height>=40;
    })));
    // Exercise the fallback used when Safari denies Clipboard API access.
    await page.evaluate(()=>Object.defineProperty(navigator.clipboard,'writeText',{value:async()=>{throw Error('denied');}}));
    await quotes.first().tap();
    assert.equal(await read(),'VIDEO PROMPT\n\nแสงเช้า & sky <blue>\nบรรทัดถัดไป');
    assert.deepEqual(errors,[]);
    await context.request.delete(response.url(),{headers:{origin:base}});
    console.log('Chat copy passed: streaming quote, multiple blocks, tool output, code, whole answer, mobile fallback and saved chat.');
  } finally {
    await context.close();
  }
}
