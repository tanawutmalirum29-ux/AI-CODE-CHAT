import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function validateRelease(data) {
  if (data.draft || data.prerelease || !/^v\d+\.\d+\.\d+$/.test(data.tag_name) ||
      !/^[0-9a-f]{40}$/.test(data.target_commitish)) throw Error('Expected stable release pinned to a commit');
  return {version:data.tag_name.slice(1),sha:data.target_commitish};
}
export async function latestRelease() {
  const response = await fetch('https://api.github.com/repos/tanawutmalirum29-ux/AI-CODE-CHAT/releases/latest',
    {headers:{'User-Agent':'ai-code-chat'},redirect:'error',signal:AbortSignal.timeout(12000)});
  if (!response.ok) throw Error('No verified release');
  return validateRelease(await response.json());
}
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const {version,sha} = await latestRelease();
  console.log(version,sha);
}
