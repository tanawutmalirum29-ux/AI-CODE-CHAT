import { watchAI } from './ai-status.mjs';
import { classifyMediaModel } from './studio-utils.mjs';

const UIKit = window.UIKit;
const $ = id => document.getElementById(id);
const kinds = ['image', 'video', 'swap'];
const labels = { image: 'สร้างภาพ', video: 'สร้างวิดีโอ', swap: 'สลับหน้า' };
let providers = [], invites = [], busy = false, view = '', selectedMode = 'image';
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
function clearCode() {
  $('codeText').textContent = '';
  $('createdCode').hidden = true;
  $('inviteForm').hidden = false;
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
$('createAnother').onclick = () => { clearCode(); $('inviteLabel').focus(); };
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
    clearCode();
    $('dashboard').hidden = true;
    $('loginScreen').hidden = false;
  }
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}
function page(name) {
  setAdminNav(false);
  const links = [...document.querySelectorAll('[data-page]')];
  const sectionName = name === 'invite-new' ? 'invites' : name;
  const active = links.find(link => link.dataset.page === sectionName) || links[0];
  if (view === 'invite-new' && name !== view) clearCode();
  view = name === 'invite-new' ? name : active.dataset.page;
  for (const link of [...links, ...$('adminDock').children]) {
    const current = link.hash === active.hash;
    if (current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  for (const section of document.querySelectorAll('[data-section]')) section.hidden = section.dataset.section !== view;
  const title = view === 'invite-new' ? 'สร้างรหัสเชิญ' : active.textContent.trim();
  $('pageTitle').textContent = view === 'overview' ? 'พื้นที่ทำงาน' : title;
  document.title = title + ' · Studio Admin';
  $('breadcrumb').textContent = title;
  $('today').hidden = view !== 'overview';
  $('newInvite').hidden = view !== 'invites';
  message('');
  if (view === 'invites') renderInvites();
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
  return [...rows].filter(id => {
    if (kind === 'swap') return ['fal', 'replicate', 'facefusion'].includes(provider.type) ||
      (provider.studioModelKinds?.[id] || classifyMediaModel(id)) === 'image';
    return (provider.studioModelKinds?.[id] || classifyMediaModel(id)) === kind;
  });
}
function fillModel(kind) {
  const provider = providers.find(item => item.id === $(`${kind}Provider`).value);
  const list = $(`${kind}Models`);
  list.replaceChildren();
  for (const id of modelsFor(provider, kind)) list.append(new Option(id, id));
}
function renderConfig(config) {
  edits.clear();
  for (const id of ['saveScanner','saveConfig','verifyScanner']) $(id).disabled = false;
  for (const id of ['savedState','scannerState','scannerResult']) $(id).textContent = '';
  selectProviders($('scannerProvider'), config.moderationProviderId || config.providerId || '');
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
// The API accepts a full configuration. Only apply the edited page on top of
// the last server copy, leaving unsaved fields on the other page untouched.
async function saveConfig(part) {
  if (busy) return;
  const scanner = part === 'scanner';
  const state = $(scanner ? 'scannerState' : 'savedState');
  const modes = readModes();
  const invalid = kinds.find(k => Boolean(modes[k].providerId) !== Boolean(modes[k].model));
  if (!scanner && invalid) {
    chooseMode(invalid);
    return message('เลือกผู้ให้บริการและโมเดลสำหรับ' + labels[invalid] + ' ให้ครบ หรือเว้นว่างทั้งคู่', true);
  }
  busy = true;
  const controls = document.querySelectorAll('.config .mode-row :is(input,select,button),#saveConfig,#saveScanner,#scannerProvider,#verifyScanner');
  controls.forEach(control => { control.disabled = true; });
  state.textContent = 'กำลังบันทึก…';
  message('');
  try {
    const {config} = await api('admin/public-config');
    if (window.AdminLock.leaving) return;
    const desired = {
      ...(scanner ? {scope:'scanner'} : {}),
      moderationProviderId: scanner ? $('scannerProvider').value : config.moderationProviderId,
      modes: scanner ? config.modes : modes
    };
    const saved = await api('admin/public-config', { method: 'PUT', body: JSON.stringify(desired) });
    const verified = await api('admin/public-config');
    if (window.AdminLock.leaving) return;
    if (!verified.config.enabled || verified.config.moderationProviderId !== saved.config.moderationProviderId ||
        JSON.stringify(verified.config.modes) !== JSON.stringify(saved.config.modes)) {
      throw new Error('ค่าที่อ่านกลับไม่ตรงกับที่บันทึก กรุณารีเฟรชเพื่อตรวจสอบ');
    }
    edits.delete(part);
    if (!edits.size) renderConfig(verified.config);
    else if (scanner) $('scannerProvider').value = verified.config.moderationProviderId || '';
    state.textContent = 'บันทึกและตรวจสอบแล้ว · ' + new Date().toLocaleTimeString('th-TH');
    await loadStatus();
  } catch (error) {
    if (window.AdminLock.leaving) return;
    if (edits.has(part)) state.textContent = 'ยังไม่ได้ยืนยันการบันทึก';
    else if (state.textContent === 'กำลังบันทึก…') state.textContent = '';
    message(error.message, true);
  } finally {
    busy = false;
    controls.forEach(control => { control.disabled = false; });
  }
}
async function refreshModels(id, button) {
  if (!id) return message('เลือก Provider ก่อนดึงรายการโมเดล', true);
  if (button) button.disabled = true;
  try {
    const source = providers.find(provider => provider.id === id);
    if (!source) throw new Error('ไม่พบ Provider ที่เลือก');
    const result = await api('models', { method: 'POST', body: JSON.stringify({ provider: { id: source.id, type: source.type, baseUrl: source.baseUrl } }) });
    const next = await api('admin/public-config');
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
    if (![provider.name,provider.type,...models].join(' ').toLowerCase().includes(term)) continue;
    const row = node('article',null,'item provider-item');
    const description = node('div');
    description.append(node('strong',provider.name || provider.type), node('small',provider.type));
    if (models.length) {
      const catalog = node('details');
      catalog.append(node('summary','ดูโมเดล '+models.length+' รายการ'),node('p',models.join(' · ')));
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
  $('overviewEnabled').textContent = data.publicStudio.enabled ? 'เปิดอยู่' : 'ปิดอยู่';
  $('overviewEnabled').style.color = data.publicStudio.enabled ? 'var(--green)' : 'var(--muted)';
  const count = Object.values(data.publicStudio.modes).filter(mode => mode.configured && mode.providerReady).length;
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
  const {scanner, modes} = data.publicStudio;
  for (const kind of [...kinds, 'scanner']) {
    const service = kind === 'scanner' ? scanner : modes[kind];
    const ready = kind === 'scanner' ? service.ready : service.configured && service.providerReady;
    const row = node('a',null,'item');
    row.href = kind === 'scanner' ? '#safety' : '#public';
    if (kind !== 'scanner') row.onclick = () => chooseMode(kind);
    const symbol = node('span',null,'symbol ' + kind);
    symbol.append(icon(kind === 'scanner' ? 'shield' : kind));
    const body = node('div');
    body.append(node('strong', labels[kind] || 'ตรวจความปลอดภัย'),node('small', service.model || service.providerName || 'ยังไม่เลือกผู้ให้บริการ'));
    row.append(symbol,body,node('span', ready ? 'ตั้งค่าครบ' : service.configured ? 'ตรวจคีย์' : 'รอตั้งค่า','badge'+(ready?' ok':'')), icon('right'));
    $('checklist').append(row);
  }
}
async function loadInvites() {
  const data = await api('admin/invites');
  if (window.AdminLock.leaving) return;
  invites = data.invites || [];
  $('inviteTotal').textContent = 'ออกแล้ว ' + invites.length + ' รหัส';
  renderInvites();
}
$('inviteSearch').oninput = $('inviteFilter').onchange = renderInvites;
function renderInvites() {
  const term = $('inviteSearch').value.trim().toLowerCase(), filter = $('inviteFilter').value;
  $('inviteList').replaceChildren();
  for (const invite of invites) {
    const status = !invite.enabled ? 'disabled' : invite.redeemUntil && Date.now() >= invite.redeemUntil ? 'expired'
      : invite.maxUses != null && invite.useCount >= invite.maxUses ? 'full' : 'active';
    if (!invite.label.toLowerCase().includes(term) || (filter && filter !== status)) continue;
    const row = node('article', null, 'item invite-item');
    const name = document.createElement('strong'); name.textContent = invite.label;
    const details = document.createElement('p');
    const permissions = invite.permissions || {};
    const access = ['image', 'video', 'swap'].filter(kind => permissions[kind] === true)
      .map(kind => ({ image: 'ภาพ', video: 'วิดีโอ', swap: 'สลับหน้า' })[kind]);
    details.textContent = `${invite.enabled ? 'เปิด' : 'ปิด'} · ใช้ ${invite.useCount}/${invite.maxUses ?? 'ไม่จำกัด'} · ${access.length ? access.join(' / ') : 'ไม่มีสิทธิ์โหมด'} · NSFW ${permissions.nsfw === true || invite.nsfw ? 'ได้' : 'ไม่ได้'} · ${invite.dailyBonusCredits}/วัน · อายุ ${Math.round(invite.durationMs / 3600000)} ชม.`;
    const actions = document.createElement('div'); actions.className = 'action-row';
    const toggle = document.createElement('button'); toggle.textContent = invite.enabled ? 'ปิดและเพิกถอนสิทธิ์' : 'เปิดให้รับรหัส';
    toggle.onclick = async () => {
      if (invite.enabled && !(await UIKit.confirm('ปิดรหัสและเพิกถอนสิทธิ์ที่เคยให้ทันที?', { title: 'ปิดรหัสเชิญ?', ok: 'ปิดและเพิกถอน' }))) return;
      try {
        await api(`admin/invites/${encodeURIComponent(invite.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !invite.enabled }) });
        await loadInvites(); message('อัปเดตรหัสเชิญแล้ว');
      } catch (error) { message(error.message, true); }
    };
    const remove = document.createElement('button'); remove.className = 'danger'; remove.textContent = 'ลบรหัส';
    remove.onclick = async () => {
      if (!(await UIKit.confirm('ลบรหัสนี้ถาวรและเพิกถอนสิทธิ์ที่เคยให้ทั้งหมด?', { title: 'ลบรหัสเชิญ?', ok: 'ลบถาวร' }))) return;
      try { await api(`admin/invites/${encodeURIComponent(invite.id)}`, { method: 'DELETE' }); await loadInvites(); message('ลบรหัสแล้ว'); }
      catch (error) { message(error.message, true); }
    };
    const body = node('div'); body.append(name,details);
    const statusLabel = {active:'ยังรับได้',disabled:'ปิดแล้ว',expired:'หมดเวลาใช้รหัส',full:'ใช้ครบแล้ว'};
    actions.append(toggle, remove);
    row.append(body, node('span',statusLabel[status],'badge'+(status==='active'?' ok':'')), actions); $('inviteList').append(row);
  }
  if (!$('inviteList').children.length) $('inviteList').append(node('p',invites.length?'ไม่พบรหัสที่ตรงกับตัวกรอง':'ยังไม่มีรหัสเชิญ','empty-note'));
}
async function reload() {
  if (busy) return;
  if (edits.size && !(await UIKit.confirm('รีเฟรชจะทิ้งการแก้ไขโมเดลที่ยังไม่ได้บันทึก ต้องการดำเนินการต่อ?', { title: 'ทิ้งการแก้ไข?', ok: 'รีเฟรช' }))) return;
  busy = true; $('refresh').disabled = true; message('');
  try {
    const data = await api('admin/public-config');
    if (window.AdminLock.leaving) return;
    providers = data.providers || []; renderConfig(data.config); renderProviders();
    await Promise.all([loadStatus(), loadInvites()]);
  } catch (error) { if (!window.AdminLock.leaving) message(error.message, true); }
  finally { busy = false; if (!window.AdminLock.leaving) $('refresh').disabled = false; }
}
$('adminPair').onclick=async()=>{
  const {scanPod}=await import('/pod-qr.mjs');
  await scanPod(async()=>{
    const data=await api('admin/public-config');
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
$('saveConfig').onclick = () => saveConfig('modes');
$('saveScanner').onclick = () => saveConfig('scanner');
$('scannerProvider').onchange = () => {
  edits.add('scanner');
  $('scannerResult').textContent = '';
  $('scannerState').textContent = 'ยังไม่ได้บันทึกการเปลี่ยนแปลง';
};
$('verifyScanner').onclick = async () => {
  $('verifyScanner').disabled = true; $('scannerResult').textContent = 'กำลังส่งภาพทดสอบที่ไม่ใช่ข้อมูลผู้ใช้…';
  try {
    const result = await api('admin/public-config/verify-moderation', {
      method: 'POST', body: JSON.stringify({ providerId: $('scannerProvider').value })
    });
    $('scannerResult').textContent = result.message; $('scannerResult').style.color = result.safe ? 'var(--green)' : 'var(--red)';
  } catch (error) { $('scannerResult').textContent = error.message; $('scannerResult').style.color = 'var(--red)'; }
  finally { $('verifyScanner').disabled = false; }
};
$('inviteForm').onsubmit = async event => {
  event.preventDefault(); $('inviteCreate').disabled = true;
  try {
    const result = await api('admin/invites', { method: 'POST', body: JSON.stringify({
      label: $('inviteLabel').value, dailyBonusCredits: Number($('inviteBonus').value),
      durationHours: Number($('inviteDuration').value), redeemHours: Number($('inviteRedeemHours').value),
      maxUses: $('inviteMaxUses').value ? Number($('inviteMaxUses').value) : null,
      permissions: {
        image: $('inviteImage').checked, video: $('inviteVideo').checked,
        swap: $('inviteSwap').checked, nsfw: $('inviteNsfw').checked
      }
    }) });
    if (window.AdminLock.leaving) return;
    $('inviteForm').reset();
    $('inviteForm').hidden = true;
    $('createdCode').hidden = false;
    $('codeText').textContent = result.code;
    $('createdCode').querySelector('h2').focus();
    await loadInvites(); message('สร้างรหัสแล้ว รหัสฉบับเต็มจะแสดงเฉพาะครั้งนี้');
  } catch (error) { message(error.message, true); }
  finally { $('inviteCreate').disabled = false; }
};
$('copyCode').onclick = async () => {
  try { await navigator.clipboard.writeText($('codeText').textContent); message('คัดลอกรหัสแล้ว'); }
  catch { message('เบราว์เซอร์ไม่อนุญาตคัดลอก เลือกรหัสแล้วคัดลอกเองได้', true); }
};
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
    if (['studio', 'manga', 'game'].includes(workspace)) { location.replace('/admin/' + workspace); return; }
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
