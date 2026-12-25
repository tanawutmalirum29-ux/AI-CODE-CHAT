import { modelLabel } from './runpod-profiles.mjs';
import {gameControls} from './game-controls.mjs';
import {shotsOf,shotTypes} from './game-story.mjs';
import {stationPrompt} from './game-station.mjs';
import {player} from './game-player.mjs';
import {checkVideo,nextVideo} from './game-video.mjs';

const $=s=>document.querySelector(s);
const esc=v=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const json=v=>JSON.stringify(v,null,2);
const icon=id=>`<svg class="icon" aria-hidden="true"><use href="/icons.svg#${id}"/></svg>`;
const btn=(action,label,id='',cls='')=>`<button type="button" class="${cls}" data-do="${action}" data-id="${esc(id)}">${esc(label)}</button>`;
const input=(label,name,v='',type='text')=>`<label>${esc(label)}<input name="${name}" type="${type}" value="${esc(v)}"></label>`;
const area=(label,name,v,rows=4)=>`<label>${esc(label)}<textarea name="${name}" rows="${rows}">${esc(v)}</textarea></label>`;
const check=(label,name,value)=>`<label><input type="checkbox" name="${name}" ${value?'checked':''}>${esc(label)}</label>`;
const select=(label,name,options,v)=>`<label>${esc(label)}<select name="${name}">${options.map(([id,title])=>`<option value="${esc(id)}" ${id===v?'selected':''}>${esc(title)}</option>`).join('')}</select></label>`;
const dates=t=>new Date(t).toLocaleString('th-TH');
const uid=()=>crypto.randomUUID?.()||'s'+Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
let pid='',g,tab='board',picked='',play,debug=false,screen='',providers=[],pending=0,noticeTimer,uploadId,formSubmit;
const pages={board:'Storyboard',story:'บทและเงื่อนไข',bible:'ตัวละครและสถานที่',assets:'สื่อและแผนผลิต',preview:'▷ ทดลองเล่น',git:'GitHub',logs:'ประวัติ'};
const roles={director:'AI Director',writer:'เขียนบท',coding:'เขียนโค้ด',fallback:'โค้ดสำรอง',continuity:'ตรวจความต่อเนื่อง',prompt:'ออกแบบพรอมป์',image:'ภาพ · Local AI',video:'วิดีโอ · Local AI'};
const rights={read:'อ่านไฟล์',edit:'แก้ไขเกม',image:'สร้างภาพ',video:'สร้างวิดีโอ',upload:'อัปโหลดสื่อ',push:'Push',pr:'เปิด PR',merge:'Merge'};
const modes={plan:'วางแผน',review:'รออนุมัติ',auto:'อัตโนมัติ'};
const base=()=>'/api/games/'+encodeURIComponent(pid);
function message(text,bad=false) {
  const node=$('#notice');
  if ($('#modal').open) $('#modal').prepend(node);else document.body.prepend(node);
  node.textContent=text;node.hidden=false;node.className=bad?'bad':'good';
  clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>node.hidden=true,6200);
}
async function api(url,body) {
  const res=await fetch(url,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
  if (res.status===401) location.replace('/admin?workspace=game');
  const data=await res.json();
  if (!res.ok) throw Error(data.error||'HTTP '+res.status);
  return data;
}
async function run(fn) {
  pending++;
  try {await fn();} catch(e) {message(e.message,true);}
  finally {pending--;}
}
function modal(title,html,onSubmit,submit='บันทึก') {
  $('#fields').innerHTML=html;
  $('#modalTitle').textContent=title;$('#submit').hidden=!onSubmit;$('#submit').textContent=submit;
  formSubmit=onSubmit;$('#modal').showModal();
}
$('#form').onsubmit=e=>{
  e.preventDefault();
  if (!formSubmit || $('#submit').disabled) return;
  const data=Object.fromEntries(new FormData(e.target));
  run(async()=>{
    $('#submit').disabled=true;
    try {await formSubmit(data);$('#modal').close();}
    finally {$('#submit').disabled=false;}
  });
};
async function projects(id) {
  const {projects}=await api('/api/projects');
  $('#project').innerHTML='<option value="">เลือกโปรเจกต์…</option>'+projects.filter(p=>!p.archived)
    .map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  await open(id && projects.some(p=>p.id===id)?id:'');
}
async function open(id) {
  pid=id;g=null;tab='board';picked='';play=null;screen='';
  $('#brief').value='';$('#project').value=pid;
  $('#editor').hidden=true;$('#welcome').hidden=!!id;$('#destination').textContent='';
  history.replaceState(null,'',location.pathname+(id?'?project='+encodeURIComponent(id):''));
  if (!id) return;
  const data=await api(base());
  if (id===pid) {g=data;render();}
}
async function create(name) {
  const {project}=await api('/api/projects',{name});
  await projects(project.id);
}
async function change(body,suffix='') {
  const id=pid, data=await api(base()+suffix,{revision:g.revision,...body});
  if (id!==pid) return;
  g=data;render();
}
const draft=()=>structuredClone({story:g.story,plans:g.plans});
// An imported file supplies creative data only. It cannot choose an API
// operation, change access, select a destination or override our revision.
async function save({story,plans},produce=false) {await change({op:'save',story,plans,produce});}
const shots=()=>g.story?shotsOf(g.story):[];
const selected=()=>shots().find(s=>s.id===picked);
function media(id,version=g.assets[id]?.selected) {
  const asset=g.assets[id],v=asset?.versions.find(v=>v.version===version);
  const plan=g.plans.find(p=>p.id===id);
  return v?{...v,path:base()+'/assets/'+encodeURIComponent(id)+'/'+version,role:plan?.role,kind:plan?.kind}:
    {status:g.jobs.filter(j=>j.asset===id).at(-1)?.status||'Draft'};
}
const controls=gameControls({$,esc,json,btn,input,area,select,modal,uid,draft,save,media});
function thumbnail(s) {
  const v=s.assets.map(id=>media(id,s.versions?.[id])).find(v=>v.path&&!v.mime.startsWith('audio/'));
  return `<div class="thumb">${!v?icon('image'):v.mime.startsWith('video/')?`<video src="${v.path}"></video>`:`<img alt="" src="${v.path}">`}</div>`;
}
function render() {
  if (!g) return;
  if (!selected()) picked=shots()[0]?.id||'';
  $('#welcome').hidden=true;$('#editor').hidden=false;
  $('#destination').innerHTML=`<strong>${modes[g.mode]}${g.paused?' · พัก':''}</strong> &nbsp; ${g.target?esc(g.target.repository+' / '+g.target.branch):'ยังไม่เชื่อม GitHub'}`;
  $('#destination').title=$('#destination').textContent;
  $('#tabs').innerHTML=btn('panel','ฉาก','outline','mobile')+Object.entries(pages).map(([id,label])=>btn('tab',label,id,tab===id&&!screen?'selected':'')).join('')+btn('panel','รายละเอียด','properties','mobile');
  $('#desk').className=screen;
  $('#director').hidden=tab!=='board';
  $('#outline').innerHTML=`<small>PROJECT &nbsp; / &nbsp; r${g.revision}</small><h2>${esc(g.story?.title||$('#project').selectedOptions[0]?.textContent)}</h2>
   ${g.story?.chapters.map((c,i)=>`<div><h3>${i+1}. ${esc(c.name)}</h3>${c.scenes.map(scene=>`<p>${esc(scene.name)}</p>${scene.shots.map((s,n)=>btn('pick',String(n+1).padStart(2,'0')+'   '+(s.name||s.id),s.id,'shot'+(s.id===picked?' selected':''))).join('')}`).join('')}</div>`).join('')||'<p>เริ่มจาก AI Director หรือเพิ่มช็อตแรก</p>'}
   ${btn('add','＋ เพิ่มช็อต')}${btn('import','นำเข้า JSON')}${g.story?btn('backup','สำรองบทและแผน')+`<a class="btn" href="${base()}/download">↓ ดาวน์โหลดเกม ZIP</a>`:''}${btn('coding','เปิด Coding')}`;
  renderInspector();renderCanvas();renderQueue();
}
function renderInspector() {
  const s=selected();
  $('#inspector').innerHTML=!s?`<h2>เริ่มงาน</h2><p>เลือกโมเดลและสิทธิ์ในตั้งค่า หรือทดลองด้วยคำสั่งสถานีรถไฟโดยใช้บทตัวอย่างในเครื่อง</p>${btn('settings','ตั้งค่าโปรเจกต์')}`:
   `<small>SHOT EDITOR</small><h2>${esc(s.name)}</h2><code>${esc(s.id)}</code>
    <p>${esc([s.speaker,s.emotion,s.location,s.time].filter(Boolean).join(' · '))}</p>
    ${btn('edit','แก้ไขช็อต',picked,'primary')}
    <div class="row">${btn('duplicate','ทำสำเนา')}${btn('delete','ลบ')}${btn('move','↑','-1')}${btn('move','↓','1')}</div>
    ${btn('start','▷ เล่นจากช็อตนี้',s.id)}
    <h3>แผนสื่อ</h3>
    ${s.assets.map(id=>{const p=g.plans.find(p=>p.id===id),v=media(id,s.versions?.[id]);return `<div><b>${esc(id)}</b> · ${v.version?'v'+v.version:esc(v.status)}<p>${esc(p.prompt.slice(0,120))}</p><p>${p.refs.length?'ต้นแบบ '+esc(p.refs.join(', ')):''}</p>${btn('plan','แก้แผน',id,'mini')}</div>`;}).join('')}
    ${btn('plan','＋ เพิ่มสื่อ')}${g.history.length?btn('undo','ย้อนการแก้บท'):''}`;
}
function renderCanvas() {
  const node=$('#canvas'),story=g.story;
  if (tab!=='preview') play=null;
  if (tab==='git') return renderGit();
  if (tab==='logs') {
    node.innerHTML=`<div class="panel"><h2>ประวัติ</h2>${[...g.events].reverse().map(e=>`<div><small>r${e.revision} · ${dates(e.at)} · ${esc(e.actor)}</small>
      <p>${esc([e.action,e.asset,e.version?'v'+e.version:'',e.id,e.shot,e.actionDetail,e.playback,e.fields?.join(', '),e.job,e.remoteId,e.commit,e.reason,e.prompt,e.paths?.join(', ')].filter(Boolean).join(' · '))}</p>
      ${e.commit&&e.url?`<a href="${esc(e.url)}" target="_blank" rel="noopener">เปิด Commit</a>`:''}
      </div>`).join('')}</div><div class="panel"><h2>Snapshot ของบทและแผน</h2>
        ${[...g.history].reverse().map(h=>`<div class="row"><span>r${h.revision} · ${dates(h.at)}</span>
        ${btn('snapshot','ดูเวอร์ชันนี้',h.revision,'mini')}${btn('restore','คืนบท',h.revision,'mini')}</div>`).join('')||'<p>ยังไม่มีการแก้ไข</p>'}</div>`;
    return;
  }
  if (!story) {
    node.innerHTML=`<section class="sample"><img src="/art/station.svg" alt="ภาพประกอบตัวอย่าง"><div><small>เริ่มต้นโปรเจกต์</small><h2>ช็อตแรกของคุณ</h2><div class="row">${btn('add','＋ เขียนบทเอง')}${btn('template','ใช้บทสถานีรถไฟ')}</div></div></section>`;
    return;
  }
  if (tab==='preview') {
    if (play) return play.refresh(story,media,debug);
    const starts=story.chapters.flatMap(c=>[[c.scenes.flatMap(s=>s.shots)[0]?.id,'บท · '+c.name],...c.scenes.flatMap(s=>[[s.shots[0]?.id,'ฉาก · '+s.name],...s.shots.map(v=>[v.id,'ช็อต · '+v.name])])]).filter(([id])=>id);
    node.innerHTML=`<div class="row">${select('เริ่มที่','start',starts,picked)}${btn('start','เล่น')}${btn('reset','เริ่มใหม่')}${check('Debug','debug',debug)}</div><div id="player"></div>`;
    play=player($('#player'),story,media,debug,picked);
    $('[name=debug]').onchange=e=>{debug=e.target.checked;play.refresh(g.story,media,debug);};
    return;
  }
  if (tab==='assets') return renderAssets();
  if (tab==='bible') { node.innerHTML=controls.bibleView(story);return; }
  if (tab==='story') { node.innerHTML=controls.storyView(story);return; }
  node.innerHTML=`<div class="row"><h2>Storyboard · ${shots().length} ช็อต</h2>${btn('add','＋ เพิ่มช็อต')}</div>`+
    shots().map((s,i)=>`<article class="panel card ${s.id===picked?'focus':''}" draggable="true" data-do="pick" data-id="${s.id}" tabindex="0">
      ${thumbnail(s)}<div><small>${String(i+1).padStart(2,'0')} / ${esc(s.type)}</small>
      <h3>${esc(s.name)} ${s.ending?'· จบ':''}</h3><p>${esc(s.text)}</p>${s.choices.map(c=>`<span class="tag">${esc(c.label)} → ${esc(c.to)}</span>`).join('')}
      <div class="row">${btn('edit','แก้ไข',s.id)}${btn('start','▷ เล่น',s.id)}</div></div></article>`).join('');
  for (const card of node.querySelectorAll('.card')) {
    card.onkeydown=e=>{if(e.key==='Enter'&&e.target===card)card.click();};
    card.ondragstart=e=>e.dataTransfer.setData('text/plain',card.dataset.id);
    card.ondragover=e=>e.preventDefault();
    card.ondrop=e=>{e.preventDefault();run(()=>reorder(e.dataTransfer.getData('text/plain'),card.dataset.id));};
  }
}

function renderAssets() {
  $('#canvas').innerHTML=`<div class="row"><h2>คลังสื่อ · ${g.plans.length}</h2>${btn('plan','＋ เพิ่มสื่อ')}</div>`+
    g.plans.map(p=>{
      const asset=g.assets[p.id],used=shots().filter(s=>s.assets.includes(p.id));
      return `<section class="panel"><small>${esc(p.kind.toUpperCase())} / ${esc(p.id)}</small><h3>${esc(p.path)}</h3>
      <p>ใช้งาน · ${esc(used.map(s=>s.name).join(', ')||'ยังไม่มี')}<br>ต้นแบบ · ${esc(p.refs.join(', ')||'—')}</p>
      <details><summary>พรอมป์และค่าที่วางแผน</summary><pre>${esc(json(p))}</pre></details>
      <div class="row">${btn('plan','แก้แผน',p.id)}${btn('rename','ย้ายไฟล์',p.id)}${btn('upload','นำเข้าไฟล์',p.id)}
      ${['image','video'].includes(p.kind)?btn('generate','สร้างเวอร์ชัน',p.id)+btn('library','เลือกจาก Studio',p.id):''}
      ${asset?btn('lock',asset.locked?'ปลดล็อก':'ล็อก',p.id):''}${asset?.versions.length>1?btn('compare','เปรียบเทียบ',p.id):''}</div>
      <div class="asset">${asset?.versions.map(v=>{
        const tag=v.mime.split('/')[0]==='image'?'img':v.mime.split('/')[0];
        const src=media(p.id,v.version).path;
        const bound=used.filter(s=>(s.versions?.[p.id]??asset.selected)===v.version);
        const preview=tag==='img'?`<img src="${src}" alt="${esc(p.id)}">`:`<${tag} controls preload="metadata" src="${src}"></${tag}>`;
        return `<figure>${preview}
          <figcaption>v${v.version} · ${v.approved?'อนุมัติแล้ว':'รอตรวจ'}${v.version===asset.selected?' · เวอร์ชันหลัก':''}
          <p>${v.width?v.width+'×'+v.height+' · ':''}${(v.bytes/1024).toFixed(1)} KB</p>
          <p>${esc(bound.length?'ใช้อยู่ใน '+bound.map(s=>s.name||s.id).join(', '):'ยังไม่ใช้ในช็อต')}</p>
          <details><summary>ข้อมูลไฟล์</summary><pre>${esc(json(v))}</pre></details>
          ${v.playback?`<p>${v.playback==='decoded'?'ถอดรหัสสำเร็จ':v.playback==='pending'?'กำลังตรวจเฟรม':'เปิดวิดีโอไม่ได้'} ${v.seconds?Number(v.seconds).toFixed(1)+' วินาที':''}</p>`:''}
          ${v.playback==='failed'?btn('verifyVideo','ตรวจวิดีโออีกครั้ง',p.id+':'+v.version):''}
          <div class="row"><a href="${src}" target="_blank" rel="noopener">ดูไฟล์</a>${v.commit?esc(v.commit.slice(0,8)):''}${btn('select','เลือก',p.id+':'+v.version)}</div></figcaption></figure>`;
      }).join('')||''}</div></section>`;
    }).join('');
}
function renderGit(){
  const git=g.git;
  $('#canvas').innerHTML=`<section class="panel"><h2>GitHub</h2>
    <p>${esc(g.target?g.target.repository+' / '+g.target.branch+' → '+g.target.base:'เชื่อมบัญชีจาก Coding แล้วเลือก Repository เกมในตั้งค่า')}</p>
    ${btn('settings','ตั้งค่าปลายทางและสิทธิ์')}
    ${g.target?`<div class="row">${btn('inspect','ตรวจ HEAD')}${btn('publish','Push เกม')}${btn('pr','Push และเปิด PR')}${btn('checks','ตรวจ CI')}${btn('merge','Merge')}</div>`:''}
    ${g.publishing?`<p>กำลังส่ง ${esc(g.publishingFiles?.join(', '))}</p>`:''}
    ${g.target&&!g.story?btn('restoreGit','นำเข้าเกมจาก Commit บน GitHub'):''}
    <p class="bad">${esc(git.error)}</p>
    ${git.commit?`<div class="row"><a href="${esc(git.url)}" target="_blank" rel="noopener">Commit ${git.commit.slice(0,8)}</a>
      <a href="${esc(git.compare)}" target="_blank" rel="noopener">Diff</a>${git.pr?`<a href="${esc(git.prUrl)}" target="_blank" rel="noopener">PR #${git.pr}</a>`:''}</div>
      <pre>${esc(Object.keys(git.files).join('\n'))}</pre><pre>${esc(json(git.checks||[]))}</pre>`:''}</section>`;
}
function renderQueue() {
  const images=g.jobs.filter(j=>j.kind==='image');
  const done=images.filter(j=>j.version).length;
  function reason(j) {
    if (j.finished) return j.reason;
    if (j.cancel) return 'กำลังรอเครื่องยืนยันการยกเลิก';
    if (j.status==='Draft') return g.mode==='plan'?'โหมดวางแผน ยังไม่ส่งงาน':'รออนุมัติ';
    if (j.status==='Ready') {
      if (g.paused) return 'พักคิวอยู่';
      if (!g.permissions[j.kind]) return 'รอสิทธิ์ '+rights[j.kind];
      if (!g.models[j.kind]) return 'ยังไม่เลือกโมเดล '+roles[j.kind];
    }
    return j.reason||j.progress?.text;
  }
  $('#queue').innerHTML=`<div class="row"><h2>คิวผลิตสื่อ</h2><span>ภาพพร้อม ${done} / ${images.length}</span>
    <div class="row">${btn('gpu','สถานะ GPU')}${btn('pause',g.paused?'ทำต่อ':'พักคิว')}</div></div>
    ${g.jobs.map(j=>`<div class="job"><div><b>${esc(j.asset)}</b> <span>${esc(j.kind)} · ${esc(j.status)} ${j.version?'v'+j.version:''}</span>
     <p>${esc(reason(j))} ${!j.finished&&j.waiting?.length?'รอ '+esc(j.waiting.join(', ')):''} ${esc(j.remoteId)}</p></div>
     <div class="row">${btn('jobinfo','รายละเอียด',j.id)}
     ${!j.finished?`${j.status==='Draft'&&g.mode==='review'?btn('approve','อนุมัติ',j.id):''}
       ${!['Generating','Queued'].includes(j.status)?btn('first','ขึ้นก่อน',j.id)+btn(j.status==='Paused'?'resume':'hold',j.status==='Paused'?'ทำต่อ':'พัก',j.id):''}
       ${btn('cancel',j.cancel?'รอยืนยัน':'ยกเลิก',j.id)}`:['Failed','Cancelled'].includes(j.status)?btn('retry','ลองใหม่',j.id):''}</div></div>`).join('')||'<p>ยังไม่มีงานผลิตสื่อ</p>'}`;
}
async function settings() {
  if (!pid) throw Error('โปรดเลือกหรือสร้างโปรเจกต์ก่อน');
  const config=await api('/api/settings');
  providers=config.providers||[];
  const options=[['','ยังไม่เลือก'],...providers.map(p=>[p.id,p.name])];
  modal('ตั้งค่า Game Studio',`<p>ใช้การเชื่อมต่อจาก <a href="/admin/coding#providers" target="_blank" rel="noopener">Coding</a> และ <a href="/admin/coding#gpu" target="_blank" rel="noopener">GPU</a> · GitHub ${config.github?.connected?'เชื่อมแล้ว':'ยังไม่เชื่อม'}</p>
    ${select('โหมด','mode',Object.entries(modes),g.mode)}
    <h3>สิทธิ์ AI และการส่งงาน</h3><div class="two">${Object.entries(rights).map(([k,label])=>check(label,k,g.permissions[k])).join('')}</div>
    ${input('Repository ของเกม · owner/repository','repository',g.target?.repository)}
    <div class="two">${input('Branch งาน','branch',g.target?.branch||'game/story')}${input('Branch ต้นทางและฐาน PR','base',g.target?.base||'main')}</div>
    ${check('Push อัตโนมัติเมื่อบทหรือสื่อพร้อม','autoPublish',g.autoPublish)}
    ${check('เปิด PR หลังจบคิวอัตโนมัติ','autoPr',g.autoPr)}
    <h3>โมเดลและเครื่อง Local AI</h3><p>ภาพและวิดีโอใช้ Bridge ของเจ้าของเท่านั้น เลือกเครื่องในช่องซ้ายและใส่ชื่อโมเดลในช่องขวา</p>
    ${Object.entries(roles).map(([role,label])=>`<div class="two">${select(label,'p_'+role,options,g.models[role]?.providerId)}
      <label>Model<input name="m_${role}" list="list-${role}" value="${esc(g.models[role]?.model)}"><datalist id="list-${role}"></datalist></label></div>`).join('')}`,
    async f=>{
      const models={},permissions={};
      for(const role in roles) if(f['p_'+role]) {
        if(!f['m_'+role].trim()) throw Error('ระบุชื่อโมเดล '+roles[role]);
        models[role]={providerId:f['p_'+role],model:f['m_'+role].trim()};
      }
      for(const k in rights)permissions[k]=!!f[k];
      await change({op:'configure',models,mode:f.mode,permissions,target:{repository:f.repository.trim(),branch:f.branch,base:f.base},autoPublish:!!f.autoPublish,autoPr:!!f.autoPr});
    });
  for(const role in roles) {
    const picker=$('[name=p_'+role+']');
    function populate(changed) {
      const p=providers.find(p=>p.id===picker.value);
      const names=[...new Set([p?.model,...(p?.models||[]),...(p?.studioModelMetadata||[]).map(m=>m.id)].filter(Boolean))];
      $('#list-'+role).innerHTML=names.map(n=>`<option value="${esc(n)}">${esc(modelLabel(n))}</option>`).join('');
      if(changed) $('[name=m_'+role+']').value=names[0]||'';
    }
    populate(false);picker.onchange=()=>populate(true);
  }
}
const blank=()=>({id:uid(),name:'ช็อตใหม่',type:'Dialogue',speaker:'',text:'',assets:[],choices:[]});
const blankDraft=()=>({story:{title:$('#project').selectedOptions[0].textContent,style:'',characters:[],locations:[],variables:{},chapters:[{id:uid(),name:'บทแรก',scenes:[{id:uid(),name:'ฉากแรก',shots:[]}]}]},plans:[]});
function sceneOf(data,id) {return data.story.chapters.flatMap(c=>c.scenes).find(scene=>scene.shots.some(s=>s.id===id));}
function edit(id) {
  const data=g.story?draft():blankDraft();
  const scene=sceneOf(data,id||picked)||data.story.chapters[0].scenes[0];
  const s=id?scene.shots.find(s=>s.id===id):blank();
  const keys={name:'ชื่อช็อต',speaker:'ผู้พูด',character:'ตัวละคร',location:'สถานที่',time:'เวลา',emotion:'อารมณ์',camera:'มุมกล้อง',light:'แสง',atmosphere:'บรรยากาศ',seconds:'วินาที',event:'เหตุการณ์',next:'ช็อตถัดไป (ID)'};
  const nodes={character:data.story.characters,location:data.story.locations,next:shotsOf(data.story)};
  const field=([k,label])=>nodes[k]?select(label,k,controls.choices(nodes[k],s[k],k==='next'?'ตามลำดับ':'ไม่ระบุ'),s[k]):input(label,k,s[k]);
  modal('Shot Editor',`<code>${s.id}</code>${select('ชนิด','type',shotTypes.map(v=>[v,v]),s.type)}
    ${area('บทสนทนา / คำบรรยาย','text',s.text,3)}<div class="two">${Object.entries(keys).map(field).join('')}</div>
    ${check('จบเส้นทาง','ending',s.ending)}
    <h3>ทรัพยากรที่ใช้</h3>${data.plans.map(p=>check(p.id,'asset_'+p.id,s.assets.includes(p.id))).join('')}
    <div class="row"><h3>ทางเลือกของผู้เล่น</h3><button type="button" id="addOption">＋ ตัวเลือก</button></div>
    <div id="options" class="stack"></div><details><summary>เงื่อนไขและตัวแปรของช็อต</summary>
    ${['when','set','add'].map(key=>area(key,key,json(s[key]||{}),2)).join('')}</details>`,async f=>{
      for(const k in keys)s[k]=f[k];
      Object.assign(s,{type:f.type,text:f.text,ending:!!f.ending,assets:data.plans.filter(p=>f['asset_'+p.id]).map(p=>p.id)});
      for (const key of Object.keys(s.versions||{}))if(!s.assets.includes(key))delete s.versions[key];
      s.choices=readChoices(f);
      for(const k of ['when','set','add'])s[k]=JSON.parse(f[k]);
      if(!id)scene.shots.push(s);
      picked=s.id;screen='';tab='board';await save(data);
    });
  const readChoices=controls.installChoices(data.story,s);
}
async function reorder(id,to) {
  const d=draft(), src=sceneOf(d,id),dest=sceneOf(d,to);
  if(!src||!dest||id===to)return;
  const at=dest.shots.findIndex(s=>s.id===to);
  const [s]=src.shots.splice(src.shots.findIndex(s=>s.id===id),1);
  dest.shots.splice(at,0,s);await save(d);
}
function plan(id) {
  const data=draft(),existing=data.plans.find(p=>p.id===id);
  const p=existing||{kind:'image',role:'background',id:'',prompt:'',path:'assets/',refs:[]};
  const {prompt,path,kind,role,refs,id:assetId,negative,aspect,size,seed,model,workflow,transparent,seconds,fps,motion,continuity,lastFrame,previousShot,shot,...extra}=p;
  const source=shotsOf(data.story);
  const refList=data.plans.filter(v=>v.kind==='image'&&v.id!==assetId);
  const refOptions=refList.map(v=>`<option value="${esc(v.id)}">${esc(v.path)}</option>`).join('');
  modal('แผนผลิตสื่อ',`<div class="two">${existing?`<code>${esc(id)}</code>`:input('Asset ID','id',assetId)}
   ${select('ประเภท','kind',['image','video','audio','music'].map(v=>[v,v]),kind)}</div>
   ${input('พาธไฟล์ เช่น assets/sky.png','path',path)}
   ${input('บทบาท เช่น background, character','role',role)}
   ${area('Positive / Video Prompt','prompt',prompt)}${area('Negative Prompt','negative',negative,2)}
   <label>ภาพอ้างอิงหรือเฟรมแรก · ใส่ ID คั่นด้วยจุลภาค<input name="refs" list="refList" value="${esc(refs.join(', '))}"></label>
   <datalist id="refList">${refOptions}</datalist>
   <div class="two">${select('ช็อตต้นทางของแผน','shot',controls.choices(source,shot,'ใช้ช็อตแรกที่อ้างสื่อนี้'),shot)}
   ${select('ช็อตก่อนหน้าที่อ้างอิง','previousShot',controls.choices(source,previousShot,'ไม่มี'),previousShot)}
   ${input('ขนาด เช่น 1280x720','size',size)}${select('อัตราส่วนเมื่อไม่ระบุขนาด','aspect',['','auto','1:1','16:9','9:16','4:3','3:4'].map(v=>[v,v||'ค่าเริ่มต้น']),aspect)}
   ${input('Seed','seed',seed,'number')}${input('โมเดลที่ต้องการ','model',model)}${input('Workflow','workflow',workflow)}</div>
   ${check('ต้องการ PNG โปร่งใส','transparent',transparent)}
   <section id="videoPlan" class="stack"><h3>การเคลื่อนไหวและวิดีโอ</h3>
    <div class="two">${input('ระยะเวลา (วินาที)','seconds',seconds,'number')}${input('FPS ที่ต้องการ','fps',fps,'number')}</div>
    <label>เฟรมสุดท้าย · Asset ID<input name="lastFrame" list="refList" value="${esc(lastFrame)}"></label>
    ${area('การเคลื่อนไหวของตัวละครและกล้อง','motion',motion,2)}
    <p>Bridge ปัจจุบันใช้เฟรมแรกได้หนึ่งภาพ หากกำหนดเฟรมสุดท้ายหรือ FPS ระบบจะเก็บแผนและพักงาน</p></section>
   ${area('เงื่อนไขความต่อเนื่อง','continuity',continuity,2)}
   <details><summary>ค่าขั้นสูง เช่น refVersions, steps, cfg, denoise</summary>${area('พารามิเตอร์ JSON','extra',json(extra))}</details>
   <p>ใช้ร่วมกันใน ${esc(shots().filter(s=>s.assets.includes(id)).map(s=>s.name).join(', ')||'—')}</p>
   ${!existing?check('เพิ่มในช็อตปัจจุบัน','attach',true):''}<div id="queuePlan">${check('เข้าคิวหลังบันทึก','queue',false)}</div>`,async f=>{
     const next={...JSON.parse(f.extra),kind:f.kind,role:f.role,path:f.path.trim(),prompt:f.prompt,negative:f.negative,id:id||f.id.trim(),refs:f.refs.split(',').map(v=>v.trim()).filter(Boolean)};
     for (const key of ['shot','previousShot','size','aspect','model','workflow','continuity']) if (f[key]) next[key]=f[key].trim();
     if (f.seed!=='') next.seed=Number(f.seed);
     if (f.kind==='image' && f.transparent) next.transparent=true;
     if (f.kind==='video') {
       for (const key of ['seconds','fps']) if (f[key]!=='') next[key]=Number(f[key]);
       for (const key of ['lastFrame','motion']) if (f[key]) next[key]=f[key].trim();
     }
     if(existing)data.plans[data.plans.indexOf(existing)]=next;
     else data.plans.push(next);
     if(f.attach)shotsOf(data.story).find(s=>s.id===picked).assets.push(next.id);
     await save(data);
     if(f.queue && ['image','video'].includes(f.kind))await change({op:'generate',asset:next.id,count:1});
   });
  const type=$('[name=kind]');
  type.onchange=()=>{
    $('#videoPlan').hidden=type.value!=='video';
    $('#queuePlan').hidden=!['image','video'].includes(type.value);
    $('[name=transparent]').closest('label').hidden=type.value!=='image';
  };
  type.onchange();
}

async function act(action,id) {
  switch(action) {
    case 'close':return $('#modal').close();
    case 'create':return modal('สร้างโปรเจกต์',input('ชื่อเกม','name'),f=>create(f.name.trim()||'เกมใหม่'),'สร้าง');
    case 'sample':await create('ก่อนรถเที่ยวสุดท้าย');return act('template');
    case 'template':
      if(g.story && !confirm('แทนที่บทปัจจุบันด้วยตัวอย่างสถานีรถไฟหรือไม่'))return;
      return change({op:'director',prompt:stationPrompt,template:true});
    case 'example':$('#brief').value=stationPrompt;return;
    case 'direct': {
      const prompt=$('#brief').value;
      await change({op:'director',prompt});
      $('#brief').value='';
      message(g.events.at(-1).actor==='station-template'?'ใช้บทตัวอย่างในเครื่อง':'สร้างบทและแผนแล้ว');
      return;
    }
    case 'coding':
      if(!g.revision)throw Error('บันทึกการตั้งค่าหรือบทเกมก่อนเปิด Coding');
      location.assign('/admin/coding?game='+encodeURIComponent(pid));return;
    case 'settings':return settings();
    case 'tab':tab=id;screen='';render();return;
    case 'panel':screen=screen===id?'':id;render();return;
    case 'pick':picked=id;screen='';tab='board';render();return;
    case 'start':picked=id||$('[name=start]').value;screen='';tab='preview';play=null;render();return;
    case 'reset':return play.reset();
    case 'add':return edit();
    case 'edit':return edit(id);
    case 'duplicate': {
      const data=draft(),scene=sceneOf(data,picked),i=scene.shots.findIndex(s=>s.id===picked);
      const s=structuredClone(scene.shots[i]);s.id=uid();s.name+=' (สำเนา)';
      scene.shots.splice(i+1,0,s);picked=s.id;return save(data);
    }
    case 'delete': {
      if (!confirm('ลบช็อตนี้หรือไม่ ระบบจะเก็บ Snapshot ของบทเดิม'))return;
      const data=draft(),scene=sceneOf(data,picked);
      scene.shots=scene.shots.filter(s=>s.id!==picked);return save(data);
    }
    case 'move':return reorder(picked,shots()[shots().indexOf(selected())+Number(id)]?.id);
    case 'undo':return change({op:'restore',from:g.history.at(-1).revision});
    case 'snapshot':return modal('บทและแผน r'+id,`<pre>${esc(json(await api(base()+'/history/'+Number(id))))}</pre>`);
    case 'restore':return change({op:'restore',from:Number(id)});
    case 'storyInfo':case 'chapter':case 'scene':case 'newScene':return controls.structure(action,id);
    case 'record':return controls.record(id);
    case 'compare':return controls.compare(g.assets[id]);
    case 'source':return modal('บทและแผนผลิต',area('ข้อมูลเกม JSON','data',json(draft()),18),f=>save(JSON.parse(f.data)));
    case 'bible':return modal('ข้อมูลโลกและตัวละคร',area('รูปแบบงานภาพ','style',g.story.style,2)+area(id,'data',json(g.story[id]),12),f=>{
      const data=draft();data.story[id]=JSON.parse(f.data);data.story.style=f.style;return save(data);
    });
    case 'plan':return plan(id);
    case 'rename':return modal('ย้ายสื่อ',input('พาธใหม่','path',g.plans.find(p=>p.id===id).path)+`<p>ช็อตที่ใช้ร่วมกัน · ${esc(shots().filter(s=>s.assets.includes(id)).map(s=>s.name).join(', '))}</p>`,f=>change({op:'rename',asset:id,path:f.path}));
    case 'generate':return modal('สร้างเวอร์ชัน',input('จำนวนงาน · ส่งทีละภาพ','count',1,'number'),f=>change({op:'generate',asset:id,count:Number(f.count)}),'เข้าคิว');
    case 'lock':return change({op:'lock',asset:id,value:!g.assets[id].locked});
    case 'verifyVideo': {
      const [asset,number]=id.split(':'),version=Number(number),{hash}=media(asset,version);
      const ok=await checkVideo(pid,{asset,version,hash});
      message(ok?'ตรวจเฟรมวิดีโอผ่าน':'เปิดวิดีโอไม่ได้',!ok);return;
    }
    case 'select': {
      const [asset,v]=id.split(':');
      const uses=shots().filter(s=>s.assets.includes(asset));
      return modal('อนุมัติ v'+v,select('แทนที่ใน','shot',[['','ทุกจุด'],...uses.map(s=>[s.id,s.name])],''),f=>change({op:'select',asset,version:Number(v),shot:f.shot}));
    }
    case 'library': {
      const project=pid,plan=g.plans.find(p=>p.id===id);
      const {items}=await api('/api/studio/items');
      if(project!==pid) return;
      const outputs=items.filter(item=>item.kind===plan.kind).flatMap(item=>item.outputs
        .filter(o=>plan.path.endsWith('.'+o.mime.split('/')[1]))
        .map(o=>[o.id,dates(item.createdAt)+' · '+item.model+' · '+o.id.slice(0,8)]));
      if (!outputs.length) throw Error('ไม่มีผลงานชนิดเดียวกับพาธนี้ใน Studio');
      modal('นำผลงานส่วนตัวจาก Studio',select('เลือกรายการ','studioId',outputs,outputs[0][0])+
        '<div id="studioPreview" class="asset"></div><p>ไฟล์จะรออนุมัติก่อนใช้ในเกม</p>',
        f=>change({asset:id,studioId:f.studioId},'/upload'),'นำเข้าเวอร์ชัน');
      const selector=$('[name=studioId]');
      selector.onchange=()=>{
        const node=document.createElement(plan.kind==='image'?'img':'video');
        node.src='/api/studio/media/'+encodeURIComponent(selector.value);
        node.controls=true;
        $('#studioPreview').replaceChildren(node);
      };
      selector.onchange();
      return;
    }
    case 'upload':uploadId={id,pid};$('#mediaFile').click();return;
    case 'import':$('#importFile').click();return;
    case 'backup': {
      const link=document.createElement('a');link.href=URL.createObjectURL(new Blob([json(draft())],{type:'application/json'}));
      link.download='game-studio.json';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),5000);return;
    }
    case 'gpu':return modal('สถานะ Local AI',`<pre>${esc(json(await api(base()+'/gpu')))}</pre>`);
    case 'check':return modal('ผลตรวจบทและไฟล์',`<pre>${esc(json(await api(base()+'/check')))}</pre>`);
    case 'jobinfo':return modal('รายละเอียดงาน',`<pre>${esc(json(g.jobs.find(j=>j.id===id)))}</pre>`);
    case 'pause':return change({op:'pause',value:!g.paused});
    case 'retry':return change({op:'retry',job:id});
    case 'approve':case 'cancel':case 'first':case 'hold':case 'resume':
      return change({op:'job',job:id,action:action==='hold'?'pause':action});
    case 'restoreGit':return change({op:'import'},'/github');
    case 'inspect':return modal('ข้อมูล GitHub',`<pre>${esc(json(await api(base()+'/github',{op:'inspect',revision:g.revision})))}</pre>`);
    case 'merge':if (!confirm('Merge PR #'+g.git.pr+' เข้า '+g.target.base+' หรือไม่')) return;
    case 'checks':case 'publish':case 'pr':return change({op:action==='pr'?'publish':action,pr:action==='pr'},'/github');
  }
}
$('#project').onchange=e=>run(()=>open(e.target.value));
document.addEventListener('click',e=>{
  const el=e.target.closest('[data-do]');
  if (!el || el.disabled) return;
  run(async()=>{
    const label=el.textContent;
    const longTask=['direct','publish','pr','inspect','gpu','restoreGit'].includes(el.dataset.do);
    if(longTask)el.textContent='กำลังทำงาน…';
    el.disabled=true;
    try {await act(el.dataset.do,el.dataset.id||'');}
    finally {el.disabled=false;if(longTask)el.textContent=label;}
  });
});
$('#importFile').onchange=e=>run(async()=>{
  const project=pid,file=e.target.files[0];e.target.value='';if(!file)return;
  const data=JSON.parse(await file.text());
  if(pid!==project)throw Error('โปรเจกต์เปลี่ยนแล้ว');
  if(!data.story?.chapters||!Array.isArray(data.plans))throw Error('เลือก game-studio.json ที่มี story และ plans');
  if(!pid)await create(data.story.title||'นำเข้า');
  else if (g.story && !confirm('แทนที่บทและแผน โดยเก็บ Snapshot เดิมหรือไม่'))return;
  return save(data);
});
$('#mediaFile').onchange=e=>run(async()=>{
  const file=e.target.files[0];e.target.value='';if(!file)return;
  const target=uploadId;
  const data=await new Promise((resolve,reject)=>{
    const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=reject;reader.readAsDataURL(file);
  });
  if(pid!==target.pid)throw Error('โปรเจกต์เปลี่ยนแล้ว');
  await change({asset:target.id,data},'/upload');
});
let polling=false;
async function refresh() {
  if (polling||pending||!pid||!g||window.AdminLock.leaving)return;
  polling=true;
  const id=pid,previous=g;
  try {
    const advance=g.jobs.some(j=>!j.finished && ['Ready','Queued','Generating'].includes(j.status));
    const data=advance?await api(base()+'/tick',{}):await api(base());
    if (pending || pid!==id || previous!==g) return;
    const video=nextVideo(data);
    if (video) checkVideo(id,video).catch(e=>message(e.message,true));
    if (data.autoPublish && data.dirty && !data.git.error && !data.publishing && data.mode==='auto' && !data.paused && data.target && data.permissions.push) {
      api(base()+'/auto',{}).catch(e=>message(e.message,true));
    }
    if ($('#modal').open || JSON.stringify(data)===JSON.stringify(g))return;
    g=data;
    if (g.revision!==previous.revision) render();
    else {
      renderQueue();
      if (tab==='preview' && play) play.refresh(g.story,media,debug);
      else if (['git','logs','assets'].includes(tab) || JSON.stringify(g.assets)!==JSON.stringify(previous.assets)) renderCanvas();
      if (JSON.stringify(g.assets)!==JSON.stringify(previous.assets))renderInspector();
    }
  } catch(e){message(e.message,true);}finally{polling=false;}
}
run(async()=>{
  const me=await api('/api/me');
  if (!me.loggedIn) return location.replace('/admin?workspace=game');
  if (!window.AdminLock.enable())return;
  $('#studio').hidden=false;
  await projects(new URLSearchParams(location.search).get('project'));
  setInterval(refresh,4000);
});
