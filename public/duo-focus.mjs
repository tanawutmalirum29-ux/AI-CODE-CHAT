import {canvasBlob} from './studio-upload.mjs';
import {normalizeCropRect, cropMoveRect, cropResizeRect} from './studio-image-utils.mjs';

const el=name=>document.getElementById('focus'+name);
const clamp=(value,max)=>Math.min(max,Math.max(0,value));
const full=(w,h)=>({x:0,y:0,w,h});
const fit=(w,h,max)=>Math.min(1,max/Math.max(w,h));

function surface(w,h) {
  const canvas=document.createElement('canvas');
  canvas.width=Math.max(1,Math.round(w));
  canvas.height=Math.max(1,Math.round(h));
  return canvas;
}

// Never treat model text, HTML or an external URL as a selection.
export function parseFocus(reply,w,h) {
  const invalid=()=>Error('มะลิเลือกตำแหน่งได้ไม่ชัดเจน ลองระบายเอง');
  if(typeof reply!=='string' || reply.length>6000) throw invalid();
  let plan;
  try { plan=JSON.parse(reply); } catch { throw invalid(); }
  const {crop,polygons,prompt}=plan || {};
  const coords=(a,n)=>Array.isArray(a) && a.length===n && a.every(v=>Number.isInteger(v) && v>=0 && v<=1000);
  if(!coords(crop,4) || !Array.isArray(polygons) || !polygons.length || polygons.length>6 ||
    typeof prompt!=='string' || !prompt.trim() || prompt.length>1600 || prompt.includes('\0')) throw invalid();
  const [l,t,r,b]=crop;
  const rect=normalizeCropRect({x:l*w/1000,y:t*h/1000,w:(r-l)*w/1000,h:(b-t)*h/1000},w,h,1);
  if(!rect) throw invalid();
  const strokes=polygons.map(points=>{
    if(!Array.isArray(points) || points.length<3 || points.length>48 ||
      !points.every(p=>coords(p,2) && p[0]>=l && p[0]<=r && p[1]>=t && p[1]<=b)) throw invalid();
    const area=Math.abs(points.reduce((n,[x,y],i)=>{
      const [u,v]=points[(i+1)%points.length];
      return n+x*v-y*u;
    },0));
    if(!area || area>=2000000) throw invalid();
    return {tool:'polygon',points:points.map(([x,y])=>[x*w/1000,y*h/1000])};
  });
  return {rect,strokes,prompt};
}

// Keep source and full-resolution mask on this device for a paused job. Only
// the random handle belongs in chat. Expire abandoned edits on next access.
async function pending(operation) {
  const db=await new Promise((resolve,reject)=>{
    const request=indexedDB.open('aicc-duo-focus',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('edits').createIndex('expires','expires');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('edits','readwrite'), store=tx.objectStore('edits');
      const cursor=store.index('expires').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
      cursor.onsuccess=()=>{
        if(cursor.result) { store.delete(cursor.result.primaryKey); cursor.result.continue(); }
      };
      const result=operation(store);
      tx.oncomplete=()=>resolve(result.result);
      tx.onabort=()=>reject(tx.error);
    });
  } finally { db.close(); }
}
export const forgetFocus=key=>pending(store=>store.delete(key)).catch(()=>{});

function draw(ctx,{tool,points,size},start=0) {
  ctx.globalCompositeOperation=tool==='erase'?'destination-out':'source-over';
  ctx.lineCap=ctx.lineJoin='round';
  const [x,y]=points[start];
  ctx.beginPath();
  if(points.length===1) {
    ctx.arc(x,y,size/2,0,2*Math.PI);
    ctx.fill();
    return;
  }
  ctx.moveTo(x,y);
  for(let i=start+1;i<points.length;i++) ctx.lineTo(...points[i]);
  if(tool==='polygon') ctx.fill();
  else { ctx.lineWidth=size; ctx.stroke(); }
}

// White pixels are the only writable pixels, including at anti-aliased edges.
function binaryMask(canvas) {
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
  const data=pixels.data;
  let count=0;
  for(let i=0;i<data.length;i+=4) {
    const selected=data[i+3]>=128;
    if(selected) count++;
    data[i]=data[i+1]=data[i+2]=selected?255:0;
    data[i+3]=255;
  }
  if(!count) throw Error('ระบายจุดที่ต้องการแก้ให้ชัดขึ้น');
  if(count===canvas.width*canvas.height) throw Error('ขยายกรอบครอปให้มีพื้นที่รอบ Mask ด้วย');
  ctx.putImageData(pixels,0,0);
}

async function prepare(original,bitmap,rect,strokes,shared,instruction) {
  const {x,y,w,h}=rect;
  const mask=surface(w,h), pen=mask.getContext('2d',{willReadFrequently:true});
  pen.translate(-x,-y);
  for(const stroke of strokes) draw(pen,stroke);
  binaryMask(mask);
  const localMask=await canvasBlob(mask,'image/png');
  // Both inputs use identical integer dimensions. The shared JPEG encoder
  // strips metadata but cannot rescale the mask independently of the crop.
  const scale=fit(w,h,shared?1280:1536);
  const crop=surface(w*scale,h*scale), ctx=crop.getContext('2d',{willReadFrequently:true});
  const width=crop.width,height=crop.height;
  ctx.drawImage(bitmap,x,y,w,h,0,0,width,height);
  const patch=await canvasBlob(crop,'image/png');
  // Re-rasterize at the exact dimensions received by Bridge.
  ctx.clearRect(0,0,width,height);
  ctx.setTransform(width/w,0,0,height/h,-x*width/w,-y*height/h);
  for(const stroke of strokes) draw(ctx,stroke);
  binaryMask(crop);
  const encoded=crop.toDataURL('image/png');
  if(encoded.length>1400000) throw Error('Mask ใหญ่เกินไป กรุณาลดกรอบครอป');
  const key=crypto.randomUUID();
  try {
    await pending(store=>store.add({original,localMask,rect,width,height,expires:Date.now()+86400000},key));
  } catch { throw Error('เก็บต้นฉบับชั่วคราวไม่ได้ ตรวจพื้นที่และสิทธิ์จัดเก็บในเบราว์เซอร์'); }
  return {key,patch,mask:encoded,instruction};
}

export async function composeFocus(key,result) {
  const saved=await pending(store=>store.get(key));
  if(!saved || saved.expires<=Date.now()) throw Error('ไม่พบต้นฉบับชั่วคราว โปรดติดตามงานจากเบราว์เซอร์เดิมภายใน 24 ชั่วโมง');
  const {original,localMask,rect:{x,y,w,h},width,height}=saved;
  const patch=await createImageBitmap(result);
  let base,mask;
  try {
    if(patch.width!==width || patch.height!==height) throw Error('ขนาดผลลัพธ์ไม่ตรงกับภาพครอป จึงยังไม่วางทับต้นฉบับ');
    base=await createImageBitmap(original);
    mask=await createImageBitmap(localMask);
    if(mask.width!==w || mask.height!==h || x<0 || y<0 || x+w>base.width || y+h>base.height)
      throw Error('พื้นที่แก้ไขไม่ตรงกับต้นฉบับ');
    const output=surface(base.width,base.height), ctx=output.getContext('2d',{willReadFrequently:true});
    ctx.drawImage(base,0,0);
    const overlay=surface(w,h).getContext('2d',{willReadFrequently:true});
    overlay.drawImage(mask,0,0);
    const allowed=overlay.getImageData(0,0,w,h).data;
    overlay.clearRect(0,0,w,h);
    overlay.drawImage(patch,0,0,w,h);
    const pixels=overlay.getImageData(0,0,w,h);
    for(let i=0;i<allowed.length;i+=4) if(allowed[i]!==255) pixels.data[i+3]=0;
    overlay.putImageData(pixels,0,0);
    ctx.drawImage(overlay.canvas,x,y);
    const png=await canvasBlob(output,'image/png');
    if(png.size>32*1024*1024) throw Error('ภาพ PNG หลังแก้ไขใหญ่เกิน 32 MB');
    return png;
  } finally { patch.close(); base?.close(); mask?.close(); }
}

// The preview is bounded, but all strokes and crop adjustments use source
// coordinates. Undo stores paths, never copies of full-size photographs.
function bounds(ctx,w,h) {
  const {width,height}=ctx.canvas;
  const data=ctx.getImageData(0,0,width,height).data;
  let left=width,top=height,right=-1,bottom=-1;
  for(let y=0,i=3;y<height;y++) for(let x=0;x<width;x++,i+=4) {
    if(!data[i]) continue;
    left=Math.min(left,x); top=Math.min(top,y);
    right=Math.max(right,x); bottom=y;
  }
  if(right<0) return null;
  return {x:left*w/width,y:top*h/height,w:(right+1-left)*w/width,h:(bottom+1-top)*h/height};
}

export async function editFocus({original,prompt,shared,plan,signal}) {
  const bitmap=await createImageBitmap(original);
  const {width:w,height:h}=bitmap;
  const dialog=el('Dialog'), viewport=el('Viewport'), frame=el('Frame');
  const photo=el('Photo'), canvas=el('Mask'), box=el('Rect'), tip=el('Tip');
  const consent=el('Consent'), send=el('Send'), text=el('Prompt'), status=el('Status');
  const lifetime=new AbortController(), planning=new AbortController();
  const on=(target,event,handler)=>target.addEventListener(event,handler,{signal:lifetime.signal});
  let observer,selection,ai,drag,tool='paint',loading=!!plan,saving=false;
  let state={rect:null,strokes:[]}, rect, area;
  const undo=[],redo=[];
  try {
    signal.throwIfAborted();
    if(w*h>16777216 || Math.max(w,h)>16384) throw Error('แก้เฉพาะจุดรองรับต้นฉบับไม่เกิน 16.7 ล้านพิกเซล');
    const scale=fit(w,h,1600);
    photo.width=canvas.width=Math.max(1,Math.round(w*scale));
    photo.height=canvas.height=Math.max(1,Math.round(h*scale));
    photo.getContext('2d').drawImage(bitmap,0,0,photo.width,photo.height);
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    const sx=canvas.width/w, sy=canvas.height/h;
    ctx.scale(sx,sy);
    ctx.strokeStyle=ctx.fillStyle='#ff436e';
    consent.checked=false;
    text.value=prompt;
    el('Zoom').value=1;
    el('Show').checked=true;
    canvas.style.opacity='';
    tip.hidden=true;
    const tools=[...dialog.querySelectorAll('[data-tool]')];
    function resize() {
      const scale=Math.min(viewport.clientWidth/w,viewport.clientHeight/h)*Number(el('Zoom').value);
      frame.style.width=w*scale+'px';
      frame.style.height=h*scale+'px';
    }
    function drawBox(r) {
      Object.assign(box.style,{left:r.x/w*100+'%',top:r.y/h*100+'%',width:r.w/w*100+'%',height:r.h/h*100+'%'});
      el('Size').textContent='ครอป '+r.w+' × '+r.h+' · ผลลัพธ์ '+w+' × '+h;
    }
    function update(note) {
      const busy=loading || saving;
      const outside=area && (area.x<rect.x-1/sx || area.y<rect.y-1/sy ||
        area.x+area.w>rect.x+rect.w+1/sx || area.y+area.h>rect.y+rect.h+1/sy);
      el('Tools').inert=busy;
      text.disabled=consent.disabled=busy;
      el('Manual').hidden=!loading;
      el('Reset').hidden=!ai;
      el('Clear').disabled=!area;
      el('Undo').disabled=!undo.length;
      el('Redo').disabled=!redo.length;
      send.disabled=busy || !!outside || !area || !text.value.trim() || !consent.checked;
      status.textContent=note || (loading?'มะลิกำลังเลือกกรอบครอปและระบาย Mask…':
        saving?'กำลังเตรียมภาพครอป…':outside?'กรอบตัดผ่าน Mask ให้ขยายกรอบหรือกด “ครอปตาม Mask”':
        tool==='crop'?'ลากขอบเพื่อปรับขนาด ลากด้านในเพื่อย้าย หรือลากนอกกรอบเพื่อเลือกใหม่':
        area?'แก้เฉพาะสีชมพูในกรอบ ส่วนอื่นใช้พิกเซลต้นฉบับ':'ระบายจุดที่ต้องการแก้ด้วยเมาส์หรือนิ้ว');
      status.classList.toggle('paint-busy',busy);
    }
    function refresh() {
      ctx.clearRect(0,0,w,h);
      for(const stroke of state.strokes) draw(ctx,stroke);
      area=bounds(ctx,w,h);
      const pad=area && Math.max(10,Math.ceil(Math.max(area.w,area.h)*.25));
      rect=state.rect || (area && normalizeCropRect({x:area.x-pad,y:area.y-pad,w:area.w+2*pad,h:area.h+2*pad},w,h,1)) || full(w,h);
      drawBox(rect);
      update();
    }
    function change(next) {
      undo.push(state);
      if(undo.length>50) undo.shift();
      redo.length=0;
      state=next;
      refresh();
    }
    function rewind(from,to) {
      if(!from.length || loading || saving || drag) return;
      to.push(state);
      state=from.pop();
      refresh();
    }
    function select(name) {
      tool=name;
      for(const btn of tools) btn.setAttribute('aria-pressed',String(btn.dataset.tool===name));
      tip.hidden=true;
      update();
    }
    on(el('Cancel'),'click',()=>dialog.close());
    on(signal,'abort',()=>dialog.close());
    on(el('Manual'),'click',()=>{
      planning.abort();
      loading=false;
      refresh();
    });
    on(el('Fit'),'click',()=>change({...state,rect:null}));
    on(el('Reset'),'click',()=>{ if(ai) { change(ai); select('paint'); } });
    on(el('Clear'),'click',()=>{ change({rect:null,strokes:[]}); select('paint'); });
    on(el('Undo'),'click',()=>rewind(undo,redo));
    on(el('Redo'),'click',()=>rewind(redo,undo));
    on(dialog,'keydown',e=>{
      if(e.target===text || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase()!=='z') return;
      e.preventDefault();
      if(e.shiftKey) rewind(redo,undo); else rewind(undo,redo);
    });
    on(el('Show'),'change',()=>{ canvas.style.opacity=el('Show').checked?'':'0'; });
    on(el('Zoom'),'input',resize);
    on(consent,'change',()=>update());
    on(text,'input',()=>update());
    for(const btn of tools) on(btn,'click',()=>select(btn.dataset.tool));

    function point(e) {
      const pos=canvas.getBoundingClientRect();
      const x=clamp((e.clientX-pos.left)*w/pos.width,w), y=clamp((e.clientY-pos.top)*h/pos.height,h);
      const size=Number(el('Brush').value)*w/pos.width;
      tip.hidden=tool==='crop' || loading || saving || e.pointerType==='touch';
      if(!tip.hidden) Object.assign(tip.style,{left:x/w*100+'%',top:y/h*100+'%',width:size/w*100+'%',height:size/h*100+'%'});
      return {x,y,size,slop:12*w/pos.width};
    }
    function handle({x,y,slop}) {
      if(x<rect.x-slop || x>rect.x+rect.w+slop || y<rect.y-slop || y>rect.y+rect.h+slop) return 'new';
      const ns=Math.abs(y-rect.y)<slop?'n':Math.abs(y-rect.y-rect.h)<slop?'s':'';
      const ew=Math.abs(x-rect.x)<slop?'w':Math.abs(x-rect.x-rect.w)<slop?'e':'';
      return ns+ew || 'move';
    }
    on(canvas,'pointerdown',e=>{
      if(loading || saving || drag || e.button!==0) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const p=point(e);
      drag={id:e.pointerId,start:p};
      if(tool==='crop') drag.handle=handle(p);
      else {
        el('Show').checked=true;
        canvas.style.opacity='';
        drag.stroke={tool,size:p.size,points:[[p.x,p.y]]};
        draw(ctx,drag.stroke);
      }
      send.disabled=true;
    });
    on(canvas,'pointermove',e=>{
      const p=point(e);
      if(!drag) {
        const edge=tool==='crop' && handle(p);
        canvas.style.cursor=!edge || edge==='new'?'crosshair':edge==='move'?'move':edge+'-resize';
        return;
      }
      if(drag.id!==e.pointerId) return;
      if(drag.stroke) {
        const points=drag.stroke.points;
        points.push([p.x,p.y]);
        draw(ctx,drag.stroke,points.length-2);
      } else {
        const {x,y}=drag.start,dx=p.x-x,dy=p.y-y;
        const next=drag.handle==='new'?{x:Math.min(x,p.x),y:Math.min(y,p.y),w:Math.abs(dx),h:Math.abs(dy)}:
          drag.handle==='move'?cropMoveRect(rect,dx,dy,w,h):cropResizeRect(drag.handle,p,rect,w,h,1);
        drag.rect=normalizeCropRect(next,w,h,1);
        drawBox(drag.rect || rect);
      }
    });
    on(canvas,'pointerleave',()=>{ tip.hidden=true; });
    on(canvas,'pointerup',e=>{
      if(drag?.id!==e.pointerId) return;
      const {stroke,rect:next}=drag;
      drag=null;
      if(stroke) change({...state,strokes:[...state.strokes,stroke]});
      else if(next) change({...state,rect:next});
      else refresh();
    });
    on(canvas,'lostpointercapture',e=>{
      if(drag?.id===e.pointerId) { drag=null; refresh(); }
    });
    on(send,'click',async()=>{
      if(send.disabled || drag || saving) return;
      saving=true;
      update();
      try {
        const result=await prepare(original,bitmap,rect,state.strokes,shared,text.value.trim());
        if(lifetime.signal.aborted || !dialog.open) return void forgetFocus(result.key);
        selection=result;
        dialog.close();
      } catch(error) {
        saving=false;
        if(!lifetime.signal.aborted) update(error.message);
      }
    });
    const closed=new Promise(resolve=>on(dialog,'close',resolve));
    refresh();
    select('paint');
    dialog.showModal();
    observer=new ResizeObserver(resize);
    observer.observe(viewport);
    resize();
    if(plan) void (async()=>{
      try {
        const preview=surface(w*fit(w,h,1280),h*fit(w,h,1280));
        preview.getContext('2d').drawImage(bitmap,0,0,preview.width,preview.height);
        const blob=await canvasBlob(preview,'image/png');
        planning.signal.throwIfAborted();
        const reply=await plan(blob,planning.signal);
        if(planning.signal.aborted || !dialog.open) return;
        ai=parseFocus(reply,w,h);
        state=ai;
        text.value=ai.prompt;
        loading=false;
        refresh();
      } catch {
        if(planning.signal.aborted || !dialog.open) return;
        loading=false;
        update('มะลิเลือกจุดไม่ได้ ระบายเองได้เลย หรือตรวจว่า Pod ใช้ชุด duo รุ่นล่าสุด');
      }
    })();
    await closed;
    return selection;
  } finally {
    planning.abort();
    lifetime.abort();
    observer?.disconnect();
    bitmap.close();
    canvas.width=photo.width=1;
    text.value='';
    consent.checked=false;
  }
}
