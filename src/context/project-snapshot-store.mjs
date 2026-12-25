// Allocate version IDs from the current committed project, not a workspace
// caller's earlier read. Keep the high-water mark even after version deletion.
const missing = () => Object.assign(Error('ไม่พบโปรเจกต์หรือโปรเจกต์ถูกเก็บเข้าคลังแล้ว'), {status:404});
const compareId = value => {
  const n=Number(String(value||'').match(/^v(\d+)$/)?.[1]);
  return Number.isSafeInteger(n)&&n>=0?n:0;
};

export function planSnapshot(project,versions,candidate) {
  if (!project || project.archived) throw missing();
  const {sha256,manifest,bytes,label,reason,exported,encryptedZip}=candidate;
  let high=Math.max(0,Number(project.versionCount)||0);
  for(const row of versions)high=Math.max(high,compareId(row.id));
  if(!Number.isSafeInteger(high)||high<0)throw Error('ข้อมูลตัวนับ Snapshot ไม่ถูกต้อง');
  const existing=versions.find(v=>v.id===project.activeVersion&&v.sha256===sha256);
  let version;
  if(existing) version=exported?{...existing,exported:true}:existing;
  else {
    if(high>=Number.MAX_SAFE_INTEGER)throw Error('ไม่สามารถจัดสรรหมายเลข Snapshot เพิ่มได้');
    const id='v'+(++high);
    version={id,created:Date.now(),label:String(label||'Snapshot '+id).slice(0,120),
      reason:String(reason||'manual').slice(0,80),sha256,bytes,fileCount:manifest.length,manifest,
      encryptedZip:encryptedZip(),parentVersion:Object.hasOwn(candidate,'parentVersion')?candidate.parentVersion:project.activeVersion||null,exported:!!exported};
  }
  const next={...project,updated:Date.now(),latestVersion:version.id,activeVersion:version.id,versionCount:high,
    ...(exported?{lastExportedVersion:version.id}:{})};
  return {project:next,version,isNew:!existing,promote:!!(existing&&exported&&!existing.exported)};
}
function assertQuota(candidate,used) {
  const cap=candidate.quotaLimit;
  if(cap && used+candidate.bytes>cap)throw Object.assign(Error(
    `พื้นที่ Version Vault เกินโควตา ${(cap/1048576).toFixed(0)} MB (ใช้ ${(used/1048576).toFixed(1)} MB) — ลบ Snapshot/โปรเจกต์ที่ไม่ใช้ก่อน (USER_VAULT_MAX_MB)`),{status:413});
}

export function saveFileSnapshot(db,touch,login,pid,candidate) {
  const project=db.projects[login]?.[pid];
  if(!project||project.archived)throw missing();
  const ownerVersions=db.projectVersions[login];
  const old=ownerVersions?.[pid];
  const versions=Object.values(old||{});
  if(candidate.quotaLimit && !versions.some(v=>v.id===project.activeVersion&&v.sha256===candidate.sha256)){
    let used=0;
    for(const p of Object.values(db.projects[login]||{}))for(const v of Object.values(db.projectVersions[login]?.[p.id]||{}))used+=Number(v.bytes)||0;
    assertQuota(candidate,used);
  }
  const result=planSnapshot(project,versions,candidate);
  if(result.isNew && old?.[result.version.id])throw Error('Snapshot ID ซ้ำ — ห้ามเขียนทับเวอร์ชันเดิม');
  if(result.promote && !result.version.encryptedZip)throw Error('ไม่พบข้อมูล ZIP ที่เข้ารหัสของ Snapshot '+result.version.id);
  if(result.isNew||result.promote)((db.projectVersions[login]||={})[pid]||={})[result.version.id]=result.version;
  db.projects[login][pid]=result.project;
  try {touch(true);}catch(e){
    // The production file store also restores the committed database
    // in place; keep this adapter atomic with its standalone fixtures.
    db.projects[login][pid]=project;
    if(result.isNew||result.promote){
      if(old){
        const original=versions.find(v=>v.id===result.version.id);
        if(original)old[result.version.id]=original;else delete old[result.version.id];
        db.projectVersions[login][pid]=old;
      }else if(ownerVersions)delete db.projectVersions[login]?.[pid];
      else delete db.projectVersions[login];
    }
    throw e;
  }
  return result;
}

export async function savePgSnapshot(pool,login,pid,candidate) {
  const client=await pool.connect();
  try {
    await client.query('begin');
    // Every snapshot for a project serializes on the registry row, including
    // Workers which use the same adapter. Quota-enabled owners additionally
    // serialize allocation across all of their projects.
    if(candidate.quotaLimit)await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))',['project-vault-quota:'+login]);
    const pr=await client.query('select data from project_registry where login=$1 and id=$2 for update',[login,pid]);
    const project=pr.rows[0]&&JSON.parse(pr.rows[0].data);
    if(!project||project.archived)throw missing();
    const vr=await client.query('select data from project_versions where login=$1 and project_id=$2 order by created desc',[login,pid]);
    const versions=vr.rows.map(row=>JSON.parse(row.data));
    if(candidate.quotaLimit&&!versions.some(v=>v.id===project.activeVersion&&v.sha256===candidate.sha256)){
      const total=await client.query('select v.data from project_versions v join project_registry p on p.login=v.login and p.id=v.project_id where v.login=$1',[login]);
      assertQuota(candidate,total.rows.reduce((sum,row)=>sum+(Number(JSON.parse(row.data).bytes)||0),0));
    }
    const result=planSnapshot(project,versions,candidate), v=result.version;
    if(result.isNew){
      const {encryptedZip,...meta}=v;
      // Never use ON CONFLICT UPDATE for immutable snapshot contents.
      await client.query('insert into project_versions(login,project_id,version_id,created,label,reason,encrypted_zip,sha256,manifest,data) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [login,pid,v.id,v.created,v.label||'',v.reason||'',encryptedZip,v.sha256,JSON.stringify(v.manifest||[]),JSON.stringify(meta)]);
    }else if(result.promote){
      const full=await client.query('select encrypted_zip from project_versions where login=$1 and project_id=$2 and version_id=$3 for update',[login,pid,v.id]);
      if(!full.rows[0]?.encrypted_zip)throw Error('ไม่พบข้อมูล ZIP ที่เข้ารหัสของ Snapshot '+v.id);
      await client.query('update project_versions set data=$4 where login=$1 and project_id=$2 and version_id=$3',[login,pid,v.id,JSON.stringify(v)]);
    }
    await client.query('update project_registry set updated=$3,data=$4 where login=$1 and id=$2',[login,pid,result.project.updated,JSON.stringify(result.project)]);
    await client.query('commit');
    return result;
  }catch(e){await client.query('rollback').catch(()=>{});throw e;}
  finally{await client.release();}
}

// Keep only the short workspace operation (write + ZIP + metadata) serialized
// per project. Separate from workspace-hydration locks: callers may hydrate
// within an operation without recursively waiting on their own queue.
export async function serializeProjectOperation(queues,key,fn) {
  const previous=queues.get(key)||Promise.resolve();
  const running=previous.catch(()=>{}).then(fn);
  queues.set(key,running);
  try{return await running;}finally{if(queues.get(key)===running)queues.delete(key);}
}
