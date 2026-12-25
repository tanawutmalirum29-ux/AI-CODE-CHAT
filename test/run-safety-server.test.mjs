import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');

test('Project Lock is removed: runs never acquire or renew a cross-run project lock', () => {
  assert.doesNotMatch(server, /PROJECT_LOCK_TTL_MS|monitorProjectLock|renewProjectLockWithRetry/);
  assert.doesNotMatch(server, /store\.acquireProjectLock|store\.releaseProjectLock/);
  assert.doesNotMatch(server, /อีกแชท\/เซิร์ฟเวอร์/);
});

test('Postgres and file stores persist atomic Resume claims', () => {
  assert.match(server, /run_resume_claims/);
  assert.match(server, /async claimResume\(/);
  assert.match(server, /async renewResumeClaim\(/);
  assert.match(server, /async finalizeResumeClaim\(/);
  assert.match(server, /async releaseResumeClaim\(/);
  assert.match(server, /expires_at is not null and run_resume_claims\.expires_at<=/);
  assert.match(server, /RESUME_CLAIM_TTL_MS/);
  assert.match(server, /monitorResumeClaim\(/);
  assert.match(server, /beforeRequestAttempt/);
  assert.match(server, /expiresAt==null/);
});

test('chat route claims a Resume before emitting resumeClaimed and releases only before any Model API attempt', () => {
  assert.match(server, /store\.claimResume\(req\.login, resumeFromRunId, runId, RESUME_CLAIM_TTL_MS\)/);
  assert.match(server, /resumeClaimed: \{ sourceRunId: resumeFromRunId, targetRunId: runId \}/);
  assert.match(server, /resumeClaimed && !requestAttempted/);
  assert.match(html, /resumeFromRunId: run\.resumedFromRunId \|\| null/);
  assert.match(html, /if \(o\.resumeClaimed\)/);
  assert.doesNotMatch(html, /if \(resume\) resume\.run\.resumedByRunId = run\.id/);
});

test('browser preserves unknown Request outcomes in UI and persisted Run accounting', () => {
  assert.match(html, /ไม่ทราบผล \$\{q\.unknown \|\| 0\}/);
  assert.match(html, /api_request_outcome_unknown/);
  assert.match(html, /settlePendingRequests\(requestMeter, 'unknown'\)/);
  assert.match(html, /Math\.max\(Number\(next\.unknown\)/);
  assert.match(html, /createTransportFailure/);
});


test('chat usage summary keeps unknown Request outcomes separate from failed and cancelled', () => {
  assert.match(html, /unknown: run\.requestMeter\?\.unknown/);
  assert.match(html, /ไม่ทราบผล \$\{total\.unknown\}/);
  assert.match(html, /Number\(u\.unknown\) \|\| 0/);
});


test('Resume claims are renewable only while provisional and become permanent before the first Model API attempt', () => {
  assert.match(server, /expires_at=\$5 where login=\$1 and source_run_id=\$2 and target_run_id=\$3 and expires_at is not null and expires_at>\$4/);
  assert.match(server, /set expires_at=null where login=\$1 and source_run_id=\$2 and target_run_id=\$3/);
  assert.match(server, /await resumeClaimMonitor\.finalize\(\)/);
  assert.match(server, /resumeClaimed && !requestAttempted/);
});


test('Provider streams enforce provider-specific terminal events and an upstream idle watchdog', async () => {
  const stream = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  const helper = await readFile(new URL('../src/providers/provider-stream.mjs', import.meta.url), 'utf8');
  assert.match(stream, /e\.type === 'message_stop'[\s\S]{0,120}terminal = true/);
  assert.match(stream, /if \(!terminal\) throw incompleteProviderStream\('Anthropic'\)/);
  assert.match(stream, /c\?\.finish_reason[\s\S]{0,90}terminal = true; break/);
  assert.match(stream, /c\?\.finishReason[\s\S]{0,90}terminal = true/);
  assert.match(stream, /if \(!terminal\) throw incompleteProviderStream\('Gemini'\)/);
  assert.match(stream, /PROVIDER_STREAM_WARNING_MS/);
  assert.match(stream, /PROVIDER_STREAM_IDLE_TIMEOUT_MS/);
  assert.match(helper, /createPayloadDetector/);
  assert.match(helper, /ERR_PROVIDER_STREAM_STALLED/);
  assert.match(helper, /onSilence/);
});

test('Run checkpoints persist bounded partial output and status snapshots in chat storage', async () => {
  const [stream, ui] = await Promise.all([
    readFile(new URL('../server.js', import.meta.url), 'utf8'),
    readFile(new URL('../public/index.html', import.meta.url), 'utf8')
  ]);
  assert.match(ui, /run\.partialOutput = assistantStreamText\.slice\(-8000\)/);
  assert.match(ui, /runEvent\('run_checkpoint'/);
  assert.match(stream, /partialOutput: boundedText\(run\?\.partialOutput, 8000\)/);
  assert.match(stream, /activityState: boundedText\(run\?\.activityState, 40\)/);
});

test('admin APIs require a session and visitor APIs are retired', () => {
  assert.doesNotMatch(server, /guest_' \+ crypto\.randomUUID/);
  assert.match(server, /AUTH_API = new Set\(\['\/me', '\/auth\/admin\/login', '\/auth\/password', '\/auth\/logout'\]\)/);
  assert.doesNotMatch(server, /visitorIdForRequest|createVisitorId/);
  assert.match(server, /s \|\| AUTH_API.has/);
  assert.match(server, /status\(401\)\.json\(\{ error: 'กรุณาเข้าสู่ระบบแอดมิน', needLogin: true, role: 'admin' \}\)/);
  assert.match(server, /ADMIN_USERNAME/);
  assert.match(server, /ADMIN_PASSWORD/);
  assert.match(server, /o\.u === SHARED_LOGIN/);
  assert.match(server, /mkSession\(SHARED_LOGIN/);
  assert.match(server, /APP_PASSWORD/);
});
