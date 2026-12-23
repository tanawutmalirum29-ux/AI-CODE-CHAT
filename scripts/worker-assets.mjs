import {execFileSync} from 'node:child_process';
import {cp, mkdir, readdir, readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

export const directory = new URL('../.worker-assets/', import.meta.url);
const source = new URL('../public/', import.meta.url);
export const digest = data => createHash('sha256').update(data).digest('hex');

function revision(files) {
  const commit = process.env.WORKERS_CI_COMMIT_SHA || process.env.GITHUB_SHA;
  if (/^[0-9a-f]{40}$/.test(commit)) return commit;
  try { return execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8',stderr:'ignore'}).trim(); }
  catch { return digest(files.join('\n')); }
}

// Keep the original source tree usable by Node, Android and offline game exports.
// Rewrite only literal paths to local assets, including lazy imports in JS.
export async function prepareAssets() {
  const paths = (await readdir(source, {recursive:true})).sort();
  paths.push('vendor/jsQR.js','vendor/heic-to.mjs');
  const files = paths.filter(path => /\.(?:html|m?js|css)$/.test(path) && !path.startsWith('vendor/'));
  const originals = await Promise.all(files.map(path => readFile(new URL(path, source),'utf8')));
  const sha = revision(originals);
  await mkdir(directory,{recursive:true});
  await cp(source,directory,{recursive:true});
  const assets = {};
  for (const [i,path] of files.entries()) {
    const text = originals[i].replace(/(["'])(\.?\/)([\w./-]+\.(?:m?js|css))\1/g,
      (match,quote,prefix,name) => paths.includes(name) ? quote+prefix+name+'?v='+sha+quote : match);
    await writeFile(new URL(path,directory),text);
    assets[path] = digest(text);
  }
  await writeFile(new URL('build.json',directory), JSON.stringify({sha,assets}));
  console.log('Worker asset revision',sha);
}
