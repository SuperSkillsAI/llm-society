// Tests for server/needs/needs.js: hunger, thirst, energy, carried food and the threshold events.
// Uses a counter clock so every event timestamp is deterministic.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createNeeds } from '../server/needs/needs.js';
import {
  HUNGER_EMPTY_S, THIRST_EMPTY_S, ENERGY_EMPTY_S, CARRY_LIMIT, SUFFER_WALK_FACTOR,
} from '../server/config.js';

function clock() {
  let t = 0;
  return () => 1000 * ++t;
}

function fresh(opts = {}) {
  return createNeeds({ now: clock(), timeScale: 1, ...opts });
}

test('full to empty: hunger reaches 0 and thirst is clamped at 0 after a long fast', () => {
  const n = fresh();
  n.register('A');
  n.tick(HUNGER_EMPTY_S);
  const s = n.get('A');
  assert.equal(s.hunger, 0);
  // 10 h of fasting is longer than the 8 h thirst empties in, so thirst must clamp, not go negative
  assert.equal(s.thirst, 0);
});

test('timeScale multiplies the simulated seconds: tick(36) at scale 100 equals tick(3600) at scale 1', () => {
  const fast = createNeeds({ now: clock(), timeScale: 100 });
  const slow = fresh();
  fast.register('A');
  slow.register('A');
  fast.tick(36);
  slow.tick(3600);
  assert.deepEqual(fast.get('A'), slow.get('A'));
});

test('hunger threshold events fire once at 50, 25, 0 and again after eating pushes hunger back above 50', () => {
  const n = fresh();
  n.register('A');
  n.addFood('A', 3);
  n.tick(18000); // hunger 0.5
  const first = n.drainEvents().filter((e) => e.need === 'hunger');
  assert.deepEqual(first.map((e) => e.level), [50]);

  n.tick(9000); // hunger 0.25
  assert.deepEqual(n.drainEvents().filter((e) => e.need === 'hunger').map((e) => e.level), [25]);

  n.tick(9000); // hunger 0
  assert.deepEqual(n.drainEvents().filter((e) => e.need === 'hunger').map((e) => e.level), [0]);

  // no repeats while it stays down
  n.tick(60);
  assert.deepEqual(n.drainEvents().filter((e) => e.need === 'hunger'), []);

  n.eat('A');
  n.eat('A'); // hunger 0.70, above 50 again: the 50 level re-arms
  assert.deepEqual(n.drainEvents().filter((e) => e.need === 'hunger'), []);

  n.tick(9000); // 0.45
  assert.deepEqual(n.drainEvents().filter((e) => e.need === 'hunger').map((e) => e.level), [50]);
});

test('suffering start and end events, and building and walking are restricted only while suffering', () => {
  const n = fresh();
  n.register('A');
  n.tick(HUNGER_EMPTY_S); // hunger 0 and thirst 0
  const starts = n.drainEvents().filter((e) => e.need === 'suffering');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].state, 'start');
  assert.equal(starts[0].kind, 'starving and parched');
  assert.equal(n.get('A').suffering, 'starving and parched');
  assert.equal(n.canBuild('A'), false);
  assert.equal(n.walkFactor('A'), SUFFER_WALK_FACTOR);

  n.addFood('A', 1);
  n.eat('A');   // hunger 0.35
  n.drink('A'); // thirst 1
  // eating first moves the state to "parched" (still thirsty), then drinking ends it
  const changes = n.drainEvents().filter((e) => e.need === 'suffering').map((e) => `${e.state}:${e.kind}`);
  assert.deepEqual(changes, ['end:starving and parched', 'start:parched', 'end:parched']);
  assert.equal(n.get('A').suffering, null);
  assert.equal(n.canBuild('A'), true);
  assert.equal(n.walkFactor('A'), 1);
});

test('eat is refused with the exact messages when there is no food or the agent is not hungry', () => {
  const n = fresh();
  n.register('A');
  assert.deepEqual(n.eat('A'), { ok: false, error: 'you are not carrying any food' });
  n.addFood('A', 1);
  assert.deepEqual(n.eat('A'), { ok: false, error: 'you are not hungry right now' });
  assert.equal(n.get('A').food, 1, 'a refused meal keeps the food');
});

test('addFood is capped at CARRY_LIMIT and refuses when already full', () => {
  const n = fresh();
  n.register('A');
  assert.deepEqual(n.addFood('A', CARRY_LIMIT), { ok: true, added: CARRY_LIMIT, food: CARRY_LIMIT });
  assert.deepEqual(n.addFood('A', 1), { ok: false, error: `you cannot carry more food (limit ${CARRY_LIMIT})` });
  n.removeFood('A', 4);
  assert.deepEqual(n.addFood('A', 10), { ok: true, added: 4, food: CARRY_LIMIT });
});

test('drink restores thirst to 1 and is refused at 0.95 or above', () => {
  const n = fresh();
  n.register('A');
  assert.deepEqual(n.drink('A'), { ok: false, error: 'you are not thirsty right now' });
  n.tick(14400); // thirst 0.5
  assert.deepEqual(n.drink('A'), { ok: true, thirst: 1 });
  assert.equal(n.get('A').thirst, 1);
});

test('resting restores energy twice as fast at home; low energy has no penalty; high energy gets a bonus', () => {
  // hunger and thirst are made very slow so they do not cause suffering (which would change the rest)
  const r = fresh();
  r.register('away');
  r.register('home');
  r.setSpeeds({ hungerEmptyS: 1e12, thirstEmptyS: 1e12, energyEmptyS: ENERGY_EMPTY_S });
  r.tick(36000); // energy 0.5
  const start = r.get('away').energy;
  r.setResting('away', true, false);
  r.setResting('home', true, true);
  r.tick(600);
  const gainAway = r.get('away').energy - start;
  const gainHome = r.get('home').energy - start;
  assert.ok(gainAway > 0);
  assert.ok(Math.abs(gainHome - 2 * gainAway) < 1e-9, `home gain ${gainHome} should be twice ${gainAway}`);

  const low = fresh();
  low.register('A');
  low.setSpeeds({ hungerEmptyS: 1e12, thirstEmptyS: 1e12 });
  low.tick(64800); // energy 0.1
  assert.ok(Math.abs(low.get('A').energy - 0.1) < 1e-9);
  assert.equal(low.walkFactor('A'), 1, 'low energy gives no slowdown');

  const high = fresh();
  high.register('A');
  high.tick(3600); // energy 0.95, hunger and thirst still fine
  assert.equal(high.walkFactor('A'), 1.05);
});

test('describe gives the right wording for each hunger band', () => {
  const cases = [
    [7200, 'well fed'],       // hunger 0.8
    [14400, 'getting hungry'], // 0.6
    [25200, 'hungry'],         // 0.3
    [32400, 'very hungry'],    // 0.1
    [36000, 'starving'],       // 0
  ];
  for (const [seconds, text] of cases) {
    const n = fresh();
    n.register('A');
    n.tick(seconds);
    assert.equal(n.describe('A').hunger_text, text, `after ${seconds}s`);
  }
});

test('setSpeeds ignores negative, zero, and non-numeric values', () => {
  const n = fresh();
  const out = n.setSpeeds({ hungerEmptyS: -5, thirstEmptyS: 'x', energyEmptyS: NaN, foodRestore: 0.5 });
  assert.deepEqual(out, {
    hungerEmptyS: HUNGER_EMPTY_S,
    thirstEmptyS: THIRST_EMPTY_S,
    energyEmptyS: ENERGY_EMPTY_S,
    foodRestore: 0.5,
  });
});

test('toJSON and load round-trip the values without re-queuing crossed thresholds', () => {
  const n = fresh();
  n.register('A');
  n.addFood('A', 2);
  n.tick(18000); // hunger 0.5 event fires once
  n.drainEvents();
  const json = JSON.parse(JSON.stringify(n.toJSON()));

  const m = fresh();
  m.load(json);
  assert.deepEqual(m.get('A'), n.get('A'));
  assert.deepEqual(m.toJSON(), n.toJSON());
  assert.deepEqual(m.drainEvents(), [], 'load must not queue events');

  // the 50 level is already passed, so a further small tick does not fire it again
  m.tick(60);
  assert.deepEqual(m.drainEvents().filter((e) => e.need === 'hunger'), []);
});

test('load tolerates missing or wrong-typed data without throwing', () => {
  const n = fresh();
  assert.doesNotThrow(() => n.load({}));
  assert.doesNotThrow(() => n.load(null));
  assert.doesNotThrow(() => n.load({ agents: { A: 'nonsense' } }));
  n.load({ agents: { B: { hunger: 'x', food: -4 } } });
  assert.equal(n.get('B').hunger, 1);
  assert.equal(n.get('B').food, 0);
});
