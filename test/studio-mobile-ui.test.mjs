import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('Studio mobile layout: collapsible model setup, send button beside the prompt, keyboard-aware viewport', () => {
  assert.match(html, /<details id="stSetup">[\s\S]*id="stProv"[\s\S]*id="stGpuLink" href="#gpu"[\s\S]*id="stNote"[\s\S]*<\/details>/);
  assert.match(html, /data-settings="gpu"[\s\S]*<details id="gpuBox" open>/);
  assert.match(html, /interactive-widget=resizes-content/);
  assert.match(html, /<div class="st-promptrow"><textarea id="stPrompt"[\s\S]*id="stSend"/);
  assert.match(html, /#stFeed\{min-height:96px\}/, 'feed must never collapse to zero height on small screens');
});

test('Crop and paint are separate buttons on the attached image, with no mode dropdown', () => {
  for (const gone of ['stCropBtn', 'stFrameMode', 'stMaskEdit']) assert.ok(!html.includes(`id="${gone}"`), `${gone} must be removed`);
  assert.match(html, /data-crop aria-label="ครอปภาพ"[^>]*>✂<\/button><button type="button" data-paint[^>]*>🖌<\/button>/);
  assert.match(html, /if \(e\.target\.closest\('\[data-crop\]'\)\) return stEditorOpen\('crop'\)/);
  assert.match(html, /if \(e\.target\.closest\('\[data-paint\]'\)\) return stEditorOpen\('mask'\)/);
  assert.match(html, /async function stEditorOpen\(mode = 'mask'\)/);
});

test('Crop editor has no tool switcher or separate confirm step; paint editor has no crop tools', () => {
  assert.ok(!html.includes('data-edit-tool="crop"'), 'crop is no longer a tool inside the paint editor');
  for (const ratio of ['1:1', '3:4', '4:3', '9:16', '16:9']) assert.ok(html.includes(`data-crop-aspect="${ratio}"`), ratio);
  for (const fn of ['cropFromAnchor', 'cropResizeRect', 'cropMoveRect', 'cropFitAspect', 'cropDefaultRect']) assert.match(html, new RegExp(fn));
  assert.match(html, /\.st-editor-dialog\[data-mode="crop"\] #stEditSaveMask/);
  assert.match(html, /\.st-editor-dialog\[data-mode="crop"\] \.st-ed-tools/);
  assert.match(html, /\.st-editor-dialog\[data-mode="mask"\] \.st-ed-crop-tools/);
  const confirm = html.slice(html.indexOf("$('#stEditConfirmCrop').onclick"), html.indexOf("$('#stEditCropClear').onclick"));
  assert.ok(!confirm.includes('stEdSaveMask'), 'confirming a crop must not also save a mask');
});

test('Frame mode is derived: crop when a crop exists, pad when a ratio/size is chosen, else keep the original', () => {
  const fn = html.slice(html.indexOf('function stFrameModeValue()'), html.indexOf('function stChipState()'));
  assert.match(fn, /if \(st\.crop\) return 'crop'/);
  assert.match(fn, /\$\('#stAspect'\)\.value !== 'auto'/);
  assert.match(fn, /modelDefault/, 'a model-supplied default size must not force padding');
  assert.match(html, /frameMode: stFrameModeValue\(\)/);
});

test('Auto-preserve, chain-from-last-result toggles and the frame hint are removed from Studio', () => {
  for (const gone of ['#stPreserve', '#stChain', 'id="stChainRow"', 'stPreserveRow', 'stFrameHint', 'stFrameUi', 'stChainFrom(', 'stSeedRefs', 'st-keep', 'st.chain']) assert.ok(!html.includes(gone), `${gone} must be gone`);
  assert.match(html, /preserve: false,/, 'jobs never request automatic preserve');
  assert.ok(!html.includes('studio.preserve') && !html.includes('studio.chain'));
});

test('Image chats: thread bar, per-thread drafts and feed, thread id sent with every job', () => {
  for (const id of ['stThreads', 'stThreadList', 'stThreadNew', 'stThreadRename', 'stThreadDel']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /const stThreadItems = \(\) => stDeletes\.visibleItems\(st\.items\.filter\(i => i\.threadId === st\.threadId\)\)/);
  assert.match(html, /const items = stThreadItems\(\);/, 'the feed renders only the open chat');
  assert.match(html, /body\.threadId = body\.threadId \|\| st\.threadId/);
  const sw = html.slice(html.indexOf('function stSwitchThread('), html.indexOf("$('#stThreadList').onclick"));
  for (const part of ['stDraftSave()', 'st.drafts[id]', 'd ? d.refs : []', 'st.crop = d?.crop', 'st.mask = d?.mask']) assert.ok(sw.includes(part), part);
});

