// Local Wrangler fixture only. Keep all GitHub API traffic in process.
export { default, CodingJob, StudioSession } from '../cloudflare/full-worker.mjs';

const actualFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://api.github.com/')) return actualFetch(url, options);
  if (options.headers.Authorization !== 'Bearer mock-github' || options.method !== 'GET') throw Error('Unexpected GitHub request');
  switch (new URL(url).pathname) {
    case '/repos/test/repo': return Response.json({ default_branch: 'main' });
    case '/repos/test/repo/branches/main': return Response.json({ name: 'main' });
    case '/repos/test/repo/contents/README.md':
      return Response.json({ sha: 'a'.repeat(40), encoding: 'base64', content: 'Zml4dHVyZQ==' });
    default: throw Error('Unmocked GitHub request');
  }
};
