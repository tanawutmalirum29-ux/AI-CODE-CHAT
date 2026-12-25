import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import pg from 'pg';
import { nodePgOptions } from '../src/runtime/postgres-options.mjs';

const remote = 'postgresql://user:fixture-password@database.example:5432/app';
const client = raw => new pg.Client(nodePgOptions(raw));

test('Node PostgreSQL remote always verifies certificates despite URL TLS overrides', () => {
  const raw = remote + '?sslmode=disable&ssl=0&sslrootcert=/nonexistent&sslcert=/nonexistent&sslkey=/nonexistent&uselibpqcompat=true&host=localhost&port=1&connectionTimeoutMillis=0&application_name=fixture';
  const opts = nodePgOptions(raw);
  assert.equal(opts.connectionTimeoutMillis, 15000);
  const c = client(raw);
  assert.equal(c.host, 'database.example');
  assert.equal(c.port, 5432);
  assert.equal(c.connectionParameters.ssl.rejectUnauthorized, true);
  assert.equal(c.connectionParameters.connect_timeout, 15);
  assert.equal(c.connectionParameters.application_name, 'fixture');
  for (const query of ['?sslmode=no-verify', '?ssl=no-verify', '?sslmode=require', '?SSL=0', '?sslmode=verify-ca']) {
    assert.equal(client(remote + query).connectionParameters.ssl.rejectUnauthorized, true);
  }
});

test('exact local loopback only remains compatible; an explicit TLS request still verifies', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const raw = 'postgresql://user:fixture-password@' + host + ':5432/app';
    assert.equal(client(raw + '?host=database.example').connectionParameters.ssl, false);
    assert.equal(client(raw + '?sslmode=verify-full').connectionParameters.ssl.rejectUnauthorized, true);
  }
  for (const host of ['localhost.example', '127.0.0.1.example', '10.0.0.1']) {
    assert.equal(client('postgresql://user:fixture-password@' + host + '/app').connectionParameters.ssl.rejectUnauthorized, true);
  }
});

test('provider CA is loaded only from explicit server settings, with full verification', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ca-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pem = tls.rootCertificates[0], file = path.join(dir, 'ca.pem');
  fs.writeFileSync(file, pem);
  for (const env of [{ DATABASE_CA_CERT: pem }, { DATABASE_CA_CERT: pem.replace(/\n/g, '\\n') }, { DATABASE_CA_FILE: file }]) {
    const c = new pg.Client(nodePgOptions(remote + '?sslmode=no-verify', env));
    assert.equal(c.connectionParameters.ssl.rejectUnauthorized, true);
    assert.equal(c.connectionParameters.ssl.ca, pem);
  }
  assert.throws(() => nodePgOptions(remote, { DATABASE_CA_CERT: pem, DATABASE_CA_FILE: file }), /เพียงค่าเดียว/);
  assert.throws(() => nodePgOptions(remote, { DATABASE_CA_FILE: path.join(dir, 'missing-file') }), /อ่าน DATABASE_CA_FILE/);
  assert.throws(() => nodePgOptions(remote, { DATABASE_CA_CERT: 'secret-not-a-certificate' }), error => !error.message.includes('secret-not-a-certificate') && /PEM/.test(error.message));
});

test('invalid database URL reports a safe Thai error without exposing credentials', () => {
  assert.throws(() => nodePgOptions('https://fixture-password@database.example/app'), error => /DATABASE_URL ไม่ถูกต้อง/.test(error.message) && !error.message.includes('fixture-password'));
});
