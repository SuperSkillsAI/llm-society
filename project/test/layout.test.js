// Tests for shared/layout.js, run against a saved copy of the ORIGINAL map (test/fixtures/map-original/layout.json); the current map is checked in editedMap.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createLayout, samplePolyline } from '../shared/layout.js';

const data = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const layout = createLayout(data);

function centroidOf(poly) {
  return [
    poly.reduce((s, p) => s + p[0], 0) / poly.length,
    poly.reduce((s, p) => s + p[1], 0) / poly.length,
  ];
}

test('foodSources has 31 entries with unique ids, all inside the food area', () => {
  const sources = layout.foodSources();
  assert.equal(sources.length, 31);
  assert.equal(new Set(sources.map((s) => s.id)).size, 31);
  for (const s of sources) assert.ok(layout.inFoodArea(s.x, s.z), `${s.id} is outside the food area`);
});

test('gates lists the track gate and the red wall gate, each 12 m wide', () => {
  const gates = layout.gates();
  assert.equal(gates.length, 2);
  assert.deepEqual(gates.map((g) => g.id), ['gate-track', 'gate-red']);
  for (const g of gates) assert.equal(g.width, 12);
});

test('nearWater finds the river on its bank, the waterfall at the pool centre, and nothing at spawn', () => {
  const e = data.river.edgeA[10];
  const onBank = layout.nearWater(e[0], e[1], 3);
  assert.equal(onBank.kind, 'river');
  assert.ok(onBank.distance < 0.01, `distance ${onBank.distance}`);

  const [cx, cz] = data.waterfall.pool.center;
  const pool = layout.nearWater(cx, cz, 3);
  assert.equal(pool.kind, 'waterfall');
  assert.equal(pool.distance, 0);

  assert.equal(layout.nearWater(0, 0, 3), null);
});

test('places returns the 8 named places, each with at least one point', () => {
  const places = layout.places();
  assert.deepEqual(
    places.map((p) => p.id),
    ['river', 'waterfall', 'food-area', 'red-wall', 'red-gate', 'track-gate', 'free-space', 's-box'],
  );
  for (const p of places) assert.ok(p.points.length >= 1, `${p.id} has no points`);
});

test('inSBox is true at the S polygon centroid and false at spawn', () => {
  const [cx, cz] = centroidOf(data.sBox.polygon);
  assert.equal(layout.inSBox(cx, cz), true);
  assert.equal(layout.inSBox(0, 0), false);
});

test('samplePolyline keeps the first and last points of a straight polyline', () => {
  const out = samplePolyline([[0, 0], [100, 0]], 40);
  assert.deepEqual(out[0], [0, 0]);
  assert.deepEqual(out[out.length - 1], [100, 0]);
  assert.deepEqual(out, [[0, 0], [100, 0]]);
});

test('createLayout refuses no data, and a map without river, waterfall or food has no water and no food', () => {
  assert.throws(() => createLayout(null), /no layout data/);
  const bare = createLayout({ ...data, river: undefined, waterfall: undefined, food: undefined });
  assert.deepEqual(bare.foodSources(), []);
  assert.equal(bare.nearWater(0, 0, 5000), null);
  assert.equal(bare.waterEdgePoint('river', 0, 0), null);
  assert.equal(bare.waterEdgePoint('waterfall', 0, 0), null);
  assert.equal(bare.inFoodArea(500, -900), false);
  assert.deepEqual(bare.places().map((p) => p.id).filter((id) => ['river', 'waterfall', 'food-area'].includes(id)), []);
});
