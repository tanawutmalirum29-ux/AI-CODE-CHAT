import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const bridge = await readFile(new URL('../runpod/bridge/main.py', import.meta.url), 'utf8');
const chatRoutes = await readFile(new URL('../runpod/bridge/chat_jobs.py', import.meta.url), 'utf8');
const cleanup = await readFile(new URL('../runpod/cleanup-chat-ai.sh', import.meta.url), 'utf8');

test('RunPod Chat provider can be removed with only its tagged turns', () => {
  assert.match(html, /ลบ RunPod Qwen Chat และลบเฉพาะรอบที่ใช้โมเดลนี้/);
  assert.match(html, /Provider สำหรับสร้างภาพจะไม่ถูกลบ/);
  assert.match(server, /isRunpodQwenChatProvider\(provider\)/);
  assert.match(server, /planRunpodQwenTurnPurge\(chat\)/);
  assert.match(server, /แยกประวัติ Qwen ออกจากประวัติอื่นอย่างปลอดภัยไม่ได้/);
});

test('Only duo adds Mali chat to the image Bridge', () => {
  assert.doesNotMatch(bridge,/wut-friend|RUNPOD_COMBO|ai-code-chat-fiction/);
  assert.match(bridge,/duo = os\.environ\.get\("AICC_PROFILE"\) == "duo"/);
  assert.match(bridge,/if duo:\s+chats\.register\(app, authed\)/);
  assert.match(chatRoutes,/@app\.post\("\/v1\/chat\/completions"\)/);
  assert.match(chatRoutes,/body\.get\("model"\) != MODEL/);
});

test('RunPod cleanup is guarded, targets only the named Qwen models, and keeps image services', () => {
  assert.match(cleanup, /REMOVE_QWEN_CHAT/);
  assert.match(cleanup, /bash "\$SCRIPT_DIR\/stop\.sh"/);
  assert.match(cleanup, /bash "\$SCRIPT_DIR\/start\.sh" image/);
  assert.match(cleanup, /ai-code-chat-fiction/);
  assert.match(cleanup, /huihui_ai\/qwen2\.5-vl-abliterated:32b-instruct-q4_K_M/);
  assert.match(cleanup, /โมเดลภาพ/);
  assert.doesNotMatch(cleanup, /rm -rf/);
  assert.doesNotMatch(cleanup, /rm -f -- "\$OLLAMA_MODELS/);
});
