import crypto from 'node:crypto';
import { sniffMedia, STUDIO_LIMITS } from './public/studio-utils.mjs';

export class UploadError extends Error {
  constructor(message, status, code, retryable = false) {
    super(message);
    Object.assign(this, { status, code, retryable });
  }
}

// The web UI sends the original bytes. Keep the JSON contract for existing
// clients, the frame editor and internal Manga uploads.
export function uploadBody(req) {
  if (!Buffer.isBuffer(req.body)) return req.body || {};
  let name;
  try { name = decodeURIComponent(req.get('x-upload-name') || 'image'); }
  catch { throw new UploadError('ชื่อไฟล์ไม่ถูกต้อง', 400, 'UPLOAD_NAME'); }
  return {
    name, data: req.body, slot: req.get('x-upload-slot') || '',
    mime: req.get('content-type').split(';')[0].toLowerCase(),
    requestId: req.get('x-upload-id'), nsfwAllowed: req.get('x-upload-nsfw') === '1'
  };
}

export function parseUpload(body, isPublic) {
  const { data, slot = '', requestId } = body;
  if (requestId != null && (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId))) {
    throw new UploadError('รหัสอัปโหลดไม่ถูกต้อง', 400, 'UPLOAD_ID');
  }
  const imageLimit = isPublic ? STUDIO_LIMITS.maxUploadBytes : STUDIO_LIMITS.maxAdminUploadBytes;
  const videoSlot = ['chat','reference','face','target','mask'].includes(slot);
  const limit = videoSlot && !isPublic ? STUDIO_LIMITS.maxSwapVideoBytes : imageLimit;
  const tooLarge = max => new UploadError('ไฟล์ใหญ่เกิน ' + max / 1048576 + ' MiB', 413, 'UPLOAD_TOO_LARGE');
  let bytes = data, declared = body.mime;
  if (!Buffer.isBuffer(data)) {
    const raw = typeof data === 'string' ? data : '';
    const prefix = /^data:([^,;]{1,80});base64,/i.exec(raw);
    if (prefix) declared = prefix[1].toLowerCase();
    const encoded = raw.slice(prefix?.[0].length || 0);
    if (encoded.length > Math.ceil(limit / 3) * 4) throw tooLarge(limit);
    if (!encoded || encoded.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(encoded) ||
        (encoded.includes('=') && (encoded.length % 4 || encoded.indexOf('=') !== encoded.length - (encoded.endsWith('==') ? 2 : 1)))) {
      throw new UploadError('ข้อมูลภาพ Base64 ไม่ครบหรือไม่ถูกต้อง', 400, 'UPLOAD_ENCODING');
    }
    bytes = Buffer.from(encoded, 'base64');
  }
  const mime = sniffMedia(bytes);
  const isImage = ['image/jpeg', 'image/png', 'image/webp'].includes(mime);
  if (mime === 'video/mp4' && /^(heic|heix|hevc|hevx|mif1|msf1|avif|avis)$/.test(bytes.toString('latin1',8,12))) {
    throw new UploadError('กรุณาแปลง HEIC/HEIF เป็น JPEG ก่อนอัปโหลด',415,'UPLOAD_TYPE');
  }
  if (mime === 'image/png' && bytes.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new UploadError('ข้อมูลไฟล์ PNG ไม่ถูกต้อง',415,'UPLOAD_TYPE');
  }
  const max = isImage ? imageLimit : limit;
  if (bytes.length > max) throw tooLarge(max);
  if (!isImage && !(videoSlot && ['video/mp4', 'video/webm'].includes(mime))) {
    throw new UploadError('รองรับ PNG, JPG, WebP' + (videoSlot ? ' หรือวิดีโอ MP4, WebM' : ''), 400, 'UPLOAD_TYPE');
  }
  if (declared && declared !== mime && declared !== 'application/octet-stream') {
    throw new UploadError('ข้อมูลจริงไม่ตรงกับชนิดไฟล์ที่ระบุ', 415, 'UPLOAD_MIME');
  }
  const name = String(body.name ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
  const record = { name, mime, size: bytes.length };
  if (requestId) {
    record.uploadRequestId = requestId;
    record.uploadFingerprint = crypto.createHash('sha256')
      .update(JSON.stringify([slot, name, mime, isPublic, body.nsfwAllowed === true])).update(bytes).digest('hex');
  }
  return { record, bytes };
}

export const uploadResult = ({ id, name, mime, size }) => ({ id, name, mime, size });

export function existingUpload(state, record) {
  if (!record.uploadRequestId) return;
  const row = state.uploads.find(u => u.uploadRequestId === record.uploadRequestId);
  if (row && row.uploadFingerprint !== record.uploadFingerprint) {
    throw new UploadError('รหัสอัปโหลดนี้ใช้กับไฟล์อื่นแล้ว', 409, 'UPLOAD_CONFLICT');
  }
  return row;
}
