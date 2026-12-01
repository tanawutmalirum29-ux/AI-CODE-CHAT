import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAgentMode, getAgentModeUi } from '../public/mode-utils.mjs';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');

test('normalizes the two supported modes and uses a safe fallback', () => {
  assert.equal(normalizeAgentMode('local'), 'local');
  assert.equal(normalizeAgentMode('off'), 'off');
  assert.equal(normalizeAgentMode('unexpected'), 'local');
  assert.equal(normalizeAgentMode('unexpected', 'off'), 'off');
});

test('Agent toggle labels accurately describe the two modes', () => {
  const agent = getAgentModeUi('local');
  assert.equal(agent.enabled, true);
  assert.match(agent.description, /แก้ไขโปรเจกต์/);
  const chat = getAgentModeUi('off');
  assert.equal(chat.enabled, false);
  assert.match(chat.description, /ไม่แก้ไฟล์/);
});

test('mode switch is in the composer beside context attachment and new chat', () => {
  const composer = html.slice(html.indexOf('<div id="in">'), html.indexOf('<div id="cfg">'));
  assert.match(composer, /id="attach"/);
  assert.match(composer, /id="modeToggle"/);
  assert.match(composer, /id="clear"/);
  assert.match(composer, /id="modeToggle"[\s\S]*?id="clear"/);
  const sidebar = html.slice(0, html.indexOf('</aside>'));
  assert.doesNotMatch(sidebar, /id="aMode"/);
});

test('mode switch persists selection and is synchronized on initialization and resume', () => {
  assert.match(html, /save\('amode', mode\)/);
  assert.match(html, /await saveSettings\(\)/);
  assert.match(html, /setMode\(st\.amode \?\? ls\('amode', 'local'\)\)/);
  assert.match(html, /setMode\(runMode\); applyMode\(\)/);
  assert.match(html, /'modeToggle'\];/);
});


test('creating a new chat does not reset the selected mode', () => {
  const start = html.indexOf('function newChat()');
  const end = html.indexOf('async function downloadHistoryArchive', start);
  assert.ok(start >= 0 && end > start, 'newChat implementation should be present');
  assert.doesNotMatch(html.slice(start, end), /setMode\(|aMode\.value\s*=/);
});

test('Resume restores either original mode, not only Agent mode', () => {
  assert.match(html, /if \(resume\) \{[\s\S]*?if \(runMode === 'local'\)[\s\S]*?setMode\(runMode\); applyMode\(\); await saveSettings\(\);/);
});
