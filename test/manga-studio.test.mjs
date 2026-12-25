import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createMangaStore, buildAssetPrompt, buildScenePrompt, registerMangaRoutes } from '../src/studio/manga-studio.mjs';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const UUID = () => crypto.randomUUID();
function setup({ output = PNG, providers = [{ id: 'p1', name: 'test provider', type: 'openai', baseUrl: 'https://api.example.com/v1', models: ['gpt-image-1'] }] } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manga-test-'));
  const studioRoot = path.join(dataDir, 'fake-studio'); fs.mkdirSync(studioRoot, { recursive: true });
  const uploads = new Map(), generated = new Map(), calls = [];
  const studio = {
    upload(login, input) {
      const id = UUID(), raw = String(input.data).replace(/^data:[^,]*,/, ''), buffer = Buffer.from(raw, 'base64');
      const file = path.join(studioRoot, `${id}.png`); fs.writeFileSync(file, buffer); uploads.set(id, { file, buffer, login });
      return { id, mime: 'image/png' };
    },
    async generate(login, body, access) {
      const id = UUID(); calls.push({ login, body: structuredClone(body) });
      setTimeout(async () => {
        const outputId = UUID(), file = path.join(studioRoot, `${outputId}.png`);
        const buffer = typeof output === 'function' ? output(body) : output;
        fs.writeFileSync(file, buffer); generated.set(outputId, { id: outputId, file, mime: 'image/png', login });
        await access.onSettled({ item: { id, kind: 'image', status: 'done', outputs: [{ id: outputId, mime: 'image/png' }], error: '' } });
      }, 0);
      return { id, status: 'running' };
    },
    media(login, mediaId) {
      const row = generated.get(mediaId) || uploads.get(mediaId);
      return row?.login === login && fs.existsSync(row.file) ? { file: row.file, mime: 'image/png' } : null;
    },
    finalizeMangaJob(login, jobId) {
      for (const [id, row] of generated) if (row.login === login) { try { fs.unlinkSync(row.file); } catch {} generated.delete(id); }
      for (const [id, row] of uploads) if (row.login === login) { try { fs.unlinkSync(row.file); } catch {} uploads.delete(id); }
      return true;
    }
  };
  const service = createMangaStore({ dataDir });
  const deps = { studio, loadSettings: async () => ({ providers }) };
  return { dataDir, studioRoot, studio, service, deps, calls, uploads, generated };
}
async function waitJob(service, login, projectId, jobId) {
  for (let i = 0; i < 100; i++) {
    const project = service.getProject(login, projectId), job = project.jobs.find(row => row.id === jobId);
    if (job && job.status !== 'running') return { project, job };
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Manga generation did not settle');
}
async function createMaster(ctx, login, projectId, kind, name) {
  const asset = ctx.service.createAsset(login, projectId, { kind, name, description: `${name} fixed appearance`, lockedTraits: `${name} must remain recognizable`, prompt: `master image ${name}` });
  const { job } = await ctx.service.generateAsset(login, projectId, asset.id, { providerId: 'p1', model: 'gpt-image-1' }, ctx.deps);
  const { project } = await waitJob(ctx.service, login, projectId, job.id);
  const candidate = project.assets.find(row => row.id === asset.id).candidates[0];
  ctx.service.approveMaster(login, projectId, asset.id, candidate.id);
  return asset.id;
}

test('buildAssetPrompt combines project style and fixed asset identity before the custom generation prompt', () => {
  const prompt = buildAssetPrompt({ styleName: 'ink noir', stylePrompt: 'monochrome manga, fine hatching' }, {
    kind: 'character', name: 'Mira', description: 'shoulder-length black hair', lockedTraits: 'round glasses never change'
  }, 'standing pose, front view');
  assert.match(prompt, /แนวทางภาพ: ink noir/);
  assert.match(prompt, /สไตล์ภาพหลักของเรื่อง: monochrome manga/);
  assert.ok(prompt.indexOf('คำบรรยายคงที่:') < prompt.indexOf('พรอมต์ภาพที่กำหนด:'));
  assert.match(prompt, /ลักษณะที่ต้องคงเดิม: round glasses never change/);
});

test('buildScenePrompt keeps locked identity separate from scene action and orders style, place, characters, props and camera', () => {
  const project = { name: 'Moon Tale', stylePrompt: 'inked monochrome, cinematic shadows', negativePrompt: 'blurry' };
  const assets = [
    { id: 'loc', kind: 'location', name: 'Old station', description: 'arched glass roof', outfits: [] },
    { id: 'a', kind: 'character', name: 'Mira', description: 'shoulder-length black hair, round glasses', lockedTraits: 'keep black hair and round glasses', outfits: [{ id: 'o1', name: 'Travel', description: 'blue coat', prompt: 'brown satchel' }] },
    { id: 'b', kind: 'character', name: 'Ren', description: 'short silver hair, green eyes', lockedTraits: 'keep silver hair and green eyes', outfits: [] },
    { id: 'p', kind: 'prop', name: 'Letter', description: 'cream paper with red seal', prompt: 'wax seal' }
  ];
  const scene = {
    locationAssetId: 'loc', locationVariation: 'rain on the floor', description: 'they meet again',
    characters: [
      { assetId: 'a', outfitId: 'o1', action: 'holding a letter', position: 'left foreground', expression: 'surprised', gaze: 'looking at Ren', pose: 'standing' },
      { assetId: 'b', action: 'raising one hand', position: 'right background', expression: 'calm', gaze: 'looking forward', pose: 'leaning on a wall' }
    ], propAssetIds: ['p'], time: 'evening', lighting: 'warm backlight', weather: 'light rain', mood: 'quiet', camera: 'eye-level', framing: 'medium shot', composition: 'balanced frame', negativePrompt: 'extra fingers'
  };
  const result = buildScenePrompt(project, scene, assets);
  assert.ok(result.prompt.indexOf('สไตล์ภาพหลัก:') < result.prompt.indexOf('สถานที่:'));
  assert.ok(result.prompt.indexOf('สถานที่:') < result.prompt.indexOf('ตัวละคร Mira:'));
  assert.ok(result.prompt.indexOf('ตัวละคร Mira:') < result.prompt.indexOf('ตัวละคร Ren:'));
  assert.match(result.prompt, /ลักษณะประจำตัวที่ต้องล็อกไว้ของ Mira: keep black hair and round glasses/);
  assert.match(result.prompt, /การกระทำเฉพาะฉากของ Mira: holding a letter/);
  assert.match(result.prompt, /ตำแหน่งของ Ren ในเฟรม: right background/);
  assert.match(result.prompt, /ระยะภาพ: medium shot/);
  assert.match(result.negativePrompt, /blurry[\s\S]*extra fingers/);
});

test('project, asset, scene CRUD persists across store reload and isolates owners', () => {
  const ctx = setup();
  const project = ctx.service.createProject('admin-a', { name: 'Story', summary: 'A short tale' });
  const updated = ctx.service.updateProject('admin-a', project.id, { styleName: 'Noir', stylePrompt: 'black ink' });
  assert.equal(updated.styleName, 'Noir');
  const character = ctx.service.createAsset('admin-a', project.id, { kind: 'character', name: 'Mira', outfits: [{ name: 'School', description: 'uniform' }] });
  const changed = ctx.service.updateAsset('admin-a', project.id, character.id, { description: 'dark hair', lockedTraits: 'round glasses' });
  assert.equal(changed.description, 'dark hair');
  const location = ctx.service.createAsset('admin-a', project.id, { kind: 'location', name: 'Station' });
  const prop = ctx.service.createAsset('admin-a', project.id, { kind: 'prop', name: 'Letter' });
  const scene = ctx.service.createScene('admin-a', project.id, { name: 'Meeting', locationAssetId: location.id, characters: [{ assetId: character.id, action: 'waits' }], propAssetIds: [prop.id] });
  const updatedScene = ctx.service.updateScene('admin-a', project.id, scene.id, { name: 'Rainy meeting', weather: 'rain' });
  assert.equal(updatedScene.name, 'Rainy meeting');
  assert.throws(() => ctx.service.getProject('admin-b', project.id), /ไม่พบโปรเจกต์/);
  assert.throws(() => ctx.service.createScene('admin-a', project.id, { name: 'Wrong owner', characters: [{ assetId: UUID() }] }), /ไม่พบ Asset/);
  const reloaded = createMangaStore({ dataDir: ctx.dataDir });
  const restored = reloaded.getProject('admin-a', project.id);
  assert.equal(restored.assets.length, 3);
  assert.equal(restored.scenes[0].name, 'Rainy meeting');
  assert.equal(reloaded.listProjects('admin-a').length, 1);
  reloaded.archiveProject('admin-a', project.id);
  assert.equal(reloaded.listProjects('admin-a').length, 0);
  assert.equal(reloaded.listProjects('admin-a', { archivedOnly: true }).length, 1);
  assert.equal(reloaded.getProject('admin-a', project.id).assets.length, 3, 'archive preserves the project and its assets');
  reloaded.restoreProject('admin-a', project.id);
  assert.equal(reloaded.listProjects('admin-a').length, 1, 'archived projects can be restored');
  assert.throws(() => reloaded.archiveAsset('admin-a', project.id, character.id), /ยังถูกใช้อยู่ในฉาก/);
  const spare = reloaded.createAsset('admin-a', project.id, { kind: 'prop', name: 'Unused key' });
  reloaded.archiveAsset('admin-a', project.id, spare.id);
  assert.equal(reloaded.getProject('admin-a', project.id).assets.find(row => row.id === spare.id).archivedAt > 0, true);
  reloaded.restoreAsset('admin-a', project.id, spare.id);
  assert.equal(reloaded.getProject('admin-a', project.id).assets.find(row => row.id === spare.id).archivedAt, null);
});

test('only approved master images are included in scene reference previews and Studio receives only those references', async () => {
  const ctx = setup();
  const project = ctx.service.createProject('admin', { name: 'References', stylePrompt: 'graphic novel' });
  const locationId = await createMaster(ctx, 'admin', project.id, 'location', 'Station');
  const miraId = await createMaster(ctx, 'admin', project.id, 'character', 'Mira');
  const ren = ctx.service.createAsset('admin', project.id, { kind: 'character', name: 'Ren', description: 'silver hair', prompt: 'test' });
  const scene = ctx.service.createScene('admin', project.id, { name: 'Meeting', locationAssetId: locationId, characters: [{ assetId: miraId, action: 'waves' }, { assetId: ren.id, action: 'waits' }] });
  const preview = ctx.service.previewScene('admin', project.id, scene.id);
  assert.equal(preview.references.length, 2);
  assert.deepEqual(preview.references.map(ref => ref.assetName), ['Station', 'Mira']);
  assert.ok(preview.warnings.some(warning => warning.includes('Ren')));
  const { job } = await ctx.service.generateScene('admin', project.id, scene.id, { providerId: 'p1', model: 'gpt-image-1' }, ctx.deps);
  assert.equal(ctx.calls.at(-1).body.refIds.length, 2);
  const { project: completed, job: done } = await waitJob(ctx.service, 'admin', project.id, job.id);
  assert.equal(done.status, 'done');
  assert.equal(completed.scenes[0].results.length, 1);
  assert.equal(ctx.generated.size, 0, 'temporary Studio job media is cleaned after Manga has copied it');
  const savedMediaId = completed.scenes[0].results[0].mediaId;
  const savedMedia = ctx.service.mediaFile('admin', project.id, savedMediaId);
  assert.ok(savedMedia && fs.existsSync(savedMedia.file), 'Manga keeps its own output copy');
  assert.throws(() => ctx.service.mediaFile('other', project.id, savedMediaId), /ไม่พบโปรเจกต์/, 'another account cannot read the file');
});

test('master versions can be switched back without overwriting the previous approved image', async () => {
  const ctx = setup();
  const project = ctx.service.createProject('admin', { name: 'Versions' });
  const asset = ctx.service.createAsset('admin', project.id, { kind: 'character', name: 'Mira', prompt: 'first pose' });
  let result = await ctx.service.generateAsset('admin', project.id, asset.id, { providerId: 'p1', model: 'gpt-image-1' }, ctx.deps);
  let completed = await waitJob(ctx.service, 'admin', project.id, result.job.id);
  let current = completed.project.assets[0];
  const first = ctx.service.approveMaster('admin', project.id, asset.id, current.candidates[0].id).master;
  result = await ctx.service.generateAsset('admin', project.id, asset.id, { providerId: 'p1', model: 'gpt-image-1', prompt: 'second pose' }, ctx.deps);
  completed = await waitJob(ctx.service, 'admin', project.id, result.job.id); current = completed.project.assets[0];
  const second = ctx.service.approveMaster('admin', project.id, asset.id, current.candidates.at(-1).id).master;
  assert.equal(ctx.service.getProject('admin', project.id).assets[0].masterVersions.length, 2);
  assert.equal(ctx.service.restoreMaster('admin', project.id, asset.id, first.id).activeMasterVersionId, first.id);
  assert.notEqual(first.id, second.id);
});

test('generation validates image models and rejects a scene with too many approved master references', async () => {
  const ctx = setup({ providers: [{ id: 'p1', type: 'openai', baseUrl: 'https://api.example.com/v1', models: ['gpt-image-1', 'gpt-4.1'] }] });
  const project = ctx.service.createProject('admin', { name: 'Limits' });
  const asset = ctx.service.createAsset('admin', project.id, { kind: 'character', name: 'One', prompt: 'candidate' });
  await assert.rejects(ctx.service.generateAsset('admin', project.id, asset.id, { providerId: 'p1', model: 'gpt-4.1' }, ctx.deps), /ไม่ได้ถูกจัดเป็นโมเดลสร้างภาพ/);
  for (let i = 0; i < 9; i++) await createMaster(ctx, 'admin', project.id, 'character', `C${i}`);
  const characters = ctx.service.getProject('admin', project.id).assets.filter(row => row.kind === 'character');
  const scene = ctx.service.createScene('admin', project.id, { name: 'Crowd', characters: characters.map(asset => ({ assetId: asset.id, action: 'standing' })) });
  const preview = ctx.service.previewScene('admin', project.id, scene.id);
  assert.equal(preview.references.length, 9);
  assert.match(preview.warnings.join(' '), /เกินขีดจำกัด Studio 8 ภาพ/);
  assert.throws(() => ctx.service.generateScene('admin', project.id, scene.id, { providerId: 'p1', model: 'gpt-image-1' }, ctx.deps), /เกินขีดจำกัด Studio 8 ภาพ/);
});

test('generated media must be a supported image and within the upload size cap', async () => {
  const ctx = setup({ output: Buffer.from('<svg>not an image</svg>') });
  const project = ctx.service.createProject('admin', { name: 'Bad output' });
  const asset = ctx.service.createAsset('admin', project.id, { kind: 'prop', name: 'Test', prompt: 'test' });
  const { job } = await ctx.service.generateAsset('admin', project.id, asset.id, { providerId: 'p1', model: 'gpt-image-1' }, ctx.deps);
  const { job: failed } = await waitJob(ctx.service, 'admin', project.id, job.id);
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /ไฟล์ภาพไม่ถูกต้อง/);
  assert.equal(ctx.service.getProject('admin', project.id).media.length, 0);

  const tooLarge = setup({ output: Buffer.concat([PNG, Buffer.alloc(12 * 1024 * 1024 + 1)]) });
  const largeProject = tooLarge.service.createProject('admin', { name: 'Oversized output' });
  const largeAsset = tooLarge.service.createAsset('admin', largeProject.id, { kind: 'prop', name: 'Large', prompt: 'test' });
  const queued = await tooLarge.service.generateAsset('admin', largeProject.id, largeAsset.id, { providerId: 'p1', model: 'gpt-image-1' }, tooLarge.deps);
  const { job: oversized } = await waitJob(tooLarge.service, 'admin', largeProject.id, queued.job.id);
  assert.equal(oversized.status, 'error');
  assert.match(oversized.error, /ขนาดไม่เกิน 12 MB/);
  assert.equal(tooLarge.service.getProject('admin', largeProject.id).media.length, 0);
});

test('routes are private Manga endpoints only, with project ownership enforced by the service', async () => {
  const ctx = setup();
  const routes = {};
  const app = ['get', 'post', 'patch'].reduce((target, method) => (target[method] = (route, handler) => { routes[`${method.toUpperCase()} ${route}`] = handler; }, target), {});
  registerMangaRoutes(app, { dataDir: ctx.dataDir, studio: ctx.studio, loadSettings: ctx.deps.loadSettings });
  assert.ok(Object.keys(routes).every(key => key.includes('/api/manga/')));
  assert.ok(!Object.keys(routes).some(key => key.includes('/api/public/')));
  const project = ctx.service.createProject('admin-a', { name: 'A' });
  const handler = routes['GET /api/manga/projects/:projectId'];
  const call = (login, projectId) => new Promise(resolve => {
    const res = { code: 200, headers: {}, set(value) { Object.assign(this.headers, typeof value === 'string' ? {} : value); return this; }, status(code) { this.code = code; return this; }, json(body) { resolve({ status: this.code, body, headers: this.headers }); return this; } };
    Promise.resolve(handler({ login, params: { projectId }, body: {}, query: {} }, res)).catch(error => resolve({ error }));
  });
  assert.equal((await call('admin-a', project.id)).status, 200);
  assert.equal((await call('admin-b', project.id)).status, 404);
});
