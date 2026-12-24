// Browser integration with the real PNG issuer and one-use exchange.
// Test catalogs only. No RunPod account, real camera or GPU is required.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtempSync,rmSync,existsSync,readFileSync} from 'node:fs';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const require=createRequire(import.meta.url);
const {chromium}=require(require.resolve('playwright',{paths:[process.cwd(),process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES].filter(Boolean)}));
const dir=mkdtempSync(join(tmpdir(),'pod-qr-')), password=randomUUID();
const py=spawn(process.env.PYTHON || 'python3',['-c',`
import os, socket, sys, secrets, uvicorn
from pathlib import Path
from fastapi import FastAPI, HTTPException, Request
sys.path.insert(0, 'runpod/bridge')
import pod_pair
root=Path(sys.argv[1])
pod_pair.WORKSPACE=root/'workspace'
pod_pair.WORKSPACE.mkdir()
os.environ['RUNPOD_POD_ID']='testpod42'
main=FastAPI()
def service(port,role):
    app=FastAPI()
    key=secrets.token_urlsafe(36)
    pod_pair.register_pairing(app,port,role,key,root=root)
    @app.get('/v1/models')
    async def models(request:Request):
        if request.headers.get('authorization')!='Bearer '+key:
            raise HTTPException(401)
        return {'data':[{'id':'qwen4-prompt','type':'chat','vision':True,'capabilities':['chat_jobs_v1','mali_context_v1'] if port==8000 else []}] if role=='chat' else [{'id':'qwen-image','kind':'image'}]}
    main.mount('/'+str(port),app)
service(8001,'studio')
service(8000,'chat')
service(9213,'chat')
sock=socket.socket()
sock.bind(('127.0.0.1',0))
(root/'port').write_text(str(sock.getsockname()[1]))
uvicorn.Server(uvicorn.Config(main,log_level='warning')).run(sockets=[sock])
`,dir],{stdio:['ignore','ignore','inherit']});
const real=globalThis.fetch;
let browser,server;
try {
  for (let i=0;i<200 && !existsSync(join(dir,'port')) && py.exitCode===null;i++) await sleep(100);
  const port=readFileSync(join(dir,'port'),'utf8');
  Object.assign(process.env,{ADMIN_PASSWORD:password,ADMIN_TOTP_SECRET:'',DATA_DIR:dir,STORAGE_DRIVER:'file',
    SESSION_SECRET:randomUUID(),NODE_ENV:'test',ALLOW_PRIVATE_URLS:'1',RUNPOD_IMAGE_BASE_URL:'',RUNPOD_IMAGE_API_KEY:''});
  const modelBodies=[];
  globalThis.fetch=(url,opts)=>{
    const jobs='https://testpod42-8000.proxy.runpod.net/v1/chat/jobs';
    const id='11111111-2222-3333-4444-111111111111';
    if(String(url)===jobs) {
      modelBodies.push(JSON.parse(opts.body));
      return Response.json({id});
    }
    if(String(url)===jobs+'/'+id+'/events/0' || String(url)==='https://testpod42-9213.proxy.runpod.net/v1/chat/completions') {
      if (opts.body) modelBodies.push(JSON.parse(opts.body));
      const delta = {choices:[{delta:{content:'fixture-image-ok-'+modelBodies.length},finish_reason:'stop'}]};
      return new Response('data: '+JSON.stringify(delta)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    }
    const match=/^https:\/\/testpod42-(\d+)\.proxy\.runpod\.net(\/v1\/(?:pair|models))$/.exec(String(url));
    if (!match) throw Error('Unexpected test URL');
    return real('http://127.0.0.1:'+port+'/'+match[1]+match[2],opts);
  };
  const {app}=await import('../server.js');
  server=app.listen(0,'127.0.0.1');
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE_PATH || undefined});
  const context=await browser.newContext({baseURL:'http://127.0.0.1:'+server.address().port});
  assert.equal((await context.request.post('/api/runpod/pair',{data:{}})).status(),401);
  assert.equal((await context.request.post('/api/auth/admin/login',{data:{password}})).status(),200);
  const page=await context.newPage(), errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(10000);
  const checks=[['/admin/coding#gpu','#gpuPair',8001,390],['/admin#providers','#adminPair',9213,820],['/admin/studio','#homePair',8000,1440]];
  for (const [url,selector,num,width] of checks) {
    await page.setViewportSize({width,height:860});
    await context.grantPermissions([]);
    await page.goto(url);
    assert.equal(await page.evaluate(()=>Boolean(window.jsQR)),false);
    const visible=join(dir,'workspace','RunPod-'+num+'.png');
    const png=readFileSync(visible);
    // A light Jupyter terminal renders Segno's compact QR white on black.
    // Exercise a full tablet screenshot, including the file picker downscale.
    const upload=num===8001 ? Buffer.from(await page.evaluate(async base64=>{
      const img=new Image();
      img.src='data:image/png;base64,'+base64;
      await img.decode();
      const canvas=document.createElement('canvas');
      canvas.width=1888; canvas.height=1311;
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='white';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.fillStyle='#242629';
      ctx.fillRect(0,0,canvas.width,220);
      ctx.font='22px monospace';
      ctx.fillText('RunPod HTTP Proxy 8001',480,490);
      ctx.fillText('MODEL READY',480,1190);
      ctx.globalCompositeOperation='difference';
      ctx.drawImage(img,480,505,576,612);
      return canvas.toDataURL().split(',')[1];
    },png.toString('base64')),'base64') : png;
    // Headless Shell on Linux does not reliably provide a camera device. Feed
    // the real QR through a live video track and exercise the same video decoder.
    if (num===8000) await page.evaluate(base64=>{
      Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
        getUserMedia:async()=>{
          const img=new Image();
          img.src='data:image/png;base64,'+base64;
          await img.decode();
          const canvas=document.createElement('canvas');
          canvas.width=640; canvas.height=480;
          const ctx=canvas.getContext('2d');
          const stream=canvas.captureStream(10);
          const timer=setInterval(()=>{
            if (!stream.active) {clearInterval(timer);return;}
            ctx.fillStyle='#fff';
            ctx.fillRect(0,0,640,480);
            ctx.drawImage(img,125,45,390,390);
          },100);
          return stream;
        }
      }});
    },png.toString('base64'));
    const result=page.waitForResponse(r=>r.url().endsWith('/api/runpod/pair'));
    await page.click(selector);
    await page.waitForFunction(()=>document.getElementById('podStyle')?.sheet);
    if (width===390) {
      assert(await page.evaluate(()=>{
        const lock=document.getElementById('adminQuickLock').getBoundingClientRect();
        const bounds=document.querySelector('#podScan [role=status]').getBoundingClientRect();
        return bounds.right < lock.left;
      }),'QR status should clear the quick lock');
    }
    if (num!==8000) await page.setInputFiles('#podScan input',{name:'pair.png',mimeType:'image/png',buffer:upload});
    const response=await result;
    assert.equal(response.status(),200);
    assert.equal(existsSync(visible),false);
    const data=await response.json();
    assert.equal(data.port,num);
    assert(!('key' in data) && !('apiKey' in data));
    await page.waitForSelector('#podScan.paired');
    assert.equal(await page.locator('#podScan').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    assert.equal(await page.locator('#podScan video').evaluate(el=>el.srcObject===null),true);
    await page.click('#podScan [data-close]');
    if (num===8001) {
      await page.waitForSelector('.gpu-endpoint [data-field=url][value*="testpod42"]');
      await page.click(selector);
      await page.setInputFiles('#podScan input',{name:'pair.png',mimeType:'image/png',buffer:png});
      await page.waitForSelector('#podScan .bad');
      await page.click('#podScan [data-close]');
    }
    console.log('QR passed',num,width,num===8000?'simulated camera':num===8001?'inverted terminal screenshot':'PNG upload');
  }
  const state=await (await context.request.get('/api/settings')).json();
  assert.equal(state.providers[state.cur].gpuPort,8000);
  assert(state.providers.filter(p=>p.pairedRunPod && p.hasKey && !p.apiKey).length===3);
  // Exercise a newly selected tablet photo through the real chat path.
  await page.goto('/admin/coding');
  await page.waitForFunction(()=>document.querySelector('#qModel option:checked')?.textContent==='มะลิ');
  assert.match(await page.inputValue('#qModel'),/\|qwen4-prompt$/);
  assert.equal(await page.locator('#qModel option[value$="|qwen4-prompt"]').count(),2);
  if (await page.inputValue('#aMode')==='local') await page.click('#modeToggle');
  const photos=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=3000; canvas.height=1600;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#1784ae'; ctx.fillRect(0,0,1500,1600);
    return ['webp','png','jpeg'].map(type=>canvas.toDataURL('image/'+type).split(',')[1]);
  });
  await page.setInputFiles('#file',photos.map((photo,i)=>({
    name:'photo.'+['webp','png','jpg'][i],mimeType:'image/'+['webp','png','jpeg'][i],buffer:Buffer.from(photo,'base64')
  })));
  await page.waitForFunction(()=>document.getElementById('chips').textContent.includes('photo.jpg'));
  assert.equal(await page.inputValue('#maliContext'),'auto');
  await page.selectOption('#maliContext','custom');
  await page.fill('#maliTokens','2048');
  await page.fill('#msg','Describe the test colours');
  await page.click('#send');
  assert.equal(modelBodies.length,0);
  await page.selectOption('#maliContext','auto');
  await page.click('#send');
  await page.waitForFunction(()=>document.getElementById('log').textContent.includes('fixture-image-ok-1'));
  assert.equal(modelBodies.length,1);
  assert.equal(modelBodies[0].model,'qwen4-prompt');
  assert.equal(modelBodies[0].aicc_context,'auto');
  const originals=modelBodies[0].messages.at(-1).content.slice(1);
  assert.deepEqual(originals.map(part=>part.image_url.url.split(';')[0]), ['data:image/webp','data:image/png','data:image/jpeg']);
  console.log('Mali selected, API used qwen4-prompt and received all three original formats');
  const other=await page.locator('#qModel option[value$="|qwen4-prompt"]:not(:checked)').getAttribute('value');
  await page.selectOption('#qModel',other);
  await page.setInputFiles('#file',photos.map((photo,i)=>({
    name:'other.'+['webp','png','jpg'][i],mimeType:'image/'+['webp','png','jpeg'][i],buffer:Buffer.from(photo,'base64')
  })));
  await page.waitForFunction(()=>document.getElementById('chips').textContent.includes('other.jpg'));
  await page.fill('#msg','Describe these test colours again');
  await page.click('#send');
  await page.waitForFunction(()=>document.getElementById('log').textContent.includes('fixture-image-ok-2'));
  assert.equal(modelBodies.length,2);
  assert.equal(modelBodies[1].model,'qwen4-prompt');
  assert.equal(modelBodies[1].aicc_context,undefined);
  assert.ok(await page.isHidden('#maliContext'));
  assert.deepEqual(modelBodies[1].messages.at(-1).content.slice(1),originals);
  console.log('Vision passed WebP, PNG and JPEG in one RunPod request');
  assert.deepEqual(errors,[]);
} finally {
  globalThis.fetch=real;
  if (browser) await browser.close();
  server?.close();
  if (py.exitCode===null) {py.kill('SIGTERM'); await once(py,'exit');}
  rmSync(dir,{recursive:true,force:true});
}
