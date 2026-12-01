import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requiredAtRoot = [
  'package.json',
  'amplify.yml',
  'Procfile',
  'server.js',
  'public/index.html',
  '.platform/hooks/predeploy/01-prepare-storage.sh',
  '.platform/nginx/conf.d/client_max_body_size.conf'
];

test('deployment entry files exist at the actual project root', async () => {
  for (const relativePath of requiredAtRoot) {
    await assert.doesNotReject(
      access(path.join(root, relativePath)),
      `${relativePath} must exist at the project root`
    );
  }
});

test('Elastic Beanstalk Nginx accepts base64-encoded Studio media uploads', async () => {
  const config = await readFile(path.join(root, '.platform/nginx/conf.d/client_max_body_size.conf'), 'utf8');
  assert.match(config, /^\s*client_max_body_size\s+200m;\s*$/);
});

test('project is not accidentally nested one level below the deployment root', async () => {
  await assert.rejects(
    access(path.join(root, 'ai-code-chat', 'package.json')),
    'the ZIP/repository root must not contain a nested ai-code-chat project'
  );
});
