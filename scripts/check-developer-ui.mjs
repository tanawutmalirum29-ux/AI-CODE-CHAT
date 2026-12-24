// Real admin login, queue and controls. GitHub is a read-only fixture, no remote writes.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

const require=createRequire(import.meta.url);
const {chromium}=require(require.resolve('playwright',{paths:[process.cwd(),process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES].filter(Boolean)}));
const directory=await mkdtemp(path.join(tmpdir(),'aicc-ui-'));
Object.assign(process.env,{NODE_ENV:'test',DATA_DIR:directory,LOCAL_WORKSPACE_DIR:directory,STORAGE_DRIVER:'file',
  SESSION_SECRET:'test'.repeat(16),ADMIN_PASSWORD:'test-only-password',GITHUB_TOKEN:'fixture-github-credential'});
const nativeFetch=globalThis.fetch;
const repository='example/project';
const branch={name:'main',commit:{sha:'a'.repeat(40)}};
globalThis.fetch=(url,options)=>{
  if (!String(url).startsWith('https://api.github.com/')) return nativeFetch(url,options);
  assert.equal(options.method,'GET');
  const route=new URL(url).pathname;
  const meta={full_name:repository,default_branch:'main',private:true};
  return Response.json(route==='/user/repos'?[meta]:route.endsWith('/branches')?[branch]:route.endsWith('/main')?branch:meta);
};
const {app}=await import('../server.js');
const server=app.listen(0,'127.0.0.1');
await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
async function worker(bearer,payload) {
  const response=await nativeFetch(base+'/api/developer/worker',{method:'POST',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+bearer},body:JSON.stringify(payload)});
  assert.equal(response.status,200);
  return response.json();
}
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined});
try {
  for (const [width,height] of [[390,844],[820,1100],[1440,1000]]) {
    const page=await browser.newPage({viewport:{width,height}});
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    const login=await page.request.post(base+'/api/auth/admin/login',{data:{password:process.env.ADMIN_PASSWORD}});
    assert(login.ok());
    await page.goto(base+'/admin/developer');
    await page.waitForSelector('#taskForm');
    const fit=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),'overflow '+width);
    await fit();
    const capture=async label=>{
      if (process.env.AICC_UI_ARTIFACT_DIR) await page.screenshot({path:path.join(process.env.AICC_UI_ARTIFACT_DIR,`dev-${width}-${label}.png`),fullPage:true});
    };
    await capture('empty');
    await page.click('#pair');
    assert.match(await page.textContent('#install'),/--local coder30/);
    assert(!((await page.textContent('#install')).includes('--share')));
    assert(await page.locator('#copyRepair').isVisible());
    await page.click('#close');
    await page.selectOption('[name=model]','qwen3-coder-next-80b');
    await page.click('#pair');
    assert.match(await page.textContent('#install'),/--local coder48/);
    await page.selectOption('#coderContext','32768');
    assert.match(await page.textContent('#install'),/coder48 --context=32768/);
    await page.click('#close');
    await page.selectOption('[name=model]','qwen3-coder-30b');
    await page.click('#pair');

    await page.click('#issue');
    await page.waitForFunction(()=>document.getElementById('code').textContent.length===43);
    const {secret}=await worker(await page.textContent('#code'),{action:'pair'});
    await page.click('#close');
    await page.fill('[name=repository]',repository);
    await page.locator('[name=repository]').blur();
    await page.waitForFunction(()=>document.querySelector('[name=branch]').value==='main');
    await page.fill('[name=rate]','0.5');
    await page.fill('[name=task]','เพิ่มช่องค้นหาและทดสอบการใช้งาน');
    await page.click('#start');
    await page.waitForSelector('#pause:visible',{timeout:12000});
    // Test checkpoint rendering with explicit fixture data and no paid Pod.
    const claim={action:'claim',model:'qwen3-coder-30b',context:16384,gpu:'Test worker'};
    const {job}=await worker(secret,claim);
    assert.equal(job.repository,repository);
    assert.equal(job.rounds,Number.MAX_SAFE_INTEGER);
    assert.equal(job.minutes,null);
    const data={plan:['อ่านรายการสินค้า','เพิ่มช่องค้นหา','ทดสอบคำค้นที่ไม่พบสินค้า'],
      files:[{path:'src/search.js',content:'export const match = (item, q) => item.includes(q);'}],
      tests:[{command:'node --test',code:0,current:true,output:'Search test passed'}],
      diff:'diff --git a/src/search.js b/src/search.js\n+export const match = (item, q) => item.includes(q);',
      round:155,tokens:2100,inspected:true,reviewed:true};
    await worker(secret,{action:'save',id:job.id,lease:job.lease,data,log:'$ node --test\nSearch test passed\nexit 0\n'});
    await page.waitForFunction(()=>document.getElementById('tokens').textContent==='2,100');
    assert.equal(await page.textContent('#turns'),'155');
    assert.match(await page.textContent('#files'),/src\/search.js/);
    assert.match(await page.textContent('#terminal'),/exit 0/);
    await fit();
    await capture('active');
    await page.click('#pause');
    await page.waitForSelector('#resume:visible');
    await page.reload();
    await page.click('#resume');
    await page.waitForSelector('#pause:visible');
    const resumed=await worker(secret,claim);
    assert.notEqual(resumed.job.lease,job.lease);
    assert.deepEqual(resumed.data.files,data.files);
    for (const tab of ['diff','tests','astra','terminal']) {
      await page.click('[data-tab='+tab+']');
      assert(await page.locator('#'+tab).isVisible());
      const panel=await page.textContent('#'+tab);
      assert(panel.includes(tab==='diff'?'item.includes':tab==='astra'?'src/search.js':'node --test'));
      assert(!panel.includes(secret));
    }
    await page.click('#stop');
    await page.waitForFunction(()=>document.getElementById('status').dataset.state==='stopped');
    await fit();
    await capture('report');
    assert.deepEqual(errors,[]);
    console.log('Passed',width,height);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
  await rm(directory,{recursive:true,force:true});
}
