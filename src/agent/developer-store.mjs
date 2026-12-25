// Each account has a small queue and separately encrypted checkpoints. Polling
// the queue never needs to read file contents or old terminal transcripts.
export const developerSchema = `
  create table if not exists developer_state (
    login text not null, key text not null, data text not null,
    primary key (login,key)
  );`;

export function developerStore({pool, db, touch, seal, unseal}) {
  const decode = data => data ? JSON.parse(unseal(data)) : null;
  const encode = value => seal(JSON.stringify(value));
  // All queue transitions are synchronous pure mutations under the account lock.
  // A returned checkpoint is committed in the same transaction as the transition.
  async function update(login, mutate) {
    if (!pool) {
      const accounts = db.developer ||= {};
      const old = accounts[login] || {};
      const next = {...old};
      const queue = decode(old.queue) || {jobs:[]};
      const result = mutate(queue) || {};
      next.queue = encode(queue);
      if (result.save) next[result.save.id] = encode(result.save.data);
      for (const id of result.remove || []) delete next[id];
      accounts[login] = next;
      try { touch(true); } catch (error) { accounts[login] = old; throw error; }
      return result.value;
    }
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(71482,hashtext($1))',[login]);
      const row = (await client.query("select data from developer_state where login=$1 and key='queue'",[login])).rows[0];
      const queue = decode(row?.data) || {jobs:[]};
      const result = mutate(queue) || {};
      const write = (key,value) => client.query(`insert into developer_state(login,key,data) values($1,$2,$3)
        on conflict(login,key) do update set data=excluded.data`,[login,key,encode(value)]);
      await write('queue',queue);
      if (result.save) await write(result.save.id,result.save.data);
      for (const id of result.remove || []) await client.query('delete from developer_state where login=$1 and key=$2',[login,id]);
      await client.query('commit');
      return result.value;
    } catch (error) {
      await client.query('rollback').catch(()=>{});
      throw error;
    } finally { await client.release(); }
  }
  async function read(login,key='queue') {
    const data = pool
      ? (await pool.query('select data from developer_state where login=$1 and key=$2',[login,key])).rows[0]?.data
      : db.developer?.[login]?.[key];
    return decode(data) || (key==='queue' ? {jobs:[]} : {});
  }
  return {read,update};
}
