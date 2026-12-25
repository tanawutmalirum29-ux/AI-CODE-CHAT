import fs from 'node:fs';
import { X509Certificate } from 'node:crypto';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const SAFE_QUERY = new Set([
  'application_name', 'fallback_application_name', 'options', 'client_encoding',
  'statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout',
  'query_timeout', 'keepalives', 'keepalives_idle'
]);

// Only these explicit, server-side settings may supply a trust anchor. Never
// permit a URL option to read a CA/private key file or replace our TLS policy.
function providerCA(env) {
  const inline = typeof env.DATABASE_CA_CERT === 'string' ? env.DATABASE_CA_CERT : '';
  const file = typeof env.DATABASE_CA_FILE === 'string' ? env.DATABASE_CA_FILE : '';
  if (inline && file) throw Error('ตั้ง DATABASE_CA_CERT หรือ DATABASE_CA_FILE เพียงค่าเดียว');
  let ca;
  try { ca = file ? fs.readFileSync(file, 'utf8') : inline.replace(/\\n/g, '\n'); }
  catch { throw Error('อ่าน DATABASE_CA_FILE ไม่สำเร็จ กรุณาตรวจไฟล์และสิทธิ์'); }
  if (!ca) {
    if (file) throw Error('DATABASE_CA_FILE ไม่มีใบรับรอง CA');
    return undefined;
  }
  try {
    const blocks = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (!blocks?.length || ca.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '').trim()) throw Error();
    for (const block of blocks) new X509Certificate(block);
  } catch { throw Error('ใบรับรอง PostgreSQL CA ไม่ถูกต้อง ต้องเป็น PEM'); }
  return ca;
}

export function nodePgOptions(raw, env = {}) {
  let url;
  try {
    url = new URL(raw);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2) throw Error();
    // Decode eagerly to avoid handing a malformed connection URL to pg.
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    decodeURIComponent(url.pathname);
  } catch { throw Error('DATABASE_URL ไม่ถูกต้อง กรุณาตรวจการตั้งค่า PostgreSQL'); }

  const ca = providerCA(env);
  const tlsRequested = ['require', 'verify-ca', 'verify-full'].includes(url.searchParams.get('sslmode')?.toLowerCase()) ||
    /^(true|1)$/i.test(url.searchParams.get('ssl') || '');
  const ssl = LOOPBACK.has(url.hostname) && !tlsRequested && !ca ? false :
    { rejectUnauthorized: true, ...(ca ? { ca } : {}) };

  // pg merges query parameters over explicit Pool options. Keep only
  // connection/session tuning options that cannot override host, CA, TLS or
  // timeouts. This also rejects URL-driven reads of sslrootcert/key/cert.
  for (const key of [...url.searchParams.keys()]) {
    if (!SAFE_QUERY.has(key)) url.searchParams.delete(key);
  }
  url.hash = '';
  return { connectionString: url.toString(), max: 5, ssl, connectionTimeoutMillis: 15000 };
}
