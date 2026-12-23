const el = id => document.getElementById(id);
const form = document.querySelector('form');
const states = {online:'ออนไลน์',offline:'อินเทอร์เน็ตขาดการเชื่อมต่อ',starting:'กำลังปลุก Backend',
  recovering:'กำลังกู้คืน',maintenance:'กำลังอัปเดต',idle:'พักอยู่',reconnecting:'กำลังเชื่อมต่อใหม่'};
const fmt = t => new Date(t).toLocaleString('th-TH');
const mib = n => (n/1048576).toFixed(1)+' MiB';
const show = message => {el('message').textContent=message;};
let first = true, events = [], interval = 15;
async function call(action, body = {}) {
  const r = await fetch('/api/server/'+action,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(action==='clone'?250000:24000)});
  if (r.status===401) location.replace('/admin');
  if (r.ok && action==='clone') return r.blob();
  const data = await r.json().catch(()=>({}));
  if (!r.ok) throw Error(data.error || 'ติดต่อโทรศัพท์ไม่ได้ กรุณาตรวจเครือข่ายและเปิดแอปเซิร์ฟเวอร์');
  return data;
}
function render(s) {
  el('status').textContent = states[s.status] || s.status;
  el('stamp').textContent = 'Backend '+s.version+' · ตรวจล่าสุด '+fmt(s.checked);
  interval = s.settings.interval;
  events = s.history;
  const metrics = {
    'Cloudflare Tunnel': states[s.tunnel] || s.tunnel,
    'Backend ทำงานมา': Math.floor(s.uptime/60)+' นาที',
    'CPU · Node (1 คอร์)': (s.cpu+s.gatewayCpu).toFixed(1)+'%',
    'RAM · Node': mib(s.rss+s.gatewayRss),
    'พื้นที่ว่าง': mib(s.free),
    'งาน GitHub ที่ทำอยู่': s.active, 'ในคิว': s.queued,'รอแก้ข้อผิดพลาด':s.errors,
    'รับ / ส่งผ่าน Gateway':mib(s.uploaded)+' / '+mib(s.downloaded),
    'แบตเตอรี่ / อุณหภูมิ':s.battery ? s.battery.percent+'% / '+s.battery.temperature+' °C':'ไม่มีข้อมูล'
  };
  el('metrics').replaceChildren(...Object.entries(metrics).map(([name,value])=>{
    const box=document.createElement('div'), dt=document.createElement('dt'), dd=document.createElement('dd');
    dt.textContent=name; dd.textContent=value; box.append(dt,dd); return box;
  }));
  el('events').replaceChildren(...events.map(row=>{
    const li=document.createElement('li'), time=document.createElement('time');
    time.textContent=fmt(row.at); li.append(time,' '+row.event); return li;
  }));
  if (first) {
    if (s.apk) {
      document.querySelectorAll('[data-action="release"],[data-action="update"]').forEach(button=>button.hidden=true);
      el('apk-info').hidden=false;
      el('termux-info').hidden=true;
    }
    for (const [key,value] of Object.entries(s.settings)) {
      const field=form.elements.namedItem(key);
      if (key==='wifiOnly') field.checked=value;
      else field.value=value;
    }
    first=false;
  }
  document.querySelector('main').hidden=false;
}
async function poll() {
  try { if (!document.hidden) render(await call('status')); }
  catch { el('status').textContent=navigator.onLine?'กำลังเชื่อมต่อใหม่ · ตรวจแอปเซิร์ฟเวอร์':'อินเทอร์เน็ตขาดการเชื่อมต่อ'; }
  setTimeout(poll, interval*1000);
}
async function clone(blob) {
  const data = await new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result.split(',')[1]);
    reader.onerror=reject;
    reader.readAsDataURL(blob);
  });
  const response=await fetch('/api/local/import',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({projectId:crypto.randomUUID(),projectName:'GitHub · '+fmt(Date.now()),data})});
  const result=await response.json();
  if (!response.ok) throw Error(result.error);
  show('เพิ่มโปรเจกต์แล้ว · '+result.project.name);
}
for (const button of document.querySelectorAll('[data-action]')) button.onclick=async()=>{
  const action=button.dataset.action;
  if (['restart','tunnel','update','clone'].includes(action) && !confirm('ยืนยัน '+button.textContent+'?')) return;
  button.disabled=true;
  show('กำลังดำเนินการ…');
  try {
    const result=await call(action);
    if (action==='clone') return await clone(result);
    if (action==='release') show('GitHub Releases · '+result.version+' · '+result.sha.slice(0,12));
    else if (result.status) {render(result); show('ตรวจสอบแล้ว');}
    else show('รับคำสั่งแล้ว โปรดตรวจสถานะและรุ่นอีกครั้ง');
  } catch(e) { show(e.message); } finally {button.disabled=false;}
};
form.onsubmit=async e=>{
  e.preventDefault();
  const values=Object.fromEntries(new FormData(form));
  values.wifiOnly=form.elements.wifiOnly.checked;
  for (const k of ['idle','concurrency','upload','download','interval']) values[k]=Number(values[k]);
  try {render(await call('settings',values));show('บันทึกแล้ว');} catch(err){ show(err.message); }
};
el('log').onclick=()=>{
  const url=URL.createObjectURL(new Blob([JSON.stringify(events,null,2)],{type:'application/json'}));
  const link=document.createElement('a');link.href=url;link.download='aicc-events.json';link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
};
if (window.AdminLock.enable()) poll();
