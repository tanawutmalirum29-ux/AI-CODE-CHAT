// Real app + browser. The generated PNG buffers below are file fixtures only.
import {createRequire} from 'node:module';
import {mkdtemp,rm,mkdir,readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {encode} from 'fast-png';
import {gameGitFixture} from './game-git-fixture.mjs';
const require=createRequire(import.meta.url);
const {chromium}=require(require.resolve('playwright',{paths:[process.cwd(),process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES].filter(Boolean)}));
const root=await mkdtemp(path.join(os.tmpdir(),'check-game-'));
const repo=path.join(root,'repo'),local=gameGitFixture(repo);
const password=randomUUID();
Object.assign(process.env,{NODE_ENV:'test',STORAGE_DRIVER:'file',DATA_DIR:root,LOCAL_WORKSPACE_DIR:path.join(root,'workspaces'),
  SESSION_SECRET:randomUUID(),ADMIN_PASSWORD:password,DATA_KEY:'',GITHUB_TOKEN:'local-test-only',RUNPOD_IMAGE_API_KEY:'',RUNPOD_IMAGE_BASE_URL:''});
const {app}=await import('../server.js');
const server=app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined});
try {
  const context=await browser.newContext();
  const login=await context.request.post(base+'/api/auth/admin/login',{data:{password}});
  assert.equal(login.status(),200);
  const page=await context.newPage(),errors=[];
  page.setDefaultTimeout(6000);
  page.on('pageerror',error=>{errors.push(error);console.error(error);});
  const click=async selector=>page.locator(selector).first().click();
  const action=async name=>click('[data-do="'+name+'"]:visible');
  const tab=async name=>click('nav [data-id="'+name+'"]');
  const capture=async name=>{
    if (process.env.AICC_UI_ARTIFACT_DIR) await page.screenshot({path:path.join(process.env.AICC_UI_ARTIFACT_DIR,name+'.png')});
    assert.ok(await page.evaluate(()=>{
      window.scrollTo(10000,10000);
      document.scrollingElement.scrollTop=10000;
      document.scrollingElement.scrollLeft=10000;
      return scrollX===0 && scrollY===0 && document.scrollingElement.scrollWidth<=innerWidth+1 &&
        document.scrollingElement.scrollHeight<=innerHeight+1;
    }),name+' document overflow');
  };
  const play=async()=>{
    await page.getByText('ขึ้นรถไฟ',{exact:true}).click();
    await page.getByText(/ส่งข่าวมาด้วยนะ/).waitFor();
    await page.getByText('จบ · เล่นอีกครั้ง').click();
    await page.getByText('อยู่ต่อกับมีนา',{exact:true}).click();
    await page.getByText(/ขอบคุณที่อยู่ด้วยกัน/).waitFor();
  };
  await page.goto(base+'/admin/game');
  await page.locator('#welcome').waitFor();
  await capture('welcome');
  await action('sample');
  await page.locator('.card').first().waitFor();
  const pid=new URL(page.url()).searchParams.get('project');
  assert.ok(pid);
  for (const width of [1440,820,390]) {
    await page.setViewportSize({width,height:900});
    await tab('board');await capture('board-'+width);
    await tab('preview');await action('reset');
    const stage=page.locator('.vn-stage');
    const original=await stage.boundingBox();
    assert.ok(original && original.height>0 && original.width>0);
    const stable=async()=>{
      const next=await stage.boundingBox();
      for(const key of ['x','y','width','height']) assert.ok(Math.abs(original[key]-next[key])<1,'preview moved: '+key);
    };
    await page.locator('[name=debug]').check();await stable();
    await page.locator('[name=debug]').uncheck();await stable();
    await play();await stable();await capture('play-'+width);
    for (const view of ['story','bible','assets','git','logs']) {await tab(view);await capture(view+'-'+width);}
    await action('settings');await capture('settings-'+width);await action('close');
    if (width<=820) {
      await tab('properties');await page.locator('#inspector').waitFor();
      await tab('outline');await page.locator('#outline').waitFor();
    }
  }
  await tab('board');await click('.card [data-do=edit]');
  assert.equal(await page.locator('#options section').count(),2);
  await click('#addOption');await page.locator('#options section').last().getByText('ลบตัวเลือก').click();
  assert.equal(await page.locator('[name=option_0_to]').inputValue(),'board');
  await page.locator('textarea[name=text]').fill('ข้อความที่แก้แล้ว');await click('#submit');
  await page.locator('#modal').waitFor({state:'hidden'});
  await page.reload();await page.getByText('ข้อความที่แก้แล้ว',{exact:true}).waitFor();
  await tab('story');await click('[data-do=scene][data-id=rain]');
  await page.locator('#fields [name=name]').fill('สถานีปลายทาง');
  await click('#submit');await page.locator('.scene-title').getByText('สถานีปลายทาง').waitFor();
  await tab('bible');await click('[data-do=record][data-id="characters:mina"]');
  await page.locator('[name=outfit]').fill('เสื้อกันฝน');
  await click('#submit');await page.locator('.bio').getByText(/เสื้อกันฝน/).waitFor();
  await tab('assets');await click('#canvas [data-do=plan][data-id="mina-worried"]');
  assert.equal(await page.locator('[name=refs]').inputValue(),'mina-calm');
  assert.equal(await page.locator('[name=size]').inputValue(),'768x1024');
  await page.locator('[name=kind]').selectOption('video');
  await page.locator('#videoPlan').waitFor();await capture('video-plan-390');await action('close');
  const url=base+'/api/games/'+pid;
  let data=await (await context.request.get(url)).json();
  const imported={op:'configure',mode:'auto',permissions:{push:true,merge:true},produce:true,
    story:{...data.story,title:'บทนำเข้า'},plans:data.plans};
  page.once('dialog',dialog=>dialog.accept());
  await page.locator('#importFile').setInputFiles({name:'game-studio.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(imported))});
  await page.locator('#outline h2').filter({hasText:'บทนำเข้า'}).waitFor({state:'attached'});
  data=await (await context.request.get(url)).json();
  assert.equal(data.mode,'plan');
  assert.ok(!data.permissions.merge && !data.permissions.push);
  const post=async (obj,suffix='')=>{
    const response=await context.request.post(url+suffix,{data:{...obj,revision:data.revision}});
    assert.equal(response.status(),200,await response.text());
    data=await response.json();
  };
  for (const [i,plan] of data.plans.entries()) {
    const png=Buffer.from(encode({width:16,height:16,channels:4,data:new Uint8Array(1024).fill(90+i*45)}));
    await post({asset:plan.id,data:png.toString('base64'),approve:true},'/upload');
  }
  await post({op:'configure',mode:'review',target:local.target,permissions:{read:true,edit:true,push:true,upload:true,pr:true}});
  await post({op:'publish',pr:true},'/github');
  assert.equal(data.git.commit,local.head());
  await post({op:'rename',asset:'station-rain',path:'assets/backgrounds/night-platform.png'});
  await page.reload();await tab('assets');
  await page.locator('.asset img').first().waitFor();
  assert.equal(await page.locator('.asset img').count(),3);
  const variation=Buffer.from(encode({width:16,height:16,channels:4,data:new Uint8Array(1024).fill(145)}));
  await post({asset:'mina-calm',data:variation.toString('base64')},'/upload');
  await page.reload();await tab('assets');await action('compare');
  assert.equal(await page.locator('#fields img').count(),2);
  await action('close');
  // Make a short, local VP8 test pattern. No external provider or real
  // customer content is involved. Verify actual frame decode before use.
  const webm=await page.evaluate(async()=>{
    const canvas=document.createElement('canvas');
    canvas.width=96;canvas.height=64;
    const stream=canvas.captureStream(12),parts=[];
    const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});
    recorder.ondataavailable=e=>parts.push(e.data);
    const stopped=new Promise(resolve=>{recorder.onstop=resolve;});
    recorder.start();
    for (let i=0;i<8;i++) {
      const ctx=canvas.getContext('2d');
      ctx.fillStyle=i%2?'#281a40':'#49a6bf';ctx.fillRect(0,0,96,64);
      await new Promise(r=>setTimeout(r,100));
    }
    recorder.stop();await stopped;stream.getTracks().forEach(track=>track.stop());
    const bytes=await new Blob(parts).arrayBuffer();
    return btoa(String.fromCharCode(...new Uint8Array(bytes)));
  });
  data.plans.push({kind:'video',id:'clip',path:'assets/platform.webm',refs:['station-rain'],prompt:'Test clip'});
  data.story.chapters[0].scenes[0].shots[0].assets.push('clip');
  await post({op:'save',plans:data.plans,story:data.story});
  await post({asset:'clip',data:webm,approve:true},'/upload');
  assert.equal(data.assets.clip.selected,undefined);
  await page.reload();await tab('assets');
  await page.getByText(/ถอดรหัสสำเร็จ/).waitFor({timeout:18000});
  data=await (await context.request.get(url)).json();
  assert.equal(data.assets.clip.versions[0].width,96);
  await post({op:'select',asset:'clip',version:1});
  assert.equal((await (await context.request.get(url+'/check')).json()).ready,true);
  await post({op:'publish',pr:true},'/github');
  assert.equal(data.git.commit,local.head());
  assert.equal(local.pulls.length,1);
  assert.equal(local.git('ls-tree','-r','--name-only',data.git.commit,'--','game/assets/backgrounds'),'game/assets/backgrounds/night-platform.png');
  await tab('outline');
  await action('coding');
  await page.waitForURL('**/admin/coding?game='+pid);
  await page.waitForFunction(()=>document.querySelector('.workspace-target-source')?.textContent==='Game Studio');
  assert.equal(await page.locator('#projectSelect').inputValue(),pid);
  const zip=await context.request.get(url+'/download');
  assert.equal(zip.status(),200);
  const archive=path.join(root,'archive'),copy=path.join(root,'copy');
  await mkdir(archive);
  execFileSync('python3',['-c','import io,sys,zipfile;zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).extractall()'],{input:await zip.body(),cwd:archive});
  local.git('clone','--quiet','--no-local','--branch',local.target.branch,repo,copy);
  assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:copy}).toString().trim(),data.git.commit);
  for (const file of Object.keys(data.git.files))
    assert.ok((await readFile(path.join(archive,file))).equals(await readFile(path.join(copy,file))),file);
  await rm(repo,{recursive:true});
  await context.setOffline(true);
  // File navigation can be disabled by Chrome enterprise policy. Supply
  // only bytes from the clean clone, without a running preview server.
  await context.route('https://game.invalid/**',route=>{
    const file=new URL(route.request().url()).pathname;
    if (!/^\/game\/[\w/.-]+$/.test(file)||file.includes('..')) return route.abort();
    return route.fulfill({path:path.join(copy,file)});
  });
  await page.goto('https://game.invalid/game/index.html');
  await page.waitForFunction(()=>document.querySelector('.vn-stage video')?.videoWidth===96);
  await page.getByRole('button',{name:'เปิดเสียง'}).click();
  assert.equal(await page.locator('.vn-stage video').evaluate(v=>v.muted),false);
  await play();
  assert.equal(await page.locator('.vn-stage img').count(),2);
  await page.waitForFunction(()=>[...document.images].every(img=>img.naturalWidth===16));
  assert.deepEqual(errors,[]);
  console.log('Game Studio OK: 3 widths, import, editor, both routes, decoded WebM and PNG from offline clone');
} finally {
  local.restore();
  await browser.close();server.close();await rm(root,{recursive:true,force:true});
}
