const $=id=>document.getElementById(id);
const form=$('taskForm'), fields=form.elements;
const prefix='/api/developer';
const statusText={queued:'อยู่ในคิว',running:'กำลังทำงาน',paused:'พักงานแล้ว',stopped:'หยุดแล้ว',
  failed:'ยังไม่ผ่าน',submitted:'เปิด Draft PR แล้ว',reviewed:'ตรวจสอบแล้ว'};
let selected='',busy=false,refreshAgain=false,report,queue,noticeTimer,checksAt=0;
function notice(message) {
  const el=$('notice');
  ($('connect').open ? $('connect') : document.body).append(el);
  el.textContent=message;
  el.hidden=false;
  clearTimeout(noticeTimer);
  noticeTimer=setTimeout(()=>{el.hidden=true;},5500);
}
async function api(path,body) {
  const response=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
  const value=await response.json();
  if (response.status===401) location.replace('/admin');
  if (!response.ok) throw new Error(value.error||'เชื่อมต่อไม่สำเร็จ');
  return value;
}
function event(node,type,fn) {
  node.addEventListener(type,async e=>{
    try {await fn(e);} catch(err) {notice(err.message);}
  });
}
function button(id,fn) {
  const el=$(id);
  event(el,'click',async()=>{
    el.disabled=true;
    try {await fn();} finally {el.disabled=false;}
  });
}
function text(tag,value) {
  const node=document.createElement(tag);
  node.textContent=value;
  return node;
}
function setText(id,value) {
  if ($(id).textContent!==value) $(id).textContent=value;
}
function showTab(tab) {
  for (const b of document.querySelectorAll('[data-tab]')) {
    const current=b.dataset.tab===tab;
    b.setAttribute('aria-pressed',String(current));
    $(b.dataset.tab).hidden=!current;
  }
}
for (const tab of document.querySelectorAll('[data-tab]')) tab.onclick=()=>showTab(tab.dataset.tab);
function policy() {
  const note=fields.mode.value==='review'?'อ่านและรายงานเท่านั้น ไม่มีการแก้ไฟล์หรือเปิด PR':
    'สร้างสาขาแยกและเปิด Draft PR เมื่อผ่านการตรวจ ไม่มีการ merge อัตโนมัติ';
  const ready=queue?.online && queue.worker.model===fields.model.value;
  setText('policy',note+(ready?'':' · งานจะรอจนกว่า Pod ที่ใช้โมเดลนี้จะออนไลน์'));
}
event(form,'change',policy);
async function branches() {
  const repo=fields.repository.value.trim();
  if (!repo) return;
  const result=await api('/api/github/branches?repository='+encodeURIComponent(repo));
  if (fields.repository.value.trim()!==repo) return;
  const names=result.branches.map(b=>b.name);
  $('branches').replaceChildren(...names.map(name=>new Option(name,name)));
  if (!names.length) notice('Repository ต้องมี commit แรกก่อน เช่น README');
}
event(fields.repository,'change',async()=>{
  const row=[...$('repos').options].find(o=>o.value===fields.repository.value);
  fields.branch.value=row?.dataset.branch||'';
  await branches();
});
async function github() {
  const gh=await api('/api/github');
  if (!gh.connected) return;
  setText('github','GitHub · '+(gh.login||'เชื่อมต่อแล้ว'));
  const {repositories}=await api('/api/github/repositories');
  for (const repo of repositories) {
    const option=new Option(repo.full_name,repo.full_name);
    option.dataset.branch=repo.default_branch;
    $('repos').append(option);
  }
  if (!fields.repository.value && gh.repository) {
    fields.repository.value=gh.repository;
    fields.branch.value=gh.branch||gh.defaultBranch;
    await branches();
  }
}
function render({job,data,handoff}) {
  const live=['queued','running'].includes(job.status);
  $('pause').hidden=!live;
  $('resume').hidden=job.status!=='paused';
  $('stop').hidden=!live && job.status!=='paused';
  $('status').dataset.state=job.status;
  setText('status',statusText[job.status]);
  setText('goal',job.task);
  setText('ref',job.repository+' · '+job.branch+' @ '+job.base.slice(0,8)+(job.mode==='review'?'':' → '+job.head)+' · '+job.model);
  const mismatch=!queue.online||queue.worker.model!==job.model;
  setText('reason',job.reason||(live && mismatch?'รอ Worker ที่ใช้โมเดลนี้':''));
  setText('elapsed',new Date(job.elapsed).toISOString().slice(11,19));
  setText('turns',job.rounds===Number.MAX_SAFE_INTEGER ? String(job.round) : job.round+' / '+job.rounds);
  setText('tokens',(job.partial?'≥ ':'')+job.tokens.toLocaleString('en'));
  setText('cost','$'+job.cost.toFixed(4));
  for (const [id,items,empty] of [['plan',data.plan,'รอแผนงาน'],['files',job.draft ? [...job.paths,job.draft.path+' · ร่าง '+job.draft.offset+' ไบต์ ยังไม่เขียนทับไฟล์จริง'] : job.paths,'ยังไม่มีการแก้ไข']]) {
    $(id).replaceChildren(...(items?.length?items:[empty]).map(p=>text('li',p)));
  }
  const term=$('terminal');
  const follow=term.scrollHeight-term.scrollTop-term.clientHeight<48;
  setText('terminal',(job.log||'รอข้อความจาก Worker').replace(/\[(\d+)\/9007199254740991\]/g,'[$1]'));
  if (follow) term.scrollTop=term.scrollHeight;
  setText('diff',(data.diff||'ยังไม่มี diff')+((data.diff||'').length>=120000?'\n… แสดงบางส่วน ดูฉบับเต็มใน PR':''));
  setText('astra',handoff);
  const tests=$('tests');
  if (tests.dataset.version!==job.id+'-'+data.tests?.length+'-'+job.round) {
    tests.dataset.version=job.id+'-'+data.tests?.length+'-'+job.round;
    tests.replaceChildren();
    if (!data.tests?.length) tests.textContent='ยังไม่มีผลทดสอบ';
    for (const t of data.tests||[]) {
      const details=document.createElement('details');
      const title=text('summary',t.command+' · exit '+t.code+(t.current?'':' · ก่อนแก้ไข'));
      if (t.code) title.className='bad';
      details.append(title,text('pre',t.output));
      tests.prepend(details);
    }
  }
  $('remote').hidden=!job.commit;
  $('pr').hidden=!job.pr;
  if (job.pr) $('pr').href=job.pr;
  $('runs').replaceChildren(...(job.checks||[]).map(c=>{
    const link=text('a',c.name+' · '+c.state);
    link.href=c.url; link.target='_blank';link.rel='noopener noreferrer';
    return link;
  }));
  if (job.commit && !job.checks?.length) setText('runs',job.checks?'ยังไม่พบ workflow ของ commit นี้':'ยังตรวจ CI ไม่ได้');
  setText('summary',[data.summary,data.risks].filter(Boolean).join('\n'));
}
async function refresh() {
  if (window.AdminLock.leaving) return;
  if (busy) {refreshAgain=true;return;}
  busy=true;
  try {
    const first=!queue;
    queue=await api(prefix);
    $('pair').classList.toggle('online',queue.online);
    setText('pod',queue.online?'Pod ออนไลน์':'เชื่อม RunPod');
    setText('machine',queue.online?[queue.worker.gpu,queue.worker.model,queue.worker.context+' tokens'].join(' · '):'ยังไม่มี Worker ออนไลน์');
    $('disconnect').hidden=!queue.worker;
    if (first && queue.online) fields.model.value=queue.worker.model;
    policy();
    const jobs=$('jobs');
    if (!queue.jobs.some(j=>j.id===selected)) selected=queue.jobs[0]?.id||'';
    const signature=queue.jobs.map(j=>j.id+j.status).join();
    if (signature!==jobs.dataset.signature) {
      jobs.dataset.signature=signature;
      jobs.replaceChildren(...queue.jobs.map(j=>new Option(statusText[j.status]+' · '+j.repository+' · '+j.task.slice(0,55),j.id)));
    }
    jobs.value=selected;
    jobs.hidden=$('report').hidden=!selected;
    $('empty').hidden=!!selected;
    if (!selected) return;
    const next=await api(prefix+'/jobs/'+selected);
    if (next.job.id!==selected) return;
    report=next;
    render(next);
    if (next.job.pr && Date.now()-checksAt>30000 &&
        (!next.job.checks?.length || next.job.checks.some(c=>['in_progress','queued','waiting','requested','pending'].includes(c.state)))) {
      checksAt=Date.now();
      await api(prefix+'/jobs/'+selected+'/checks',{}).catch(()=>{});
    }
  } finally {
    busy=false;
    if (refreshAgain) { refreshAgain=false; await refresh(); }
  }
}
event(form,'submit',async e=>{
  e.preventDefault();
  $('start').disabled=true;
  try {
    const body=Object.fromEntries(new FormData(form));
    for (const k of ['rate','budget']) body[k]=Number(body[k]);
    body.minutes=body.minutes ? Number(body.minutes) : null;
    selected=(await api(prefix+'/jobs',body)).id;
    showTab('terminal');
    await refresh();
    $('monitor').scrollIntoView({behavior:'smooth',block:'start'});
  } finally {$('start').disabled=false;}
});
event($('jobs'),'change',async()=>{selected=$('jobs').value;await refresh();});
for (const action of ['pause','resume','stop','checks']) button(action,async()=>{
  if (report?.job.id!==selected) return;
  await api(prefix+'/jobs/'+selected+'/'+action,{});
  await refresh();
});
async function copy(value) {
  try {await navigator.clipboard.writeText(value);notice('คัดลอกแล้ว');}
  catch {notice('คัดลอกอัตโนมัติไม่ได้ กรุณาเลือกข้อความเพื่อคัดลอก');}
}
button('copy',()=>{if (report?.job.id===selected) {showTab('astra');return copy(report.handoff);}});
const updateInstall=()=>{
  setText('copyInstall','คัดลอกคำสั่งติดตั้ง');
  const choice=fields.model.value==='qwen25-coder-14b'?'14':fields.model.value==='qwen3-coder-next-80b'?'48':'30';
  $('coderContextRow').hidden=choice!=='48';
  const ctx=choice==='48' && $('coderContext').value!=='8192' ? ' --context='+$('coderContext').value : '';
  setText('install','curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_SITE='+location.origin+' bash -s -- --local coder'+choice+ctx);
};
const open=()=>{updateInstall();$('connect').showModal();};
event($('coderContext'),'change',updateInstall);
button('setup',open);
button('pair',open);
button('close',()=>$('connect').close());
event($('connect'),'close',()=>setText('code',''));
button('issue',async()=>setText('code',(await api(prefix+'/pair',{})).code));
button('copyInstall',async()=>copy($('install').textContent));
button('copyRepair',async()=>copy($('install').textContent+' --re-pair'));
button('disconnect',async()=>{await api(prefix+'/disconnect',{});$('connect').close();await refresh();});
async function boot() {
  const me=await api('/api/me');
  if (!me.loggedIn || me.role!=='admin') return location.replace('/admin');
  if (!window.AdminLock.enable()) return;
  $('app').hidden=false;
  github().catch(e=>notice(e.message));
  async function poll() {
    try {if (!document.hidden) await refresh();}
    catch (e) {notice(e.message);}
    setTimeout(poll,['queued','running'].includes(report?.job.status)?1800:6000);
  }
  await poll();
}
boot().catch(e=>notice(e.message));
