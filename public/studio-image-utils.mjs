// Geometry helpers for Studio image framing. Coordinates are always in source-image pixels.
export function normalizeCropRect(rect, width, height, minSide = 16) {
  const w = Math.max(1, Math.trunc(Number(width) || 0));
  const h = Math.max(1, Math.trunc(Number(height) || 0));
  if (!rect || typeof rect !== 'object') return null;
  const x1 = Math.max(0, Math.min(w, Math.floor(Number(rect.x) || 0)));
  const y1 = Math.max(0, Math.min(h, Math.floor(Number(rect.y) || 0)));
  const x2 = Math.max(0, Math.min(w, Math.ceil((Number(rect.x) || 0) + (Number(rect.w) || 0))));
  const y2 = Math.max(0, Math.min(h, Math.ceil((Number(rect.y) || 0) + (Number(rect.h) || 0))));
  const cw = x2 - x1, ch = y2 - y1;
  if (cw < minSide || ch < minSide) return null;
  return { x: x1, y: y1, w: cw, h: ch };
}

export function framePadDimensions(width, height, targetRatio, { maxSide = 4096, maxPixels = 16_777_216 } = {}) {
  const w = Math.max(1, Math.trunc(Number(width) || 0));
  const h = Math.max(1, Math.trunc(Number(height) || 0));
  const ratio = Number(targetRatio);
  if (!Number.isFinite(ratio) || ratio <= 0) throw new TypeError('targetRatio must be positive');
  let frameW = w, frameH = h;
  if (w / h > ratio) frameH = Math.ceil(w / ratio);
  else frameW = Math.ceil(h * ratio);
  const scale = Math.min(1, maxSide / Math.max(frameW, frameH), Math.sqrt(maxPixels / (frameW * frameH)));
  const outW = Math.max(1, Math.floor(frameW * scale));
  const outH = Math.max(1, Math.floor(frameH * scale));
  const contentW = Math.max(1, Math.round(w * scale));
  const contentH = Math.max(1, Math.round(h * scale));
  return {
    width: outW,
    height: outH,
    x: Math.floor((outW - contentW) / 2),
    y: Math.floor((outH - contentH) / 2),
    contentWidth: contentW,
    contentHeight: contentH,
    scale
  };
}

// ---- Interactive crop geometry (all values in source-image pixels) ----
// Rectangle spanning an anchor corner and the pointer; sx/sy (+1/-1) pick the growth direction.
export function cropFromAnchor(ax, ay, px, py, sx, sy, width, height, ratio = 0) {
  let w = Math.max(0, (px - ax) * sx), h = Math.max(0, (py - ay) * sy);
  if (ratio > 0) { w = Math.max(w, h * ratio); h = w / ratio; }
  const maxW = sx > 0 ? width - ax : ax, maxH = sy > 0 ? height - ay : ay;
  if (ratio > 0) {
    if (w > maxW) { w = maxW; h = w / ratio; }
    if (h > maxH) { h = maxH; w = h * ratio; }
  } else { w = Math.min(w, maxW); h = Math.min(h, maxH); }
  return { x: sx > 0 ? ax : ax - w, y: sy > 0 ? ay : ay - h, w, h };
}

// Drag one handle (n s e w ne nw se sw). Returns null when the result would be too small
// (or an edge handle is used while the aspect ratio is locked) so the caller keeps the last rect.
export function cropResizeRect(handle, p, start, width, height, minSide = 16, ratio = 0) {
  const west = handle.includes('w'), east = handle.includes('e'), north = handle.includes('n'), south = handle.includes('s');
  let x1 = start.x, y1 = start.y, x2 = start.x + start.w, y2 = start.y + start.h;
  if (ratio > 0) {
    if (handle.length !== 2) return null;
    const r = cropFromAnchor(west ? x2 : x1, north ? y2 : y1, p.x, p.y, west ? -1 : 1, north ? -1 : 1, width, height, ratio);
    return r.w < minSide || r.h < minSide ? null : r;
  }
  if (west) x1 = Math.max(0, Math.min(Math.max(0, p.x), x2 - minSide));
  if (east) x2 = Math.min(width, Math.max(Math.min(width, p.x), x1 + minSide));
  if (north) y1 = Math.max(0, Math.min(Math.max(0, p.y), y2 - minSide));
  if (south) y2 = Math.min(height, Math.max(Math.min(height, p.y), y1 + minSide));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function cropMoveRect(start, dx, dy, width, height) {
  return { x: Math.max(0, Math.min(width - start.w, start.x + dx)), y: Math.max(0, Math.min(height - start.h, start.y + dy)), w: start.w, h: start.h };
}

// Largest rectangle with `ratio` (w/h) that fits inside `rect`, kept centred. ratio <= 0 = free.
export function cropFitAspect(rect, ratio, width, height) {
  if (!(ratio > 0)) return { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  let w = rect.w, h = w / ratio;
  if (h > rect.h) { h = rect.h; w = h * ratio; }
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  return { x: Math.max(0, Math.min(width - w, cx - w / 2)), y: Math.max(0, Math.min(height - h, cy - h / 2)), w, h };
}

// Starting crop shown the first time the crop tool opens: centred, 80% of the image.
export function cropDefaultRect(width, height, ratio = 0, fill = 0.8) {
  return cropFitAspect({ x: width * (1 - fill) / 2, y: height * (1 - fill) / 2, w: width * fill, h: height * fill }, ratio, width, height);
}
