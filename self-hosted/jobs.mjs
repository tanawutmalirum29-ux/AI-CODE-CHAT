import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { checkpointStore } from '../src/agent/agent-checkpoint.mjs';
import { advanceJob, controlJob, jobTools, startJob, statusOf } from '../src/agent/agent-job.mjs';

const week = 7 * 86400000;

// Each task uses the same encrypted, transactional record layout as CodingJob.
// Only the due time and file name stay resident while a job waits.
function openJob(dir, name, env) {
  if (!/^[a-f0-9]{64}$/.test(name)) throw Error('Invalid job');
  const sql = new DatabaseSync(join(dir, name + '.sqlite'));
  try {
    const db = checkpointStore({
      sql: { exec(query, ...args) {
        const stmt = sql.prepare(query);
        if (query.startsWith('SELECT')) return stmt.all(...args);
        stmt.run(...args);
      } },
      transactionSync(fn) {
        sql.exec('BEGIN IMMEDIATE');
        try { fn(); sql.exec('COMMIT'); }
        catch (error) { sql.exec('ROLLBACK'); throw error; }
      }
    }, env);
    return { db, state: db.get('state'), close: () => sql.close() };
  } catch (e) { sql.close(); throw e; }
}

export function createQueue(env) {
  const dir = join(env.DATA_DIR, 'jobs');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pending = new Map(), active = new Map(), errors = new Map(), expiry = new Map();
  let services, timer, limit = 1, online = false, draining = false;
  function index(name, state) {
    pending.delete(name);
    if (!state || state.expired || state.status === 'paused') return;
    if (state.published) expiry.set(name, state.finished + week);
    else pending.set(name, state.due || 0);
  }
  function recover() {
    for (const file of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.sqlite$/.test(file)) continue;
      const name = file.slice(0, -7);
      if (active.has(name) || pending.has(name) || expiry.has(name)) continue;
      const job = openJob(dir, name, env);
      index(name, job.state);
      job.close();
    }
    wake();
  }
  function wake(delay = 0) {
    clearTimeout(timer);
    if (!services || draining || !online || active.size >= limit) return;
    timer = setTimeout(pump, delay);
  }
  function pump() {
    let wait = Infinity;
    for (const [name, due] of expiry) {
      if (due > Date.now()) { wait = Math.min(wait, due - Date.now()); continue; }
      const job = openJob(dir, name, env);
      try { job.db.purge(job.state); expiry.delete(name); } finally { job.close(); }
    }
    for (const [name, due] of pending) {
      if (active.size >= limit) return;
      if (due > Date.now()) { wait = Math.min(wait, due - Date.now()); continue; }
      pending.delete(name);
      run(name).catch(() => {
        // Re-open only committed state after failure. Never continue a failed
        // transaction with the in-memory copy of an intent or receipt.
        const n = Math.min(8, (errors.get(name) || 0) + 1);
        errors.set(name, n);
        pending.set(name, Date.now() + 1000 * 2 ** n);
      }).finally(() => wake(50));
    }
    if (Number.isFinite(wait)) wake(Math.max(50, wait));
  }
  async function run(name) {
    const job = openJob(dir, name, env);
    active.set(name, job);
    try {
      await advanceJob(job.db, job.state, services);
      errors.delete(name);
      index(name, job.state);
    } finally { active.delete(name); job.close(); }
  }
  function command(name, {command, input, cursor}) {
    if (!active.has(name) && !pending.has(name) && command !== 'start' &&
        !existsSync(join(dir, name + '.sqlite'))) return missing();
    const job = active.get(name) || openJob(dir, name, env);
    try {
      if (command === 'start') {
        const state = startJob(job.db, input, env);
        job.state ||= state;
      }
      if (!job.state) return missing();
      if (command === 'tools') return jobTools(job.db, job.state, cursor);
      if (['cancel','pause','resume'].includes(command)) controlJob(job.db, job.state, command);
      if (!active.has(name) && command !== 'status') { index(name, job.state); wake(); }
      return Response.json(statusOf(job.state));
    } catch (error) {
      if (error.code === 'CONFLICT') return Response.json({error:error.message}, {status:409});
      throw error;
    } finally { if (!active.has(name)) job.close(); }
  }
  function missing() { return Response.json({error:'ยังไม่พบงานบนเซิร์ฟเวอร์'}, {status:404}); }
  return {
    command, recover,
    start(agent) { services = agent; recover(); },
    configure(options) {
      limit = options.mode === 'low' ? 1 : options.concurrency;
      online = options.online;
      draining = options.draining;
      wake();
    },
    status: () => ({ active: active.size, queued: pending.size, errors: errors.size }),
    check() {
      const db = new DatabaseSync(join(dir, 'health.sqlite'));
      try {
        db.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY); INSERT OR IGNORE INTO probe VALUES(1)');
        return db.prepare('PRAGMA quick_check').get().quick_check === 'ok';
      } finally { db.close(); }
    }
  };
}
