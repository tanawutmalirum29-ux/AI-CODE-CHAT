// A stored legacy chat starts at revision 1. Revision 0 is creation only.
// Old clients may create once, but must reload before replacing an existing chat.
export const chatRevision = chat => chat ? (Number.isSafeInteger(chat.revision) && chat.revision > 0 ? chat.revision : 1) : 0;
export const chatConflict = () => Object.assign(new Error('แชทมีการเปลี่ยนแปลงหรือถูกลบแล้ว กรุณาเปิดแชทใหม่ก่อนบันทึก (ฉบับของคุณยังอยู่)'), {status:409,code:'CHAT_CONFLICT'});
export function checkChatRevision(chat, expected, deleted = false) {
  const revision = chatRevision(chat);
  if (deleted || (expected == null ? revision !== 0 : !Number.isSafeInteger(expected) || expected !== revision)) throw chatConflict();
  return revision + 1;
}
export function deletedChat(db, login, id) {
  return Object.hasOwn(db.chatTombstones?.[login] || {}, id);
}
export function markChatDeleted(db, login, id) {
  const tombstones = (db.chatTombstones ||= {});
  Object.defineProperty(tombstones[login] ||= {}, id, {value:true,writable:true,enumerable:true,configurable:true});
}
