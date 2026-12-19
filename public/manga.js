import { classifyMediaModel, STUDIO_LIMITS } from './studio-utils.mjs';

const $ = id => document.getElementById(id);
const state = { projects: [], project: null, providers: [], currentAssetId: '', currentSceneId: '', sceneCharacters: {}, editingAssetId: '', tab: 'assets', pollTimer: null, preview: null, showArchivedProjects: false, showArchivedAssets: false };
const kindLabels = { character: 'ตัวละคร', location: 'สถานที่', prop: 'สิ่งของ' };
const api = async (url, options = {}) => {
  const response = await fetch(`/api/${url}`, {
    cache: 'no-store', ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) { if (!window.AdminLock.leaving) location.replace('/admin?workspace=manga'); throw new Error('กรุณาเข้าสู่ระบบแอดมิน'); }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
};
const node = (tag, cls = '', value = '') => {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (value !== undefined && value !== null) item.textContent = String(value);
  return item;
};
const button = (label, cls, action) => {
  const item = node('button', cls, label); item.type = 'button'; item.addEventListener('click', action); return item;
};
const mediaUrl = mediaId => `/api/manga/projects/${encodeURIComponent(state.project.id)}/media/${encodeURIComponent(mediaId)}`;
const jobFor = (type, id) => (state.project?.jobs || []).filter(job => job.targetType === type && job.targetId === id).sort((a,b) => b.createdAt-a.createdAt);
function notify(message, error = false) {
  $('notice').hidden = !message; $('notice').textContent = message || ''; $('notice').classList.toggle('error', error);
}
function confirmAction(message) {
  return window.UIKit?.confirm ? window.UIKit.confirm(message, { title: 'ยืนยันการทำรายการ', ok: 'ยืนยัน' }) : Promise.resolve(window.confirm(message));
}
function projectPath(id = state.project?.id) { return `manga/projects/${encodeURIComponent(id)}`; }
function setProjectRail(open) {
  const wasOpen = $('app').classList.contains('rail-open');
  $('app').classList.toggle('rail-open', open);
  document.querySelector('.main-content').inert = open;
  if (open) $('newProjectBtn').focus();
  else if (wasOpen && matchMedia('(max-width: 700px)').matches) $('projectMenuToggle').focus();
  $('projectMenuToggle').setAttribute('aria-expanded', String(open));
  $('projectMenuToggle').setAttribute('aria-label', open ? 'ปิดรายการโปรเจกต์' : 'เปิดรายการโปรเจกต์');
}
function setTab(tab) {
  state.tab = tab;
  for (const key of ['assets', 'scenes', 'gallery', 'settings']) $(key + 'Tab').hidden = key !== tab;
  document.querySelectorAll('[data-tab]').forEach(item => {
    const selected = item.dataset.tab === tab;
    item.classList.toggle('active', selected);
    item.setAttribute('aria-pressed', String(selected));
  });
}
async function init() {
  try {
    const me = await api('me');
    if (!me.loggedIn || me.role !== 'admin') { location.replace('/admin?workspace=manga'); return; }
    if (!window.AdminLock.enable()) return;
    $('loading').hidden = true; $('app').hidden = false;
    await Promise.all([loadProviders(), loadProjects()]);
    document.querySelectorAll('[data-tab]').forEach(item => item.addEventListener('click', () => setTab(item.dataset.tab)));
    $('projectMenuToggle').addEventListener('click', () => setProjectRail(!$('app').classList.contains('rail-open')));
    $('projectRailScrim').addEventListener('click', () => setProjectRail(false));
    $('projectList').addEventListener('click', event => { if (event.target.closest('button')) setProjectRail(false); });
    matchMedia('(max-width: 700px)').addEventListener('change', () => setProjectRail(false));
    window.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('projectDialog').open) setProjectRail(false); });
  } catch (error) { if ($('app').hidden) $('loading').textContent = error.message; else notify(error.message, true); }
}
async function loadProviders() {
  const data = await api('settings');
  state.providers = (data.providers || []).filter(provider => provider.type !== 'anthropic');
  const select = $('providerSelect'); select.replaceChildren(new Option('เลือก Provider', ''));
  for (const provider of state.providers) {
    const option = new Option(`${provider.name || provider.type}${provider.hasKey || provider.hasEnvKey ? '' : ' · ตรวจคีย์'}`, provider.id);
    select.add(option);
  }
  select.addEventListener('change', renderModels);
  const preferred = state.providers.find(provider => provider.id === state.providers[data.cur || 0]?.id) || state.providers[0];
  if (preferred) select.value = preferred.id;
  renderModels();
}
function renderModels() {
  const provider = state.providers.find(item => item.id === $('providerSelect').value);
  const select = $('modelSelect'); select.replaceChildren(new Option(provider ? 'เลือกโมเดลภาพ' : 'เลือก Provider ก่อน', ''));
  if (!provider) return;
  const models = [...new Set([
    ...(provider.models || []).map(row => typeof row === 'string' ? row : row?.id),
    ...(provider.studioModelMetadata || []).map(row => row.id), ...(provider.model ? [provider.model] : [])
  ].filter(Boolean))].filter(id => (provider.studioModelKinds?.[id] || classifyMediaModel(id)) === 'image');
  for (const model of models) select.add(new Option(model, model));
  if (models.length === 1) select.value = models[0];
}
async function loadProjects(preferredId = state.project?.id) {
  const data = await api(`manga/projects${state.showArchivedProjects ? '?archived=1' : ''}`); state.projects = data.projects || [];
  $('toggleArchivedProjects').textContent = state.showArchivedProjects ? 'กลับไปโปรเจกต์ที่ใช้งาน' : 'ดูโปรเจกต์ที่เก็บถาวร';
  renderProjectList();
  const selected = state.projects.find(project => project.id === preferredId) || state.projects[0];
  if (selected) await openProject(selected.id);
  else { state.project = null; $('projectView').hidden = true; $('welcome').hidden = false; }
}
function renderProjectList() {
  const list = $('projectList'); list.replaceChildren();
  const search = $('projectSearch').value.trim().toLowerCase();
  for (const project of state.projects) {
    if (!project.name.toLowerCase().includes(search)) continue;
    const item = button('', `project-row${state.project?.id === project.id ? ' active' : ''}`, () => openProject(project.id));
    item.append(node('strong', '', project.name), node('small', '', `${project.archivedAt ? 'เก็บถาวร · ' : ''}${project.assets?.length || 0} Assets · ${project.scenes?.length || 0} ฉาก`));
    list.append(item);
  }
  if (state.projects.length && !list.children.length) list.append(node('p', 'muted', 'ไม่พบโปรเจกต์'));
  if (!state.projects.length) list.append(node('p', 'muted', 'ยังไม่มีโปรเจกต์'));
}
async function openProject(projectId) {
  try {
    const data = await api(projectPath(projectId)); state.project = data.project;
    state.currentAssetId = ''; state.showArchivedAssets = false;
    $('assetFilter').value = '';
    clearAssetForm(); resetSceneForm();
    $('welcome').hidden = true; $('projectView').hidden = false;
    renderProjectList(); renderProject(); setTab(state.tab);
    schedulePolling();
  } catch (error) { notify(error.message, true); }
}
function renderProject() {
  const project = state.project; if (!project) return;
  $('projectTitle').textContent = project.name;
  $('projectSummary').textContent = project.summary || 'ยังไม่มีเรื่องย่อ';
  $('projectSummaryInput').value = project.summary || '';
  $('archivedNotice').hidden = !project.archivedAt;
  $('archiveProject').textContent = project.archivedAt ? 'เรียกคืนโปรเจกต์' : 'เก็บถาวรโปรเจกต์';
  $('styleName').value = project.styleName || '';
  $('stylePrompt').value = project.stylePrompt || '';
  $('projectNegative').value = project.negativePrompt || '';
  $('projectSavedAt').textContent = project.updatedAt ? `แก้ไขล่าสุด ${new Date(project.updatedAt).toLocaleString('th-TH')}` : '';
  $('assetCount').textContent = project.assets.filter(asset => !asset.archivedAt).length;
  $('sceneCount').textContent = project.scenes.length;
  $('mediaCount').textContent = project.media.length;
  renderAssets(); renderScenes(); renderGallery();
  syncProjectControls($('projectView'));
}
function syncProjectControls(root) {
  const editable = 'button:not([data-tab], .scene-row, #archiveProject, #toggleArchivedAssets), input, select:not(#assetFilter), textarea';
  for (const control of root.querySelectorAll(editable)) {
    control.disabled = !!state.project.archivedAt || (control.id === 'assetKind' && !!state.editingAssetId);
  }
}
async function refreshCurrentProject() {
  if (!state.project) return;
  const data = await api(projectPath()); state.project = data.project; renderProject(); renderProjectList();
}
function renderAssets() {
  const list = $('assetList'); list.replaceChildren();
  const filter = $('assetFilter').value;
  const assets = state.project.assets.filter(asset => (!filter || asset.kind === filter) && !!asset.archivedAt === state.showArchivedAssets);
  $('toggleArchivedAssets').textContent = state.showArchivedAssets ? 'กลับไป Asset ที่ใช้งาน' : 'ดู Asset ที่เก็บถาวร';
  if (!assets.length && filter) { list.append(node('div','empty-state','ไม่มีองค์ประกอบประเภทนี้')); return; }
  if (!assets.length) { list.append(node('div', 'empty-state', state.showArchivedAssets ? 'ไม่มี Asset ที่เก็บถาวร' : 'ยังไม่มี Asset เพิ่มตัวละคร สถานที่ หรือสิ่งของจากแบบฟอร์มด้านซ้าย')); return; }
  for (const asset of assets) list.append(renderAsset(asset));
  syncProjectControls(list);
}
function renderAsset(asset) {
  const card = node('article', 'asset-card');
  const head = node('div', 'asset-card-head');
  const title = node('div'); title.append(node('span', 'asset-type', kindLabels[asset.kind] || asset.kind), node('h3', '', asset.name));
  const actions = node('div', 'asset-actions');
  if (asset.archivedAt) {
    actions.append(button('เรียกคืน Asset', 'secondary-button', async () => {
      try { await api(`${projectPath()}/assets/${asset.id}/restore`, { method: 'POST' }); await refreshCurrentProject(); notify('เรียกคืน Asset แล้ว'); }
      catch (error) { notify(error.message, true); }
    }));
  } else {
    actions.append(button('แก้ไข', 'ghost-button', () => editAsset(asset)), button('สร้างภาพตัวเลือก', 'secondary-button', () => generateAsset(asset)));
    actions.append(button('เก็บถาวร', 'danger-button', async () => {
      if (!(await confirmAction(`เก็บถาวร ${asset.name}? ภาพและประวัติจะยังเก็บไว้ และต้องไม่มีฉากใช้งานอยู่`))) return;
      try { await api(`${projectPath()}/assets/${asset.id}/archive`, { method: 'POST' }); await refreshCurrentProject(); notify('เก็บ Asset เข้าคลังถาวรแล้ว'); }
      catch (error) { notify(error.message, true); }
    }));
  }
  head.append(title, actions); card.append(head);
  if (asset.description) card.append(node('p', 'asset-description', asset.description));
  if (asset.lockedTraits) card.append(node('p', 'asset-description', `ต้องคงเดิม: ${asset.lockedTraits}`));
  if (asset.prompt) card.append(node('div', 'asset-prompt', `Prompt: ${asset.prompt}`));
  const master = asset.masterVersions.find(version => version.id === asset.activeMasterVersionId);
  if (master) {
    const preview = node('div', 'master-preview');
    const img = node('img'); img.src = mediaUrl(master.mediaId); img.alt = `Master ${asset.name}`;
    const detail = node('div'); detail.append(node('strong', '', '✦ Master ที่อนุมัติแล้ว'), node('small', '', `อนุมัติ ${new Date(master.approvedAt).toLocaleString('th-TH')}`));
    const versions = node('div', 'version-row'), select = node('select');
    for (const version of asset.masterVersions) select.add(new Option(`${new Date(version.approvedAt).toLocaleDateString('th-TH')} · ${version.id.slice(0, 6)}`, version.id));
    select.value = asset.activeMasterVersionId;
    versions.append(select, button('ย้อนกลับไปใช้เวอร์ชันนี้', 'ghost-button', async () => {
      try { await api(`${projectPath()}/assets/${asset.id}/restore-master`, { method: 'POST', body: JSON.stringify({ versionId: select.value }) }); await refreshCurrentProject(); notify('เปลี่ยน Master version แล้ว'); }
      catch (error) { notify(error.message, true); }
    }));
    detail.append(versions); preview.append(img, detail); card.append(preview);
  } else card.append(node('p', 'muted', 'ยังไม่มี Master ที่อนุมัติ ภาพทดลองจะไม่ถูกใช้เป็นภาพอ้างอิงอัตโนมัติ'));
  const jobs = jobFor('asset', asset.id);
  for (const job of jobs.filter(item => item.status !== 'done').slice(0, 2)) card.append(node('p', `status-chip ${job.status === 'error' ? 'error' : ''}`, job.status === 'running' ? 'กำลังสร้างภาพ…' : `สร้างภาพไม่สำเร็จ: ${job.error}`));
  const images = node('div', 'image-strip');
  for (const candidate of [...(asset.candidates || [])].reverse()) {
    const box = node('div', 'image-option'), img = node('img'); img.src = mediaUrl(candidate.mediaId); img.alt = `ภาพทดลอง ${asset.name}`;
    box.append(img, node('small', '', `ภาพทดลอง · ${new Date(candidate.createdAt).toLocaleDateString('th-TH')}`));
    const promptDetails = node('details', 'candidate-prompt'); promptDetails.append(node('summary', '', 'พรอมต์ที่ใช้')); promptDetails.append(node('pre', '', candidate.prompt || 'ไม่มีข้อมูลพรอมต์')); box.append(promptDetails);
    if (!asset.archivedAt) box.append(button('เลือกเป็น Master', 'secondary-button', async () => {
      try { await api(`${projectPath()}/assets/${asset.id}/approve`, { method: 'POST', body: JSON.stringify({ candidateId: candidate.id }) }); await refreshCurrentProject(); notify('อนุมัติภาพเป็น Master แล้ว'); }
      catch (error) { notify(error.message, true); }
    }));
    images.append(box);
  }
  if (images.childElementCount) { card.append(node('h4', '', 'ภาพทดลอง')); card.append(images); }
  return card;
}
function editAsset(asset) {
  $('assetEditor').open = true;
  state.editingAssetId = asset.id;
  $('assetFormTitle').textContent = `แก้ไข ${asset.name}`;
  $('assetKind').value = asset.kind; $('assetKind').disabled = true;
  $('outfitsLabel').hidden = asset.kind !== 'character';
  $('assetName').value = asset.name; $('assetDescription').value = asset.description || '';
  $('assetLocked').value = asset.lockedTraits || ''; $('assetPrompt').value = asset.prompt || '';
  $('assetNegative').value = asset.negativePrompt || '';
  $('assetOutfits').value = (asset.outfits || []).map(row => `${row.name} | ${row.description} | ${row.prompt}`).join('\n');
  $('assetCancelEdit').hidden = false; $('assetSave').textContent = 'บันทึกการแก้ไข';
  $('assetForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function clearAssetForm() {
  $('assetEditor').open = false;
  state.editingAssetId = ''; $('assetForm').reset(); $('assetKind').disabled = false;
  $('outfitsLabel').hidden = $('assetKind').value !== 'character';
  $('assetFormTitle').textContent = 'เพิ่ม Asset'; $('assetCancelEdit').hidden = true; $('assetSave').textContent = '＋ บันทึก Asset';
}
function parseOutfits(value, existing = []) {
  return String(value || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 30).map(line => {
    const [name, description = '', prompt = ''] = line.split('|').map(part => part.trim());
    const old = existing.find(row => row.name === name);
    return { id: old?.id, name, description, prompt };
  });
}
async function saveAsset(event) {
  event.preventDefault(); if (!state.project) return;
  const body = { kind: $('assetKind').value, name: $('assetName').value, description: $('assetDescription').value,
    lockedTraits: $('assetLocked').value, prompt: $('assetPrompt').value, negativePrompt: $('assetNegative').value };
  const old = state.project.assets.find(asset => asset.id === state.editingAssetId);
  if (body.kind === 'character') body.outfits = parseOutfits($('assetOutfits').value, old?.outfits || []);
  try {
    if (state.editingAssetId) await api(`${projectPath()}/assets/${state.editingAssetId}`, { method: 'PATCH', body: JSON.stringify(body) });
    else await api(`${projectPath()}/assets`, { method: 'POST', body: JSON.stringify(body) });
    clearAssetForm(); await refreshCurrentProject(); notify('บันทึก Asset แล้ว');
  } catch (error) { notify(error.message, true); }
}
async function generateAsset(asset) {
  if (!checkEngine()) return;
  try {
    const result = await api(`${projectPath()}/assets/${asset.id}/generate`, { method: 'POST', body: JSON.stringify({
      providerId: $('providerSelect').value, model: $('modelSelect').value, n: Number($('imageCount').value),
      prompt: asset.prompt, negativePrompt: asset.negativePrompt
    }) });
    notify(`ส่งงานสร้างภาพตัวเลือกแล้ว · งาน ${result.job.id.slice(0, 8)}`); await refreshCurrentProject(); schedulePolling();
  } catch (error) { notify(error.message, true); }
}
function checkEngine() {
  if (!$('providerSelect').value || !$('modelSelect').value) {
    setTab('settings');
    ($('providerSelect').value ? $('modelSelect') : $('providerSelect')).focus();
    notify('เลือก Provider และโมเดลภาพก่อนสร้าง', true);
    return false;
  }
  return true;
}
function renderScenes() {
  const scenes = $('sceneList'); scenes.replaceChildren();
  for (const scene of [...state.project.scenes].sort((a,b) => b.updatedAt-a.updatedAt)) {
    scenes.append(button(scene.name, `scene-row${scene.id === state.currentSceneId ? ' active' : ''}`, () => fillScene(scene)));
  }
  if (!state.project.scenes.length) scenes.append(node('p', 'muted', 'ยังไม่มีฉาก'));
  renderSceneChoices();
  if (state.currentSceneId) {
    const active = state.project.scenes.find(scene => scene.id === state.currentSceneId);
    if (active) renderSceneResults(active);
  }
}
function renderSceneChoices() {
  const locations = state.project.assets.filter(asset => asset.kind === 'location' && !asset.archivedAt);
  const characters = state.project.assets.filter(asset => asset.kind === 'character' && !asset.archivedAt);
  const props = state.project.assets.filter(asset => asset.kind === 'prop' && !asset.archivedAt);
  const locationSelect = $('sceneLocation'), selectedLocation = locationSelect.value;
  locationSelect.replaceChildren(new Option('สถานที่ใหม่ / ไม่ระบุ', ''));
  for (const asset of locations) locationSelect.add(new Option(`${asset.name}${asset.activeMasterVersionId ? '' : ' · ไม่มี Master'}`, asset.id));
  locationSelect.value = locations.some(asset => asset.id === selectedLocation) ? selectedLocation : '';
  const currentCharacters = new Set(Object.keys(state.sceneCharacters));
  const choiceBox = $('characterChoices'); choiceBox.replaceChildren();
  for (const asset of characters) {
    const label = node('label', 'choice-pill'), check = node('input'); check.type = 'checkbox'; check.checked = currentCharacters.has(asset.id);
    check.addEventListener('change', () => {
      if (check.checked) state.sceneCharacters[asset.id] ||= { assetId: asset.id, action: '', position: '', expression: '', gaze: '', pose: '', outfitId: '', outfitText: '' };
      else delete state.sceneCharacters[asset.id];
      renderCharacterAssignments();
    });
    label.append(check, document.createTextNode(`${asset.name}${asset.activeMasterVersionId ? '' : ' · ไม่มี Master'}`)); choiceBox.append(label);
  }
  if (!characters.length) choiceBox.append(node('p', 'muted', 'เพิ่มตัวละครในคลังก่อน'));
  const propBox = $('propChoices'); propBox.replaceChildren();
  const selectedProps = new Set(state.sceneProps);
  for (const asset of props) {
    const label = node('label', 'choice-pill'), check = node('input'); check.type = 'checkbox'; check.value = asset.id;
    check.checked = selectedProps.has(asset.id); check.addEventListener('change', () => { state.sceneProps = [...propBox.querySelectorAll('input:checked')].map(input => input.value); });
    label.append(check, document.createTextNode(asset.name)); propBox.append(label);
  }
  if (!props.length) propBox.append(node('p', 'muted', 'ยังไม่มีสิ่งของในคลัง'));
  renderCharacterAssignments();
}
function renderCharacterAssignments() {
  const box = $('characterAssignments'); box.replaceChildren();
  for (const [assetId, draft] of Object.entries(state.sceneCharacters)) {
    const asset = state.project.assets.find(item => item.id === assetId); if (!asset) continue;
    const card = node('div', 'character-row'); card.append(node('strong', '', `▣ ${asset.name} · คำสั่งเฉพาะฉาก`));
    const grid = node('div', 'form-grid');
    const addInput = (id, labelText, value, placeholder = '') => {
      const label = node('label', '', labelText), input = node('input'); input.value = value || ''; input.placeholder = placeholder;
      input.addEventListener('input', () => { draft[id] = input.value; }); label.append(input); grid.append(label);
    };
    addInput('action', 'กำลังทำอะไร', draft.action, 'เช่น กำลังยื่นจดหมายให้เพื่อน');
    addInput('position', 'ตำแหน่งในเฟรม', draft.position, 'เช่น ซ้ายหน้า / กลาง');
    addInput('expression', 'สีหน้า', draft.expression, 'เช่น ยิ้มอย่างลังเล');
    addInput('gaze', 'ทิศทางสายตา', draft.gaze, 'เช่น มองไปทางหน้าต่าง');
    addInput('pose', 'ท่าทาง', draft.pose, 'เช่น นั่งพิงกำแพง');
    const outfitLabel = node('label', '', 'ชุดที่ใช้'), outfitSelect = node('select');
    outfitSelect.add(new Option('ชุดเดิม / ไม่ระบุ', ''));
    for (const outfit of asset.outfits || []) outfitSelect.add(new Option(outfit.name, outfit.id));
    outfitSelect.add(new Option('ระบุชุดเฉพาะฉาก', '__custom__')); outfitSelect.value = draft.outfitId || '';
    outfitSelect.addEventListener('change', () => { draft.outfitId = outfitSelect.value === '__custom__' ? '' : outfitSelect.value; custom.hidden = outfitSelect.value !== '__custom__'; });
    outfitLabel.append(outfitSelect); grid.append(outfitLabel);
    const customLabel = node('label', '', 'คำบรรยายชุดเฉพาะฉาก'), custom = node('input'); custom.value = draft.outfitText || ''; custom.placeholder = 'เช่น เสื้อกันฝนสีเหลือง'; custom.hidden = !draft.outfitText;
    custom.addEventListener('input', () => { draft.outfitText = custom.value; }); customLabel.append(custom); grid.append(customLabel);
    card.append(grid); box.append(card);
  }
}
function resetSceneForm() {
  state.currentSceneId = ''; state.sceneCharacters = {}; state.sceneProps = []; state.preview = null;
  $('sceneForm').reset(); $('sceneFormTitle').textContent = 'ฉากใหม่'; $('sceneStatus').textContent = 'ยังไม่บันทึก';
  $('scenePreview').hidden = true; $('sceneResults').replaceChildren();
}
function fillScene(scene) {
  state.currentSceneId = scene.id;
  state.sceneCharacters = Object.fromEntries((scene.characters || []).map(row => [row.assetId, { ...row }]));
  state.sceneProps = [...(scene.propAssetIds || [])];
  $('sceneName').value = scene.name || ''; $('sceneDescription').value = scene.description || '';
  $('sceneLocation').value = scene.locationAssetId || ''; $('sceneLocationVariation').value = scene.locationVariation || '';
  $('sceneLocationDescription').value = scene.locationDescription || '';
  $('sceneTime').value = scene.time || ''; $('sceneWeather').value = scene.weather || '';
  $('sceneLighting').value = scene.lighting || ''; $('sceneMood').value = scene.mood || '';
  $('sceneCamera').value = scene.camera || ''; $('sceneFraming').value = scene.framing || '';
  $('sceneComposition').value = scene.composition || ''; $('sceneNegative').value = scene.negativePrompt || '';
  $('scenePrompt').value = scene.promptOverride || ''; $('scenePreview').hidden = !scene.promptOverride;
  $('sceneFormTitle').textContent = scene.name; $('sceneStatus').textContent = 'บันทึกแล้ว';
  renderScenes();
  syncProjectControls($('sceneForm'));
}
function readSceneForm() {
  return {
    name: $('sceneName').value, description: $('sceneDescription').value,
    locationAssetId: $('sceneLocation').value, locationVariation: $('sceneLocationVariation').value,
    locationDescription: $('sceneLocationDescription').value,
    characters: Object.values(state.sceneCharacters),
    propAssetIds: [...$('propChoices').querySelectorAll('input:checked')].map(input => input.value),
    time: $('sceneTime').value, weather: $('sceneWeather').value, lighting: $('sceneLighting').value,
    mood: $('sceneMood').value, camera: $('sceneCamera').value, framing: $('sceneFraming').value,
    composition: $('sceneComposition').value, negativePrompt: $('sceneNegative').value,
    promptOverride: $('scenePrompt').value
  };
}
async function saveCurrentScene() {
  const body = readSceneForm();
  if (state.currentSceneId) {
    const result = await api(`${projectPath()}/scenes/${state.currentSceneId}`, { method: 'PATCH', body: JSON.stringify(body) });
    return result.scene;
  }
  const result = await api(`${projectPath()}/scenes`, { method: 'POST', body: JSON.stringify(body) });
  state.currentSceneId = result.scene.id; return result.scene;
}
async function saveScene(event) {
  event.preventDefault();
  try {
    const scene = await saveCurrentScene(); await refreshCurrentProject(); fillScene(scene); notify('บันทึกข้อมูลฉากแล้ว');
  } catch (error) { notify(error.message, true); }
}
async function previewScene() {
  try {
    const scene = await saveCurrentScene();
    const preview = await api(`${projectPath()}/scenes/${scene.id}/preview`, { method: 'POST', body: JSON.stringify({}) });
    state.preview = preview; $('scenePrompt').value = preview.prompt; $('scenePreview').hidden = false;
    $('referenceCount').textContent = `${preview.references.length} / ${STUDIO_LIMITS.maxRefs} ภาพอ้างอิง`;
    if (preview.references.length > STUDIO_LIMITS.maxRefs) preview.warnings = [...(preview.warnings || []), `เลือกภาพอ้างอิงเกินขีดจำกัด ${STUDIO_LIMITS.maxRefs} ภาพ ต้องลดจำนวนก่อนสร้างงาน`];
    const refs = $('referencePreview'); refs.replaceChildren();
    for (const ref of preview.references) {
      const item = node('div', 'reference-item'), img = node('img'); img.src = mediaUrl(ref.mediaId); img.alt = ref.assetName;
      item.append(img, node('span', '', `${ref.role}: ${ref.assetName}`)); refs.append(item);
    }
    const warning = $('referenceWarnings'); warning.textContent = (preview.warnings || []).join('\n');
    await refreshCurrentProject(); fillScene(scene);
    $('scenePrompt').value = preview.prompt; $('scenePreview').hidden = false;
    notify(`ประกอบ Prompt แล้ว · ใช้ Master ${preview.references.length} ภาพ`);
  } catch (error) { notify(error.message, true); }
}
async function generateScene() {
  if (!checkEngine()) return;
  try {
    const scene = await saveCurrentScene();
    const promptOverride = $('scenePrompt').value || state.preview?.prompt || '';
    const result = await api(`${projectPath()}/scenes/${scene.id}/generate`, { method: 'POST', body: JSON.stringify({
      providerId: $('providerSelect').value, model: $('modelSelect').value, n: Number($('imageCount').value),
      promptOverride, negativePrompt: scene.negativePrompt
    }) });
    notify(`ส่งงานสร้างภาพฉากแล้ว · งาน ${result.job.id.slice(0, 8)}`);
    await refreshCurrentProject(); fillScene(state.project.scenes.find(row => row.id === scene.id)); schedulePolling();
  } catch (error) { notify(error.message, true); }
}
function renderSceneResults(scene) {
  const box = $('sceneResults'); box.replaceChildren();
  for (const job of jobFor('scene', scene.id).slice(0, 3)) {
    if (job.status === 'running') box.append(node('p', 'status-chip', 'กำลังสร้างภาพฉาก…'));
    else if (job.status === 'error') box.append(node('p', 'status-chip error', `สร้างภาพไม่สำเร็จ: ${job.error}`));
  }
  for (const result of [...(scene.results || [])].reverse()) {
    const item = node('div', 'image-option'), img = node('img'); img.src = mediaUrl(result.mediaId); img.alt = scene.name;
    item.append(img, node('small', '', `ผลงานฉาก · ${new Date(result.createdAt).toLocaleDateString('th-TH')}`));
    const link = node('a'); link.href = `${mediaUrl(result.mediaId)}?download=1`; link.textContent = 'ดาวน์โหลด'; link.download = ''; item.append(link); box.append(item);
  }
}
function renderGallery() {
  const box = $('galleryGrid'); box.replaceChildren();
  const media = [...state.project.media].sort((a,b) => b.createdAt-a.createdAt);
  if (!media.length) { box.append(node('div', 'empty-state', 'ยังไม่มีภาพในโปรเจกต์')); return; }
  for (const image of media) {
    const item = node('article', 'gallery-item'), img = node('img'); img.src = mediaUrl(image.id); img.alt = image.role;
    const owner = image.ownerType === 'asset' ? state.project.assets.find(asset => asset.id === image.ownerId)?.name : state.project.scenes.find(scene => scene.id === image.ownerId)?.name;
    item.append(img, node('strong', '', owner || 'ภาพในโปรเจกต์'), node('small', '', image.role === 'candidate' ? 'ภาพทดลอง' : image.role === 'scene-result' ? 'ผลลัพธ์ฉาก' : image.role));
    const link = node('a'); link.href = `${mediaUrl(image.id)}?download=1`; link.textContent = 'เปิด / ดาวน์โหลด'; link.download = ''; item.append(link); box.append(item);
  }
}
function schedulePolling() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  const hasRunning = state.project?.jobs?.some(job => job.status === 'running');
  if (!hasRunning) return;
  state.pollTimer = setTimeout(async () => {
    if (window.AdminLock.leaving) return;
    try { await refreshCurrentProject(); } catch { /* next user refresh remains available */ }
    schedulePolling();
  }, 2500);
}
function openProjectDialog() {
  $('newProjectError').textContent = '';
  $('projectDialog').showModal();
  $('newProjectName').focus();
}
$('newProjectBtn').addEventListener('click', openProjectDialog);
$('welcomeCreate').addEventListener('click', openProjectDialog);
$('cancelProject').onclick = () => $('projectDialog').close();
$('projectDialog').addEventListener('cancel', event => {
  if ($('createProjectSubmit').disabled) event.preventDefault();
});
$('newProjectForm').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('createProjectSubmit').disabled) return;
  const name = $('newProjectName').value.trim();
  if (!name) { $('newProjectName').focus(); $('newProjectError').textContent = 'กรุณากรอกชื่อเรื่อง'; return; }
  $('createProjectSubmit').disabled = true;
  $('cancelProject').disabled = true;
  $('newProjectError').textContent = '';
  try {
    const result = await api('manga/projects', { method: 'POST', body: JSON.stringify({ name, summary: $('newProjectSummary').value.trim() }) });
    $('newProjectForm').reset();
    $('projectDialog').close();
    setProjectRail(false);
    state.showArchivedProjects = false;
    await loadProjects(result.project.id);
    $('projectTitle').focus();
    notify('สร้างโปรเจกต์ใหม่แล้ว');
  } catch (error) {
    if ($('projectDialog').open) $('newProjectError').textContent = error.message;
    else notify(error.message, true);
  } finally {
    $('createProjectSubmit').disabled = false;
    $('cancelProject').disabled = false;
  }
});
$('saveProject').addEventListener('click', async () => {
  try {
    await api(projectPath(), { method: 'PATCH', body: JSON.stringify({ summary: $('projectSummaryInput').value, styleName: $('styleName').value, stylePrompt: $('stylePrompt').value, negativePrompt: $('projectNegative').value }) });
    await refreshCurrentProject(); notify('บันทึกแนวทางภาพแล้ว');
  } catch (error) { notify(error.message, true); }
});
$('archiveProject').addEventListener('click', async () => {
  if (!state.project) return;
  const archived = !!state.project.archivedAt;
  const action = archived ? 'restore' : 'archive';
  if (!(await confirmAction(`${archived ? 'เรียกคืน' : 'เก็บถาวร'}โปรเจกต์ “${state.project.name}”? ข้อมูลและภาพจะไม่ถูกลบ`))) return;
  try { await api(`${projectPath()}/${action}`, { method: 'POST' }); state.project = null; state.showArchivedProjects = false; await loadProjects(); notify(archived ? 'เรียกคืนโปรเจกต์แล้ว' : 'เก็บโปรเจกต์เข้าคลังถาวรแล้ว'); }
  catch (error) { notify(error.message, true); }
});
$('toggleArchivedProjects').addEventListener('click', async () => { state.showArchivedProjects = !state.showArchivedProjects; state.project = null; await loadProjects(); });
$('toggleArchivedAssets').addEventListener('click', () => { state.showArchivedAssets = !state.showArchivedAssets; renderAssets(); });
$('projectSearch').addEventListener('input', renderProjectList);
$('assetFilter').addEventListener('change', renderAssets);
$('assetForm').addEventListener('submit', saveAsset);
$('assetCancelEdit').addEventListener('click', clearAssetForm);
$('assetKind').addEventListener('change', () => { $('outfitsLabel').hidden = $('assetKind').value !== 'character'; });
$('newScene').addEventListener('click', () => { resetSceneForm(); renderScenes(); $('sceneName').focus(); });
$('sceneForm').addEventListener('submit', saveScene);
$('previewScene').addEventListener('click', previewScene);
$('generateScene').addEventListener('click', generateScene);
init();
