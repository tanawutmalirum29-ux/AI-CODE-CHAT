/**
 * Promote a project-version metadata record to an exported version without
 * accidentally overwriting its encrypted ZIP payload with metadata-only data.
 */
export async function prepareExportedVersion(version, { isNew = false, loadFull } = {}) {
  if (!version?.id) throw new Error('ไม่พบข้อมูลเวอร์ชันสำหรับบันทึกสถานะส่งออก');
  if (version.exported) return { version, versionToPersist: null };

  const full = isNew ? version : await loadFull?.(version.id);
  if (!full?.encryptedZip) {
    throw new Error(`ไม่พบข้อมูล ZIP ที่เข้ารหัสของ Snapshot ${version.id}; ยกเลิกการบันทึกสถานะส่งออกเพื่อป้องกันข้อมูลหาย`);
  }

  const promoted = { ...full, exported: true };
  return { version: promoted, versionToPersist: promoted };
}
