import test from 'node:test';
import assert from 'node:assert/strict';
import { cropFromAnchor, cropResizeRect, cropMoveRect, cropFitAspect, cropDefaultRect } from '../public/studio-image-utils.mjs';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

test('cropFromAnchor draws free rectangles in every direction and clamps to the image', () => {
  assert.deepEqual(cropFromAnchor(100, 100, 300, 250, 1, 1, 1000, 800), { x: 100, y: 100, w: 200, h: 150 });
  assert.deepEqual(cropFromAnchor(100, 100, 40, 20, -1, -1, 1000, 800), { x: 40, y: 20, w: 60, h: 80 });
  const clamped = cropFromAnchor(900, 700, 5000, 5000, 1, 1, 1000, 800);
  assert.deepEqual(clamped, { x: 900, y: 700, w: 100, h: 100 });
});

test('cropFromAnchor keeps the locked ratio and never leaves the image', () => {
  const r = cropFromAnchor(0, 0, 400, 100, 1, 1, 1000, 1000, 1);
  near(r.w / r.h, 1); assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1000 && r.y + r.h <= 1000);
  const edge = cropFromAnchor(900, 900, 2000, 2000, 1, 1, 1000, 1000, 16 / 9);
  near(edge.w / edge.h, 16 / 9); assert.ok(edge.x + edge.w <= 1000 + 1e-6 && edge.y + edge.h <= 1000 + 1e-6);
});

test('cropResizeRect free mode moves only the dragged edges and respects the minimum side', () => {
  const start = { x: 100, y: 100, w: 200, h: 200 };
  assert.deepEqual(cropResizeRect('e', { x: 500, y: 0 }, start, 1000, 800, 16), { x: 100, y: 100, w: 400, h: 200 });
  assert.deepEqual(cropResizeRect('nw', { x: 50, y: 60 }, start, 1000, 800, 16), { x: 50, y: 60, w: 250, h: 240 });
  const squashed = cropResizeRect('w', { x: 999, y: 0 }, start, 1000, 800, 16);
  assert.equal(squashed.w, 16);
});

test('cropResizeRect with a locked ratio only accepts corners and keeps the opposite corner fixed', () => {
  const start = { x: 100, y: 100, w: 200, h: 100 };
  assert.equal(cropResizeRect('e', { x: 500, y: 150 }, start, 1000, 800, 16, 2), null);
  const r = cropResizeRect('se', { x: 500, y: 300 }, start, 1000, 800, 16, 2);
  assert.equal(r.x, 100); assert.equal(r.y, 100); near(r.w / r.h, 2);
  assert.equal(cropResizeRect('se', { x: 100, y: 100 }, start, 1000, 800, 16, 2), null);
});

test('cropMoveRect clamps inside the image', () => {
  assert.deepEqual(cropMoveRect({ x: 10, y: 10, w: 100, h: 100 }, -50, 900, 500, 400), { x: 0, y: 300, w: 100, h: 100 });
});

test('cropFitAspect and cropDefaultRect produce centred rectangles with the requested ratio', () => {
  const sq = cropFitAspect({ x: 0, y: 0, w: 800, h: 400 }, 1, 800, 400);
  assert.deepEqual(sq, { x: 200, y: 0, w: 400, h: 400 });
  const d = cropDefaultRect(1000, 500, 9 / 16);
  near(d.w / d.h, 9 / 16); near(d.x + d.w / 2, 500); near(d.y + d.h / 2, 250);
  const full = cropDefaultRect(1000, 500);
  near(full.x, 100, 1e-6); near(full.y, 50, 1e-6); near(full.w, 800, 1e-6); near(full.h, 400, 1e-6);
});
