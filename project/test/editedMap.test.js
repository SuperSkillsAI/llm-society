// The current map: Fortnite OG Island, Octree Arena, the food fields, the river and the waterfall were taken out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLayout } from '../shared/layout.js';
import { makeHeight } from '../src/terrain.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../src/manifest.json', import.meta.url), 'utf8'));
const original = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));

test('the removed zones, food, river and waterfall are gone from the map data', () => {
  const ids = manifest.zones.map((z) => z.id);
  assert.ok(!ids.includes('fortnite-og') && !ids.includes('octree'));
  assert.deepEqual(ids.sort(), ['elderbloom', 'fortnite-city', 'frontline', 'meridian', 'meshcity', 'neon']);
  assert.equal(manifest.layout.river, undefined);
  assert.equal(manifest.layout.waterfall, undefined);
  assert.deepEqual(manifest.layout.food.sources, []);
  assert.ok(!(manifest.layout.keepClear || []).some((k) => k.id === 'fortnite-og'));
});

test('the layout of the current map has no food and no water, and still has the walls, road and gates', () => {
  const layout = createLayout(manifest.layout);
  assert.equal(layout.foodSources().length, 0);
  assert.equal(layout.nearWater(441, -650, 100000), null);
  assert.ok(layout.gates().length >= 2);
});

test('the ground no longer has a river bed or pool carved into it, and is the same elsewhere', () => {
  const now = makeHeight(manifest), before = makeHeight(original);
  // a point in the old river, and one in the old pool, are now dry ground
  assert.ok(now(1095, -1033) > before(1095, -1033) + 1, 'the river bed is filled in');
  assert.ok(now(-96, -372) > before(-96, -372) + 1, 'the pool is filled in');
  // the start of the road is untouched
  assert.equal(now(0, 0), before(0, 0));
});
