import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const conflict = message => Object.assign(Error(message),{status:409});
export const gameSchema = `
  create table if not exists game_projects (
    login text not null, pid text not null, data text not null, machine text unique,
    primary key(login,pid), foreign key(login,pid) references project_registry(login,id) on delete cascade
  );
  create table if not exists game_assets (
    login text not null, pid text not null, hash text not null, data bytea not null,
    primary key(login,pid,hash), foreign key(login,pid) references game_projects(login,pid) on delete cascade
  );`;
const missing = () => Object.assign(Error('ไม่พบโปรเจกต์'),{status:404});
const busy = () => conflict('เครื่องนี้กำลังทำงานของโปรเจกต์อื่น');
const checkDelete = row => {
  if (row?.machine) throw conflict('ยังมีงาน GPU ค้างอยู่ กรุณารอผลหรือยกเลิกก่อนลบโปรเจกต์');
};

// File storage is single-instance, like the host fileStore. Mutations and the
// machine uniqueness check run synchronously until the atomic rename completes.
export function fileGames(db,dir,touch,{seal,unseal}) {
  const rows = db.games ||= {};
  const pending = () => db.gameMediaCleanup ||= {};
  const key = (login,pid) => digest(JSON.stringify([login,pid]));
  const folder = (l,p) => path.join(dir,'games',key(l,p));
  const read = (l,p) => {
    const row = rows[key(l,p)];
    return row ? JSON.parse(unseal(row.data)) : null;
  };
  function cleanup() {
    for (const [k,record] of Object.entries(pending())) {
      // Names are derived exclusively from login/project ID and must still
      // match. A recreated project or live game always takes precedence.
      if (!record || typeof record.login!=='string' || typeof record.pid!=='string' || k!==key(record.login,record.pid) || rows[k]) continue;
      if (db.projects[record.login]?.[record.pid] && record.deferred) continue;
      try { fs.rmSync(folder(record.login,record.pid),{recursive:true,force:true}); }
      catch { continue; }
      delete pending()[k];
      try { touch(true); } catch { pending()[k]=record; }
    }
  }
  return {
    cleanup,
    read,
    list: () => Object.values(rows).map(({login,pid})=>({login,pid})),
    update(l,p,mutate) {
      if (!db.projects[l]?.[p]) throw missing();
      const k=key(l,p), old=rows[k], game=mutate(read(l,p));
      if (!game) return;
      if (game.machine && Object.values(rows).some(r=>r!==old && r.machine===game.machine)) throw busy();
      rows[k]={login:l,pid:p,data:seal(JSON.stringify(game)),machine:game.machine};
      try { touch(true); } catch (e) { if (old) rows[k]=old; else delete rows[k]; throw e; }
      return game;
    },
    remove(l,p,{defer=false}={}) {
      const k=key(l,p), old=rows[k], previous=pending()[k];
      checkDelete(old);
      delete rows[k];
      pending()[k]={login:l,pid:p,deferred:defer};
      if(defer)return; // caller commits removal of the project and game together
      try { touch(true); }
      catch(e) { if(old)rows[k]=old; if(previous)pending()[k]=previous; else delete pending()[k]; throw e; }
      cleanup();
    },
    saveBytes(l,p,bytes) {
      const k=key(l,p);
      if (pending()[k]) {
        const previous=pending()[k];
        delete pending()[k];
        try { touch(true); } catch(e) { pending()[k]=previous; throw e; }
      }
      const hash=digest(bytes), file=path.join(folder(l,p),hash);
      fs.mkdirSync(folder(l,p),{recursive:true,mode:0o700});
      fs.writeFileSync(file+'.tmp',bytes,{mode:0o600,flush:true});
      fs.renameSync(file+'.tmp',file);
      return hash;
    },
    bytes(l,p,hash) {
      if (!/^[0-9a-f]{64}$/.test(hash)) throw missing();
      return fs.readFileSync(path.join(folder(l,p),hash));
    }
  };
}

export function pgGames(pool,{seal,unseal}) {
  const decode = row => row ? JSON.parse(unseal(row.data)) : null;
  return {
    async read(l,p) {
      return decode((await pool.query('select data from game_projects where login=$1 and pid=$2',[l,p])).rows[0]);
    },
    async list() { return (await pool.query('select login,pid from game_projects')).rows; },
    async update(l,p,mutate) {
      const client=await pool.connect();
      try {
        await client.query('begin');
        const project=await client.query('select id from project_registry where login=$1 and id=$2 for update',[l,p]);
        if (!project.rows.length) throw missing();
        const row=(await client.query('select data from game_projects where login=$1 and pid=$2 for update',[l,p])).rows[0];
        const game=mutate(decode(row));
        if (game) await client.query(`insert into game_projects(login,pid,data,machine) values($1,$2,$3,$4)
          on conflict(login,pid) do update set data=excluded.data,machine=excluded.machine`,[l,p,seal(JSON.stringify(game)),game.machine||null]);
        await client.query('commit');
        return game;
      } catch(e) {
        await client.query('rollback').catch(()=>{});
        if (e.code==='23505') throw busy();
        throw e;
      } finally { client.release(); }
    },
    async beforeDelete(client,l,p) {
      await client.query('select id from project_registry where login=$1 and id=$2 for update',[l,p]);
      checkDelete((await client.query('select machine from game_projects where login=$1 and pid=$2',[l,p])).rows[0]);
    },
    async saveBytes(l,p,bytes) {
      const hash=digest(bytes);
      await pool.query('insert into game_assets(login,pid,hash,data) values($1,$2,$3,$4) on conflict do nothing',[l,p,hash,bytes]);
      return hash;
    },
    async bytes(l,p,hash) {
      const row=(await pool.query('select data from game_assets where login=$1 and pid=$2 and hash=$3',[l,p,hash])).rows[0];
      if (!row) throw missing();
      return row.data;
    }
  };
}
