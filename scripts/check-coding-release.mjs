// Read-only public version check. Never send a session or a provider request.
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const origin = 'https://ai-code-chat.tanawutmalirum29.workers.dev';
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(10000), headers: { 'cache-control': 'no-cache' } });
const afterMerge = process.env.GITHUB_EVENT_NAME === 'push';
let matched = false;
for (let i = 0; i < (afterMerge ? 7 : 1); i++) {
  if (i) await sleep(15000);
  try {
    const response = await fetch(origin + '/api/meta/version', options());
    if (!response.ok) throw new Error('version HTTP ' + response.status);
    const live = await response.json();
    const ui = await fetch(origin + '/admin/coding', options());
    const uiVersion = (await ui.text()).match(/name="app-version" content="([\d.]+)"/)?.[1];
    const chats = await fetch(origin + '/api/chats', options());
    await chats.body?.cancel();
    const api = String(live.version).match(/^\d+\.\d+\.\d+$/)?.[0];
    console.log('Public coding release', { api, uiVersion, anonymousChats: chats.status, expected: version });
    if (chats.status !== 401) throw Error('unexpected chat authentication status');
    if (api === version && uiVersion === version) {
      const moduleResponse = await fetch(origin + '/job-progress.mjs', options());
      if (!moduleResponse.ok || !(await moduleResponse.text()).includes('export function projectJob')) throw Error('missing job progress module');
      console.log('Coding UI, API version, job progress module and anonymous chat protection confirmed.');
      matched = true;
      break;
    }
  } catch (error) {
    console.warn('Unable to verify public release', error.name, String(error.message).slice(0,120));
  }
}
if (!matched) {
  if (process.env.GITHUB_ACTIONS) console.log('::warning::Live coding release not confirmed. Check Workers Builds and the production bindings.');
  else process.exitCode = 1;
}
