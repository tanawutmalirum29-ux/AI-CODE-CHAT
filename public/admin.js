import { classifyMediaModel } from './studio-utils.mjs';

const UIKit = window.UIKit;
const $ = id => document.getElementById(id);
const kinds = ['image', 'video', 'swap'];
const labels = { image: 'สร้างภาพ', video: 'สร้างวิดีโอ', swap: 'สลับหน้า' };
let providers = [], savedConfig = {}, busy = false, dirty = false;
const navMedia = matchMedia('(max-width: 1000px)');
const setAdminNav = open => {
  const wasOpen = $('dashboard').classList.contains('nav-open');
  $('adminMain').inert = open;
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
  const links = [...document.querySelectorAll('[data-page]')];
  const active = links.find(link => link.dataset.page === name) || links[0];
  for (const link of links) {
    link.classList.toggle('active', link === active);
    if (link === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  for (const section of document.querySelectorAll('[data-section]')) {
    section.hidden = section.dataset.section !== active.dataset.page;
  }
  $('pageTitle').textContent = active.textContent.trim();
}
function selectProviders(select, value = '') {
  select.replaceChildren(new Option('ไม่ได้เลือก', ''));
  for (const provider of providers) {
    select.add(new Option(`${provider.name || provider.type}${provider.hasKey || provider.hasEnvKey ? '' : ' · คีย์ไม่พร้อม'}`, provider.id));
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
  savedConfig = structuredClone(config);
  selectProviders($('scannerProvider'), config.moderationProviderId || config.providerId || '');
  $('modeSettings').replaceChildren();
  for (const kind of kinds) {
    const source = config.modes?.[kind] || (kind === 'image' ? config : {});
    const row = document.createElement('div'); row.className = 'mode-row';
    const title = document.createElement('h3'); title.textContent = labels[kind];
    const providerLabel = document.createElement('label'); providerLabel.textContent = 'Provider';
    const select = document.createElement('select'); select.id = `${kind}Provider`;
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
      dirty = true; $('savedState').textContent = 'ยังมีการแก้ไขที่ไม่ได้บันทึก';
    });
    input.addEventListener('input', () => { dirty = true; $('savedState').textContent = 'ยังมีการแก้ไขที่ไม่ได้บันทึก'; });
    row.append(title, providerLabel, modelLabel, refresh); $('modeSettings').append(row); fillModel(kind);
  }
  dirty = false;
}
function readConfig() {
  return {
    moderationProviderId: $('scannerProvider').value,
    modes: Object.fromEntries(kinds.map(kind => [kind, {
      providerId: $(`${kind}Provider`).value, model: $(`${kind}Model`).value.trim()
    }]))
  };
}
async function saveConfig() {
  if (busy) return;
  busy = true; $('saveConfig').disabled = true;
  message('กำลังบันทึกการตั้งค่าโมเดล…');
  try {
    const desired = readConfig();
    const saved = await api('admin/public-config', { method: 'PUT', body: JSON.stringify(desired) });
    const verified = await api('admin/public-config');
    if (verified.config.enabled !== true || JSON.stringify(verified.config.modes) !== JSON.stringify(saved.config.modes)) {
      throw new Error('การตั้งค่าที่อ่านกลับไม่ตรงกับที่บันทึก กรุณารีเฟรชเพื่อตรวจสอบ');
    }
    renderConfig(verified.config);
    $('savedState').textContent = `บันทึกและอ่านยืนยันแล้ว · ${new Date().toLocaleTimeString('th-TH')}`;
    message('บันทึกโมเดลแล้ว ผู้ใช้ทั่วไปจะใช้ได้เมื่อได้รับสิทธิ์โหมดจากรหัสเชิญ');
    await loadStatus();
  } catch (error) {
    message(error.message, true);
  } finally {
    busy = false; $('saveConfig').disabled = false;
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
function renderProviders() {
  $('providerList').replaceChildren();
  for (const provider of providers) {
    const row = document.createElement('article'); row.className = 'provider-item';
    const name = document.createElement('strong'); name.textContent = provider.name || provider.type;
    const note = document.createElement('p');
    const models = [...new Set([...(provider.models || []), ...(provider.studioModelMetadata || []).map(item => item.id)].filter(Boolean))];
    note.textContent = `${provider.type} · ${provider.hasKey || provider.hasEnvKey ? 'มีคีย์ฝั่งเซิร์ฟเวอร์' : 'คีย์ไม่พร้อม'} · บันทึกรายการโมเดล ${models.length} รายการ`;
    const button = document.createElement('button'); button.textContent = 'ทดสอบและดึงโมเดล';
    button.onclick = () => refreshModels(provider.id, button);
    row.append(name, note, button); $('providerList').append(row);
  }
  if (!providers.length) $('providerList').textContent = 'ยังไม่มี Provider ที่บันทึกไว้ ตั้งค่าการเชื่อมต่อจากเครื่องมือเชิงลึกก่อน';
}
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
  $('checklist').replaceChildren();
  const rows = [
    [data.publicStudio.enabled, 'เปิดหน้าสาธารณะ', 'สถานะที่อ่านจากที่เก็บข้อมูล'],
    [data.publicStudio.scanner.ready, 'ตัวตรวจความปลอดภัย', data.publicStudio.scanner.providerName || 'ยังไม่ได้ตั้งค่าตัวตรวจ'],
    ...kinds.map(kind => {
      const mode = data.publicStudio.modes[kind];
      return [mode.configured && mode.providerReady, labels[kind], mode.model || 'ยังไม่ได้เลือกโมเดล'];
    })
  ];
  for (const [ok, title, note] of rows) {
    const row = document.createElement('div'); row.className = 'status-row';
    const dot = document.createElement('span'); dot.className = `dot${ok ? ' ok' : ''}`;
    const body = document.createElement('div'); body.textContent = title;
    const small = document.createElement('small'); small.textContent = note; body.append(small);
    row.append(dot, body); $('checklist').append(row);
  }
}
async function loadInvites() {
  const data = await api('admin/invites');
  if (window.AdminLock.leaving) return;
  $('inviteList').replaceChildren();
  for (const invite of data.invites || []) {
    const row = document.createElement('div'); row.className = 'invite-item';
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
    actions.append(toggle, remove); row.append(name, details, actions); $('inviteList').append(row);
  }
  if (!data.invites?.length) $('inviteList').textContent = 'ยังไม่มีรหัสเชิญ';
}
async function reload() {
  if (busy) return;
  if (dirty && !(await UIKit.confirm('รีเฟรชจะทิ้งการแก้ไขโมเดลที่ยังไม่ได้บันทึก ต้องการดำเนินการต่อ?', { title: 'ทิ้งการแก้ไข?', ok: 'รีเฟรช' }))) return;
  $('refresh').disabled = true;
  try {
    const data = await api('admin/public-config');
    if (window.AdminLock.leaving) return;
    providers = data.providers || []; renderConfig(data.config); renderProviders();
    await Promise.all([loadStatus(), loadInvites()]);
  } catch (error) { if (!window.AdminLock.leaving) message(error.message, true); }
  finally { if (!window.AdminLock.leaving) $('refresh').disabled = false; }
}
$('loginForm').onsubmit = async event => {
  event.preventDefault(); $('loginSubmit').disabled = true; $('loginError').textContent = '';
  try {
    await api('auth/admin/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    if (window.AdminLock.leaving) return;
    window.AdminLock.signedIn();
    $('password').value = ''; await boot();
  } catch (error) {
    if (window.AdminLock.leaving) return;
    $('loginError').textContent = error.message; $('password').value = ''; $('password').focus();
  } finally {
    // Quick lock can discard the login form while the dashboard is still loading.
    if (!window.AdminLock.leaving) $('loginSubmit').disabled = false;
  }
};
$('saveConfig').onclick = () => saveConfig();
$('scannerProvider').onchange = () => { dirty = true; $('savedState').textContent = 'ยังมีการแก้ไขที่ไม่ได้บันทึก'; };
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
    $('createdCode').hidden = false; $('codeText').textContent = result.code;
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
    if (['studio', 'manga'].includes(workspace)) { location.replace('/admin/' + workspace); return; }
    $('loginScreen').hidden = true; $('dashboard').hidden = false; $('adminName').textContent = me.login || 'แอดมิน';
    page(location.hash.slice(1) || 'overview'); await reload();
  } catch (error) { if (!window.AdminLock.leaving) $('loginError').textContent = error.message; }
}
boot();
