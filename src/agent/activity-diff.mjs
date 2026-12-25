/**
 * Small, dependency-free line diff for user-visible Agent activity.
 * Only changed lines plus three surrounding context lines are returned.
 * This is a display artifact; it is never fed back to the model.
 */
function myersOperations(oldLines, newLines) {
  const n = oldLines.length, m = newLines.length, max = n + m;
  const v = new Map([[1, 0]]);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v.get(k - 1) ?? -Infinity) < (v.get(k + 1) ?? -Infinity));
      let x = down ? (v.get(k + 1) ?? 0) : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && oldLines[x] === newLines[y]) { x++; y++; }
      v.set(k, x);
      if (x >= n && y >= m) return backtrack(trace, oldLines, newLines, n, m);
    }
  }
  return [];
}

function backtrack(trace, oldLines, newLines, n, m) {
  let x = n, y = m;
  const operations = [];
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d], k = x - y;
    const down = k === -d || (k !== d && (v.get(k - 1) ?? -Infinity) < (v.get(k + 1) ?? -Infinity));
    const previousK = down ? k + 1 : k - 1;
    const previousX = v.get(previousK) ?? 0;
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      operations.push({ type: 'equal', line: oldLines[x - 1] });
      x--; y--;
    }
    if (d === 0) break;
    if (x === previousX) {
      operations.push({ type: 'insert', line: newLines[y - 1] });
      y--;
    } else {
      operations.push({ type: 'delete', line: oldLines[x - 1] });
      x--;
    }
  }
  return operations.reverse();
}

/** @returns {{patch:string, additions:number, deletions:number, changed:boolean}} */
export function createUnifiedDiff(oldText, newText, filePath = 'file', context = 3) {
  const splitLines = value => { const text = String(value ?? '').replace(/\r\n/g, '\n'); return text.length ? text.split('\n') : []; };
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const operations = myersOperations(oldLines, newLines);
  const changedAt = [];
  let oldLine = 1, newLine = 1, additions = 0, deletions = 0;
  const numbered = operations.map((op, index) => {
    const row = { ...op, index, oldLine: null, newLine: null };
    if (op.type === 'equal') { row.oldLine = oldLine++; row.newLine = newLine++; }
    else if (op.type === 'delete') { row.oldLine = oldLine++; deletions++; changedAt.push(index); }
    else { row.newLine = newLine++; additions++; changedAt.push(index); }
    return row;
  });
  if (!changedAt.length) return { patch: '', additions: 0, deletions: 0, changed: false };

  const groups = [];
  for (const index of changedAt) {
    const start = Math.max(0, index - Math.max(0, context));
    const end = Math.min(numbered.length - 1, index + Math.max(0, context));
    const last = groups.at(-1);
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else groups.push({ start, end });
  }
  const out = [`--- a/${filePath}`, `+++ b/${filePath}`];
  for (const group of groups) {
    const slice = numbered.slice(group.start, group.end + 1);
    const oldStart = slice.find(item => item.oldLine != null)?.oldLine ?? numbered.slice(0, group.start).filter(item => item.type !== 'insert').length + 1;
    const newStart = slice.find(item => item.newLine != null)?.newLine ?? numbered.slice(0, group.start).filter(item => item.type !== 'delete').length + 1;
    const oldCount = slice.filter(item => item.type !== 'insert').length;
    const newCount = slice.filter(item => item.type !== 'delete').length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const item of slice) {
      const prefix = item.type === 'insert' ? '+' : item.type === 'delete' ? '-' : ' ';
      out.push(prefix + item.line);
    }
  }
  return { patch: out.join('\n'), additions, deletions, changed: true };
}

export function describeFileChange(change) {
  if (!change || typeof change !== 'object') return 'มีการเปลี่ยนไฟล์';
  const labels = { added: 'เพิ่มไฟล์', modified: 'แก้ไขไฟล์', deleted: 'ลบไฟล์' };
  if (change.binary) return `${labels[change.kind] || 'เปลี่ยนไฟล์'} · ไฟล์ไบนารี · ${Number(change.beforeBytes || 0).toLocaleString('th-TH')} → ${Number(change.afterBytes || 0).toLocaleString('th-TH')} bytes`;
  return `${labels[change.kind] || 'เปลี่ยนไฟล์'} · +${Number(change.additions || 0)} บรรทัด · −${Number(change.deletions || 0)} บรรทัด`;
}


// Display-only thumbnails of verified raster file writes. Keep preview payload bounded;
// never include SVG/HTML or arbitrary URLs, and do not send these to the coding model.
export const ACTIVITY_IMAGE_BUDGET = 192 * 1024;
export function createImageActivityPreview(filePath, bytes, remaining = ACTIVITY_IMAGE_BUDGET) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > Math.min(96 * 1024, remaining)) return null;
  const path = String(filePath || '').toLowerCase();
  let mime = '';
  if (path.endsWith('.png') && bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) mime = 'image/png';
  else if (/\.(jpe?g)$/.test(path) && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = 'image/jpeg';
  else if (path.endsWith('.gif') && ['GIF87a','GIF89a'].includes(bytes.subarray(0,6).toString('ascii'))) mime = 'image/gif';
  else if (path.endsWith('.webp') && bytes.subarray(0,4).toString('ascii') === 'RIFF' && bytes.subarray(8,12).toString('ascii') === 'WEBP') mime = 'image/webp';
  return mime ? { mime, base64: bytes.toString('base64') } : null;
}
