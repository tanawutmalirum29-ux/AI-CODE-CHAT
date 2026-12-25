import { cp, mkdir, readdir, rm, copyFile, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const output = path.join(root, '.amplify-hosting');
const compute = path.join(output, 'compute', 'default');
const staticDir = path.join(output, 'static');

await rm(output, { recursive: true, force: true });
await mkdir(compute, { recursive: true });
await mkdir(staticDir, { recursive: true });

// Copy only runtime entry files and their local modules; test/docs/build scripts stay out of compute.
await copyFile(path.join(root, 'server.js'), path.join(compute, 'server.js'));
await cp(path.join(root, 'src'), path.join(compute, 'src'), { recursive: true });
async function countRuntimeFiles(dir) {
  let count = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += await countRuntimeFiles(path.join(dir, entry.name));
    else if (entry.isFile()) count++;
  }
  return count;
}
const runtimeFileCount = 1 + await countRuntimeFiles(path.join(compute, 'src'));
await copyFile(path.join(root, 'package.json'), path.join(compute, 'package.json'));

const modulesDir = path.join(root, 'node_modules');
if (!(await stat(modulesDir).catch(() => null))?.isDirectory()) {
  throw new Error('ไม่พบ node_modules — ให้รัน npm install ก่อน build');
}
await cp(modulesDir, path.join(compute, 'node_modules'), { recursive: true });
await cp(path.join(root, 'public'), path.join(compute, 'public'), { recursive: true });
await cp(path.join(root, 'public'), staticDir, { recursive: true });
await copyFile(path.join(root, 'deploy-manifest.json'), path.join(output, 'deploy-manifest.json'));

async function directoryBytes(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(full);
    else if (entry.isFile()) total += (await stat(full)).size;
  }
  return total;
}
const computeBytes = await directoryBytes(compute);
const computeMiB = computeBytes / (1024 * 1024);
if (computeMiB > 220) throw new Error(`Amplify Compute bundle มีขนาด ${computeMiB.toFixed(1)} MiB เกินเพดาน 220 MiB`);

console.log(`Amplify bundle created: ${path.relative(root, output)}`);
console.log(`Compute files: ${runtimeFileCount + 2}; static files copied from public/`);
console.log(`Compute size: ${computeMiB.toFixed(1)} MiB (limit 220 MiB)`);
