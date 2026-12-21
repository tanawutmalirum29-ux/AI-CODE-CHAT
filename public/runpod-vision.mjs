import { isRunPodBase, STUDIO_LIMITS } from './studio-utils.mjs';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const missing = () => new Error('เปิดภาพเดิมไม่ได้ กรุณาแนบภาพอีกครั้ง ระบบยังไม่ได้ส่งคำขอไปที่โมเดล');

// A saved history row contains metadata only. Use attachments from the exact
// original turn, never a neighbouring message, a thumbnail, or an arbitrary URL.
export function savedAttachments(index, runs, view) {
  const original = runs.find(r => r.userMessageIndex === index && !r.resumedFromRunId);
  if (!original?.id) return [];
  const pos = view.findIndex(v => v.r === 'a' && v.runId === original.id);
  const user = view[pos - 1];
  return user?.r === 'u' && Array.isArray(user.attachments) ? user.attachments : [];
}

async function sourceBlob(image, saved, signal) {
  if (image.data) {
    if (!/^image\/(?:jpeg|png|webp)$/i.test(image.mime)) throw missing();
    const raw = atob(image.data);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new Blob([bytes], {type: image.mime});
  }
  const vault = image.vaultId || saved?.vaultId;
  const id = vault || saved?.mediaId;
  if (typeof id !== 'string' || !uuid.test(id)) throw missing();
  const path = vault ? '/api/studio/vault/' + id + '/file' : '/api/studio/media/' + id;
  const response = await fetch(path, { signal, mode:'same-origin', redirect:'error', cache:'no-store' });
  if (response.status !== 200 || !/^image\/(?:jpeg|png|webp)\b/i.test(response.headers.get('content-type') || '') ||
      Number(response.headers.get('content-length')) > STUDIO_LIMITS.maxUploadBytes) {
    await response.body?.cancel();
    throw missing();
  }
  return response.blob();
}

// Decode before the request, then send a baseline sRGB JPEG without the source
// container, EXIF or colour profile. Keep the original upload and history intact.
async function visionCopy(blob, count, signal) {
  if (!blob.size || blob.size > STUDIO_LIMITS.maxUploadBytes) throw missing();
  const img = new Image(), canvas = document.createElement('canvas');
  const url = URL.createObjectURL(blob);
  try {
    img.src = url;
    await img.decode();
    signal?.throwIfAborted();
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h) throw missing();
    const scale = Math.min(1, 2560 / Math.max(w,h), Math.sqrt(4194304 / (w * h * count)));
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d', {colorSpace:'srgb'});
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const encoded = canvas.toDataURL('image/jpeg', 0.94);
    if (!encoded.startsWith('data:image/jpeg;base64,/9j/')) throw missing();
    return {mime:'image/jpeg', data:encoded.slice(encoded.indexOf(',') + 1)};
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 1;
  }
}

export async function visionMessages(provider, history, index, runs, view, signal) {
  if (!isRunPodBase(provider?.baseUrl) || !/^wut-friend(?::latest)?$/.test(provider.model)) return history;
  const original = history[index];
  if (original?.role !== 'user' || !original.images?.length) return history;
  const images = [], saved = savedAttachments(index, runs, view);
  if (original.images.length > STUDIO_LIMITS.maxRefs) throw new Error('แนบได้สูงสุด 8 ภาพต่อข้อความ');
  for (const [i, image] of original.images.entries()) {
    try {
      signal?.throwIfAborted();
      const ref = saved.length === original.images.length ? saved[i] : null;
      const blob = await sourceBlob(image, ref, signal);
      images.push(await visionCopy(blob, original.images.length, signal));
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('ภาพที่ ' + (i + 1) + ' อ่านไม่ได้ กรุณาแนบรูปใหม่เป็น JPEG หรือ PNG ระบบยังไม่ได้ส่งคำขอไปที่โมเดล');
    }
  }
  const messages = history.slice();
  messages[index] = { ...original, images };
  return messages;
}
