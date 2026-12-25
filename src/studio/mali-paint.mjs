// Short authenticated requests keep a private duo job on one saved RunPod.
import {duoModes,validFocusInput} from './duo-focus-input.mjs';
import {paintFields} from '../../public/paint-settings.mjs';
import {createHmac} from 'node:crypto';
import {isDuoProvider,isPhukanProvider} from '../../public/runpod-profiles.mjs';
import {STUDIO_LIMITS} from '../../public/studio-utils.mjs';

const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const stages=new Set(['queued','planning','expanding','releasing','loading_model','encoding','processing',
  'decoding','saving','reviewing','completed','failed','cancelled','cleanup_pending']);

function referenceFile(images) {
  const limit=STUDIO_LIMITS.maxUploadBytes;
  if(!Array.isArray(images) || images.length!==1 || typeof images[0]!=='string' || images[0].length>Math.ceil(limit/3)*4+32)
    return;
  const prefix=/^data:image\/(png|jpeg|webp);base64,/.exec(images[0]);
  if(!prefix) return;
  const data=images[0].slice(prefix[0].length);
  const bytes=Buffer.from(data,'base64');
  if(!bytes.length || bytes.length>limit || bytes.toString('base64')!==data) return;
  return new Blob([bytes],{type:'image/'+prefix[1]});
}

async function read(response,limit) {
  const chunks=[];
  let bytes=0;
  for await (const chunk of response.body) {
    bytes+=chunk.byteLength;
    if(bytes>limit) throw Error('Oversized duo result');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function registerMaliPaint(app,{loadSettings,resolveProvider,assertPublic,secret,fetchPod=fetch}) {
  const route='/api/studio/duo/:provider';
  async function handle(req,res) {
    res.set('Cache-Control','no-store');
    if(req.admin!==true) return res.sendStatus(403);
    const {provider,id}=req.params;
    const submit=req.method==='POST', image=req.path.endsWith('/content');
    if(!submit && !uuid.test(id)) return res.sendStatus(400);
    const {prompt,key,maliTurn,phukanOnly,useReference,images,mode,review}=req.body || {};
    const custom=submit && (mode!==undefined || review!==undefined);
    if(custom && (maliTurn!==true || !duoModes.includes(mode) || typeof review!=='boolean'))
      return res.sendStatus(400);
    const direct=submit && phukanOnly===true;
    if(direct && maliTurn===true) return res.sendStatus(400);
    if(submit && (!uuid.test(key) || typeof prompt!=='string' || !prompt.trim() || prompt.length>6000))
      return res.status(400).json({error:'พิมพ์คำบรรยายภาพไม่เกิน 6,000 ตัวอักษร'});
    const reference=submit && (direct || maliTurn===true) && useReference===true && referenceFile(images);
    if(submit && (req.body.image!==undefined || ((useReference===true || images!==undefined) && !reference)))
      return res.status(400).json({error:'กรุณาแนบภาพ JPG, PNG หรือ WebP หนึ่งภาพ ไม่เกิน 12 MB'});
    if(submit && !validFocusInput(req.body,reference))
      return res.status(400).json({error:'ตรวจภาพครอป Mask และคำยืนยันก่อนส่งงาน'});
    const mask=submit && mode==='inpaint' && referenceFile([req.body.mask]);
    if(submit && mode==='inpaint' && !mask) return res.sendStatus(400);
    try {
      const {providers=[]}=await loadSettings(req.login);
      const supports=submit && !direct ? isDuoProvider : isPhukanProvider;
      const saved=providers.find(p=>p.id===provider && supports(p));
      if(!saved) return res.status(404).json({error:'ไม่พบ Pod ที่จับคู่ไว้สำหรับโหมดภาพนี้'});
      const target=resolveProvider(saved,providers);
      if(!target.key || target.base!==saved.baseUrl.replace(/\/+$/,'')) return res.sendStatus(403);
      await assertPublic(target.base,false);
      const owner=createHmac('sha256',secret).update(JSON.stringify(['duo',req.login,provider])).digest('hex');
      const headers={Authorization:'Bearer '+target.key,'X-Bridge-Owner':owner};
      const options={method:req.method,headers,redirect:'error',signal:AbortSignal.timeout(image||reference?60000:20000)};
      if(submit) {
        headers['Idempotency-Key']=key;
        if(custom) {
          headers['X-Mali-Mode']=mode;
          headers['X-Mali-Review']=review?'1':'0';
        }
        const model='qwen-rapid-aio-nsfw-v23';
        const paint={...paintFields(target), ...(target.allowVaeTiling ? {allow_vae_tiling:true} : {}),
          ...(target.memoryMode && target.memoryMode!=='auto' ? {memory_mode:target.memoryMode} : {})};
        if(reference) {
          const form=new FormData();
          for (const [name,value] of Object.entries(paint)) form.append(name,String(value));
          form.append('model',model);
          form.append('prompt',prompt);
          form.append('size','auto');
          form.append('image',reference,'reference.'+reference.type.split('/')[1]);
          if(mask) {
            headers['X-Fictional-Adult-Only']='1';
            form.append('mask',mask,'mask.png');
          }
          options.body=form;
        } else {
          headers['Content-Type']='application/json';
          options.body=JSON.stringify({model,size:'1024x1024',prompt,...paint});
        }
      }
      const action=custom ? '/mali/choose' : direct ? (reference?'/edits':'') : (maliTurn===true?'/mali/turn':'/mali');
      const path=submit ? action : '/'+id+(image?'/content/0':'');
      const reply=await fetchPod(target.base+'/images/jobs'+path,options);
      if(!reply.ok) {
        await reply.body?.cancel();
        const message=reference && [400,413,415,422].includes(reply.status) ? 'Pod ไม่รับภาพอ้างอิง ตรวจชนิดและขนาดภาพก่อนส่งใหม่' :
          reply.status===429 ? 'คิวสร้างภาพเต็ม' : reply.status===404 && !submit ?
          'ไม่พบงานบน Pod นี้หรืองานหมดอายุ' : 'ตรวจการเชื่อมต่อและอัปเดตชุดสร้างภาพบน Pod';
        return res.status([404,409,429].includes(reply.status)?reply.status:502).json({error:message});
      }
      if(image) {
        const bytes=await read(reply,8*1024*1024);
        if(bytes.toString('hex',0,8)!=='89504e470d0a1a0a') throw Error('Bad PNG');
        return res.set({'Content-Type':'image/png','Content-Security-Policy':"default-src 'none'; sandbox"}).end(bytes);
      }
      const row=JSON.parse((await read(reply,65536)).toString('utf8'));
      if(!uuid.test(row.id) || (!submit && row.id!==id)) throw Error('Invalid job id');
      const info={id:row.id,status:row.status==='completed'?'done':['cancelled','failed'].includes(row.status)?row.status:'running',
        stage:stages.has(row.stage)?row.stage:undefined};
      if(row.status==='completed' && row.reply!==undefined) {
        if(row.image_count!==0 || typeof row.reply!=='string' || !row.reply.trim() || row.reply.length>6000)
          throw Error('Invalid Mali reply');
        info.reply=row.reply;
      } else if(row.status==='completed') {
        if(typeof row.expanded==='string') info.expanded=row.expanded.slice(0,8400);
        if(typeof row.report==='string') info.report=row.report.slice(0,6000);
      }
      if(row.status==='failed' && typeof row.error?.message==='string') info.message=row.error.message.slice(0,240);
      return res.status(submit?202:200).json(info);
    } catch {
      return res.status(502).json({error:'ติดต่อบริการสร้างภาพบน Pod ไม่สำเร็จ'});
    }
  }
  app.post(route,handle);
  app.get(route+'/:id',handle);
  app.delete(route+'/:id',handle);
  app.get(route+'/:id/content',handle);
}
