import { modelLabel } from './runpod-profiles.mjs';
import { watchAI } from './ai-status.mjs';
import { classifyMediaModel } from './studio-utils.mjs';

const UIKit = window.UIKit;
const $ = id => document.getElementById(id);
const kinds = ['image', 'video', 'swap'];
const labels = { image: 'สร้างภาพ', video: 'สร้างวิดีโอ', swap: 'สลับหน้า' };
let providers = [], busy = false, view = '', selectedMode = 'image';
const edits = new Set();
const node = (tag, text, style) => {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (style) element.className = style;
  return element;
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.classList.add('icon'); svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '/icons.svg#' + name);
  svg.append(use);
  return svg;
}
function chooseMode(mode) {
  selectedMode = mode;
  for (const tab of $('modeTabs').children) tab.setAttribute('aria-pressed', String(tab.dataset.mode === mode));
  for (const row of $('modeSettings').children) row.hidden = row.dataset.mode !== mode;
}
for (const tab of $('modeTabs').children) tab.onclick = () => chooseMode(tab.dataset.mode);
$('today').querySelector('time').textContent = new Date().toLocaleDateString('th-TH',{weekday:'long',day:'numeric',month:'long',year:'numeric'});
$('showPassword').onclick = () => {
  const show = $('password').type === 'password';
  $('password').type = show ? 'text' : 'password';
  $('showPassword').setAttribute('aria-pressed', String(show));
  $('showPassword').setAttribute('aria-label', show ? 'ซ่อนรหัสผ่าน' : 'แสดงรหัสผ่าน');
};
if (!/Mac|iPhone|iPad/.test(navigator.platform)) document.querySelector('.switch-space kbd').textContent = 'Ctrl K';
const navMedia = matchMedia('(max-width: 1000px)');
const setAdminNav = open => {
  const wasOpen = $('dashboard').classList.contains('nav-open');
  $('adminMain').inert = open;
  $('adminNav').inert = navMedia.matches && !open;
  $('dashboard').classList.toggle('nav-open', open);
  $('adminNavToggle').setAttribute('aria-expanded', String(open));
  $('adminNavToggle').setAttribute('aria-label', open ? 'ปิดเมนูศูนย์ควบคุม' : 'เปิดเมนูศูนย์ควบคุม');
  if (open) $('adminNavClose').focus();
  else if (wasOpen && navMedia.matches) $('adminNavToggle').focus();
};
function message(text, error = false) {
  $('message').hidden = !text;
  $('message').textContent = text || '';
  $('message').classList.toggle('error', error);
}
async function api(url, options = {}) {
  const response = await fetch(`/api/${url}`, {
    cache: 'no-store', ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401 && !window.AdminLock.leaving) {
    $('dashboard').hidden = true;
    $('loginScreen').hidden = false;
  }
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}
function page(name) {
  setAdminNav(false);
  const links=[...document.querySelectorAll('[data-page]')];
  const active=links.find(link=>link.dataset.page===name)||links[0];
  view=active.dataset.page;
  for(const link of [...links,...$('adminDock').children]) {
    if(link.hash===active.hash && link.hash) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  for(const section of document.querySelectorAll('[data-section]')) section.hidden=section.dataset.section!==view;
  const title=active.textContent.trim();
  $('pageTitle').textContent=view==='overview'?'พื้นที่ทำงาน':title;
  document.title=title+' · Studio Admin'; $('breadcrumb').textContent=title;
  $('today').hidden=view!=='overview'; message('');
}
function selectProviders(select, value = '') {
  select.replaceChildren(new Option('ไม่ได้เลือก', ''));
  for (const provider of providers) {
    if (provider.pairedAI) continue;
    select.add(new Option(`${provider.name || provider.type}${provider.hasKey || provider.hasEnvKey ? '' : ' · คีย์ไม่พร้อม'}`, provider.id));
  }
  if (value && !providers.some(provider=>provider.id===value)) {
    const missing = new Option('ไม่พบผู้ให้บริการเดิม กรุณาเลือกใหม่',value);
    missing.disabled = true;
    select.add(missing);
  }
  select.value = value;
}
function modelsFor(provider, kind) {
  const rows = new Set([
    ...(provider?.models || []).map(item => typeof item === 'string' ? item : item?.id),
    ...(provider?.studioModelMetadata || []).map(item => item.id),
    ...(provider?.model ? [provider.model] : [])
  ].filter(Boolean));
  const preferred=id=>(provider.studioModelKinds?.[id] || classifyMediaModel(id))===kind;
  return [...rows].sort((a,b)=>Number(preferred(b))-Number(preferred(a)));
}
function fillModel(kind) {
  const provider = providers.find(item => item.id === $(`${kind}Provider`).value);
  const list = $(`${kind}Models`);
  list.replaceChildren();
  for (const id of modelsFor(provider, kind)) list.append(new Option(modelLabel(id), id));
}
function renderConfig(config) {
  edits.clear();
  $('saveConfig').disabled=false; $('savedState').textContent='';
  $('modeSettings').replaceChildren();
  for (const kind of kinds) {
    const source = config.modes?.[kind] || (kind === 'image' ? config : {});
    const row = document.createElement('div'); row.className = 'mode-row'; row.dataset.mode = kind;
    const title = document.createElement('h3'); title.textContent = 'โมเดล' + labels[kind];
    const providerLabel = document.createElement('label'); providerLabel.textContent = 'ผู้ให้บริการ';
    const select = document.createElement('select'); select.id = `${kind}Provider`; select.dataset.native = '1';
    selectProviders(select, source?.providerId || ''); providerLabel.append(select);
    const modelLabel = document.createElement('label'); modelLabel.textContent = 'ชื่อโมเดลจริง';
    const input = document.createElement('input'); input.id = `${kind}Model`; input.value = source?.model || '';
    input.setAttribute('list', `${kind}Models`); input.placeholder = kind === 'video' ? 'โมเดลวิดีโอที่ติดตั้งจริง' : 'โมเดลที่ติดตั้งจริง';
    const list = document.createElement('datalist'); list.id = `${kind}Models`; modelLabel.append(input, list);
    const refresh = document.createElement('button'); refresh.type = 'button'; refresh.textContent = 'ดึงรายการโมเดลจากเซิร์ฟเวอร์';
    refresh.addEventListener('click', () => refreshModels(select.value, refresh));
    select.addEventListener('change', () => {
      input.value = '';
      fillModel(kind);
      const matches = modelsFor(providers.find(item => item.id === select.value), kind);
      if (matches.length === 1) input.value = matches[0];
      edits.add('modes'); $('savedState').textContent = 'ยังมีการแก้ไขที่ไม่ได้บันทึก';
    });
    input.addEventListener('input', () => { edits.add('modes'); $('savedState').textContent = 'ยังมีการแก้ไขที่ไม่ได้บันทึก'; });
    row.append(title, providerLabel, modelLabel, refresh); $('modeSettings').append(row); fillModel(kind);
  }
  chooseMode(selectedMode);
}
function readModes() {
  return Object.fromEntries(kinds.map(kind => [kind, {
    providerId: $(kind+'Provider').value, model: $(kind+'Model').value.trim()
  }]));
}
async function saveConfig() {
  if(busy)return;
  const state=$('savedState'),modes=readModes(),invalid=kinds.find(k=>Boolean(modes[k].providerId)!==Boolean(modes[k].model));
  if(invalid){chooseMode(invalid);return message('เลือกผู้ให้บริการและโมเดลสำหรับ'+labels[invalid]+' ให้ครบ หรือเว้นว่างทั้งคู่',true);}
  busy=true;
  const controls=document.querySelectorAll('.config .mode-row :is(input,select,button),#saveConfig');
  controls.forEach(control=>control.disabled=true);state.textContent='กำลังบันทึก…';message('');
  try {
    const saved=await api('admin/studio-config',{method:'PUT',body:JSON.stringify({modes})});
    const verified=await api('admin/studio-config');
    if(window.AdminLock.leaving)return;
    if(JSON.stringify(verified.config.modes)!==JSON.stringify(saved.config.modes))throw new Error('ค่าที่อ่านกลับไม่ตรงกับที่บันทึก');
    renderConfig(verified.config);state.textContent='บันทึกและตรวจสอบแล้ว · '+new Date().toLocaleTimeString('th-TH');
    await loadStatus();
  } catch(error){if(!window.AdminLock.leaving){state.textContent='ยังไม่ได้ยืนยันการบันทึก';message(error.message,true);}}
  finally{busy=false;controls.forEach(control=>control.disabled=false);}
}
async function refreshModels(id, button) {
  if (!id) return message('เลือก Provider ก่อนดึงรายการโมเดล', true);
  if (button) button.disabled = true;
  try {
    const source = providers.find(provider => provider.id === id);
    if (!source) throw new Error('ไม่พบ Provider ที่เลือก');
    const result = await api('models', { method: 'POST', body: JSON.stringify({ provider: { id: source.id, type: source.type, baseUrl: source.baseUrl } }) });
    const next = await api('admin/studio-config');
    providers = next.providers || [];
    for (const kind of kinds) fillModel(kind);
    renderProviders();
    message(`ดึงรายการโมเดลจาก ${source.name || source.type} แล้ว ${result.models?.length || 0} รายการ`);
  } catch (error) { message(error.message, true); }
  finally { if (button) button.disabled = false; }
}
const checkAI=watchAI(()=>providers);
function renderProviders() {
  const list = $('providerList'), term = $('providerSearch').value.trim().toLowerCase();
  list.replaceChildren();
  $('providerTotal').textContent = 'ผู้ให้บริการ ' + providers.length + ' รายการ';
  for (const provider of providers) {
    const models = [...new Set([...(provider.models || []), ...(provider.studioModelMetadata || [])]
      .map(item => typeof item === 'string' ? item : item?.id).filter(Boolean))];
    if (![provider.name,provider.type,...models,...models.map(modelLabel)].join(' ').toLowerCase().includes(term)) continue;
    const row = node('article',null,'item provider-item');
    const description = node('div');
    description.append(node('strong',provider.name || provider.type), node('small',provider.type));
    if (models.length) {
      const catalog = node('details');
      catalog.append(node('summary','ดูโมเดล '+models.length+' รายการ'),node('p',models.map(modelLabel).join(' · ')));
      description.append(catalog);
    }
    const button = node('button','ทดสอบและดึงโมเดล');
    button.onclick = () => refreshModels(provider.id, button);
    const ready = provider.hasKey || provider.hasEnvKey;
    const status=node('span',ready?'มีคีย์แล้ว':'รอคีย์','badge'+(ready?' ok':''));
    if (provider.pairedAI) status.dataset.aiStatus=provider.id;
    row.append(description,status,button);
    list.append(row);
  }
  checkAI();
  if (!list.children.length) list.append(node('p',term?'ไม่พบการเชื่อมต่อที่ค้นหา':'ยังไม่มีผู้ให้บริการ เลือก “จัดการคีย์ AI” หรือ “ตั้งค่า GPU” เพื่อเริ่มเชื่อมต่อ','empty-note'));
}
$('providerSearch').oninput = renderProviders;
async function loadStatus() {
  const data = await api('admin/system-status');
  if (window.AdminLock.leaving) return;
  $('overviewEnabled').textContent = 'เฉพาะเจ้าของ';
  $('overviewEnabled').style.color = 'var(--green)';
  const count = Object.values(data.ownerStudio.modes).filter(mode => mode.configured && mode.providerReady).length;
  $('overviewModes').textContent = `${count} / 3`;
  $('uptime').textContent = `${Math.floor(data.server.uptimeSeconds / 60)} นาที`;
  $('storage').textContent = data.server.storageDriver;
  $('storageNote').textContent = data.server.storageDriver === 'file'
    ? 'Instance เดียว · สำรองก่อนเปลี่ยนเครื่อง' : 'ฐานข้อมูลแยกจากโค้ด';
  $('versionLabel').textContent = `v${data.version.version}`;
  $('appBuild').textContent = data.version.version;
  $('runtime').textContent = data.server.nodeEnv;
  $('lastSync').textContent = 'อัปเดตสถานะเมื่อ ' + new Date().toLocaleTimeString('th-TH');
  $('checklist').replaceChildren();
  const {modes} = data.ownerStudio;
  for (const kind of kinds) {
    const service=modes[kind],ready=service.configured&&service.providerReady;
    const row = node('a',null,'item');
    row.href='#studio-models'; row.onclick=()=>chooseMode(kind);
    const symbol = node('span',null,'symbol ' + kind);
    symbol.append(icon(kind));
    const body = node('div');
    body.append(node('strong', labels[kind]),node('small', service.model || service.providerName || 'ยังไม่เลือกผู้ให้บริการ'));
    row.append(symbol,body,node('span', ready ? 'ตั้งค่าครบ' : service.configured ? 'ตรวจคีย์' : 'รอตั้งค่า','badge'+(ready?' ok':'')), icon('right'));
    $('checklist').append(row);
  }
}
async function reload() {
  if (busy) return;
  if (edits.size && !(await UIKit.confirm('รีเฟรชจะทิ้งการแก้ไขโมเดลที่ยังไม่ได้บันทึก ต้องการดำเนินการต่อ?', { title: 'ทิ้งการแก้ไข?', ok: 'รีเฟรช' }))) return;
  busy = true; $('refresh').disabled = true; message('');
  try {
    const data = await api('admin/studio-config');
    if (window.AdminLock.leaving) return;
    providers = data.providers || []; renderConfig(data.config); renderProviders();
    await loadStatus();
  } catch (error) { if (!window.AdminLock.leaving) message(error.message, true); }
  finally { busy = false; if (!window.AdminLock.leaving) $('refresh').disabled = false; }
}
$('adminPair').onclick=async()=>{
  const {scanPod}=await import('/pod-qr.mjs');
  await scanPod(async()=>{
    const data=await api('admin/studio-config');
    providers=data.providers || [];
    renderProviders();
  });
};
$('loginForm').onsubmit = async event => {
  event.preventDefault(); $('loginSubmit').disabled = true; $('loginError').textContent = '';
  try {
    await api('auth/admin/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    if (window.AdminLock.leaving) return;
    window.AdminLock.signedIn();
    $('password').value = ''; if ($('password').type === 'text') $('showPassword').click(); await boot();
  } catch (error) {
    if (window.AdminLock.leaving) return;
    $('loginError').textContent = error.message; $('password').value = ''; $('password').focus();
  } finally {
    // Quick lock can discard the login form while the dashboard is still loading.
    if (!window.AdminLock.leaving) $('loginSubmit').disabled = false;
  }
};
$('saveConfig').onclick=saveConfig;
$('refresh').onclick = reload;
$('adminNavToggle').addEventListener('click', () => setAdminNav(!$('dashboard').classList.contains('nav-open')));
$('adminNavClose').addEventListener('click', () => setAdminNav(false));
navMedia.addEventListener('change', () => setAdminNav(false));
$('adminNavScrim').addEventListener('click', () => setAdminNav(false));
window.addEventListener('keydown', event => { if (event.key === 'Escape') setAdminNav(false); });
$('logout').onclick = window.AdminLock.lock;
$('adminNav').addEventListener('click', event => {
  if (event.target.closest('[data-page]')) setAdminNav(false);
});
window.addEventListener('hashchange', () => {
  page(location.hash.slice(1));
  $('pageTitle').focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
async function boot() {
  try {
    const me = await api('me');
    if (window.AdminLock.leaving) return;
    if (!me.loggedIn || window.AdminLock.locked() || new URLSearchParams(location.search).has('locked')) {
      $('loginScreen').hidden = false; $('dashboard').hidden = true;
      $('loginSubmit').disabled = me.configured === false;
      if (me.configured === false) $('loginError').textContent = me.configurationError || 'เซิร์ฟเวอร์ยังไม่ได้ตั้งรหัสแอดมิน';
      return;
    }
    if (!window.AdminLock.enable()) return;
    const workspace = new URLSearchParams(location.search).get('workspace');
    if (['studio', 'manga', 'game', 'movie'].includes(workspace)) { location.replace('/admin/' + workspace); return; }
    $('loginScreen').hidden = true; $('dashboard').hidden = false; $('adminName').textContent = me.login || 'แอดมิน';
    if (me.selfHosted) {
      $('phoneLink').hidden = false;
      navigator.serviceWorker?.register('/phone-sw.js').catch(()=>{});
    }
    $('avatar').textContent = ($('adminName').textContent || 'A').slice(0,1).toUpperCase();
    const mode = new URLSearchParams(location.search).get('mode');
    if (kinds.includes(mode)) chooseMode(mode);
    page(location.hash.slice(1) || 'overview'); await reload();
  } catch (error) { if (!window.AdminLock.leaving) $('loginError').textContent = error.message; }
}
boot();
