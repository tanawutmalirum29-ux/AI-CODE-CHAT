import test from 'node:test';
import assert from 'node:assert/strict';
import { framePadDimensions, normalizeCropRect } from '../public/studio-image-utils.mjs';

test('crop rectangles clamp to source pixel bounds and preserve exact source coordinates', () => {
  assert.deepEqual(normalizeCropRect({ x: 20.4, y: 10.2, w: 60.1, h: 30.3 }, 100, 60),
    { x: 20, y: 10, w: 61, h: 31 });
  assert.deepEqual(normalizeCropRect({ x: -10, y: -5, w: 40, h: 30 }, 100, 60),
    { x: 0, y: 0, w: 30, h: 25 });
  assert.equal(normalizeCropRect({ x: 5, y: 5, w: 4, h: 4 }, 100, 60), null);
});

test('padding a landscape or portrait frame never crops its content', () => {
  const landscape = framePadDimensions(1600, 900, 1);
  assert.equal(landscape.width, landscape.height);
  assert.equal(landscape.contentWidth, 1600);
  assert.equal(landscape.x, 0);
  assert.ok(landscape.y > 0);
  const portrait = framePadDimensions(900, 1600, 16 / 9);
  assert.ok(Math.abs(portrait.width / portrait.height - 16 / 9) < 0.001);
  assert.equal(portrait.contentHeight, portrait.height);
  assert.ok(portrait.x > 0);
});

test('padding respects Bridge image limits without changing aspect', () => {
  const frame = framePadDimensions(4096, 4096, 9 / 16, { maxSide: 2048, maxPixels: 2_000_000 });
  assert.ok(frame.width <= 2048 && frame.height <= 2048);
  assert.ok(frame.width * frame.height <= 2_000_000);
  assert.ok(Math.abs(frame.width / frame.height - 9 / 16) < 0.01);
});
