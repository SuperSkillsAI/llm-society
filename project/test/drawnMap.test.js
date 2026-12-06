// What the map editor draws reaches the sim: sculpted ground, ponds (drinkable, named, carved), walls and blocks
// (colliders), food fields and named places. Uses the current map with drawn things added in memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSculpt } from '../shared/sculpt.js';
import { createLayout } from '../shared/layout.js';
import { buildFeatureSoups } from '../shared/featureSoups.js';
import { makeHeight } from '../src/terrain.js';
import { listObjects, pick, moveBy, setVertex, insertVertex, removeVertex, fillField, nextId, walkable } from '../src/editor/model.js';

const base = () => JSON.parse(fs.readFileSync(new URL('../src/manifest.json', import.meta.url), 'utf8'));
const POND = [[600, -300], [640, -300], [640, -260], [600, -260]];

test('sculpt: painted heights survive saving and loading, and nothing painted means no change', () => {
  const s = createSculpt(null);
  assert.equal(s.sample(500, -500), 0);
  s.paint(500, -500, 20, (x, z, cur) => cur + 3);
  assert.ok(Math.abs(s.sample(500, -500) - 3) < 0.01);
  s.paint(500, -500, 20, (x, z, cur) => cur - 5);
  const again = createSculpt(JSON.parse(JSON.stringify(s.toJSON())));
  assert.ok(Math.abs(again.sample(500, -500) + 2) < 0.01);
  assert.equal(again.sample(900, -900), 0);
  assert.ok(Math.abs(again.sample(-501, 502)) < 1e-9, 'negative coordinates are their own chunks');
});

test('sculpt raises the countryside, but never the road or a city', () => {
  const m = base();
  const s = createSculpt(null);
  for (const [x, z] of [[500, -500], [100, 0]]) s.paint(x, z, 10, (wx, wz, cur) => cur + 4);
  const before = makeHeight(m), after = makeHeight(m, { sculpt: s });
  assert.ok(after(500, -500) - before(500, -500) > 3.9);
  assert.equal(after(100, 0), before(100, 0), 'the road stays flat');
  m.layout.sculpt = s.toJSON();
  assert.ok(makeHeight(m)(500, -500) - before(500, -500) > 3.9, 'and the saved form gives the same ground');
});

test('a pond is dug into the ground, can be drunk from, and is a named landmark', () => {
  const m = base();
  m.layout.ponds = [{ id: 'pond-1', name: 'the mill pond', polygon: POND, depth: 2.5 }];
  const dug = makeHeight(m)(620, -280), flat = makeHeight(base())(620, -280);
  assert.ok(flat - dug > 2, `pond floor is ${flat - dug} m down`);
  const layout = createLayout(m.layout);
  const w = layout.nearWater(620, -255, 6);
  assert.equal(w.kind, 'pond'); assert.equal(w.name, 'the mill pond'); assert.ok(w.distance <= 5.1);
  assert.equal(layout.nearWater(700, -280, 6), null);
  const edge = layout.waterEdgePoint('pond-1', 700, -280);
  assert.equal(edge.x, 640);
  const place = layout.places().find((p) => p.id === 'pond-1');
  assert.ok(place.water && place.landmark && place.name === 'the mill pond');
});

test('walls and blocks get colliders; named places and food fields reach the layout', () => {
  const m = base();
  const L = m.layout;
  L.walls = [{ id: 'wall-1', points: [[500, -400], [540, -400]], height: 5, thickness: 1 }];
  L.blocks = [{ id: 'block-1', x: 520, z: -450, w: 8, d: 6, h: 4, rot: 0 }];
  L.places = [{ id: 'place-1', name: 'the old well', x: 510, z: -480 }];
  L.foodFields = [{ id: 'field-1', polygon: POND }];
  const height = makeHeight(m);
  const soups = buildFeatureSoups({ layout: L, height });
  const wall = soups.statics.find((s) => s.id === 'wall:wall-1'), block = soups.statics.find((s) => s.id === 'block:block-1');
  assert.ok(wall && wall.indices.length > 0 && block && block.indices.length === 36);
  const ys = wall.positions.filter((_, i) => i % 3 === 1);
  assert.ok(Math.max(...ys) - height(520, -400) > 4.5, 'the wall is about 5 m tall');
  const layout = createLayout(L);
  assert.ok(layout.places().some((p) => p.name === 'the old well'));
  assert.equal(layout.inFoodArea(620, -280), true);
  assert.equal(layout.inFoodArea(700, -280), false);
});

test('editor model: picking, moving a city, reshaping a wall, planting a field', () => {
  const m = base();
  m.layout.walls = [{ id: 'wall-1', points: [[500, -400], [540, -400]] }];
  const objs = listObjects(m);
  assert.equal(pick(objs, 520, -400.5, 2).key, 'wall:wall-1');
  const meridian = m.zones.find((z) => z.id === 'meridian');
  const cx = (meridian.rect[0] + meridian.rect[2]) / 2, cz = (meridian.rect[1] + meridian.rect[3]) / 2;
  const city = pick(objs, cx, cz, 2);
  assert.equal(city.key, 'zone:meridian');
  const [ox, , oz] = meridian.offset, [r0, r1] = meridian.rect;
  moveBy(city, 30, -20);
  assert.deepEqual([meridian.offset[0], meridian.offset[2], meridian.rect[0], meridian.rect[1]], [ox + 30, oz - 20, r0 + 30, r1 - 20]);
  const wall = objs.find((o) => o.key === 'wall:wall-1');
  const i = insertVertex(wall, 0, 520, -390);
  setVertex(wall, i, 520, -380);
  assert.deepEqual(wall.pts, [[500, -400], [520, -380], [540, -400]]);
  assert.equal(removeVertex(wall, 1), true);
  assert.equal(removeVertex(wall, 1), false, 'a wall keeps at least 2 points');
  const spots = fillField(POND, 10, () => 0.5);
  assert.equal(spots.length, 16);
  assert.equal(nextId([{ id: 'food-3' }], 'food', 'even'), 'food-4');
  assert.equal(nextId([{ id: 'food-3' }], 'food', 'odd'), 'food-5');
  assert.equal(walkable(m, 0, 0), true);
  assert.equal(walkable(m, 2000, 600), false);
});
