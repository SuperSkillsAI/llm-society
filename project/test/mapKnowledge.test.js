// Tests for server/agents/mapKnowledge.js, using the real src/layout.json and src/manifest.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createLayout } from '../shared/layout.js';
import { createMapKnowledge } from '../server/agents/mapKnowledge.js';

const layoutData = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));
const layout = createLayout(layoutData);

const makeMap = () => createMapKnowledge({ layout, manifest });
const at = (x, z) => ({ x, y: 0, z });
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

test('nothing is known before any visit', () => {
  const k = makeMap();
  const d = k.describe('A', at(100, -100));
  assert.deepEqual(d.known, []);
  assert.equal(k.exploredCount('A'), 0);
});

test('standing inside Meridian discovers it, but not the Frontline zone next to it', () => {
  const k = makeMap();
  const found = k.visit('A', at(100, -100)).map((p) => p.id);
  assert.ok(found.includes('meridian'));
  assert.ok(!found.includes('frontline'));
  assert.ok(k.exploredCount('A') > 0);
});

test('a place is named only after a visit, with a compass direction and distance rounded to 10 m', () => {
  const k = makeMap();
  const river = layout.places().find((p) => p.id === 'river');
  const [rx, rz] = river.points[0];
  const near = at(rx - 10, rz); // 10 m from a sample point on the river
  const before = k.describe('A', near);
  assert.ok(!before.known.some((e) => e.name === 'the river'));

  k.visit('A', near);
  const entry = k.describe('A', near).known.find((e) => e.name === 'the river');
  assert.ok(entry, 'the river is now known');
  assert.ok(COMPASS.includes(entry.direction) || entry.direction === 'here');
  assert.equal(entry.distance % 10, 0);
  assert.ok(entry.distance <= 20);
});

test('newPlaces reports each discovery once', () => {
  const k = makeMap();
  const first = k.visit('A', at(100, -100));
  assert.ok(first.some((p) => p.id === 'meridian'));
  const reported = k.newPlaces('A');
  assert.ok(reported.some((p) => p.id === 'meridian'));
  assert.deepEqual(k.newPlaces('A'), []);
  assert.deepEqual(k.visit('A', at(100, -100)), [], 'revisiting the same ground finds nothing new');
  assert.deepEqual(k.newPlaces('A'), []);
});

test('unexplored lists untried directions, drops one after walking 200 m that way, and skips out-of-bounds directions', () => {
  const k = makeMap();
  k.visit('A', at(100, -100));
  let d = k.describe('A', at(100, -100));
  assert.ok(d.unexplored.includes('north'));
  assert.ok(d.unexplored.length <= 4);

  k.visit('A', at(100, -300)); // 200 m due north of the starting point
  d = k.describe('A', at(100, -100));
  assert.ok(!d.unexplored.includes('north'), 'north is explored now');
  assert.ok(d.unexplored.includes('east'), 'east is still unexplored');

  // west of x = -200 runs past the world edge at x = -260, so those directions are never listed
  const edge = k.describe('B', at(-200, -100));
  assert.ok(!edge.unexplored.includes('west'));
  assert.ok(!edge.unexplored.includes('north-west'));
  assert.ok(!edge.unexplored.includes('south-west'));
});

test('seen adds "Tom\'s home" to the known list and keeps at most 6 remembered things', () => {
  const k = makeMap();
  k.seen('A', { kind: 'home', owner: 'Tom', id: 'home-Tom', x: 110, z: -100 });
  const known = k.describe('A', at(100, -100)).known;
  assert.ok(known.some((e) => e.name === "Tom's home"));

  for (let i = 0; i < 8; i++) {
    k.seen('A', { kind: 'stash', owner: 'Ann', id: `stash-${i}`, x: 100 + i, z: -100 });
  }
  const saved = k.toJSON().things.A;
  assert.equal(saved.length, 6);
  assert.ok(!saved.some(([id]) => id === 'home-Tom'), 'the oldest entry was dropped');
});

test('the sketch text is the same for every agent and mentions km', () => {
  const k = makeMap();
  const a = k.describe('A', at(100, -100)).sketch;
  const b = k.describe('B', at(-200, 300)).sketch;
  assert.equal(a, b);
  assert.match(a, /km east to west/);
  assert.match(a, /km north to south/);
});

test('toJSON and load round-trip explored cells, known places and things; load(null) is safe', () => {
  const k = makeMap();
  k.visit('A', at(100, -100));
  k.seen('A', { kind: 'home', owner: 'Tom', id: 'home-Tom', x: 110, z: -100 });
  const json = JSON.parse(JSON.stringify(k.toJSON()));

  const other = makeMap();
  other.load(json);
  assert.equal(other.exploredCount('A'), k.exploredCount('A'));
  assert.deepEqual(other.toJSON(), k.toJSON());
  assert.deepEqual(other.describe('A', at(100, -100)).known, k.describe('A', at(100, -100)).known);
  assert.doesNotThrow(() => other.load(null));
});

test('landmarks: the river is seen from 100 m away with a clear view, and not from 400 m or behind an obstacle', () => {
  const river = layout.places().find((p) => p.id === 'river');
  const [rx, rz] = river.points[1];
  const k = makeMap();
  // 100 m south of a river sample point: in range, clear view
  const seen = k.sight('A', at(rx, rz + 100), () => true);
  assert.ok(seen.some((l) => l.id === 'river'), 'river is in sight at 100 m');
  assert.ok(k.knownIds('A').includes('river'), 'seeing it teaches it');
  assert.ok(k.newPlaces('A').some((p) => p.id === 'river'), 'and reports it as a new discovery');
  // far away: nothing
  const far = makeMap();
  assert.deepEqual(far.sight('B', at(rx, rz + 400), () => true).filter((l) => l.id === 'river'), []);
  assert.ok(!far.knownIds('B').includes('river'));
  // in range but the view is blocked: nothing, and nothing is learned
  const blocked = makeMap();
  assert.deepEqual(blocked.sight('C', at(rx, rz + 100), () => false), []);
  assert.deepEqual(blocked.knownIds('C'), []);
});

test('landmarks: distance is rounded to 10 m with a compass direction, and known non-zone places can be listed for travel_to', () => {
  const field = layout.foodSources()[0];
  const k = makeMap();
  // A spot just outside the fields, south of the first food source.
  let z = field.z;
  while (layout.inFoodArea(field.x, z)) z += 5;
  const here = at(field.x, z + 40);
  const seen = k.sight('A', here, () => true).find((l) => l.id === 'food-area');
  assert.ok(seen, 'the food fields are in sight');
  assert.equal(seen.distance % 10, 0);
  assert.ok(COMPASS.includes(seen.direction));
  const entries = k.placeEntries('A', here);
  assert.ok(entries.some((e) => e.id === 'food-area' && e.name === 'the food fields'));
  assert.ok(!entries.some((e) => e.id === 'meridian'), 'zones are not listed as places');
});

test('waterEdgePoint finds the nearest bank or pool edge of one kind of water, however far away', () => {
  const edge = layout.waterEdgePoint('river', 0, 0);
  assert.ok(Number.isFinite(edge.x) && edge.distance > 100, 'the river is far from the spawn');
  const pool = layout.waterEdgePoint('waterfall', 0, 0);
  assert.ok(pool.distance > 100 && layout.nearWater(pool.x, pool.z, 1)?.kind === 'waterfall', 'the pool edge counts as waterfall water');
});

test('landmarks: water is measured to the real bank, so a bank 100 m away is seen even when every sample point is farther than 150 m', () => {
  const river = layout.places().find((p) => p.id === 'river');
  // The spot Apollo reached in a live test: 101 m from the northern bank, 165 m from the nearest sample point.
  const spot = at(441.93, -999.52);
  const nearestSample = Math.min(...river.points.map(([x, z]) => Math.hypot(x - spot.x, z - spot.z)));
  assert.ok(nearestSample > 150, 'setup: no sample point is within 150 m');
  const k = makeMap();
  const seen = k.sight('A', spot, () => true).find((l) => l.id === 'river');
  assert.ok(seen && seen.distance <= 110, 'the river is in sight at about 100 m');
});


test('landmarks: standing in the food fields, they are "here", not "in the distance"', () => {
  const field = layout.foodSources()[0];
  assert.ok(layout.inFoodArea(field.x, field.z), 'a food source lies inside the fields');
  const k = makeMap();
  const inside = at(field.x, field.z);
  assert.equal(k.sight('A', inside, () => true).some((l) => l.id === 'food-area'), false);
  assert.deepEqual(k.placesHere('A', inside), ['the food fields']);
  const entry = k.placeEntries('A', inside).find((e) => e.id === 'food-area');
  assert.equal(entry.direction, 'here');
  assert.equal(entry.distance, 0);
});


test('the waterfall edge is on the pool\'s real shore, so an agent can walk up to it and drink', () => {
  // From the road start, the nearest edge is a shore point (not a spot in the middle of the pool).
  const edge = layout.waterEdgePoint('waterfall', 0, 0);
  const pool = layout.data.waterfall.pool;
  const onShore = [pool.outlineA, pool.outlineB].some((outline) => outline.some(([x, z]) => Math.hypot(x - edge.x, z - edge.z) < 12));
  assert.ok(onShore, `edge ${edge.x.toFixed(0)}, ${edge.z.toFixed(0)} should lie on a pool outline`);
  assert.equal(layout.nearWater(edge.x, edge.z, 1)?.kind, 'waterfall');
  // 3 m from the shore is within drinking reach (DRINK_REACH 4 m).
  const away = { x: edge.x + (edge.x - pool.center[0] > 0 ? 3 : -3), z: edge.z };
  assert.ok(layout.nearWater(away.x, away.z, 4), 'a spot 3 m from the shore is close enough to drink');
});
