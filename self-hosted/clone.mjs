import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { normalizeGithubBranch, normalizeGithubRepository } from '../src/agent/github-agent.mjs';

const execute = promisify(execFile);
// Never check out or run untrusted files. Import the archive through the same
// size, symlink and path checks used for a user-supplied ZIP.
export async function cloneArchive(repository, branch, token, maxBytes) {
  const repo = normalizeGithubRepository(repository);
  const ref = normalizeGithubBranch(branch);
  const dir = await mkdtemp(join(process.env.DATA_DIR, 'clone-'));
  const env = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, PREFIX: process.env.PREFIX,
    GIT_ALLOW_PROTOCOL:'https', GIT_TERMINAL_PROMPT:'0', GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0:'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64')
  };
  try {
    await execute('git', ['-c','http.followRedirects=false','-c','core.hooksPath=/dev/null',
      'clone','--depth=1','--no-checkout','--single-branch','--no-tags','--branch',ref,
      '--','https://github.com/' + repo + '.git','repo'], { cwd:dir, env, timeout:180000 });
    delete env.GIT_CONFIG_VALUE_0;
    env.GIT_CONFIG_COUNT = '0';
    return (await execute('git', ['archive','--format=zip','HEAD'],
      { cwd:join(dir, 'repo'), env, encoding:'buffer', maxBuffer:maxBytes, timeout:60000 })).stdout;
  } finally { await rm(dir, {recursive:true, force:true}); }
}

// Android packages don't include the Git CLI. Only GitHub's API receives the
// token. The signed archive URL is short-lived and is never logged or stored.
export async function downloadArchive(repository, branch, token, maxBytes, send = fetch) {
  const repo = normalizeGithubRepository(repository);
  const ref = encodeURIComponent(normalizeGithubBranch(branch));
  const options = {redirect:'manual',signal:AbortSignal.timeout(180000)};
  const response = await send('https://api.github.com/repos/'+repo+'/zipball/'+ref,{
    ...options, headers:{authorization:'Bearer '+token,'user-agent':'ai-code-chat-server'}
  });
  await response.body?.cancel();
  if (response.status!==302) throw Error('Archive unavailable');
  const url = new URL(response.headers.get('location'));
  if (url.origin!=='https://codeload.github.com' || url.username || url.password) throw Error('Invalid archive host');
  const zip = await send(url.href, options);
  if (!zip.ok || !zip.body || Number(zip.headers.get('content-length'))>maxBytes) {
    await zip.body?.cancel();
    throw Error('Archive unavailable or too large');
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of zip.body) {
    length += chunk.length;
    if (length>maxBytes) throw Error('Archive too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,length);
}
