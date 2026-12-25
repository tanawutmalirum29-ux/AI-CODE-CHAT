import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
let failures = 0;
const requiredDeployRootFiles = [
  'package.json', 'amplify.yml', 'Procfile', 'server.js', 'public/index.html',
  '.platform/hooks/predeploy/01-prepare-storage.sh'
];
for (const relativePath of requiredDeployRootFiles) {
  try {
    await readFile(path.join(root, relativePath));
  } catch {
    process.stderr.write(`\n[deploy-root] Required deployment file is missing at project root: ${relativePath}\n`);
    failures++;
  }
}
try {
  await readFile(path.join(root, 'ai-code-chat', 'package.json'));
  process.stderr.write('\n[deploy-root] Found nested ai-code-chat/package.json. Extract project contents to the repository root.\n');
  failures++;
} catch {
  // Expected: the application must not be nested one level below the deployment root.
}
const ignored = new Set(['.git', 'node_modules', 'coverage', 'dist', '.worker-assets']);
const sourceFiles = [];

async function walk(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (item.isDirectory()) {
      if (!ignored.has(item.name)) await walk(path.join(directory, item.name));
    } else if (item.isFile() && /\.(?:js|mjs|cjs)$/.test(item.name)) {
      sourceFiles.push(path.join(directory, item.name));
    }
  }
}

await walk(root);
sourceFiles.sort();
for (const file of sourceFiles) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failures++;
    process.stderr.write(`\n[syntax] ${path.relative(root, file)}\n${result.stderr || result.stdout}`);
  }
}

const serverPath = path.join(root, 'server.js');
const serverSource = await readFile(serverPath, 'utf8');
for (const helper of ['agentNote', 'autonomy', 'efficiency']) {
  const declared = new RegExp(`(?:const|let|var)\\s+${helper}\\s*=|function\\s+${helper}\\s*\\(`).test(serverSource);
  const usedBySystemBuilder = new RegExp(`\\b${helper}\\s*\\(`).test(serverSource);
  if (usedBySystemBuilder && !declared) {
    failures++;
    process.stderr.write(`\n[agent-wiring] server.js calls ${helper}() but does not declare it.\n`);
  }
}

const htmlPath = path.join(root, 'public', 'index.html');
const html = await readFile(htmlPath, 'utf8');
const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
let inlineCount = 0;
for (const match of html.matchAll(scriptPattern)) {
  if (/\bsrc\s*=/.test(match[1])) continue;
  const type = (match[1].match(/\btype\s*=\s*[\"']?([^\s\"'>]+)/i)?.[1] || '').toLowerCase();
  if (/^(?:application\/(?:ld\+)?json|importmap)$/.test(type)) continue;
  const source = match[2].trim();
  if (!source) continue;
  inlineCount++;
  const args = type === 'module' ? ['--check', '--input-type=module'] : ['--check'];
  const result = spawnSync(process.execPath, args, { input: source, encoding: 'utf8' });
  if (result.status !== 0) {
    failures++;
    process.stderr.write(`\n[syntax] public/index.html inline script ${inlineCount}\n${result.stderr || result.stdout}\n`);
  }
}

// v1.38: ตรวจชื่อที่ถูกใช้แต่ไม่ได้ประกาศ (ReferenceError ที่ `node --check` มองไม่เห็น) ในซอร์สของโปรเจกต์เอง
const { reviewWrittenFile, analysisAvailable } = await import(new URL('../src/agent/code-analysis.mjs', import.meta.url));
let analysedCount = 0;
if (!analysisAvailable()) {
  process.stderr.write('\n[analysis] ไม่พบแพ็กเกจ acorn — ข้ามการตรวจชื่อที่ไม่ได้ประกาศ (รัน npm install)\n');
} else {
  for (const file of [...sourceFiles, htmlPath]) {
    const rel = path.relative(root, file);
    const findings = reviewWrittenFile(rel, await readFile(file, 'utf8'), undefined, 'edits').filter(x => x.level === '✗');
    analysedCount++;
    for (const finding of findings) { failures++; process.stderr.write(`\n[undeclared] ${finding.text}\n`); }
  }
}

try {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const uiVersion = html.match(/<meta\s+name=[\"']app-version[\"']\s+content=[\"']([^\"']+)[\"']/i)?.[1];
  if (uiVersion !== pkg.version) {
    failures++;
    process.stderr.write(`\n[version] UI version ${uiVersion || '(missing)'} does not match package version ${pkg.version}.\n`);
  }
  if (!serverSource.includes("app.get('/api/meta/version'")) {
    failures++;
    process.stderr.write('\n[version] server.js does not expose /api/meta/version.\n');
  }
} catch (error) {
  failures++;
  process.stderr.write(`\n[syntax] package.json\n${error.message}\n`);
}

if (failures) {
  process.stderr.write(`\nSyntax QA failed: ${failures} error(s) across ${sourceFiles.length} source file(s) and ${inlineCount} inline script(s).\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`Syntax QA passed: ${sourceFiles.length} JS/MJS/CJS file(s), ${inlineCount} inline script(s), ${analysedCount} file(s) checked for undeclared names, and package.json.\n`);
}
