import { createDataCrypto } from '../runtime/data-crypto.js';

// A job owns one SQLite database. Keep the hot header independent of the
// append-only model turns, tool outputs and HTTP receipts. Even a single
// attachment can exceed the SQLite row limit, so split sealed ASCII into parts.
export function checkpointStore(storage, env) {
  const { seal, unseal } = createDataCrypto({ dataKey: env.DATA_KEY, sessionSecret: env.SESSION_SECRET });
  const sql = storage.sql;
  sql.exec('CREATE TABLE IF NOT EXISTS checkpoint (k TEXT, part INTEGER, data TEXT NOT NULL, PRIMARY KEY(k, part))');
  function put(key, value) {
    sql.exec('DELETE FROM checkpoint WHERE k=?', key);
    if (value === undefined) return;
    const data = seal(JSON.stringify(value));
    const chunk = 256 * 1024;
    for (let i = 0; i < data.length; i += chunk) {
      sql.exec('INSERT INTO checkpoint VALUES(?,?,?)', key, i / chunk, data.slice(i, i + chunk));
    }
  }
  return {
    get(key) {
      const parts = Array.from(sql.exec('SELECT data FROM checkpoint WHERE k=? ORDER BY part', key));
      return parts.length ? JSON.parse(unseal(parts.map(row => row.data).join(''))) : undefined;
    },
    purge(state) {
      storage.transactionSync(() => {
        sql.exec('DELETE FROM checkpoint');
        put('state', { ...state, summary: '', partial: '', output: '', recent: [], flight: null, expired: true });
      });
    },
    save(state, records = {}) {
      try {
        storage.transactionSync(() => {
          for (const [key, value] of Object.entries(records)) put(key, value);
          put('state', state);
        });
      } catch {
        // A storage failure must never be passed back as a model tool result.
        throw Object.assign(new Error('Checkpoint write failed'), { code: 'CHECKPOINT_WRITE' });
      }
    }
  };
}
