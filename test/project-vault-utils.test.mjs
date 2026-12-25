import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareExportedVersion } from '../src/context/project-vault-utils.js';

test('Project Vault: marking an existing version exported preserves its encrypted ZIP payload', async () => {
  const encryptedZip = 'ciphertext-payload';
  const metadataOnly = { id: 'v4', sha256: 'abc', exported: false };
  const result = await prepareExportedVersion(metadataOnly, {
    isNew: false,
    loadFull: async id => ({ ...metadataOnly, id, encryptedZip, manifest: [{ path: 'index.js' }] })
  });
  assert.equal(result.version.exported, true);
  assert.equal(result.version.encryptedZip, encryptedZip);
  assert.equal(result.versionToPersist.encryptedZip, encryptedZip);
  assert.equal(result.version.manifest.length, 1);
});

test('Project Vault: a new snapshot can be marked exported without a second storage read', async () => {
  const fresh = { id: 'v1', encryptedZip: 'fresh-ciphertext', exported: false };
  const result = await prepareExportedVersion(fresh, { isNew: true, loadFull: async () => assert.fail('must not load') });
  assert.equal(result.version.exported, true);
  assert.equal(result.versionToPersist.encryptedZip, 'fresh-ciphertext');
});

test('Project Vault: already-exported metadata does not rewrite or erase the encrypted payload', async () => {
  const metadataOnly = { id: 'v2', exported: true, sha256: 'abc' };
  const result = await prepareExportedVersion(metadataOnly, { isNew: false, loadFull: async () => assert.fail('must not load') });
  assert.equal(result.version, metadataOnly);
  assert.equal(result.versionToPersist, null);
});

test('Project Vault: refuses to mark a corrupt/missing version exported', async () => {
  await assert.rejects(
    prepareExportedVersion({ id: 'v9', exported: false }, { isNew: false, loadFull: async () => ({ id: 'v9' }) }),
    /ไม่พบข้อมูล ZIP ที่เข้ารหัส/
  );
});

test('Project Vault: PostgreSQL migration adds chat project columns before creating the dependent index', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  const ddl = source.match(/const schema = `([\s\S]*?)`;/);
  assert.ok(ddl, 'server startup migration SQL must exist');
  const sql = ddl[1];
  const addProjectId = sql.indexOf('alter table chats add column if not exists project_id');
  const addVersionId = sql.indexOf('alter table chats add column if not exists project_version_id');
  const projectIndex = sql.indexOf('create index if not exists chats_project_idx');
  assert.ok(addProjectId >= 0 && addVersionId > addProjectId && projectIndex > addVersionId,
    'chat project columns must be created before the index which references them');
});
