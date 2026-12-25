import { createHash } from 'node:crypto';
import { chatConflict } from './chat-revision.mjs';

function canonical(value) {
  if(Array.isArray(value))return value.map(canonical);
  if(value && typeof value==='object')return Object.fromEntries(Object.keys(value).sort().filter(k=>value[k]!==undefined).map(k=>[k,canonical(value[k])]));
  return value;
}
// The fingerprint covers actual normalized persisted content, not a client
// claim. The receipt deliberately survives subsequent edits to the chat.
export function legacyImportDigest(chat){
  return createHash('sha256').update(JSON.stringify(canonical({
    id:chat.id,title:chat.title,history:chat.history,view:chat.view,runs:chat.runs||[],
    projectId:chat.projectId||null,projectVersionId:chat.projectVersionId||null,github:chat.github||null
  }))).digest('hex');
}
export function legacyImportDecision(old,incoming,deleted,verifyOnly=false){
  if(deleted)throw chatConflict();
  if(!old){
    if(verifyOnly)throw Object.assign(Error('แชทเก่านี้ไม่มีบนเซิร์ฟเวอร์ ต้องยืนยันก่อนนำเข้าใหม่'),{status:409,code:'CHAT_CONFLICT'});
    return 'create';
  }
  if(old.legacyImportDigest===incoming.legacyImportDigest)return 'verified';
  // A migrated record with a receipt is never re-imported if its old source changed.
  if(!old.legacyImportDigest && legacyImportDigest(old)===incoming.legacyImportDigest)return 'attach';
  throw chatConflict();
}
