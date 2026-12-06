// Tests for server/needs/resources.js: food sources, homes and stashes, with the real createNeeds
// and a small fake layout. Each test uses its own clock and objects.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNeeds } from '../server/needs/needs.js';
import { createResources } from '../server/needs/resources.js';
import { createStatePersistence } from '../server/needs/persist.js';
import { createRecordings } from '../server/agents/recordings.js';
import { createMapKnowledge } from '../server/agents/mapKnowledge.js';
import { createLayout } from '../shared/layout.js';
import { CARRY_LIMIT, FOOD_CAPACITY, FOOD_REGROW_S } from '../server/config.js';

const layout = {
  foodSources: () => [{ id: 'food-1', x: 0, z: 0 }, { id: 'food-2', x: 50, z: 0 }],
};

function setup() {
  let t = 0;
  const now = () => 1000 * ++t;
  const needs = createNeeds({ now, timeScale: 1 });
  const res = createResources({ layout, needs, now, timeScale: 1 });
  const events = [];
  for (const kind of ['gather', 'store', 'take', 'claim']) {
    res.on(kind, (e) => events.push({ kind, ...e }));
  }
  return { needs, res, events };
}

const at = (x, z) => ({ x, y: 0, z });

test('gather success reduces stock and adds one food to the carrier', () => {
  const { needs, res } = setup();
  needs.register('A');
  const r = res.gather('A', 'food-1', at(1, 1));
  assert.deepEqual(r, { ok: true, stock: 2, food: 1 });
  assert.equal(needs.get('A').food, 1);
});

test('gather from too far away gives the exact error', () => {
  const { needs, res } = setup();
  needs.register('A');
  assert.deepEqual(res.gather('A', 'food-1', at(10, 0)), { ok: false, error: 'you are too far from that food source' });
  assert.equal(needs.get('A').food, 0);
});

test('gather from an empty source gives the exact error and leaves stock at 0', () => {
  const { needs, res } = setup();
  needs.register('A');
  for (let i = 0; i < FOOD_CAPACITY; i++) assert.equal(res.gather('A', 'food-1', at(0, 0)).ok, true);
  assert.deepEqual(res.gather('A', 'food-1', at(0, 0)), { ok: false, error: 'that food source is empty right now' });
  assert.equal(res.foodSources().find((f) => f.id === 'food-1').stock, 0);
  assert.equal(needs.get('A').food, FOOD_CAPACITY);
});

test('gather while carrying the limit returns the needs error and does not change stock', () => {
  const { needs, res } = setup();
  needs.register('A');
  needs.addFood('A', CARRY_LIMIT);
  assert.deepEqual(res.gather('A', 'food-1', at(0, 0)), { ok: false, error: `you cannot carry more food (limit ${CARRY_LIMIT})` });
  assert.equal(res.foodSources().find((f) => f.id === 'food-1').stock, FOOD_CAPACITY);
});

test('food regrows one item per FOOD_REGROW_S and is capped at FOOD_CAPACITY', () => {
  const { needs, res } = setup();
  needs.register('A');
  res.gather('A', 'food-1', at(0, 0)); // stock 2
  const stock = () => res.foodSources().find((f) => f.id === 'food-1').stock;
  res.tick(FOOD_REGROW_S);
  assert.equal(stock(), 3);
  res.gather('A', 'food-1', at(0, 0)); // stock 2 again
  res.tick(FOOD_REGROW_S * 3);
  assert.equal(stock(), FOOD_CAPACITY, 'regrowth stops at the capacity');
});

test('claimHome: new home, already yours, and a takeover that keeps the stash', () => {
  const { needs, res, events } = setup();
  needs.register('A');
  needs.register('B');
  const made = res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  assert.equal(made.ok, true);
  assert.equal(made.displaced, null);
  assert.equal(made.home.owner, 'A');

  assert.deepEqual(res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 }), { ok: false, error: 'that is already your home' });

  needs.addFood('A', 2);
  res.store('A', at(10, 0), 2);
  const took = res.claimHome('B', { id: 'home-A', x: 10, y: 0, z: 0 });
  assert.equal(took.ok, true);
  assert.equal(took.displaced, 'A');
  assert.equal(res.homeOf('B').id, 'home-A');
  assert.equal(res.homeOf('A'), null);
  assert.deepEqual(res.stashes(), [{ id: 'stash-home-A', owner: 'B', x: 10, y: 0, z: 0, food: 2 }]);
  assert.equal(events.filter((e) => e.kind === 'claim').at(-1).displaced, 'A');
});

test('claiming a second home releases the first and keeps its food', () => {
  const { needs, res } = setup();
  needs.register('A');
  res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  needs.addFood('A', 2);
  res.store('A', at(10, 0), 2);
  res.claimHome('A', { id: 'piece_5', x: 30, y: 0, z: 0 });
  assert.equal(res.homeOf('A').id, 'piece_5');
  const old = res.stashes().find((s) => s.id === 'stash-home-A');
  assert.equal(old.owner, null);
  assert.equal(old.food, 2);
});

test('store works near home, fails far away or with no home, and defaults to all carried food', () => {
  const { needs, res } = setup();
  needs.register('A');
  needs.addFood('A', 3);
  assert.deepEqual(res.store('A', at(0, 0), 1), { ok: false, error: 'you have no home to store things in' });

  res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  assert.deepEqual(res.store('A', at(0, 0), 1), { ok: false, error: 'you are too far from your home' });

  assert.deepEqual(res.store('A', at(9, 0), 2), { ok: true, stored: 2 });
  assert.equal(needs.get('A').food, 1);
  assert.deepEqual(res.store('A', at(9, 0)), { ok: true, stored: 1 }, 'missing count stores everything carried');
  assert.equal(needs.get('A').food, 0);
  assert.deepEqual(res.store('A', at(9, 0)), { ok: false, error: 'you are not carrying any food' });

  needs.addFood('A', 1);
  assert.deepEqual(res.store('A', at(9, 0), 5), { ok: false, error: 'you do not have that much food' });
});

test('take works from any owner within reach, flags theft only when the taker is not the owner', () => {
  const { needs, res, events } = setup();
  needs.register('A');
  needs.register('B');
  res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  needs.addFood('A', 2);
  res.store('A', at(10, 0), 2);

  assert.deepEqual(res.take('B', 'stash-home-A', at(8, 0)), { ok: true, taken: 1, owner: 'A' });
  assert.equal(events.filter((e) => e.kind === 'take').at(-1).theft, true);
  assert.deepEqual(res.take('A', 'stash-home-A', at(9, 0)), { ok: true, taken: 1, owner: 'A' });
  assert.equal(events.filter((e) => e.kind === 'take').at(-1).theft, false);

  assert.deepEqual(res.take('B', 'stash-home-A', at(30, 0)), { ok: false, error: 'you are too far from that stash' });
  assert.deepEqual(res.take('B', 'stash-home-A', at(9, 0)), { ok: false, error: 'that stash is empty' });
  assert.deepEqual(res.take('B', 'stash-nowhere', at(9, 0)), { ok: false, error: 'there is no such stash' });
});

test('stashes lists only homes that hold food', () => {
  const { needs, res } = setup();
  needs.register('A');
  res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  assert.deepEqual(res.stashes(), []);
  needs.addFood('A', 1);
  res.store('A', at(10, 0), 1);
  assert.deepEqual(res.stashes().map((s) => s.id), ['stash-home-A']);
});

test('clearHomesFor removes the home and its stash', () => {
  const { needs, res } = setup();
  needs.register('A');
  res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  needs.addFood('A', 2);
  res.store('A', at(10, 0), 2);
  assert.deepEqual(res.clearHomesFor('home-A'), { removed: true, food: 2 });
  assert.equal(res.homeOf('A'), null);
  assert.deepEqual(res.stashes(), []);
  assert.deepEqual(res.clearHomesFor('home-A'), { removed: false, food: 0 });
});

test('gather, store, take and claim events carry the documented payload keys', () => {
  const { needs, res, events } = setup();
  needs.register('A');
  needs.register('B');
  res.gather('A', 'food-1', at(0, 0));
  res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  res.store('A', at(10, 0), 1);
  res.take('B', 'stash-home-A', at(10, 0));

  const keys = (kind) => Object.keys(events.find((e) => e.kind === kind)).sort();
  assert.deepEqual(keys('gather'), ['agent', 'kind', 'source', 'stock', 't', 'x', 'z']);
  assert.deepEqual(keys('claim'), ['agent', 'displaced', 'home', 'kind', 't']);
  assert.deepEqual(keys('store'), ['agent', 'count', 'home', 'kind', 't']);
  assert.deepEqual(keys('take'), ['agent', 'count', 'home', 'kind', 'owner', 't', 'theft']);
});

test('toJSON and load round-trip stock, accum, homes and stash food; load(null) does not throw', () => {
  const { needs, res } = setup();
  needs.register('A');
  res.gather('A', 'food-1', at(0, 0));
  res.tick(1000);
  res.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  needs.addFood('A', 1);
  res.store('A', at(10, 0), 1);

  const json = JSON.parse(JSON.stringify(res.toJSON()));
  const other = setup().res;
  other.load(json);
  assert.deepEqual(other.toJSON(), res.toJSON());
  assert.deepEqual(other.stashes(), res.stashes());
  assert.doesNotThrow(() => other.load(null));
});

test('state persistence: save then load into fresh parts gives identical state; bad or missing files return false', async () => {
  const realLayout = createLayout(JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8')));
  const manifest = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));
  const makeParts = () => {
    const now = () => 1000;
    const needs = createNeeds({ now, timeScale: 1 });
    const resources = createResources({ layout: realLayout, needs, now, timeScale: 1 });
    const recordings = createRecordings({ now });
    const mapKnowledge = createMapKnowledge({ layout: realLayout, manifest });
    return { needs, resources, recordings, mapKnowledge };
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resources-test-'));
  try {
    const file = path.join(dir, 'state.json');
    const original = makeParts();
    const { needs, resources, recordings, mapKnowledge } = original;
    needs.register('A');
    needs.tick(3600);
    needs.addFood('A', 2);
    needs.eat('A');
    const src = resources.foodSources()[0];
    const feet = { x: src.x, y: 0, z: src.z };
    assert.equal(resources.gather('A', src.id, feet).ok, true);
    resources.claimHome('A', { id: 'home-A', x: src.x, y: 0, z: src.z });
    assert.equal(resources.store('A', feet, 1).ok, true);
    recordings.record('A', { place: { zone: 'Test', x: src.x, y: 0, z: src.z }, present: [], heard: [], events: [] });
    mapKnowledge.visit('A', feet);
    mapKnowledge.seen('A', { kind: 'home', owner: 'A', id: 'home-A', x: src.x, z: src.z });

    await createStatePersistence({ file, parts: original, now: () => 1 }).save();

    const fresh = makeParts();
    const loaded = await createStatePersistence({ file, parts: fresh, now: () => 1 }).load();
    assert.equal(loaded, true);
    for (const key of ['needs', 'resources', 'recordings', 'mapKnowledge']) {
      assert.deepEqual(fresh[key].toJSON(), original[key].toJSON(), key);
    }

    fs.writeFileSync(file, 'not json at all', 'utf8');
    assert.equal(await createStatePersistence({ file, parts: makeParts() }).load(), false);
    fs.writeFileSync(file, JSON.stringify({ v: 2 }), 'utf8');
    assert.equal(await createStatePersistence({ file, parts: makeParts() }).load(), false);
    assert.equal(await createStatePersistence({ file: path.join(dir, 'missing.json'), parts: makeParts() }).load(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
