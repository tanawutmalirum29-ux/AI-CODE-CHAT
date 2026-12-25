// Offline, explicitly invoked operator tooling. No HTTP routes, scheduler,
// app startup hooks, or automatic restore. All backup payloads stay local.
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { nodePgOptions } from './postgres-options.mjs';

const format = 'aicc-backup-v1';
const exists = async p => { try { return await fs.lstat(p); } catch(e) { if(e.code==='ENOENT')return null;throw e; } };
const inside = (parent, child) => { const rel=path.relative(parent,child);return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)); };
const ensure = (ok, msg) => { if(!ok)throw Error(msg); };
const safeName = n => n && n !== '.' && n !== '..' && !/[\\/\0]/.test(n);
const safeRelative = n => typeof n==='string' && n.split('/').every(safeName);
async function sourceDir(p) {
  ensure((await exists(p))?.isDirectory(),'ไม่พบโฟลเดอร์ต้นทางหรือเป็น symlink');
  return fs.realpath(p);
}
async function freshPath(p) {
  const absolute=path.resolve(p);
  ensure(!await exists(absolute),'ปลายทางมีอยู่แล้ว ห้ามเขียนทับ');
  return path.join(await sourceDir(path.dirname(absolute)),path.basename(absolute));
}
async function syncPath(p) {
  const handle=await fs.open(p,'r');try { await handle.sync(); }finally{await handle.close();}
}
async function syncTree(root,rows) {
  for(const row of [...rows].reverse())if(row.type==='file'||process.platform!=='win32')await syncPath(path.join(root,...row.path.split('/')));
  if(process.platform!=='win32')await syncPath(root);
}
async function digest(p) {
  const hash=crypto.createHash('sha256');
  let size=0;for await(const chunk of createReadStream(p)){hash.update(chunk);size+=chunk.length;}
  return {size,sha256:hash.digest('hex')};
}
async function walk(root,prefix='') {
  const rows=[];
  for(const name of (await fs.readdir(root)).sort()){
    ensure(safeName(name),'พบชื่อไฟล์ที่ไม่รองรับ');
    const file=path.join(root,name),key=prefix?prefix+'/'+name:name,st=await fs.lstat(file);
    // No symlinks, sockets or device files: fail closed rather than follow or
    // silently omit workspace content.
    if(st.isDirectory()){rows.push({path:key,type:'directory',mode:st.mode&0o700});rows.push(...await walk(file,key));}
    else if(st.isFile())rows.push({path:key,type:'file',mode:st.mode&0o700,...await digest(file)});
    else throw Error('พบ symlink หรือไฟล์พิเศษ: '+key+' — หยุดก่อนสำรองข้อมูล');
  }
  return rows;
}
function equalTree(a,b,{modes=true}={}) {
  return a.length===b.length&&a.every((r,i)=>r.path===b[i].path&&r.type===b[i].type&&(!modes||r.mode===b[i].mode)&&r.size===b[i].size&&r.sha256===b[i].sha256);
}
async function materialize(source,dest,rows) {
  for(const row of rows) {
    const from=path.join(source,...row.path.split('/')),to=path.join(dest,...row.path.split('/'));
    if(row.type==='directory')await fs.mkdir(to,{mode:0o700});
    else {
      // Exclusive creation; verify the exact data written rather than merely
      // trusting a successful copy response.
      await pipeline(createReadStream(from),createWriteStream(to,{flags:'wx',mode:0o600}));
      const got=await digest(to);
      ensure(got.size===row.size&&got.sha256===row.sha256,'ต้นทางเปลี่ยนระหว่างคัดลอกหรือ checksum ไม่ตรง: '+row.path);
    }
  }
  for(const row of [...rows].reverse()){
    const mode=row.type==='directory'?0o700:(0o600|(row.mode&0o100));
    await fs.chmod(path.join(dest,...row.path.split('/')),mode);
  }
}
async function validateJsonObject(file) {
  let value;
  try { value=JSON.parse(await fs.readFile(file,'utf8')); }catch{throw Error('อ่าน Metadata JSON ไม่สำเร็จ: '+path.basename(file));}
  ensure(value&&typeof value==='object'&&!Array.isArray(value),'Metadata JSON ไม่ถูกต้อง: '+path.basename(file));
}
function appDbUrl(env) {
  if(env.STORAGE_DRIVER==='file')return '';
  return env.DATABASE_URL||(env.RDS_HOSTNAME?'postgres://'+encodeURIComponent(env.RDS_USERNAME)+':'+encodeURIComponent(env.RDS_PASSWORD)+'@'+env.RDS_HOSTNAME+':'+(env.RDS_PORT||5432)+'/'+encodeURIComponent(env.RDS_DB_NAME):'');
}
export function operatorConfig(env=process.env) {
  ensure(env.CLOUDFLARE_WORKER!=='1'&&env.STUDIO_STORAGE!=='r2','Worker/R2 ต้องใช้ระบบสำรองเฉพาะของผู้ให้บริการ');
  const dbUrl=appDbUrl(env);
  ensure(env.STORAGE_DRIVER!=='postgres'||dbUrl,'ไม่พบการตั้งค่า PostgreSQL');
  const dataDir=path.resolve(env.DATA_DIR||'./data');
  return {dataDir,workspaceDir:path.resolve(env.LOCAL_WORKSPACE_DIR||path.join(dataDir,'workspaces')),dbUrl,env};
}
function libpqEnvironment(raw,env,caFile) {
  const opts=nodePgOptions(raw,env), parsed=new URL(opts.connectionString);
  ensure(/^[a-zA-Z0-9_.-]+$/.test(decodeURIComponent(parsed.pathname.slice(1))),'ชื่อฐานข้อมูลสำหรับ native backup ต้องเป็นตัวอักษร ตัวเลข จุด ขีด หรือ underscore');
  // Do not inherit unrelated PG* options which could redirect host, identity,
  // CA or TLS policy. No database URL/password in subprocess arguments.
  const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^PG/i.test(k)));
  return {...clean,PGHOST:parsed.hostname.replace(/^\[|\]$/g,''),PGPORT:parsed.port||'5432',
    PGUSER:decodeURIComponent(parsed.username),PGPASSWORD:decodeURIComponent(parsed.password),
    PGDATABASE:decodeURIComponent(parsed.pathname.slice(1)),PGCONNECT_TIMEOUT:'15',
    PGSSLMODE:opts.ssl?'verify-full':'disable',...(opts.ssl?{PGSSLROOTCERT:caFile||'system'}:{})};
}
async function native(tool,args,env) {
  const code=await new Promise((resolve,reject)=>{
    const child=spawn(tool,args,{env,stdio:'ignore',shell:false});
    child.once('error',()=>reject(Error('ไม่พบ/เรียก '+tool+' ไม่ได้ — ติดตั้ง PostgreSQL client tools')));
    child.once('exit',c=>resolve(c));
  });
  ensure(code===0,tool+' ไม่สำเร็จ (exit '+code+') — ตรวจ PostgreSQL client, TLS และสิทธิ์');
}
async function pgNative(raw,env,work,callback) {
  const opts=nodePgOptions(raw,env);
  const cert=opts.ssl&&opts.ssl.ca;
  const caFile=cert?path.join(work,'pg-ca.pem'):null;
  if(caFile)await fs.writeFile(caFile,cert,{flag:'wx',mode:0o600});
  try{return await callback(libpqEnvironment(raw,env,caFile));}
  finally{if(caFile)await fs.unlink(caFile);}
}
async function inspectDb(raw,env,{empty=false}={}) {
  const client=new pg.Client(nodePgOptions(raw,env));
  try {
    await client.connect();
    const active=await client.query('select count(*)::int n from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and backend_type=\'client backend\'');
    ensure(!active.rows[0].n,'ยังมีการเชื่อมต่อ PostgreSQL อื่นอยู่ ให้หยุดบริการ/งานก่อน');
    if(empty){
      const rows=await client.query("select 1 from pg_namespace where nspname not in ('pg_catalog','information_schema','public') and nspname not like 'pg_%' union all select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' union all select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' limit 1");
      ensure(!rows.rowCount,'ฐานข้อมูลปลายทางไม่ว่าง ห้าม Restore ทับ');
    } else {
      // Refuse externally stored Worker media; dumping references alone
      // cannot recreate bucket contents.
      const rows=await client.query("select to_regclass('cf_studio_r2_files') r2,to_regclass('cf_original_media_files') worker,to_regclass('settings') settings,to_regclass('chats') chats");
      ensure(!rows.rows[0].r2&&!rows.rows[0].worker,'พบตาราง Worker/R2 ต้องสำรองฐานข้อมูลและ media ผ่านผู้ให้บริการ');
      ensure(rows.rows[0].settings&&rows.rows[0].chats,'ฐานข้อมูลต้นทางไม่ใช่ AI-CODE-CHAT ที่ตั้งค่าแล้ว');
    }
  } catch(error) {
    if(error.message.startsWith('ยังมี')||error.message.startsWith('ฐานข้อมูล')||error.message.startsWith('พบตาราง'))throw error;
    throw Error('ตรวจฐานข้อมูลไม่สำเร็จ — ตรวจ URL, TLS และสิทธิ์');
  } finally { await client.end().catch(()=>{}); }
}
async function checkAppMetadata(data,driver) {
  if(driver==='file')await validateJsonObject(path.join(data,'db.json'));
  for(const category of ['studio','manga']){
    const root=path.join(data,category);
    if(!(await exists(root)))continue;
    for(const name of await fs.readdir(root)){
      const dir=path.join(root,name);
      if(!(await fs.lstat(dir)).isDirectory())continue;
      const state=path.join(dir,'state.json');
      if(await exists(state)){ensure((await fs.lstat(state)).isFile(),'Metadata ต้องเป็นไฟล์ปกติ');await validateJsonObject(state);}
    }
  }
}
async function writeManifest(stage,manifest) {
  await fs.writeFile(path.join(stage,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
}
function requireOffline(offline){ensure(offline===true,'ต้องหยุด server / worker / GPU job ทั้งหมดก่อน และยืนยัน --offline');}

export async function createBackup({dataDir,workspaceDir,dbUrl='',env={},destination,offline=false,dedicatedDb=false}) {
  requireOffline(offline);
  if(dbUrl)ensure(dedicatedDb,'ยืนยันว่าฐานข้อมูลเป็นของ AI-CODE-CHAT เท่านั้น (--dedicated-db)');
  const data=await sourceDir(dataDir),destinationPath=await freshPath(destination);
  ensure(!inside(data,destinationPath),'ห้ามเก็บ backup ภายใน DATA_DIR');
  const configuredWorkspace=path.resolve(workspaceDir);
  const workspace=await exists(configuredWorkspace)?await sourceDir(configuredWorkspace):null;
  ensure(workspace||inside(data,configuredWorkspace),'ไม่พบ workspace ภายนอกที่กำหนดไว้');
  ensure(workspace!==data&&configuredWorkspace!==data,'workspace ต้องไม่ใช่ DATA_DIR เดียวกัน');
  ensure(!workspace||!inside(workspace,destinationPath),'ห้ามเก็บ backup ภายใน workspace');
  const external=workspace&&!inside(data,workspace);
  ensure(!external||!inside(workspace,data),'workspace ภายนอกต้องไม่ครอบ DATA_DIR');
  const stage=await fs.mkdtemp(path.join(path.dirname(destinationPath),'.aicc-backup-'));
  try{
    // A complete backup includes the data directory, even in PostgreSQL mode
    // (Studio/Manga files and local workspaces are not all in PostgreSQL).
    const original=await walk(data),dataOut=path.join(stage,'data');
    await fs.mkdir(dataOut,{mode:0o700});await materialize(data,dataOut,original);
    const externalRows=external?await walk(workspace):null;
    if(external){const out=path.join(stage,'workspace');await fs.mkdir(out,{mode:0o700});await materialize(workspace,out,externalRows);}
    if(dbUrl){
      await inspectDb(dbUrl,env);
      await pgNative(dbUrl,env,stage,pgenv=>native('pg_dump',['--format=custom','--no-owner','--no-privileges','--file',path.join(stage,'database.dump')],pgenv));
      await fs.chmod(path.join(stage,'database.dump'),0o600);
      await native('pg_restore',['--list',path.join(stage,'database.dump')],process.env);
      await inspectDb(dbUrl,env);
    }
    ensure(equalTree(original,await walk(data))&&(!external||equalTree(externalRows,await walk(workspace))),'ข้อมูลเปลี่ยนระหว่างสำรอง — หยุดทุกบริการก่อนลองใหม่');
    await checkAppMetadata(dataOut,dbUrl?'postgres':'file');
    const files=await walk(stage);
    const manifest={format,createdAt:new Date().toISOString(),driver:dbUrl?'postgres':'file',
      workspace:external?{kind:'external'}:{kind:'internal',relative:path.relative(data,workspace||configuredWorkspace).split(path.sep).join('/')},
      envSecretsRequired:{session:Boolean(env.SESSION_SECRET),data:Boolean(env.DATA_KEY)},files};
    await writeManifest(stage,manifest);
    await verifyBackup(stage);
    await syncTree(stage,[...files,{path:'manifest.json',type:'file'}]);
    ensure(!await exists(destinationPath),'ปลายทางมีอยู่แล้ว ห้ามเขียนทับ');
    await fs.rename(stage,destinationPath);
    if(process.platform!=='win32')await syncPath(path.dirname(destinationPath));
    return manifest;
  }catch(error){await fs.rm(stage,{recursive:true,force:true});throw error;}
}
export async function verifyBackup(input) {
  const root=await sourceDir(input);
  let manifest;
  try {const info=await fs.lstat(path.join(root,'manifest.json'));ensure(info.isFile(),'manifest ต้องเป็นไฟล์');manifest=JSON.parse(await fs.readFile(path.join(root,'manifest.json'),'utf8'));}
  catch{throw Error('manifest ไม่ถูกต้องหรืออ่านไม่ได้');}
  ensure(manifest?.format===format&&['file','postgres'].includes(manifest.driver)&&Array.isArray(manifest.files),'รูปแบบ backup ไม่รองรับ');
  ensure(manifest.workspace?.kind==='external'||(manifest.workspace?.kind==='internal'&&safeRelative(manifest.workspace.relative)),'workspace manifest ไม่ถูกต้อง');
  const keys=new Set();
  for(const r of manifest.files){
    ensure(safeRelative(r?.path)&&!keys.has(r.path)&&['file','directory'].includes(r.type),'รายการ path ใน manifest ไม่ถูกต้อง');
    ensure(r.path==='data'||r.path.startsWith('data/')||r.path==='workspace'||r.path.startsWith('workspace/')||r.path==='database.dump','ไฟล์นอกขอบเขตใน manifest');
    keys.add(r.path);
  }
  ensure(keys.has('data')&&(manifest.workspace.kind==='external')===keys.has('workspace')&&(manifest.driver==='postgres')===keys.has('database.dump'),'ไฟล์ backup ไม่ครบ');
  const rows=(await walk(root)).filter(r=>r.path!=='manifest.json');
  ensure(equalTree(manifest.files,rows,{modes:false}),'ไฟล์สำรองไม่ครบ ถูกเปลี่ยนแปลง หรือ checksum ไม่ตรง');
  await checkAppMetadata(path.join(root,'data'),manifest.driver);
  if(manifest.driver==='postgres')await native('pg_restore',['--list',path.join(root,'database.dump')],process.env);
  return {root,manifest};
}
export async function planRestore({backup,targetData,targetDbUrl='',env={},dedicatedDb=false}){
  const {root,manifest}=await verifyBackup(backup),target=await freshPath(targetData);
  ensure(!inside(root,target),'ปลายทางต้องอยู่นอก backup');
  ensure((manifest.driver==='postgres')===Boolean(targetDbUrl),'ชนิด storage ต้นทางและปลายทางไม่ตรงกัน');
  if(targetDbUrl){ensure(dedicatedDb,'ยืนยันฐานข้อมูลเฉพาะแอป (--dedicated-db)');await inspectDb(targetDbUrl,env,{empty:true});}
  const rel=manifest.workspace.kind==='external'?'.aicc-restored-workspace':manifest.workspace.relative;
  ensure(!manifest.files.some(r=>manifest.workspace.kind==='external'&&r.path==='data/'+rel),'ชื่อ workspace ปลายทางชนข้อมูลเดิม');
  return {root,manifest,targetData:target,targetWorkspace:path.join(target,...rel.split('/'))};
}
export async function restoreBackup({backup,targetData,targetDbUrl='',env={},current,preRestoreBackup,offline=false,dedicatedDb=false,secretsConfirmed=false}){
  requireOffline(offline);
  ensure(secretsConfirmed,'ยืนยันว่าจะใช้ DATA_KEY/SESSION_SECRET เดิมของ backup (--confirm-original-keys)');
  ensure(current&&preRestoreBackup,'ต้องระบุระบบเดิมและ pre-restore backup');
  const plan=await planRestore({backup,targetData,targetDbUrl,env,dedicatedDb});
  // New target only: the pre-restore snapshot is of the current system, not
  // of the empty target. No original file/database is overwritten.
  const oldData=await sourceDir(current.dataDir);
  ensure(!inside(oldData,plan.targetData)&&!inside(plan.targetData,oldData),'ปลายทางต้องแยกจาก DATA_DIR ปัจจุบัน');
  const oldWorkspace=await exists(current.workspaceDir)?await sourceDir(current.workspaceDir):path.resolve(current.workspaceDir), pre=await freshPath(preRestoreBackup);
  ensure(!inside(oldWorkspace,plan.targetData)&&!inside(plan.targetData,oldWorkspace),'ปลายทางต้องแยกจาก workspace ปัจจุบัน');
  ensure(!inside(pre,plan.targetData)&&!inside(plan.targetData,pre),'ปลายทางและ pre-restore backup ต้องแยกกัน');
  await createBackup({...current,destination:preRestoreBackup,offline,dedicatedDb});
  const stage=await fs.mkdtemp(path.join(path.dirname(plan.targetData),'.aicc-restore-'));
  let restoredDb=false;
  try {
    const dataRows=plan.manifest.files.filter(r=>r.path.startsWith('data/')).map(r=>({...r,path:r.path.slice(5)}));
    await materialize(path.join(plan.root,'data'),stage,dataRows);
    if(plan.manifest.workspace.kind==='external'){
      const ws=path.join(stage,'.aicc-restored-workspace');await fs.mkdir(ws,{mode:0o700});
      await materialize(path.join(plan.root,'workspace'),ws,plan.manifest.files.filter(r=>r.path.startsWith('workspace/')).map(r=>({...r,path:r.path.slice(10)})));
    }
    // Reverify the archive immediately before applying DB changes. Native
    // restore is one transaction without --clean or --create. User must
    // provide a dedicated, empty target DB; current DB remains untouched.
    await verifyBackup(plan.root);
    await syncTree(stage,await walk(stage));
    if(targetDbUrl){
      await inspectDb(targetDbUrl,env,{empty:true});
      await pgNative(targetDbUrl,env,stage,pgenv=>native('pg_restore',['--single-transaction','--exit-on-error','--no-owner','--no-privileges','--dbname',pgenv.PGDATABASE,path.join(plan.root,'database.dump')],pgenv));
      restoredDb=true;
    }
    ensure(!await exists(plan.targetData),'ปลายทางมีอยู่แล้ว ห้ามเขียนทับ');
    await fs.rename(stage,plan.targetData);
    if(process.platform!=='win32')await syncPath(path.dirname(plan.targetData));
    return {targetData:plan.targetData,targetWorkspace:plan.targetWorkspace,driver:plan.manifest.driver,preRestoreBackup:path.resolve(preRestoreBackup)};
  }catch(error){
    // Keep a file stage if database restore already completed. Never delete a
    // DB or overwrite source; recovery requires explicit operator review.
    if(restoredDb)throw Error('กู้ฐานข้อมูลปลายทางสำเร็จแต่ยังจัดวางไฟล์ไม่ได้ — เก็บไฟล์ staging ที่ '+stage+' ห้ามสลับระบบจนตรวจครบ');
    await fs.rm(stage,{recursive:true,force:true});throw error;
  }
}
const usage='ใช้งาน: node src/runtime/backup-restore.mjs backup <new-backup-dir> --offline [--dedicated-db]\nverify <backup-dir>\nplan <backup-dir> <new-data-dir> [--dedicated-db]\nrestore <backup-dir> <new-data-dir> <pre-restore-backup-dir> --offline --confirm-original-keys [--dedicated-db]\nPostgreSQL: ตั้ง BACKUP_TARGET_DATABASE_URL สำหรับ plan/restore; ใช้ DATA_DIR, LOCAL_WORKSPACE_DIR, DATABASE_URL ของระบบปัจจุบันสำหรับ backup';
async function cli(args,env) {
  const [verb,...rest]=args,flags=new Set(rest.filter(x=>x.startsWith('--'))),pos=rest.filter(x=>!x.startsWith('--'));
  const allowed=new Set(['--offline','--dedicated-db','--confirm-original-keys']);
  ensure([...flags].every(f=>allowed.has(f)),'flag ไม่รู้จัก\n'+usage);
  const offline=flags.has('--offline'),dedicatedDb=flags.has('--dedicated-db'),targetDbUrl=env.BACKUP_TARGET_DATABASE_URL||'';
  if(verb==='backup'&&pos.length===1){const m=await createBackup({...operatorConfig(env),destination:pos[0],offline,dedicatedDb});return {backup:pos[0],files:m.files.length,driver:m.driver};}
  if(verb==='verify'&&pos.length===1){const {manifest}=await verifyBackup(pos[0]);return {verified:true,files:manifest.files.length,driver:manifest.driver};}
  if(verb==='plan'&&pos.length===2){const plan=await planRestore({backup:pos[0],targetData:pos[1],targetDbUrl,env,dedicatedDb});return {planOnly:true,targetData:plan.targetData,targetWorkspace:plan.targetWorkspace,driver:plan.manifest.driver,keys:plan.manifest.envSecretsRequired};}
  if(verb==='restore'&&pos.length===3)return restoreBackup({backup:pos[0],targetData:pos[1],preRestoreBackup:pos[2],targetDbUrl,env,current:operatorConfig(env),offline,dedicatedDb,secretsConfirmed:flags.has('--confirm-original-keys')});
  throw Error(usage);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  cli(process.argv.slice(2),process.env).then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{console.error(error.message);process.exitCode=1;});
}
