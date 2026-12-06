// Tests for the pure wall soups shared by the server and the browser (shared/featureSoups.js), using
// the real layout. height() is flat (0) unless a test says otherwise, so only the layout shapes matter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { buildFeatureSoups } from '../shared/featureSoups.js';
import { buildFeatureColliders } from '../server/world/features.js';

const L = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const flat = () => 0;

test('the soups are deterministic: two calls give deep-equal output', () => {
  const a = buildFeatureSoups({ layout: L, height: flat });
  const b = buildFeatureSoups({ layout: L, height: flat });
  assert.equal(JSON.stringify(a.statics[0].positions), JSON.stringify(b.statics[0].positions));
  assert.deepEqual(a.sections.map((s) => s.id), b.sections.map((s) => s.id));
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('four static soups with valid triangle indices and finite numbers', () => {
  const { statics } = buildFeatureSoups({ layout: L, height: flat });
  assert.deepEqual(statics.map((s) => s.id), ['red-wall', 'river-banks', 'west-edge', 'world-edge']);
  for (const s of statics) {
    const nv = s.positions.length / 3;
    assert.equal(s.indices.length % 3, 0, `${s.id} index count is not a multiple of 3`);
    assert.ok(s.indices.every((i) => Number.isInteger(i) && i >= 0 && i < nv), `${s.id} has an index out of range`);
    assert.ok(s.positions.every(Number.isFinite), `${s.id} has a non-finite coordinate`);
    assert.ok(s.indices.every(Number.isFinite), `${s.id} has a non-finite index`);
  }
});

test('track sections are tw-0..tw-(n-1), n > 500, each an 8-vertex 12-triangle box', () => {
  const { sections } = buildFeatureSoups({ layout: L, height: flat });
  assert.ok(sections.length > 500, `only ${sections.length} sections`);
  sections.forEach((s, i) => {
    assert.equal(s.id, 'tw-' + i);
    assert.equal(s.positions.length / 3, 8, `${s.id} vertex count`);
    assert.equal(s.indices.length / 3, 12, `${s.id} triangle count`);
  });
});

test('gates stay open: no red-wall vertex near the red gate, no section centre near the track gate', () => {
  const { statics, sections } = buildFeatureSoups({ layout: L, height: flat });
  const red = statics.find((s) => s.id === 'red-wall');
  const g = L.redWall.gate;
  for (let i = 0; i < red.positions.length; i += 3) {
    const d = Math.hypot(red.positions[i] - g.x, red.positions[i + 2] - g.z);
    assert.ok(d >= 4, `red-wall vertex ${d.toFixed(2)} m from the red gate`);
  }
  const tg = L.track.gates[0];
  for (const s of sections) {
    const d = Math.hypot(s.center.x - tg.x, s.center.z - tg.z);
    assert.ok(d >= 5, `${s.id} centre ${d.toFixed(2)} m from the track gate`);
  }
});

test('the server colliders have the same vertex counts as the soups', () => {
  const soups = buildFeatureSoups({ layout: L, height: flat });
  const built = buildFeatureColliders({ layout: L, height: flat });
  for (const s of soups.statics) {
    const m = built.statics.find((b) => b.id === s.id).mesh;
    assert.equal(m.geometry.attributes.position.count, s.positions.length / 3, `${s.id} vertex count`);
  }
  assert.equal(built.sections.length, soups.sections.length);
});

test('with a sloped height the red-wall tops rise with x', () => {
  const { statics } = buildFeatureSoups({ layout: L, height: (x) => x * 0.01 });
  const p = statics.find((s) => s.id === 'red-wall').positions;
  let xMin = Infinity, xMax = -Infinity;
  for (let i = 0; i < p.length; i += 3) { xMin = Math.min(xMin, p[i]); xMax = Math.max(xMax, p[i]); }
  // highest top among the vertices at each end of the wall (within 5 m of the extreme x)
  let topLow = -Infinity, topHigh = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] <= xMin + 5) topLow = Math.max(topLow, p[i + 1]);
    if (p[i] >= xMax - 5) topHigh = Math.max(topHigh, p[i + 1]);
  }
  assert.ok(topHigh > topLow, `top at high x ${topHigh.toFixed(2)} is not above top at low x ${topLow.toFixed(2)}`);
});
