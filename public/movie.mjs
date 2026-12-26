import {shots,selected,outdated,views,issues,validId,normalizeMovie,sampleMovie,emptyMovie,cutTemplate,lineTemplate,shotTemplate,characterTemplate,locationTemplate,costumeTemplate} from './movie-model.mjs';
import {installCommand} from './runpod-install-ui.mjs';
const $=s=>document.querySelector(s);
const esc=v=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const icon=name=>`<svg class="icon" aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`;
const btn=(act,label,value='',cls='')=>`<button type="button" data-act="${act}" data-value="${esc(value)}" class="${cls}">${label}</button>`;
const options=(items,value)=>items.map(([id,label])=>`<option value="${esc(id)}" ${id===value?'selected':''}>${esc(label)}</option>`).join('');
const uid=prefix=>prefix+'-'+Array.from(crypto.getRandomValues(new Uint8Array(5)),x=>x.toString(16).padStart(2,'0')).join('');
const pad=n=>String(n).padStart(2,'0');
const formField=(key,title,value='',type='text')=>`<label>${title}<input name="${key}" value="${esc(value)}" type="${type}" step="any" required></label>`;
const tabs={story:['book','บทหนัง'],design:['users','ตัวละครและสถานที่'],shots:['layers','ช็อต'],image:['image','ภาพ'],video:['video','วิดีโอ'],voice:['chat','เสียง'],editor:['grid','ตัดต่อ'],queue:['gpu','RunPod และคิว']};
const prompts={imagePrompt:'Image Prompt',videoPrompt:'Video Prompt',voicePrompt:'Voice Prompt',soundPrompt:'Sound Prompt'};
const roles={writer:'ผู้เขียนบท',image:'ทิวา · ภาพ',edit:'ทิวา Edit · ภาพอ้างอิง',video:'เวหา · วิดีโอ',voice:'เสียง · OpenAI Speech'};
const defaults={writer:'qwen4-prompt',image:'qwen-image-2512',edit:'qwen-image-edit-2511',video:'wan-2.2-i2v-a14b'};
const base='/api/movies';
let catalog,g,tab='story',shotId,dirty=false,working=false,submit,noticeTimer,bindings=[],preview={},designTab='characters',personId,notes='';
const film=()=>g.movie;
const url=()=>base+'/'+film().id;
const all=()=>shots(film());
const shot=()=>all().find(s=>s.id===shotId)||all()[0];
const approved=key=>selected(g.assets,key);
const file=(key,v)=>url()+'/file/'+key+'/'+v.version;
function parents() {
  const ep=film().episodes.find(e=>e.scenes.some(s=>s.shots.includes(shot())));
  return [ep,ep.scenes.find(s=>s.shots.includes(shot()))];
}
function notify(msg,bad=false) {
  const el=$('#notice');
  ($('#modal').open?$('#modal'):document.body).prepend(el);
  el.textContent=msg;el.className=bad?'bad':'';el.hidden=false;
  clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>el.hidden=true,bad?7800:3200);
}
async function api(path,body) {
  const config={cache:'no-store'};
  if (body) Object.assign(config,{method:'POST',headers:{'content-type':body instanceof File?'application/octet-stream':'application/json'},body:body instanceof File?body:JSON.stringify(body)});
  const res=await fetch(path,config);
  if (res.status===401) location.replace('/admin?workspace=movie');
  const data=await res.json().catch(()=>({}));
  if (!res.ok) throw Error(data.error||'HTTP '+res.status);
  return data;
}
async function run(fn) {
  if (working) return;
  working=true;
  try {await fn();} catch(e) {notify(e.message,true);} finally {working=false;}
}
function modal(title,html,onSubmit,label='บันทึก') {
  $('#title').textContent=title;
  $('#fields').innerHTML=html;
  $('#accept').textContent=label;$('#accept').hidden=!onSubmit;
  submit=onSubmit;
  if (!$('#modal').open) $('#modal').showModal();
}
$('#form').onsubmit=e=>{
  e.preventDefault();
  if (!submit) return;
  run(async()=>{
    const callback=submit;
    $('#accept').disabled=true;
    try {
      await callback(Object.fromEntries(new FormData(e.target)));
      if (submit===callback) $('#modal').close();
    } finally {$('#accept').disabled=false;}
  });
};
function mark(value=true) {
  dirty=value;
  $('#save').textContent=value?'บันทึก •':'บันทึก';
}
window.addEventListener('beforeunload',e=>{if (dirty) {e.preventDefault();e.returnValue='';}});
function library() {
  $('#library').innerHTML=options([['','คลังภาพยนตร์'],...catalog.movies.map(m=>[m.id,m.title])],g?.movie.id||'');
}
function remember() {
  const row={id:film().id,title:film().title,local:true,dirty:g.dirty,commit:g.commit};
  const found=catalog.movies.find(m=>m.id===row.id);
  if (found) Object.assign(found,row);
  else catalog.movies.push(row);
  library();
}
async function openMovie(id) {
  const row=catalog.movies.find(m=>m.id===id);
  let next;
  if (row) {
    if (row.local) next=await api(base+'/'+id);
    if (row.remote && (!next || !next.dirty && next.commit!==catalog.git.head)) {
      try {next=await api(base+'/'+id,{op:'pull',revision:next?.revision||0});}
      catch(e) {notify(e.message,true);}
    }
  }
  g=next;preview={};notes='';personId='';shotId='';tab='story';
  mark(false);library();render();
  history.replaceState(null,'',location.pathname+(g?'?movie='+film().id:''));
}
async function save() {
  if (!dirty) return;
  const movie=normalizeMovie(film());
  const revision=g.revision;
  const snapshot=JSON.stringify(film());
  const result=await api(url(),{op:'save',movie,revision});
  if (snapshot!==JSON.stringify(film())) {
    g.revision=result.revision;
    throw Error('ยังมีการแก้ไขระหว่างบันทึก กดบันทึกอีกครั้ง');
  }
  g=result;mark(false);remember();
}
async function action(op,extra={}) {
  await save();
  $('#studio').inert=true;
  try {g=await api(url(),{op,revision:g.revision,...extra});}
  finally {$('#studio').inert=false;}
  remember();render();
}
function edit(obj,key,title,kind='text',opts=[]) {
  const i=bindings.push({obj,key,kind})-1;
  const v=obj[key];
  const attrs=`data-bind="${i}"`;
  let control=`<input ${attrs} type="${kind}" step="any" value="${esc(v)}">`;
  if (typeof kind==='number') control=`<textarea ${attrs} rows="${kind}">${esc(v)}</textarea>`;
  if (kind==='select') control=`<select ${attrs}>${options(opts,v)}</select>`;
  if (kind==='checkbox') control=`<input ${attrs} type="checkbox" ${v?'checked':''}>`;
  return `<label class="${kind==='checkbox'?'check':''}">${esc(title)}${control}</label>`;
}
const fields=(obj,map)=>Object.entries(map).map(([key,label])=>edit(obj,key,label,typeof obj[key]==='number'?'number':'text')).join('');
const items=arr=>[['','ยังไม่เลือก'],...arr.map(x=>[x.id,x.name||x.title||x.id])];
function multi(arr,key,label) {
  return `<h3>${label}</h3><div class="line">${arr.map(x=>`<label class="check"><input type="checkbox" data-list="${key}" value="${esc(x.id)}" ${shot()[key].includes(x.id)?'checked':''}>${esc(x.name||x.id)}</label>`).join('')||'<small>เพิ่มในหน้าตัวละครและสถานที่</small>'}</div>`;
}
function sidebar() {
  const [ep,scene]=parents();
  const picker=(name,title,arr,v)=>`<label>${title}<select data-pick="${name}">${options(items(arr).slice(1),v.id)}</select></label>`;
  return `<aside><div class="row"><h3>โครงเรื่อง</h3>${btn('add','＋ เพิ่ม')}</div><div class="grid sidegrid">${picker('ep','ตอน',film().episodes,ep)}${picker('scene','ฉาก',ep.scenes,scene)}</div>
    <div class="shotlist">${scene.shots.map((s,i)=>{
      const img=approved('image-'+s.id);
      const state=outdated(g.assets,s.id)?'วิดีโอเก่า':approved('video-'+s.id)?'วิดีโอพร้อม':img?'ภาพพร้อม':'รอภาพ';
      return btn('shot',`${img?`<img loading="lazy" src="${file('image-'+s.id,img)}" alt="">`:`<b>${pad(i+1)}</b>`}<span>${esc(s.title)}<small>${s.seconds}s · ${state}</small></span>`,s.id,'shot '+(s===shot()?'active':''));
    }).join('')}</div>${btn('addShot','＋ เพิ่มช็อต')}</aside>`;
}
function storyPanel() {
  const m=film();
  const checks=issues(m,g.assets);
  return `<div class="panel"><div class="row"><h2>บทภาพยนตร์</h2><div class="line">${btn('history',icon('history')+' ฉบับก่อน')}${btn('ai',icon('spark')+' ให้ AI เขียนบท','','primary')}</div></div>
    <div class="grid">${fields(m,{title:'ชื่อเรื่อง',genre:'แนวหนัง',minutes:'ความยาวเป้าหมาย (นาที)',language:'ภาษา'})}</div>
    ${edit(m,'story','เรื่องย่อและบทหลัก',7)}${edit(m,'style','แนวทางภาพรวม · Visual style',2)}
    <div class="actions">${btn('tab','จัดฉากและมุมกล้อง '+icon('arrow-right'),'shots')}${btn('review','ให้ AI ตรวจบท')}</div>
    ${notes?`<p>${esc(notes)}</p>`:''}
    <details><summary>ตรวจความต่อเนื่อง · ${checks.length} จุด</summary>${checks.map(c=>`<p>${btn('issue',esc(c.id),c.id)} ${esc(c.message)}</p>`).join('')}</details></div>`;
}
function shotPanel() {
  const s=shot(),[ep,scene]=parents();
  return `<div class="panel"><div class="row"><h2>ช็อต · ${esc(s.id)}</h2>${btn('removeShot',icon('trash')+' ลบช็อต','','danger')}</div>
  <div class="grid">${edit(ep,'title','ชื่อตอน')}${edit(scene,'title','ชื่อฉาก')}${fields(s,{title:'ชื่อช็อต',seconds:'ความยาว (วินาที)'})}
  ${edit(s,'location','สถานที่','select',items(film().locations))}${fields(s,{time:'เวลา',camera:'มุมกล้อง',movement:'การเคลื่อนกล้อง',lighting:'แสง',mood:'อารมณ์'})}</div>
  ${edit(s,'action','การกระทำ',2)}<div class="grid">${fields(s,{sound:'เสียงประกอบ',continuity:'ความต่อเนื่อง'})}</div>
  <hr>${multi(film().characters,'characters','ตัวละคร')}<hr>${multi(film().costumes,'costumes','เสื้อผ้า')}
  <div class="grid">${Object.entries(prompts).map(([key,title])=>edit(s,key,title,4)).join('')}</div>
  <div class="actions">${btn('tab','ดูภาพของช็อตนี้','image','primary')}${btn('tab','แก้บทพูด','voice')}</div></div>`;
}
function designPanel() {
  const groups={characters:'ตัวละคร',locations:'สถานที่',costumes:'ชุดแต่งกาย'};
  const list=film()[designTab],c=list.find(x=>x.id===personId)||list[0];
  const people=designTab==='characters';
  return `<div class="panel"><div class="row"><div class="line">${Object.entries(groups).map(([k,t])=>btn('design',t,k,k===designTab?'primary':'')).join('')}</div>${btn('newDesign','＋ เพิ่ม'+groups[designTab])}</div>
  ${c?`<label>เลือกรายการ<select data-pick="design">${options(items(list).slice(1),c.id)}</select></label>
  <p class="eyebrow">${esc(c.id)}</p>
  <div class="grid">${edit(c,'name','ชื่อ')}${people?fields(c,{role:'บทบาท',age:'อายุ',build:'รูปร่าง',personality:'บุคลิก',appearance:'ใบหน้า',voiceId:'Voice ID ประจำตัว',voice:'น้ำเสียง',pace:'จังหวะพูด',language:'ภาษา'}):
  edit(c,'description','รายละเอียด')+(designTab==='costumes'?edit(c,'character','เจ้าของชุด','select',items(film().characters)):'')}</div>
  ${edit(c,'prompt','Design Prompt',3)}<hr><div class="grid">${Object.entries(people?views:{design:'ภาพต้นแบบ'}).map(([key,title])=>`<div><h3>${title}</h3>${versions(key+'-'+c.id,'image',true)}<hr></div>`).join('')}</div>`:'<p>เพิ่มรายการเพื่อสร้างภาพต้นแบบและผูกกับช็อต</p>'}</div>`;
}
function latest(key) {
  const a=g.assets[key];
  return a?.versions.find(v=>v.version===preview[key])||a?.versions.at(-1);
}
function versions(key,kind,gen=false) {
  const a=g.assets[key],v=latest(key),isAudio=kind==='audio',isVideo=kind==='video';
  const job=g.jobs.find(j=>j.asset===key && !j.finished);
  const src=v?file(key,v):'';
  const name=v?`v${v.version}`:'';
  const stale=isVideo && outdated(g.assets,key.slice(6),v);
  return `${v?`<div class="row"><label>เวอร์ชัน<select data-version="${key}">${options(a.versions.map(x=>[x.version,'v'+x.version+(x.version===a.selected?' · เวอร์ชันหลัก':x.approved?' · อนุมัติแล้ว':' · รอตรวจ')]),v.version)}</select></label>
    ${stale?'<span class="warn">ใช้ภาพเวอร์ชันเก่า</span>':v.version===a.selected?'<span class="pill">อนุมัติแล้ว</span>':'<small>รอตรวจ</small>'}</div>
    ${isAudio?`<audio data-media="${key}" controls preload="metadata" src="${src}"></audio>`:`<div class="viewer">${isVideo?`<video data-media="${key}" controls playsinline preload="metadata" src="${src}"></video>`:`<img src="${src}" alt="${name}" loading="lazy">`}</div>`}`:
    isAudio?'':`<div class="viewer empty"><div>${icon(isVideo?'video':'image')}<p>ยังไม่มี${isVideo?'วิดีโอ':'ภาพ'}</p></div></div>`}
    ${job?`<p class="warn">${esc(job.progress?.text||job.reason||job.status)}</p>`:''}
    <div class="actions">${gen&&!job?btn('generate','สร้าง'+(v?'ใหม่':''),key):''}
    <label class="btn">${icon('upload')} นำเข้า<input hidden type="file" data-upload="${key}" accept="${isAudio?'.mp3,.ogg,.wav':isVideo?'.mp4':'.png'}"></label>
    ${v?`<a href="${src}" download="${key}-${name}">ดาวน์โหลด</a>`:''}
    ${v && !stale && v.version!==a.selected?btn('approve','อนุมัติ '+name,key,'primary'):''}</div>`;
}
function production(kind) {
  const s=shot(),key=kind+'-'+s.id,video=kind==='video',image=approved('image-'+s.id);
  const total=all().length,count=all().filter(x=>approved(kind+'-'+x.id) && !(video && outdated(g.assets,x.id))).length;
  const refs=Object.keys(g.assets).filter(k=>approved(k)?.mime==='image/png' && (k==='ref-'+s.id||k==='image-'+s.id||[...s.characters,...s.costumes,s.location].includes(k.slice(k.indexOf('-')+1))));
  return `<section class="panel"><div class="row"><h2>${video?'เวหา · วิดีโอ':'ทิวา · Storyboard'}</h2><span class="pill">อนุมัติ ${count}/${total} · เหลือ ${total-count}</span></div>
  <div class="production"><div><h3>${esc(s.title)} · ${s.seconds}s</h3>${versions(key,kind)}
  ${video?(image?`<details open><summary>ภาพต้นฉบับ v${image.version}</summary><div class="viewer"><img src="${file('image-'+s.id,image)}" alt=""></div></details>`:'<p class="warn">ต้องอนุมัติภาพหลักก่อน</p>'):`<details><summary>แนบภาพอ้างอิงเพิ่มเติม</summary>${versions('ref-'+s.id,'image')}</details>`}</div>
  <div><span class="eyebrow">${esc(s.id)} · 16:9</span><p>${esc([s.action,s.camera,s.movement].filter(Boolean).join(' · '))}</p>
  ${edit(s,kind+'Prompt',prompts[kind+'Prompt'],6)}
  ${!video?`<label>ภาพหลักที่ใช้อ้างอิง<select id="reference">${options([['','อัตโนมัติ · สูงสุด 3 ภาพ'],...refs.map(r=>[r,r===key?'สร้างใหม่จากภาพที่อนุมัติ':r])],'')}</select></label>`:`<p>1280 × 720 · 16 fps · ไม่เกิน 6 วินาที</p>`}
  <label>จำนวนตัวเลือก<select id="count">${[1,2,3,4].map(n=>`<option>${n}</option>`).join('')}</select></label>
  <div class="actions">${btn('generate',icon('spark')+' สร้าง'+(video?'วิดีโอ':'ภาพ'),key,'primary')}${btn('batch','สร้างที่ยังขาดทั้งเรื่อง',kind)}</div>
  <hr>${btn('tab','ตรวจภาพและสลับชุด RunPod','queue')}</div></div></section>`;
}
function voicePanel() {
  const s=shot();
  return `<div class="panel"><div class="row"><h2>บทพูด · ${esc(s.title)}</h2>${btn('line','＋ เพิ่มประโยค')}</div>${edit(s,'voicePrompt','Voice Prompt',2)}
  ${s.lines.map(l=>`<hr><div class="row"><h3>${esc(l.id)}</h3>${btn('removeLine','ลบประโยค',l.id)}</div>
  <div class="grid">${edit(l,'character','ผู้พูด','select',items(film().characters))}${edit(l,'text','บทพูด')}${fields(l,{start:'เริ่ม (วินาที)',end:'จบ (วินาที)',tone:'อารมณ์',delivery:'ลักษณะการพูด',speed:'ความเร็ว ×',pitch:'ระดับเสียง (semitones)',pause:'พัก (วินาที)'})}</div>
  ${versions('voice-'+l.id,'audio')}<div class="actions">${btn('speech','สร้างเสียงประโยคนี้','voice-'+l.id)}</div>`).join('')||'<p>ยังไม่มีบทพูดในช็อตนี้</p>'}
  <hr><h3>เสียงประกอบ</h3>${edit(s,'soundPrompt','Sound Prompt',2)}${versions('sound-'+s.id,'audio')}
  <hr><h3>ดนตรี</h3>${versions('music-'+s.id,'audio')}</div>`;
}
function editor() {
  const timeline=film().timeline;
  const byId=new Map(all().map(s=>[s.id,s]));
  const cut=timeline.find(c=>c.shotId===shot().id);
  const seconds=timeline.reduce((n,c)=>n+(c.include?byId.get(c.shotId).seconds:0),0);
  const last=g.exports.filter(e=>!e.external).at(-1);
  const tracks=(s,c)=>[approved('video-'+s.id)?'วิดีโอ':'รอวิดีโอ',s.lines.filter(l=>approved('voice-'+l.id)).length+' เสียงพูด',approved('sound-'+s.id)?'เสียงประกอบ':'—',approved('music-'+s.id)?'ดนตรี':'—',c.caption||s.lines.map(l=>l.text).join(' ')||'—'];
  return `<div class="panel"><div class="row"><h2>Timeline · ${seconds.toFixed(1)} วินาที</h2><a class="btn" href="${url()}/archive">ไฟล์โปรเจกต์ ZIP</a></div>
  <div class="track">${timeline.map(c=>{
    const s=byId.get(c.shotId);
    return btn('shot',`<small>${c.include?'':'ข้าม · '}${esc(s.title)} · ${s.seconds}s</small>${tracks(s,c).map(t=>`<span>${esc(t)}</span>`).join('')}`,s.id,c===cut?'active':'').replace('<button ',`<button style="width:${Math.min(420,Math.max(130,s.seconds*25))}px" `);
  }).join('')}</div>
  <div class="row"><h3>${esc(shot().title)}</h3><div class="line">${btn('move','← เลื่อนซ้าย','-1')}${btn('move','เลื่อนขวา →','1')}</div></div>
  <div class="grid">${edit(cut,'include','รวมในฉบับตัดต่อ','checkbox')}${edit(shot(),'seconds','ความยาว (วินาที)','number')}${fields(cut,{trim:'ข้ามต้นคลิป (วินาที)',fade:'เฟดเข้าและออก (วินาที)',voice:'เสียงพูด ×',sound:'เสียงประกอบ ×',music:'ดนตรี ×',caption:'คำบรรยายแทนบทพูด'})}</div>
  <hr>${catalog.worker?'<p>ส่งออก MP4 บนเซิร์ฟเวอร์ Node ที่มี FFmpeg</p>':`<div class="line"><select style="width:120px" id="height">${options([240,360,480,720,1080,1440,2160].map(n=>[n,n+'p']),720)}</select><label class="check"><input id="subs" type="checkbox" checked> ฝังคำบรรยาย</label>${btn('export','ส่งออก MP4','','primary')}</div>`}
  ${g.render?`<p>${esc(g.render.error||'กำลังส่งออก '+Math.round(g.render.progress*100)+'%')}</p>`:''}
  ${last?`<div class="viewer"><video controls playsinline src="${url()}/export/${last.id}"></video></div>`:''}
  ${g.exports.map(e=>`<p>${e.height}p · ${e.seconds.toFixed(1)}s · ${new Date(e.created).toLocaleString('th-TH')} ${e.external?'ไฟล์อยู่ที่เครื่องส่งออก':`<a download="${film().id}.mp4" href="${url()}/export/${e.id}">ดาวน์โหลด MP4</a>`}</p>`).join('')}</div>`;
}
function queuePanel() {
  const active=g.jobs.filter(j=>!j.finished);
  const ok=g.verified && !dirty && !active.length;
  const command=installCommand('movie-video','local').replace('| bash','| AICC_REMOVE=movie-image bash');
  const elapsed=g.jobs.reduce((n,j)=>n+(j.progress?.elapsedSeconds||0),0);
  return `<section class="panel"><div class="row"><h2>RunPod · 48 GB</h2><a href="/admin/coding#gpu" target="_blank" rel="noopener">จับคู่ QR ↗</a></div>
  <p>HTTP 8001 · เก็บสื่อที่ ${catalog.storage} · ${catalog.worker?'Worker ต้องเปิดหน้าเว็บเพื่อติดตามคิว':'คิวทำงานบนเซิร์ฟเวอร์'}</p>
  <hr><h3>01 &nbsp; ทิวา + ทิวา Edit · ทำภาพให้ครบทุกฉาก</h3>
  <p>ชุดภาพใช้ดิสก์สำหรับน้ำหนัก 47.1 GiB สลับโมเดลตามภาพอ้างอิง</p>
  <p>ถ้าใช้ไฟล์ Movie-RunPod.zip ให้แตกไฟล์แล้วรัน <code>bash movie.sh image</code> ในโฟลเดอร์ Movie-RunPod คำสั่งด้านล่างใช้เมื่อ GitHub main มีรุ่นนี้แล้ว</p>
  <textarea aria-label="คำสั่งติดตั้งทิวา" readonly rows="3">${esc(installCommand('movie-image','local'))}</textarea>
  <div class="actions">${btn('batch','สร้างภาพที่ยังขาด','image')}${btn('verify','ตรวจไฟล์ภาพทั้งเรื่อง','','primary')}</div>
  <hr><h3>02 &nbsp; เวหา · สร้างวิดีโอจากภาพที่อนุมัติ</h3>
  ${ok?`<p class="pill">ตรวจภาพครบ ${all().length} ช็อตแล้ว</p>
  <p class="warn">รอให้ทุกงานบน Pod เสร็จ คำสั่งนี้หยุดบริการ AI เดิม ลบน้ำหนักทิวาและไฟล์ดาวน์โหลดค้าง แล้วติดตั้งเวหา จับคู่ QR ใหม่ก่อนสั่งวิดีโอ</p>
  <p>ถ้าใช้ชุด ZIP ให้รัน <code>bash movie.sh video</code> ในโฟลเดอร์เดิม</p>
  <textarea aria-label="คำสั่งสลับเป็นเวหา" readonly rows="3">${esc(command)}</textarea>
  <div class="actions">${btn('settings','เลือกโมเดล')}${btn('batch','สร้างวิดีโอที่ยังขาด','video','primary')}</div>`:'<p>อนุมัติภาพครบและตรวจไฟล์ก่อนเปิดคำสั่งสลับชุด</p>'}
  <hr><div class="row"><h3>คิวงาน · ${active.length} ค้าง</h3>${btn('pause',g.paused?'ทำต่อ':'พักคิว')}</div>
  <p>เวลาที่ Bridge รายงาน ${Math.round(elapsed)}s ${g.hourly?'· ประมาณ $'+(elapsed*g.hourly/3600).toFixed(3):''}</p>
  ${[...g.jobs].reverse().map(j=>`<hr><div class="row"><b>${esc(j.asset)}</b><span class="pill">${esc(j.status)}</span></div>
  <p>${esc(j.reason||j.progress?.text)}</p>${j.finished?'':`<div class="line">${j.status==='Paused'?btn('resume','ทำต่อ',j.id):''}${btn('cancel','ยกเลิก',j.id)}</div>`}`).join('')}</section>`;
}
function render() {
  bindings=[];
  $('#save').disabled=!g;
  if (!g) {
    $('#desk').innerHTML=`<div class="hero"><div><span class="eyebrow">AI Code Chat &nbsp; / &nbsp; Movie Studio</span><h1>เริ่มต้นเรื่อง<br>ของคุณ</h1><p>เขียนบทและจัดช็อตกับ AI ตรวจภาพทั้งเรื่องก่อนส่งให้เวหาสร้างวิดีโอ</p>
    <div class="actions">${btn('create','＋ สร้างภาพยนตร์','','primary')}${btn('sample','เปิดบทตัวอย่าง')}</div>
    <p>${catalog.git.error?esc(catalog.git.error):catalog.git.connected?esc(catalog.git.repository):'เก็บฉบับร่างบนเซิร์ฟเวอร์'}</p></div></div>`;
    return;
  }
  const m=film(),list=all();
  const count=kind=>list.filter(s=>approved(kind+'-'+s.id) && !(kind==='video' && outdated(g.assets,s.id))).length;
  const img=count('image'),vid=count('video');
  const panel={story:storyPanel,design:designPanel,shots:shotPanel,image:()=>production('image'),video:()=>production('video'),voice:voicePanel,editor,queue:queuePanel}[tab];
  $('#desk').innerHTML=`<div class="row intro"><div><div class="eyebrow">${esc(m.genre||'Movie')} &nbsp; / &nbsp; ${m.episodes.length} ตอน · ${list.length} ช็อต</div><h1>${esc(m.title)}</h1>
  <small>${dirty?'กำลังแก้ไข':g.dirty?'ฉบับเซิร์ฟเวอร์ · ยังไม่ส่ง GitHub':'GitHub · '+esc(g.commit?.slice(0,8))}</small></div>
  <div class="status"><div class="row"><small>ภาพ ${img}/${list.length} · วิดีโอ ${vid}/${list.length}</small><strong>${Math.round((img+vid)*50/list.length)}%</strong></div><progress max="${list.length*2}" value="${img+vid}"></progress></div></div>
  <nav>${Object.entries(tabs).map(([key,[symbol,title]])=>btn('tab',icon(symbol)+title,key,key===tab?'active':'')).join('')}</nav>
  <div class="layout">${sidebar()}<main>${panel()}</main></div>`;
  const nav=$('nav');
  nav.scrollLeft=Math.max(0,nav.querySelector('.active').offsetLeft-nav.offsetLeft-nav.clientWidth/2);
  const current=$('.shot.active');
  if (current) {
    const side=$('aside');
    if (side.scrollHeight>side.clientHeight) side.scrollTop=current.offsetTop-side.clientHeight/2;
    else $('.shotlist').scrollLeft=current.offsetLeft-side.offsetLeft-40;
  }
}
function settings() {
  return api('/api/settings').then(config=>{
    const providers=config.providers||[];
    modal('โมเดลของเรื่องนี้',`<p>เลือก Provider จาก <a href="/admin/coding#gpu" target="_blank" rel="noopener">RunPod</a> หรือ <a href="/admin/coding#providers" target="_blank" rel="noopener">การเชื่อมต่อ</a> ระบบใช้ทิวา Edit เมื่อมีภาพอ้างอิง</p>
    ${Object.entries(roles).map(([key,title])=>{
      const old=g.models[key],model=old?.model||defaults[key]||'';
      const provider=providers.find(p=>p.models?.some(m=>(m.id||m)===model)||p.model===model);
      return `<div class="grid"><label>${title}<select name="${key}">${options([['','ยังไม่เชื่อม'],...providers.map(p=>[p.id,p.name])],old?.providerId||provider?.id||'')}</select></label><label>Model ID<input name="${key}Model" value="${esc(model)}"></label></div>`;
    }).join('')}${formField('hourly','ราคา GPU ต่อชั่วโมง (USD)',g.hourly,'number')}`,async data=>{
      const models=Object.fromEntries(Object.keys(roles).map(k=>[k,{providerId:data[k],model:data[k+'Model']}]));
      await action('configure',{models,hourly:Number(data.hourly)});
    });
  });
}
async function githubPanel() {
  await save();
  catalog=await api(base);library();
  const git=catalog.git;
  modal('คลังบทภาพยนตร์',`<p>${esc(git.repository)} · ${esc(git.branch)}</p>
  ${git.error?`<p class="danger">${esc(git.error)}</p>`:!git.connected?'<p>เชื่อม GitHub ผ่าน <a href="/admin/coding">AI Code Chat</a> ก่อน</p>':`<p class="warn">${git.private?'คลังส่วนตัว':'คลังสาธารณะ ทุกคนจะอ่านบทและ Prompt ได้'}</p>
  <p>ส่งบท ทะเบียนสื่อที่อนุมัติ และข้อมูลตัดต่อ สื่อจริงเก็บใน ${catalog.storage}</p>
  ${g?`<div class="actions">${btn('pull','โหลดจาก GitHub')}${btn('push','ส่งฉบับนี้ขึ้น GitHub','','primary')}</div>`:''}`}
  ${g?`<hr><a href="${url()}/archive">ดาวน์โหลด ZIP เฉพาะข้อมูลโปรเจกต์</a>`:''}`,null);
}
function append(type,title) {
  const [ep,scene]=parents(),s={...structuredClone(shotTemplate),id:uid('SH'),title:type==='shot'?title:'ช็อตแรก'};
  const next={id:uid('SC'),title:type==='scene'?title:'ฉากแรก',shots:[s]};
  if (type==='ep') film().episodes.push({id:uid('EP'),title,scenes:[next]});
  else if (type==='scene') ep.scenes.push(next);
  else scene.shots.push(s);
  film().timeline.push({...cutTemplate,shotId:s.id});
  shotId=s.id;tab='shots';mark();render();
}
async function create(movie) {
  await save();
  if (catalog.movies.some(row=>row.id.toLowerCase()===movie.id.toLowerCase())) throw Error('รหัสหนังนี้มีอยู่แล้ว');
  g=await api(base,{movie});
  remember();await openMovie(movie.id);
}
async function click(act,value) {
  if (act==='close') return $('#modal').close();
  if (act==='create') return modal('สร้างภาพยนตร์',formField('title','ชื่อเรื่อง')+formField('id','รหัสคลัง · A–Z, 0–9, _ หรือ -',uid('movie'))+
    `<div class="grid">${formField('genre','แนวหนัง','ดราม่า')}${formField('language','ภาษา','ไทย')}${formField('minutes','ความยาว (นาที)',20,'number')}</div>`,
    data=>create({...emptyMovie(data.id,data.title),...data,minutes:Number(data.minutes)}),'สร้างเรื่อง');
  if (act==='sample') return create(sampleMovie(uid('dawn')));
  if (act==='git') return githubPanel();
  if (!g) throw Error('เลือกหนังหรือสร้างเรื่องก่อน');
  switch (act) {
    case 'settings':return settings();
    case 'tab':tab=value;break;
    case 'shot':shotId=value;if (['story','design','queue'].includes(tab)) tab='shots';break;
    case 'issue':shotId=value;tab='shots';break;
    case 'save':await save();notify('บันทึกบนเซิร์ฟเวอร์แล้ว');break;
    case 'add':return modal('เพิ่มในเรื่อง','<label>ประเภท<select name="type"><option value="ep">ตอน</option><option value="scene">ฉาก</option><option value="shot">ช็อต</option></select></label>'+formField('title','ชื่อ'),d=>append(d.type,d.title));
    case 'addShot':return append('shot','ช็อตที่ '+(parents()[1].shots.length+1));
    case 'removeShot':{
      const scene=parents()[1];
      if (scene.shots.length===1) throw Error('ต้องมีอย่างน้อยหนึ่งช็อตในฉาก');
      if (!confirm('ลบช็อตนี้ออกจากบทและ Timeline?')) return;
      const s=shot();
      film().timeline=film().timeline.filter(c=>c.shotId!==s.id);
      scene.shots.splice(scene.shots.indexOf(s),1);shotId=scene.shots[0].id;mark();break;
    }
    case 'design':designTab=value;personId='';break;
    case 'newDesign':{
      const [prefix,template]={characters:['CHR',characterTemplate],locations:['LOC',locationTemplate],costumes:['CST',costumeTemplate]}[designTab];
      return modal('เพิ่มรายการ',formField('name','ชื่อ')+formField('id','รหัสถาวร',uid(prefix)),data=>{
        if (!validId(data.id)) throw Error('รหัสไม่ถูกต้อง');
        const draft=structuredClone(film());
        draft[designTab].push({...template,...data});
        g.movie=normalizeMovie(draft);personId=data.id;mark();render();
      });
    }
    case 'line':shot().lines.push({...lineTemplate,id:uid('L'),character:shot().characters[0]||''});mark();break;
    case 'removeLine':shot().lines=shot().lines.filter(l=>l.id!==value);mark();break;
    case 'move':{
      const timeline=film().timeline,i=timeline.findIndex(c=>c.shotId===shot().id),j=i+Number(value);
      if (timeline[j]) {[timeline[i],timeline[j]]=[timeline[j],timeline[i]];mark();}
      break;
    }
    case 'generate':
      delete preview[value];
      await action('generate',{asset:value,count:Number($('#count')?.value||1),reference:$('#reference')?.value});
      return notify('เพิ่มในคิวแล้ว');
    case 'batch':
      if (confirm('สร้าง'+tabs[value][1]+'เฉพาะช็อตที่ยังขาดทั้งเรื่องบน GPU?')) {
        await action('generate',{batch:value});notify('เพิ่มช็อตที่พร้อมในคิวแล้ว');
      }
      return;
    case 'approve':{
      const v=latest(value),el=$('[data-media="'+value+'"]');
      const opts={asset:value,version:v.version,hash:v.hash};
      if (el?.tagName==='VIDEO') {
        if (!el.videoWidth || el.readyState<2) throw Error('เล่นวิดีโอเพื่อตรวจเฟรมก่อนอนุมัติ');
        Object.assign(opts,{width:el.videoWidth,height:el.videoHeight,seconds:el.duration});
      }
      if (el?.tagName==='AUDIO' && Number.isFinite(el.duration)) opts.seconds=el.duration;
      await action('approve',opts);notify('ใช้เวอร์ชันนี้เป็นหลักแล้ว');return;
    }
    case 'speech':delete preview[value];notify('กำลังสร้างเสียง');return action('speech',{asset:value});
    case 'verify':
      notify('กำลังอ่านภาพทุกช็อตจากคลัง');
      try {await action('verify');}
      catch(e) {
        if (!dirty) {g.verified=false;render();g=await api(url());render();}
        throw e;
      }
      return notify('ตรวจภาพครบแล้ว');
    case 'pause':return action('pause',{value:!g.paused});
    case 'resume':case 'cancel':return action('job',{action:act,job:value});
    case 'export':return action('export',{height:Number($('#height').value),subs:$('#subs').checked});
    case 'history':return modal('บทที่บันทึกไว้',g.history.map(h=>`<p>${btn('restore','ฉบับ '+h.revision,String(h.revision))} ${new Date(h.at).toLocaleString('th-TH')}</p>`).join('')||'ยังไม่มีประวัติ',null);
    case 'restore':await action('restore',{from:Number(value)});$('#modal').close();return;
    case 'pull':
      if (confirm('โหลดบทจาก GitHub แทนฉบับในเครื่อง? ระบบเก็บบทเดิมในประวัติ')) {
        await action('pull',{force:true});$('#modal').close();
      }
      return;
    case 'push':
      if (confirm(`ส่งบทและทะเบียนสื่อไปยัง ${catalog.git.repository} (${catalog.git.private?'ส่วนตัว':'สาธารณะ ทุกคนอ่านได้'})?`)) {
        await action('push',{allowPublic:catalog.git.private===false});$('#modal').close();notify('บันทึกบน GitHub แล้ว');
      }
      return;
    case 'ai':case 'review':return modal(act==='ai'?'เขียนบทกับ AI':'ตรวจบทกับ AI','<label>คำสั่ง<textarea name="prompt" rows="6" required></textarea></label>',async data=>{
      await save();
      const result=await api(url(),{op:act==='ai'?'write':'review',revision:g.revision,...data});
      if (result.notes) {notes=result.notes;render();return;}
      const d=result.draft;
      modal('ตรวจร่างก่อนใช้',`<p>${esc(d.title)} · ${shots(d).length} ช็อต</p><p>${esc(d.story)}</p><textarea rows="12" readonly>${esc(JSON.stringify(d,null,2))}</textarea>`,
        async()=>{g.movie=d;mark();await save();render();},'ใช้บทฉบับนี้');
    },'ส่งให้ AI');
  }
  render();
}
document.addEventListener('click',e=>{
  const button=e.target.closest('[data-act]');
  if (button) run(()=>click(button.dataset.act,button.dataset.value));
});
$('#desk').oninput=e=>{
  const el=e.target,b=bindings[el.dataset.bind];
  if (b) {
    b.obj[b.key]=b.kind==='number'?el.valueAsNumber:b.kind==='checkbox'?el.checked:el.value;
    mark();
  }
};
$('#desk').onchange=e=>run(async()=>{
  const el=e.target,{pick,list,upload,version}=el.dataset;
  if (pick==='design') personId=el.value;
  else if (pick==='ep') shotId=film().episodes.find(ep=>ep.id===el.value).scenes[0].shots[0].id;
  else if (pick==='scene') shotId=parents()[0].scenes.find(s=>s.id===el.value).shots[0].id;
  else if (version) preview[version]=Number(el.value);
  else if (list) {
    const s=shot();s[list]=el.checked?[...s[list],el.value]:s[list].filter(x=>x!==el.value);mark();
  } else if (upload && el.files[0]) {
    const f=el.files[0],ext=f.name.split('.').pop().toLowerCase();
    await save();
    $('#studio').inert=true;
    try {g=await api(url()+'/upload/'+upload+'?revision='+g.revision+'&ext='+encodeURIComponent(ext),f);}
    finally {$('#studio').inert=false;}
    delete preview[upload];notify('นำเข้าแล้ว กรุณาตรวจและอนุมัติ');
  } else return;
  render();
});
$('#library').onchange=e=>run(async()=>{
  const id=e.target.value;
  try {await save();await openMovie(id);} finally {library();}
});
run(async()=>{
  const me=await api('/api/me');
  if (!me.loggedIn) return location.replace('/admin?workspace=movie');
  if (!window.AdminLock.enable()) return;
  catalog=await api(base);
  $('#studio').hidden=false;
  const id=new URLSearchParams(location.search).get('movie');
  await openMovie(id||catalog.movies[0]?.id);
  setInterval(async()=>{
    if (working || !g || dirty || $('#modal').open || window.AdminLock.leaving ||
      (!g.jobs.some(j=>!j.finished) && !['queued','running'].includes(g.render?.status))) return;
    const previous=g;
    try {
      const next=await api(url(),{op:'tick'});
      if (working || dirty || g!==previous || $('#modal').open) return;
      g=next;
      if (tab==='queue' || g.revision!==previous.revision || JSON.stringify(g.assets)!==JSON.stringify(previous.assets)) render();
    } catch(e) {notify(e.message,true);}
  },5000);
});
