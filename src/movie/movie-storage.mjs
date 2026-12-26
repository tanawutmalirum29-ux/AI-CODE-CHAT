import {AwsClient} from 'aws4fetch';
import {digest} from '../game/game-store.mjs';

export const movieSchema = `
  create table if not exists movie_projects (
    login text not null, pid text not null, data text not null, machine text unique,
    primary key(login,pid)
  );
  create table if not exists movie_assets (
    login text not null, pid text not null, hash text not null, data bytea not null,
    primary key(login,pid,hash), foreign key(login,pid) references movie_projects(login,pid) on delete cascade
  );`;

// Immutable objects scoped to an owner and a film. Never persist service URLs,
// credentials or expiring links in the project or in Git.
export function movieStorage(store,env) {
  const {MOVIE_R2_ACCOUNT:account,MOVIE_R2_BUCKET:bucket,MOVIE_R2_KEY:accessKeyId,MOVIE_R2_SECRET:secretAccessKey}=env;
  if (!account && !bucket && !accessKeyId && !secretAccessKey) return store;
  const valid=/^[a-f0-9]{32}$/.test(account||'') && /^[a-z0-9-]{3,63}$/.test(bucket||'') && accessKeyId && secretAccessKey;
  async function request(login,id,hash,bytes) {
    if (!valid || !/^[a-f0-9]{64}$/.test(hash)) throw Error('ตรวจการตั้งค่า Movie R2');
    const client=new AwsClient({accessKeyId,secretAccessKey,service:'s3',region:'auto',retries:1});
    const key=digest(JSON.stringify([login,id]))+'/'+hash;
    const url='https://'+account+'.r2.cloudflarestorage.com/'+bucket+'/movies/'+key;
    const response=await client.fetch(url,{method:bytes?'PUT':'GET',body:bytes,redirect:'error',signal:AbortSignal.timeout(120000)});
    if (!response.ok) throw Error('Movie R2 HTTP '+response.status);
    if (!bytes) {
      const data=Buffer.from(await response.arrayBuffer());
      if (digest(data)!==hash) throw Error('ข้อมูลใน Movie R2 ไม่ตรงกับทะเบียน');
      return data;
    }
  }
  return {...store,r2:true,
    async saveBytes(login,id,bytes) {
      const hash=digest(bytes);
      await request(login,id,hash,bytes);
      return hash;
    },
    bytes:(l,p,h)=>request(l,p,h)
  };
}
