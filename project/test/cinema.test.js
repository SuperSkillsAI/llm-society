import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cinemaSettings, cinemaPath, cinemaStatsPath, alignmentError, ALIGN_TOLERANCE } from '../tools/city-assets/cinemaOptions.mjs';

test('cinemaSettings defaults: no simplify, no maps dropped, full textures at 4096 q90', () => {
  assert.deepEqual(cinemaSettings({}), {
    simplify: false, dropMaps: false, pixel: false, thin: false,
    texMax: 4096, quality: 90, meshoptLevel: 'medium',
  });
});

test('cinemaSettings honours per-zone texture size and quality overrides', () => {
  const s = cinemaSettings({ cinemaTexMax: 2048, cinemaQuality: 80 });
  assert.equal(s.texMax, 2048);
  assert.equal(s.quality, 80);
  assert.equal(s.simplify, false);
});

test('cinema output paths', () => {
  assert.equal(cinemaPath('octree'), 'public/cinema/octree.cinema.glb');
  assert.equal(cinemaStatsPath('octree'), 'public/cinema/octree.cinema.json');
});

test('alignmentError: zero for equal bounds, x/z only, symmetric', () => {
  const a = { min: [0, 0, 0], max: [10, 5, 10] };
  assert.equal(alignmentError(a, { min: [0, 0, 0], max: [10, 5, 10] }), 0);
  // a y difference of 100 is ignored
  assert.equal(alignmentError(a, { min: [0, 100, 0], max: [10, -95, 10] }), 0);
  // the largest x/z difference wins: min.z off by 0.2, max.z off by 0.3
  const b = { min: [0.1, 0, -0.2], max: [10, 5, 10.3] };
  assert.ok(Math.abs(alignmentError(a, b) - 0.3) < 1e-9);
  assert.equal(alignmentError(a, b), alignmentError(b, a));
});

test('ALIGN_TOLERANCE is half a metre', () => {
  assert.equal(ALIGN_TOLERANCE, 0.5);
});
