// Manga Studio: private, durable project/asset/scene storage layered over the existing Studio image service.
import fs from 'node:fs';
import { scopedMap, materializeMedia, removedMediaFile } from '../runtime/worker-runtime.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STUDIO_LIMITS, MEDIA_EXT, sniffMedia, classifyMediaModel } from '../../public/studio-utils.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const ASSET_KINDS = new Set(['character', 'location', 'prop']);
const MAX_PROJECTS = 80, MAX_ASSETS = 300, MAX_SCENES = 500, MAX_JOBS = 1000;
const MAX_MEDIA_PER_OWNER = 1000, MAX_MEDIA_BYTES_PER_OWNER = 2 * 1024 * 1024 * 1024;
const MAX_NAME = 120, MAX_DESCRIPTION = 4000, MAX_PROMPT = STUDIO_LIMITS.maxPromptChars;
const MAX_IMAGE_BYTES = STUDIO_LIMITS.maxUploadBytes;
const clip = (value, max) => String(value ?? '').trim().slice(0, max);
const now = () => Date.now();
const id = () => crypto.randomUUID();
const textList = (value, maxItems = 20, maxChars = 300) => (Array.isArray(value) ? value : [])
  .slice(0, maxItems).map(item => typeof item === 'string' ? clip(item, maxChars) : '').filter(Boolean);

export class MangaError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function requiredText(value, label, max = MAX_NAME) {
  const result = clip(value, max);
  if (!result) throw new MangaError(`กรุณาระบุ${label}`);
  return result;
}
function optionalText(value, max = MAX_DESCRIPTION) { return clip(value, max); }
function ensureId(value, label = 'รหัส') {
  const result = String(value ?? '');
  if (!UUID_RE.test(result)) throw new MangaError(`${label}ไม่ถูกต้อง`);
  return result;
}
function uniqueStrings(values, max = 20) { return [...new Set((Array.isArray(values) ? values : []).map(v => String(v || '')).filter(Boolean))].slice(0, max); }
function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on supported filesystems */ }
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* no temporary file */ }
    throw error;
  }
}

export function createMangaStore({ dataDir }) {
  const root = path.join(dataDir, 'manga');
  const owners = scopedMap();
  const ownerDir = login => path.join(root, crypto.createHash('sha256').update(String(login)).digest('hex').slice(0, 32));
  const mediaDir = (entry, projectId) => path.join(entry.dir, 'projects', ensureId(projectId, 'รหัสโปรเจกต์'), 'media');

  function migrate(raw) {
    const state = raw && typeof raw === 'object' ? raw : {};
    const projects = Array.isArray(state.projects) ? state.projects : [];
    return { schemaVersion: 1, projects: projects.filter(p => p && typeof p === 'object').map(project => ({
      ...project,
      assets: Array.isArray(project.assets) ? project.assets : [],
      scenes: Array.isArray(project.scenes) ? project.scenes : [],
      jobs: Array.isArray(project.jobs) ? project.jobs : [],
      media: Array.isArray(project.media) ? project.media : []
    })) };
  }
  function load(login) {
    const owner = String(login || '');
    if (!owner) throw new MangaError('ไม่พบผู้ใช้ที่เข้าสู่ระบบ', 401);
    if (owners.has(owner)) return owners.get(owner);
    const dir = ownerDir(owner), file = path.join(dir, 'state.json');
    let state = migrate({});
    try { state = migrate(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (error) {
      if (error?.code !== 'ENOENT') throw new MangaError('อ่านคลัง Manga Studio ไม่สำเร็จ', 500);
    }
    const entry = { dir, file, state };
    owners.set(owner, entry);
    return entry;
  }
  function persist(entry) { atomicWrite(entry.file, JSON.stringify(entry.state)); }
  function findProject(entry, projectId, { includeArchived = true } = {}) {
    ensureId(projectId, 'รหัสโปรเจกต์');
    const project = entry.state.projects.find(row => row.id === projectId);
    if (!project || (!includeArchived && project.archivedAt)) throw new MangaError('ไม่พบโปรเจกต์นี้', 404);
    return project;
  }
  function findAsset(project, assetId, kind = null, { includeArchived = false } = {}) {
    ensureId(assetId, 'รหัส Asset');
    const asset = project.assets.find(row => row.id === assetId && (!kind || row.kind === kind));
    if (!asset || (!includeArchived && asset.archivedAt)) throw new MangaError('ไม่พบ Asset นี้', 404);
    return asset;
  }
  function findScene(project, sceneId) {
    ensureId(sceneId, 'รหัสฉาก');
    const scene = project.scenes.find(row => row.id === sceneId);
    if (!scene) throw new MangaError('ไม่พบฉากนี้', 404);
    return scene;
  }
  function listProjects(login, { archivedOnly = false } = {}) {
    return structuredClone(load(login).state.projects.filter(project => archivedOnly ? !!project.archivedAt : !project.archivedAt)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)));
  }
  function createProject(login, input = {}) {
    const entry = load(login);
    if (entry.state.projects.length >= MAX_PROJECTS) throw new MangaError(`สร้างได้สูงสุด ${MAX_PROJECTS} โปรเจกต์`, 400);
    const stamp = now();
    const project = {
      id: id(), name: requiredText(input.name, 'ชื่อเรื่อง'), summary: optionalText(input.summary, 1200),
      styleName: optionalText(input.styleName, 120), stylePrompt: optionalText(input.stylePrompt, 3000),
      negativePrompt: optionalText(input.negativePrompt, 2000), assets: [], scenes: [], jobs: [], media: [],
      createdAt: stamp, updatedAt: stamp, archivedAt: null
    };
    entry.state.projects.push(project); persist(entry);
    return structuredClone(project);
  }
  function updateProject(login, projectId, input = {}) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    for (const key of ['name', 'summary', 'styleName', 'stylePrompt', 'negativePrompt']) {
      if (input[key] === undefined) continue;
      const max = key === 'name' ? MAX_NAME : key === 'summary' ? 1200 : key === 'styleName' ? 120 : key === 'stylePrompt' ? 3000 : 2000;
      const value = optionalText(input[key], max);
      if (key === 'name' && !value) throw new MangaError('ชื่อเรื่องห้ามว่าง');
      project[key] = value;
    }
    project.updatedAt = now(); persist(entry);
    return structuredClone(project);
  }
  function archiveProject(login, projectId) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    project.archivedAt = now(); project.updatedAt = project.archivedAt; persist(entry);
    return structuredClone(project);
  }
  function restoreProject(login, projectId) {
    const entry = load(login), project = findProject(entry, projectId);
    project.archivedAt = null; project.updatedAt = now(); persist(entry);
    return structuredClone(project);
  }
  function createAsset(login, projectId, input = {}) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    if (project.assets.length >= MAX_ASSETS) throw new MangaError(`โปรเจกต์นี้มี Asset ครบ ${MAX_ASSETS} รายการแล้ว`);
    const kind = String(input.kind || '');
    if (!ASSET_KINDS.has(kind)) throw new MangaError('ชนิด Asset ต้องเป็น character, location หรือ prop');
    const stamp = now();
    const asset = {
      id: id(), kind, name: requiredText(input.name, 'ชื่อ Asset'),
      description: optionalText(input.description, 2500), lockedTraits: optionalText(input.lockedTraits, 1800),
      prompt: optionalText(input.prompt, 4000), negativePrompt: optionalText(input.negativePrompt, 1500),
      outfits: kind === 'character' ? normalizeOutfits(input.outfits) : [],
      candidates: [], masterVersions: [], activeMasterVersionId: null,
      createdAt: stamp, updatedAt: stamp, archivedAt: null
    };
    project.assets.push(asset); project.updatedAt = stamp; persist(entry);
    return structuredClone(asset);
  }
  function normalizeOutfits(value) {
    return (Array.isArray(value) ? value : []).slice(0, 30).map(row => ({
      id: UUID_RE.test(String(row?.id || '')) ? String(row.id) : id(),
      name: clip(row?.name, 80), description: clip(row?.description, 500), prompt: clip(row?.prompt, 800)
    })).filter(row => row.name);
  }
  function updateAsset(login, projectId, assetId, input = {}) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const asset = findAsset(project, assetId);
    for (const key of ['name', 'description', 'lockedTraits', 'prompt', 'negativePrompt']) {
      if (input[key] === undefined) continue;
      const max = key === 'name' ? MAX_NAME : key === 'description' ? 2500 : key === 'lockedTraits' ? 1800 : key === 'prompt' ? 4000 : 1500;
      const value = optionalText(input[key], max);
      if (key === 'name' && !value) throw new MangaError('ชื่อ Asset ห้ามว่าง');
      asset[key] = value;
    }
    if (input.outfits !== undefined && asset.kind === 'character') asset.outfits = normalizeOutfits(input.outfits);
    asset.updatedAt = now(); project.updatedAt = asset.updatedAt; persist(entry);
    return structuredClone(asset);
  }
  function archiveAsset(login, projectId, assetId) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const asset = findAsset(project, assetId, null, { includeArchived: false });
    const inUse = project.scenes.some(scene => scene.locationAssetId === asset.id || (scene.characters || []).some(row => row.assetId === asset.id) || (scene.propAssetIds || []).includes(asset.id));
    if (inUse) throw new MangaError('Asset นี้ยังถูกใช้อยู่ในฉาก กรุณานำออกจากฉากก่อนเก็บถาวร', 409);
    asset.archivedAt = now(); asset.updatedAt = asset.archivedAt; project.updatedAt = asset.updatedAt; persist(entry);
    return structuredClone(asset);
  }
  function restoreAsset(login, projectId, assetId) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const asset = findAsset(project, assetId, null, { includeArchived: true });
    asset.archivedAt = null; asset.updatedAt = now(); project.updatedAt = asset.updatedAt; persist(entry);
    return structuredClone(asset);
  }
  function createScene(login, projectId, input = {}) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    if (project.scenes.length >= MAX_SCENES) throw new MangaError(`โปรเจกต์นี้มีฉากครบ ${MAX_SCENES} ฉากแล้ว`);
    const stamp = now();
    const scene = normalizeScene(project, {
      id: id(), name: input.name || 'ฉากใหม่', ...input,
      results: [], createdAt: stamp, updatedAt: stamp
    });
    project.scenes.push(scene); project.updatedAt = stamp; persist(entry);
    return structuredClone(scene);
  }
  function normalizeScene(project, input, previous = {}) {
    const locationAssetId = input.locationAssetId ? ensureId(input.locationAssetId, 'รหัสสถานที่') : '';
    if (locationAssetId) findAsset(project, locationAssetId, 'location');
    const characters = (Array.isArray(input.characters) ? input.characters : []).slice(0, 10).map(row => {
      const asset = findAsset(project, row?.assetId, 'character');
      const outfitId = String(row?.outfitId || '');
      const outfit = outfitId ? asset.outfits.find(item => item.id === outfitId) : null;
      if (outfitId && !outfit) throw new MangaError(`ไม่พบชุดที่เลือกของ ${asset.name}`);
      return {
        assetId: asset.id, action: clip(row?.action, 800), position: clip(row?.position, 120),
        expression: clip(row?.expression, 120), gaze: clip(row?.gaze, 120), pose: clip(row?.pose, 180),
        outfitId, outfitText: clip(row?.outfitText, 240)
      };
    });
    const propAssetIds = uniqueStrings(input.propAssetIds, 20).map(assetId => findAsset(project, assetId, 'prop').id);
    return {
      ...previous, id: input.id || previous.id || id(), name: requiredText(input.name, 'ชื่อฉาก'),
      description: clip(input.description, 1200), locationAssetId, locationDescription: clip(input.locationDescription, 1200),
      locationVariation: clip(input.locationVariation, 1000), characters, propAssetIds,
      time: clip(input.time, 120), lighting: clip(input.lighting, 240), weather: clip(input.weather, 180),
      mood: clip(input.mood, 240), camera: clip(input.camera, 180), framing: clip(input.framing, 180),
      composition: clip(input.composition, 500), negativePrompt: clip(input.negativePrompt, 1500),
      promptOverride: clip(input.promptOverride, MAX_PROMPT), results: Array.isArray(previous.results) ? previous.results : [],
      createdAt: previous.createdAt || input.createdAt || now(), updatedAt: now()
    };
  }
  function updateScene(login, projectId, sceneId, input = {}) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const scene = findScene(project, sceneId);
    Object.assign(scene, normalizeScene(project, { ...scene, ...input, id: scene.id }, scene));
    project.updatedAt = scene.updatedAt; persist(entry);
    return structuredClone(scene);
  }
  function addMedia(entry, project, buffer, mime, { role, ownerType, ownerId } = {}) {
    if (!IMAGE_MIMES.has(mime) || sniffMedia(buffer) !== mime) throw new MangaError('ไฟล์ภาพไม่ถูกต้องหรือชนิดภาพไม่รองรับ');
    if (buffer.length > MAX_IMAGE_BYTES) throw new MangaError(`ภาพต้องมีขนาดไม่เกิน ${Math.round(MAX_IMAGE_BYTES / 1048576)} MB`, 413);
    const usage = entry.state.projects.reduce((total, row) => ({ count: total.count + row.media.length, bytes: total.bytes + row.media.reduce((sum, item) => sum + (Number(item.size) || 0), 0) }), { count: 0, bytes: 0 });
    if (usage.count >= MAX_MEDIA_PER_OWNER || usage.bytes + buffer.length > MAX_MEDIA_BYTES_PER_OWNER) throw new MangaError('พื้นที่ Manga Studio ถึงขีดจำกัดของบัญชีแล้ว กรุณาเก็บสำรองและจัดการคลังภาพก่อน', 413);
    const mediaId = id(), file = path.join(mediaDir(entry, project.id), `${mediaId}.${EXT[mime]}`);
    atomicWrite(file, buffer);
    const media = { id: mediaId, mime, size: buffer.length, role: String(role || 'result'), ownerType: String(ownerType || ''), ownerId: String(ownerId || ''), createdAt: now() };
    project.media.push(media);
    return media;
  }
  function removeMediaFile(entry, project, media) {
    if (!project || !media || !UUID_RE.test(media.id) || !EXT[media.mime]) return;
    const file=path.join(mediaDir(entry, project.id), `${media.id}.${EXT[media.mime]}`);
    removedMediaFile(file);
    try { fs.unlinkSync(file); } catch { /* already absent */ }
  }
  function mediaFile(login, projectId, mediaId, includeStored=false) {
    const entry = load(login), project = findProject(entry, projectId);
    ensureId(mediaId, 'รหัสภาพ');
    const media = project.media.find(row => row.id === mediaId);
    if (!media || !EXT[media.mime]) return null;
    const file = path.join(mediaDir(entry, project.id), `${media.id}.${EXT[media.mime]}`);
    return includeStored || fs.existsSync(file) ? { file, mime: media.mime, size: media.size, id: media.id } : null;
  }
  async function openMedia(login,projectId,mediaId) {
    const stored=mediaFile(login,projectId,mediaId,true);
    if (!stored) return null;
    await materializeMedia(stored.file);
    return fs.existsSync(stored.file) ? stored : null;
  }
  function masterFor(asset) {
    if (!asset?.activeMasterVersionId) return null;
    return asset.masterVersions.find(version => version.id === asset.activeMasterVersionId) || null;
  }
  function previewScene(login, projectId, sceneId) {
    const entry = load(login), project = findProject(entry, projectId), scene = findScene(project, sceneId);
    return buildScenePrompt(project, scene, project.assets);
  }
  function createJob(login, projectId, targetType, targetId, prompt, provider, model, imageCount) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const job = { id: id(), targetType, targetId, status: 'running', prompt, provider: clip(provider?.name || provider?.type || '', 80), model: clip(model, 160), imageCount, mediaIds: [], error: '', studioItemId: '', createdAt: now(), finishedAt: null };
    project.jobs.push(job);
    if (project.jobs.length > MAX_JOBS) project.jobs.splice(0, project.jobs.length - MAX_JOBS);
    project.updatedAt = job.createdAt; persist(entry);
    return structuredClone(job);
  }
  function settleJob(login, projectId, jobId, item, studio) {
    const entry = load(login), project = findProject(entry, projectId), job = project.jobs.find(row => row.id === jobId);
    if (!job) return;
    job.finishedAt = now();
    if (item?.status !== 'done') {
      job.status = 'error'; job.error = clip(item?.error || 'การสร้างภาพไม่สำเร็จ', 700);
      project.updatedAt = job.finishedAt; persist(entry); return;
    }
    const target = job.targetType === 'asset'
      ? findAsset(project, job.targetId, null, { includeArchived: true })
      : findScene(project, job.targetId);
    const added = [];
    try {
      for (const output of Array.isArray(item.outputs) ? item.outputs : []) {
        const source = studio.media(login, output.id);
        if (!source) throw new MangaError('ไม่พบภาพผลลัพธ์จาก Studio adapter', 502);
        const buffer = fs.readFileSync(source.file);
        added.push(addMedia(entry, project, buffer, source.mime, {
          role: job.targetType === 'asset' ? 'candidate' : 'scene-result',
          ownerType: job.targetType, ownerId: job.targetId
        }));
      }
      if (!added.length) throw new MangaError('Provider ไม่ส่งภาพกลับมา', 502);
      if (job.targetType === 'asset') {
        target.candidates.push(...added.map(media => ({ id: id(), mediaId: media.id, mime: media.mime, prompt: job.prompt, createdAt: media.createdAt })));
        target.updatedAt = job.finishedAt;
      } else {
        target.results.push(...added.map(media => ({ id: id(), mediaId: media.id, mime: media.mime, prompt: job.prompt, createdAt: media.createdAt })));
        target.updatedAt = job.finishedAt;
      }
      job.mediaIds = added.map(media => media.id); job.status = 'done'; job.error = '';
      project.updatedAt = job.finishedAt; persist(entry);
    } catch (error) {
      for (const media of added) { removeMediaFile(entry, project, media); project.media = project.media.filter(row => row.id !== media.id); }
      job.status = 'error'; job.error = clip(error?.message || 'บันทึกภาพลง Manga Studio ไม่สำเร็จ', 700);
      project.updatedAt = job.finishedAt;
      try { persist(entry); } catch { /* keep the original completion error */ }
    }
  }
  function findReferences(project, scene) {
    const refs = [], seen = new Set();
    const add = (asset, role) => {
      const master = masterFor(asset);
      if (!master || seen.has(master.mediaId)) return;
      const media = project.media.find(row => row.id === master.mediaId);
      if (!media) return;
      seen.add(master.mediaId);
      refs.push({ assetId: asset.id, assetName: asset.name, kind: asset.kind, role, mediaId: media.id, versionId: master.id, mime: media.mime });
    };
    if (scene.locationAssetId) add(findAsset(project, scene.locationAssetId, 'location'), 'สถานที่');
    for (const row of scene.characters) add(findAsset(project, row.assetId, 'character'), 'ตัวละคร');
    for (const propId of scene.propAssetIds) add(findAsset(project, propId, 'prop'), 'สิ่งของ');
    if (refs.length > STUDIO_LIMITS.maxRefs) throw new MangaError(`เลือกภาพ Master ${refs.length} ภาพ เกินขีดจำกัด Studio ${STUDIO_LIMITS.maxRefs} ภาพ`, 400);
    return refs;
  }
  async function dispatchGeneration(login, projectId, targetType, targetId, prompt, negativePrompt, body, studio) {
    if (!studio || typeof studio.generate !== 'function' || typeof studio.upload !== 'function') throw new MangaError('ระบบสร้างภาพเดิมยังไม่พร้อม', 503);
    const providerId = clip(body.providerId, 80), model = clip(body.model, 160);
    if (!providerId || !model) throw new MangaError('เลือก Provider และโมเดลภาพก่อน');
    const settings = await body.loadSettings(login);
    const source = (settings.providers || []).find(provider => provider.id === providerId);
    if (!source) throw new MangaError('ไม่พบ Provider ที่เลือกในระบบเดิม', 404);
    if (classifyMediaModel(model, source.studioModelKinds || {}) !== 'image') throw new MangaError('โมเดลที่เลือกไม่ได้ถูกจัดเป็นโมเดลสร้างภาพ', 400);
    const provider = { id: source.id, name: source.name, type: source.type, baseUrl: source.baseUrl };
    const n = Math.max(1, Math.min(Math.trunc(Number(body.n) || 1), STUDIO_LIMITS.maxImagesPerRequest));
    const refs = Array.isArray(body.references) ? body.references : [];
    if (refs.length > STUDIO_LIMITS.maxRefs) throw new MangaError(`แนบภาพอ้างอิงได้สูงสุด ${STUDIO_LIMITS.maxRefs} ภาพ`, 400);
    const ownerEntry = load(login);
    const usage = ownerEntry.state.projects.reduce((total, row) => ({ count: total.count + row.media.length, bytes: total.bytes + row.media.reduce((sum, item) => sum + (Number(item.size) || 0), 0) }), { count: 0, bytes: 0 });
    if (usage.count + n > MAX_MEDIA_PER_OWNER || usage.bytes >= MAX_MEDIA_BYTES_PER_OWNER) throw new MangaError('พื้นที่ Manga Studio ใกล้ถึงขีดจำกัดแล้ว กรุณาจัดการคลังภาพก่อนสร้างงานใหม่', 413);
    const job = createJob(login, projectId, targetType, targetId, prompt, provider, model, n);
    const uploadedRefs = [];
    try {
      for (const ref of refs) {
        const file = await openMedia(login, projectId, ref.mediaId);
        if (!file || !IMAGE_MIMES.has(file.mime)) throw new MangaError('ภาพอ้างอิงไม่อยู่ในโปรเจกต์นี้หรือไฟล์เสียหาย', 404);
        const buffer = fs.readFileSync(file.file);
        const uploaded = studio.upload(login, { name: `${ref.assetName || 'manga-reference'}.${EXT[file.mime]}`, slot: 'reference', data: `data:${file.mime};base64,${buffer.toString('base64')}` });
        uploadedRefs.push(uploaded.id);
      }
      const item = await studio.generate(login, {
        kind: 'image', prompt, provider, model, refIds: uploadedRefs, n,
        aspect: body.aspect || 'auto', negative: negativePrompt || '',
        steps: body.steps, cfg: body.cfg, seed: body.seed, size: body.size
      }, {
        ephemeral: true,
        onSettled: ({ item: settled }) => {
          try { settleJob(login, projectId, job.id, settled, studio); }
          finally { try { studio.finalizeMangaJob?.(login, settled.id); } catch { /* Manga copy is already owned separately */ } }
        }
      });
      const entry = load(login), project = findProject(entry, projectId), savedJob = project.jobs.find(row => row.id === job.id);
      if (savedJob) { savedJob.studioItemId = item.id; persist(entry); }
      return { job: structuredClone(savedJob || job) };
    } catch (error) {
      const entry = load(login), project = findProject(entry, projectId), savedJob = project.jobs.find(row => row.id === job.id);
      if (savedJob && savedJob.status === 'running') {
        savedJob.status = 'error'; savedJob.error = clip(error?.message || 'ส่งงานสร้างภาพไม่สำเร็จ', 700); savedJob.finishedAt = now();
        project.updatedAt = savedJob.finishedAt; persist(entry);
      }
      try { studio.discardMangaUploads?.(login, uploadedRefs); } catch { /* do not hide the original generation error */ }
      throw error;
    }
  }
  function generateAsset(login, projectId, assetId, body, deps) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const asset = findAsset(project, assetId);
    const prompt = buildAssetPrompt(project, asset, body.prompt ?? asset.prompt);
    if (!prompt || prompt.length > MAX_PROMPT) throw new MangaError(`พรอมต์สร้างภาพต้องมีความยาวไม่เกิน ${MAX_PROMPT} ตัวอักษร`);
    const negativePrompt = [project.negativePrompt, body.negativePrompt ?? asset.negativePrompt].map(value => optionalText(value, 2000)).filter(Boolean).join('\n').slice(0, 4000);
    return dispatchGeneration(login, projectId, 'asset', assetId, prompt, negativePrompt, { ...body, loadSettings: deps.loadSettings }, deps.studio);
  }
  function generateScene(login, projectId, sceneId, body, deps) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const scene = findScene(project, sceneId);
    const preview = buildScenePrompt(project, scene, project.assets);
    const refs = findReferences(project, scene);
    const prompt = body.promptOverride === undefined ? (scene.promptOverride || preview.prompt) : optionalText(body.promptOverride, MAX_PROMPT);
    if (!prompt) throw new MangaError('พรอมต์ฉากว่าง');
    if (prompt.length > MAX_PROMPT) throw new MangaError(`พรอมต์ยาวเกิน ${MAX_PROMPT} ตัวอักษร`);
    const negativePrompt = [preview.negativePrompt, optionalText(body.negativePrompt, 1500)].filter(Boolean).join('\n').slice(0, 4000);
    scene.promptOverride = body.promptOverride === undefined ? scene.promptOverride : prompt;
    persist(entry);
    return dispatchGeneration(login, projectId, 'scene', sceneId, prompt, negativePrompt, { ...body, references: refs, loadSettings: deps.loadSettings }, deps.studio);
  }
  function approveMaster(login, projectId, assetId, candidateId) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const asset = findAsset(project, assetId);
    ensureId(candidateId, 'รหัสภาพทดลอง');
    const candidate = asset.candidates.find(row => row.id === candidateId);
    if (!candidate || !project.media.some(row => row.id === candidate.mediaId)) throw new MangaError('ไม่พบภาพทดลองนี้', 404);
    const version = { id: id(), mediaId: candidate.mediaId, mime: candidate.mime, prompt: candidate.prompt, createdAt: now(), approvedAt: now() };
    asset.masterVersions.push(version); asset.activeMasterVersionId = version.id;
    asset.updatedAt = now(); project.updatedAt = asset.updatedAt; persist(entry);
    return { asset: structuredClone(asset), master: structuredClone(version) };
  }
  function restoreMaster(login, projectId, assetId, versionId) {
    const entry = load(login), project = findProject(entry, projectId, { includeArchived: false });
    const asset = findAsset(project, assetId);
    ensureId(versionId, 'รหัส Master version');
    if (!asset.masterVersions.some(version => version.id === versionId)) throw new MangaError('ไม่พบ Master version นี้', 404);
    asset.activeMasterVersionId = versionId; asset.updatedAt = now(); project.updatedAt = asset.updatedAt; persist(entry);
    return structuredClone(asset);
  }
  function getProject(login, projectId) {
    const entry = load(login), project = findProject(entry, projectId);
    return structuredClone(project);
  }
  return {
    listProjects, createProject, updateProject, archiveProject, restoreProject, getProject,
    createAsset, updateAsset, archiveAsset, restoreAsset, createScene, updateScene,
    previewScene, generateAsset, generateScene, approveMaster, restoreMaster,
    mediaFile, openMedia, store: { load, persist }
  };
}

function masterFor(asset) {
  if (!asset?.activeMasterVersionId) return null;
  return asset.masterVersions.find(version => version.id === asset.activeMasterVersionId) || null;
}

export function buildAssetPrompt(project, asset, customPrompt = '') {
  const type = asset.kind === 'character' ? 'ตัวละคร' : asset.kind === 'location' ? 'สถานที่' : 'สิ่งของ';
  return [
    project.styleName ? `แนวทางภาพ: ${project.styleName}` : '',
    project.stylePrompt ? `สไตล์ภาพหลักของเรื่อง: ${project.stylePrompt}` : '',
    `สร้างภาพอ้างอิงสำหรับ${type} ${asset.name}`,
    asset.description ? `คำบรรยายคงที่: ${asset.description}` : '',
    asset.lockedTraits ? `ลักษณะที่ต้องคงเดิม: ${asset.lockedTraits}` : '',
    customPrompt ? `พรอมต์ภาพที่กำหนด: ${clip(customPrompt, 4000)}` : ''
  ].filter(Boolean).join('\n');
}

export function buildScenePrompt(project, scene, assets = []) {
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const lines = [];
  const add = value => {
    const text = clip(value, 3000).replace(/\s+/g, ' ');
    if (text && !lines.some(line => line.toLowerCase() === text.toLowerCase())) lines.push(text);
  };
  add(`สร้างภาพประกอบฉากจากเรื่อง ${project.name || ''}`);
  add(project.styleName ? `แนวทางภาพ: ${project.styleName}` : '');
  add(project.stylePrompt ? `สไตล์ภาพหลัก: ${project.stylePrompt}` : '');
  if (scene.locationAssetId) {
    const location = byId.get(scene.locationAssetId);
    if (location) {
      add(`สถานที่: ${location.name}`);
      add(`ลักษณะสถานที่ที่ต้องคงเดิม: ${location.description}`);
      add(`รายละเอียดเฉพาะฉากของสถานที่: ${scene.locationVariation}`);
    }
  } else add(`สถานที่เฉพาะฉาก: ${scene.locationDescription}`);
  if (scene.description) add(`คำอธิบายฉาก: ${scene.description}`);
  for (const row of scene.characters || []) {
    const character = byId.get(row.assetId);
    if (!character) continue;
    const outfit = character.outfits?.find(item => item.id === row.outfitId);
    add(`ตัวละคร ${character.name}: ${character.description}`);
    add(`ลักษณะประจำตัวที่ต้องล็อกไว้ของ ${character.name}: ${character.lockedTraits}`);
    add(`ชุดของ ${character.name}: ${outfit ? `${outfit.name} ${outfit.description} ${outfit.prompt}` : row.outfitText}`);
    add(`การกระทำเฉพาะฉากของ ${character.name}: ${row.action}`);
    add(`ตำแหน่งของ ${character.name} ในเฟรม: ${row.position}`);
    add(`สีหน้าและทิศทางสายตาของ ${character.name}: ${row.expression} ${row.gaze}`);
    add(`ท่าทางของ ${character.name}: ${row.pose}`);
  }
  for (const propId of scene.propAssetIds || []) {
    const prop = byId.get(propId);
    if (!prop) continue;
    add(`สิ่งของ ${prop.name}: ${prop.description}`);
    add(`รายละเอียดพรอมต์สิ่งของ ${prop.name}: ${prop.prompt}`);
  }
  add(`เวลา: ${scene.time}`); add(`แสง: ${scene.lighting}`); add(`สภาพอากาศ: ${scene.weather}`);
  add(`บรรยากาศ: ${scene.mood}`); add(`มุมกล้อง: ${scene.camera}`); add(`ระยะภาพ: ${scene.framing}`);
  add(`องค์ประกอบภาพ: ${scene.composition}`);
  add('คงลักษณะประจำตัวของตัวละครแต่ละคนตามคำอธิบายที่ล็อกไว้ การกระทำและสีหน้าเป็นคำสั่งเฉพาะฉาก ห้ามใช้แทนหรือเขียนทับรูปลักษณ์ประจำตัว');
  const references = collectPromptReferences(scene, assets, project.media || []);
  const warnings = collectPromptWarnings(scene, assets);
  if (references.length > STUDIO_LIMITS.maxRefs) warnings.push(`เลือกภาพอ้างอิง ${references.length} ภาพ เกินขีดจำกัด Studio ${STUDIO_LIMITS.maxRefs} ภาพ ต้องลดจำนวนก่อนสร้างงาน`);
  return {
    prompt: lines.join('\n'),
    negativePrompt: [project.negativePrompt, scene.negativePrompt].map(v => clip(v, 2000)).filter(Boolean).join('\n').slice(0, 4000),
    references, warnings
  };
}
function collectPromptReferences(scene, assets, media) {
  const byId = new Map(assets.map(asset => [asset.id, asset])), mediaIds = new Set(media.map(row => row.id));
  const selected = [];
  const add = (assetId, role) => {
    const asset = byId.get(assetId), master = masterFor(asset);
    if (!asset || !master || !mediaIds.has(master.mediaId) || selected.some(row => row.mediaId === master.mediaId)) return;
    selected.push({ assetId: asset.id, assetName: asset.name, kind: asset.kind, role, mediaId: master.mediaId, versionId: master.id });
  };
  if (scene.locationAssetId) add(scene.locationAssetId, 'สถานที่');
  for (const character of scene.characters || []) add(character.assetId, 'ตัวละคร');
  for (const propId of scene.propAssetIds || []) add(propId, 'สิ่งของ');
  return selected;
}
function collectPromptWarnings(scene, assets) {
  const byId = new Map(assets.map(asset => [asset.id, asset])), warnings = [];
  const names = [];
  if (scene.locationAssetId) names.push(byId.get(scene.locationAssetId));
  for (const row of scene.characters || []) names.push(byId.get(row.assetId));
  for (const id of scene.propAssetIds || []) names.push(byId.get(id));
  for (const asset of names.filter(Boolean)) if (!masterFor(asset)) warnings.push(`${asset.name}: ยังไม่มี Master ที่อนุมัติ จะใช้คำบรรยายข้อความเท่านั้น`);
  return warnings;
}

export function registerMangaRoutes(app, deps) {
  const service = createMangaStore({ dataDir: deps.dataDir });
  const error = (res, err) => res.status(Number.isInteger(err?.status) ? err.status : 400).json({ error: err?.message || 'เกิดข้อผิดพลาด' });
  const wrap = handler => async (req, res) => { try { res.set('Cache-Control', 'no-store'); await handler(req, res); } catch (err) { error(res, err); } };
  const project = req => service.getProject(req.login, req.params.projectId);
  app.get('/api/manga/projects', wrap((req, res) => res.json({ projects: service.listProjects(req.login, { archivedOnly: req.query?.archived === '1' }) })));
  app.post('/api/manga/projects', wrap((req, res) => res.status(201).json({ project: service.createProject(req.login, req.body || {}) })));
  app.get('/api/manga/projects/:projectId', wrap((req, res) => res.json({ project: project(req) })));
  app.patch('/api/manga/projects/:projectId', wrap((req, res) => res.json({ project: service.updateProject(req.login, req.params.projectId, req.body || {}) })));
  app.post('/api/manga/projects/:projectId/archive', wrap((req, res) => res.json({ project: service.archiveProject(req.login, req.params.projectId) })));
  app.post('/api/manga/projects/:projectId/restore', wrap((req, res) => res.json({ project: service.restoreProject(req.login, req.params.projectId) })));
  app.post('/api/manga/projects/:projectId/assets', wrap((req, res) => res.status(201).json({ asset: service.createAsset(req.login, req.params.projectId, req.body || {}) })));
  app.patch('/api/manga/projects/:projectId/assets/:assetId', wrap((req, res) => res.json({ asset: service.updateAsset(req.login, req.params.projectId, req.params.assetId, req.body || {}) })));
  app.post('/api/manga/projects/:projectId/assets/:assetId/archive', wrap((req, res) => res.json({ asset: service.archiveAsset(req.login, req.params.projectId, req.params.assetId) })));
  app.post('/api/manga/projects/:projectId/assets/:assetId/restore', wrap((req, res) => res.json({ asset: service.restoreAsset(req.login, req.params.projectId, req.params.assetId) })));
  app.post('/api/manga/projects/:projectId/assets/:assetId/generate', wrap(async (req, res) => {
    const result = await service.generateAsset(req.login, req.params.projectId, req.params.assetId, req.body || {}, { studio: deps.studio, loadSettings: deps.loadSettings });
    res.status(202).json(result);
  }));
  app.post('/api/manga/projects/:projectId/assets/:assetId/approve', wrap((req, res) => res.json(service.approveMaster(req.login, req.params.projectId, req.params.assetId, req.body?.candidateId))));
  app.post('/api/manga/projects/:projectId/assets/:assetId/restore-master', wrap((req, res) => res.json({ asset: service.restoreMaster(req.login, req.params.projectId, req.params.assetId, req.body?.versionId) })));
  app.post('/api/manga/projects/:projectId/scenes', wrap((req, res) => res.status(201).json({ scene: service.createScene(req.login, req.params.projectId, req.body || {}) })));
  app.patch('/api/manga/projects/:projectId/scenes/:sceneId', wrap((req, res) => res.json({ scene: service.updateScene(req.login, req.params.projectId, req.params.sceneId, req.body || {}) })));
  app.post('/api/manga/projects/:projectId/scenes/:sceneId/preview', wrap((req, res) => res.json(service.previewScene(req.login, req.params.projectId, req.params.sceneId))));
  app.post('/api/manga/projects/:projectId/scenes/:sceneId/generate', wrap(async (req, res) => {
    const result = await service.generateScene(req.login, req.params.projectId, req.params.sceneId, req.body || {}, { studio: deps.studio, loadSettings: deps.loadSettings });
    res.status(202).json(result);
  }));
  app.get('/api/manga/projects/:projectId/media/:mediaId', wrap(async (req, res) => {
    const media = await service.openMedia(req.login, req.params.projectId, req.params.mediaId);
    if (!media) return res.status(404).json({ error: 'ไม่พบภาพในโปรเจกต์นี้' });
    res.set({ 'Content-Type': media.mime, 'Content-Length': String(media.size), 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' });
    if (req.query.download === '1') res.attachment(`manga-${media.id.slice(0, 8)}.${EXT[media.mime]}`);
    res.sendFile(path.resolve(media.file), { dotfiles: 'deny' });
  }));
  return service;
}
