// Wrangler uses browser package aliases during bundling. iconv-lite 0.4.x
// nevertheless detects Workers' Node version and calls its Node stream helpers.
// Remove only the two browser-only false aliases before the Worker build.
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
const lock=JSON.parse(await readFile(new URL('../package-lock.json',import.meta.url),'utf8'));
for(const location of Object.keys(lock.packages||{})){
 if(!location.endsWith('/iconv-lite'))continue;
 const file=new URL('../'+location+'/package.json',import.meta.url);
 const pkg=JSON.parse(await readFile(file,'utf8'));
 let changed=false;
 for(const key of ['./lib/extend-node','./lib/streams','./lib/extend-node.js','./lib/streams.js','stream']){
  if(pkg.browser&&typeof pkg.browser==='object'&&pkg.browser[key]===false){delete pkg.browser[key];changed=true;}
 }
 if(changed){await writeFile(file,JSON.stringify(pkg,null,2)+'\n');console.log('Prepared '+location+' '+pkg.version+' for Node-compatible Workers');}
}

// Only browsers without native HEIC decoding need this same-origin asset.
// Keep the decoder out of the Worker bundle and images off third-party CDNs.
const vendor = new URL('../public/vendor/', import.meta.url);
await mkdir(vendor, {recursive:true});
for (const [src, dest] of [['dist/csp/heic-to.js','heic-to.mjs'], ['LICENSE','heic-to.LICENSE.txt']]) {
  await copyFile(new URL('../node_modules/heic-to/' + src, import.meta.url), new URL(dest, vendor));
}
for (const [src,dest] of [['dist/jsQR.js','jsQR.js'],['LICENSE','jsQR.LICENSE.txt']]) {
  await copyFile(new URL('../node_modules/jsqr/' + src,import.meta.url),new URL(dest,vendor));
}

const {prepareAssets} = await import('./worker-assets.mjs');
await prepareAssets();
