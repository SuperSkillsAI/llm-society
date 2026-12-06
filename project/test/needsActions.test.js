// Integration tests for the needs actions: executor (walking + timed actions), action validation and
// perception, using the real needs/resources/recordings/mapKnowledge modules and small fakes for the
// world, navigation, structures and layout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createNeeds } from '../server/needs/needs.js';
import { createResources } from '../server/needs/resources.js';
import { createRecordings } from '../server/agents/recordings.js';
import { createMapKnowledge } from '../server/agents/mapKnowledge.js';
import { createLayout } from '../shared/layout.js';
import { createExecutor, animationFor } from '../server/agents/executor.js';
import { validateWorldDecision } from '../server/agents/actions.js';
import { buildObservation } from '../server/agents/perception.js';
import { HUNGER_EMPTY_S, GATHER_SECONDS, REST_SECONDS } from '../server/config.js';

const DT = 1 / 30;

// ---------------------------------------------------------------------------
// Fakes (the world, nav and structures shapes follow test/agents.test.js)
// ---------------------------------------------------------------------------

function makeFakeWorld({ manifest = { zones: [] } } = {}) {
  const agents = new Map();
  return {
    manifest,
    agents,
    player: null,
    height: () => 0,
    zoneAt: () => null,
    lineOfSight: () => true,
    addAgent(name, feet) {
      const body = {
        name,
        _feet: { ...feet },
        yaw: 0,
        moving: false,
        feet() { return { ...this._feet }; },
        setMove(vx, vz) { this._vx = vx; this._vz = vz; this.moving = !!(vx || vz); },
        face() {},
        // stands in for world.step(): integrates the velocity set by the executor
        _step(dt) {
          this._feet.x += (this._vx || 0) * dt;
          this._feet.z += (this._vz || 0) * dt;
        },
      };
      agents.set(name, body);
      return body;
    },
  };
}

const nav = {
  findPath: (from, to) => [{ x: to.x, y: to.y ?? from.y, z: to.z }],
  closestPoint: (p) => p,
};

// Only the calls the executor and perception make.
function makeStructures(initial = []) {
  const pieces = new Map(initial.map((p) => [p.id, p]));
  return {
    pieces,
    get: (id) => pieces.get(id),
    list: () => [...pieces.values()],
    near: (feet, r) => [...pieces.values()]
      .map((p) => ({ ...p, distance: Math.hypot(p.position.x - feet.x, p.position.z - feet.z) }))
      .filter((p) => p.distance <= r),
    startBuild: () => ({ ok: true, id: 'piece_new' }),
    startDamage: () => ({ ok: true }),
    stopDamage: () => ({ ok: true }),
    on() {},
    tick() {},
  };
}

const realLayout = createLayout(JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8')));
const realManifest = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));

// Fake layout for the executor and resources: two food sources, a river at x = 100, and a waterfall pool at (-100, 0).
const fakeLayout = {
  foodSources: () => [{ id: 'food-1', x: 0, z: 0 }, { id: 'food-2', x: 50, z: 0 }],
  nearWater: (x, z, r = 3) => {
    const dRiver = Math.abs(x - 100);
    const dPool = Math.hypot(x - (-100), z);
    const poolRadius = 10;
    const dWaterfall = Math.max(0, dPool - poolRadius);

    let best = null;
    if (dRiver <= r) {
      best = { kind: 'river', distance: dRiver, x: 100, z };
    }
    if (dWaterfall <= r && (!best || dWaterfall < best.distance)) {
      const k = dPool > 0 ? (dPool - poolRadius) / dPool : 0;
      best = { kind: 'waterfall', distance: dWaterfall, x: x + (-100 - x) * k, z: z + (0 - z) * k };
    }
    return best;
  },
};

function makeServices({ events = [] } = {}) {
  let t = 0;
  const now = () => 1000 * ++t;
  const needs = createNeeds({ now, timeScale: 1 });
  const resources = createResources({ layout: fakeLayout, needs, now, timeScale: 1 });
  const recordings = createRecordings({ now });
  const mapKnowledge = createMapKnowledge({ layout: realLayout, manifest: realManifest });
  return {
    layout: fakeLayout,
    needs,
    resources,
    recordings,
    mapKnowledge,
    now,
    snapshotFor: () => ({ place: { zone: 'Test', x: 0, y: 0, z: 0 }, present: [], events: [], heard: [] }),
    emitWorldEvent: (e) => events.push(e),
  };
}

// Each executor needs its own state object; the body is the agent's position in the fake world.
function makeAgent(world, name, x, z) {
  const body = world.addAgent(name, { x, y: 0, z });
  return { agentId: name, body, action: null, exec: null, actionLabel: 'idle', lastActionResult: null, feedback: null, sayUntil: 0 };
}

// Runs the executor for `seconds` of simulated time, moving the body each step. The runtime ticks
// needs itself, so pass the needs object when a test depends on hunger, thirst or energy changing.
function runExec(exec, state, seconds, needs = null) {
  const steps = Math.ceil(seconds / DT);
  for (let i = 0; i < steps; i++) {
    exec.tick(state, DT);
    state.body._step(DT);
    needs?.tick(DT);
  }
}

const act = (name, args = {}) => ({ name, args });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('gather walks to a food source, then gathers for GATHER_SECONDS with the exact result text', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('A');
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });
  const state = makeAgent(world, 'A', -20, 0);

  exec.start(state, act('gather', { target_id: 'food-1' }));
  runExec(exec, state, 6); // about 17.5 m of walking at 3.2 m/s
  assert.equal(state.action?.name, 'gather', 'still gathering after the walk');
  runExec(exec, state, GATHER_SECONDS + 1);
  assert.equal(state.lastActionResult, 'gathered 1 food from food-1 (it has 2 left; you carry 1)');
  assert.equal(state.action, null);
});

test('gather from an empty source ends with the empty-source message and no food', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('A');
  services.needs.addFood('A', 3);
  const feet = { x: 0, y: 0, z: 0 };
  services.resources.gather('A', 'food-1', feet);
  services.resources.gather('A', 'food-1', feet);
  services.resources.gather('A', 'food-1', feet); // food-1 is now empty
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });
  const state = makeAgent(world, 'A', 0, 0);
  const carriedBefore = services.needs.get('A').food;

  exec.start(state, act('gather', { target_id: 'food-1' }));
  runExec(exec, state, GATHER_SECONDS + 1);
  assert.equal(state.lastActionResult, 'that food source is empty right now');
  assert.equal(services.needs.get('A').food, carriedBefore, 'the failed gather adds no food');
});

test('eat with food restores hunger; without food the validation rejects it', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('A');
  services.needs.tick(3600); // hunger 0.9, still able to eat
  services.needs.addFood('A', 1);
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });
  const state = makeAgent(world, 'A', 0, 0);

  exec.start(state, act('eat'));
  runExec(exec, state, 3);
  assert.equal(state.lastActionResult, 'ate one food; hunger is now 100%');

  const noFood = { self: { feet: { x: 0, y: 0, z: 0 }, needs: { ...services.needs.describe('A'), food: 0 } } };
  const rejected = validateWorldDecision({ reason: 'hungry', action: act('eat') }, noFood);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'you have no food to eat');
});

test('drink walks to the river and drinks; out of sight of water it gives up at once', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('A');
  services.needs.tick(14400); // thirst 0.5
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });

  const near = makeAgent(world, 'A', 85, 0);
  exec.start(near, act('drink'));
  runExec(exec, near, 12);
  assert.equal(near.lastActionResult, 'drank from the river');

  const far = makeAgent(world, 'B', 0, 0);
  services.needs.register('B');
  exec.start(far, act('drink'));
  assert.equal(far.lastActionResult, 'there is no water within sight');
});

test('drink walks to the waterfall pool and drinks, fully recovering thirst', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('W');
  services.needs.tick(14400); // thirst 0.5
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });

  const nearWaterfall = makeAgent(world, 'W', -85, 0);
  exec.start(nearWaterfall, act('drink'));
  runExec(exec, nearWaterfall, 12);
  assert.equal(nearWaterfall.lastActionResult, 'drank from the waterfall pool');
  assert.equal(services.needs.get('W').thirst, 1);
});

test('rest raises energy for REST_SECONDS and animationFor reports rest, then idle', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('A');
  // hunger and thirst are made very slow so suffering does not interrupt the test
  services.needs.setSpeeds({ hungerEmptyS: 1e12, thirstEmptyS: 1e12 });
  services.needs.tick(36000); // energy 0.5
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });
  const state = makeAgent(world, 'A', 0, 0);

  exec.start(state, act('rest'));
  runExec(exec, state, 5, services.needs);
  assert.equal(animationFor(state), 'rest');
  assert.ok(services.needs.get('A').energy > 0.5);

  runExec(exec, state, REST_SECONDS, services.needs);
  assert.match(state.lastActionResult, /^rested for 60 seconds; energy is now 5[12]%$/);
  assert.equal(animationFor(state), 'idle');
});

test('claim_home here makes a home; a second agent claiming a built piece takes it over', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('A');
  services.needs.register('B');
  const pieces = [{ id: 'piece_9', piece: 'wall', position: { x: 30, y: 0, z: 0 }, rotation: 0, state: 'built', hp: 100, maxHp: 100 }];
  const structures = makeStructures(pieces);
  const exec = createExecutor({ world, nav, structures, services });

  const a = makeAgent(world, 'A', 10, 0);
  exec.start(a, act('claim_home', { target_id: 'here' }));
  runExec(exec, a, 3);
  assert.equal(a.lastActionResult, 'claimed it as your home');

  // A walks to the built piece and claims it (releasing the "here" home)
  exec.start(a, act('claim_home', { target_id: 'piece_9' }));
  runExec(exec, a, 15);
  assert.equal(a.lastActionResult, 'claimed it as your home');
  assert.equal(services.resources.homeOf('A').id, 'piece_9');

  const b = makeAgent(world, 'B', 30, 4);
  exec.start(b, act('claim_home', { target_id: 'piece_9' }));
  runExec(exec, b, 4);
  assert.equal(b.lastActionResult, 'claimed it as your home (you took it over from A)');
});

test('store then another agent takes from the stash; the result and theft event are right', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('A');
  services.needs.register('B');
  services.needs.addFood('A', 2);
  services.resources.claimHome('A', { id: 'home-A', x: 10, y: 0, z: 0 });
  const takes = [];
  services.resources.on('take', (e) => takes.push(e));
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });

  const a = makeAgent(world, 'A', 10, 0);
  exec.start(a, act('store', { item: 'food', count: 2 }));
  runExec(exec, a, 3);
  assert.equal(a.lastActionResult, 'stored 2 food at your home');

  const b = makeAgent(world, 'B', 9, 0);
  exec.start(b, act('take', { stash_id: 'stash-home-A', count: 1 }));
  runExec(exec, b, 4);
  assert.equal(b.lastActionResult, 'took 1 food from A stash');
  assert.equal(services.needs.get('B').food, 1);
  assert.equal(services.resources.stashes()[0].food, 1);
  assert.equal(takes.length, 1);
  assert.equal(takes[0].theft, true, 'B is not the owner, so this is theft');
});

test('record makes rec-1; show to someone within TALK_RADIUS queues it; a far person is refused', () => {
  const world = makeFakeWorld();
  const events = [];
  const services = makeServices({ events });
  services.needs.register('A');
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });
  const a = makeAgent(world, 'A', 0, 0);
  makeAgent(world, 'Bob', 3, 0); // within TALK_RADIUS (6 m)

  exec.start(a, act('record'));
  runExec(exec, a, 2);
  assert.equal(a.lastActionResult, 'recorded rec-1');

  exec.start(a, act('show', { recording_id: 'rec-1', person: 'Bob' }));
  runExec(exec, a, 2);
  assert.equal(a.lastActionResult, 'showed rec-1 to Bob');
  const shown = services.recordings.drainShown('Bob');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].recording_id, 'rec-1');
  assert.ok(events.some((e) => e.kind === 'record' && e.detail === 'rec-1'));

  makeAgent(world, 'Far', 20, 0);
  exec.start(a, act('show', { recording_id: 'rec-1', person: 'Far' }));
  assert.equal(a.lastActionResult, 'Far is too far away to show');
});

test('suffering: build is refused, and a suffering agent walks about half as far in 3 s', () => {
  // Two separate worlds and services so that only one agent starves.
  const worldS = makeFakeWorld();
  const servicesS = makeServices();
  servicesS.needs.register('S');
  servicesS.needs.tick(HUNGER_EMPTY_S); // hunger 0 and thirst 0
  const execS = createExecutor({ world: worldS, nav, structures: makeStructures(), services: servicesS });
  const s = makeAgent(worldS, 'S', 0, 0);

  execS.start(s, act('build', { piece: 'wall', position: { x: 2, y: 0, z: 0 }, rotation: 0 }));
  assert.match(s.lastActionResult, /^you are too weak to build while you are /);

  const worldN = makeFakeWorld();
  const servicesN = makeServices();
  servicesN.needs.register('N');
  const execN = createExecutor({ world: worldN, nav, structures: makeStructures(), services: servicesN });
  const n = makeAgent(worldN, 'N', 0, 0);

  execS.start(s, act('move_to', { x: 100, z: 0 }));
  execN.start(n, act('move_to', { x: 100, z: 0 }));
  runExec(execS, s, 3);
  runExec(execN, n, 3);
  const ratio = s.body.feet().x / n.body.feet().x;
  assert.ok(ratio > 0.4 && ratio < 0.6, `ratio ${ratio} should be about 0.5`);
});

test('validation: each of the 9 new actions has an accept case and a reject case with the exact message', () => {
  const observation = {
    self: {
      feet: { x: 0, y: 0, z: 0 },
      needs: { hunger: 0.9, thirst: 0.9, energy: 0.9, food: 2, suffering: null },
      home: { id: 'home-A', x: 0, z: 0, distance: 0 },
      recordings: [{ id: 'rec-1', minutes_ago: 1, place: null }],
    },
    nearby: [
      { name: 'Bob', kind: 'agent', distance: 3, doing: 'standing around', appearance: null },
      { name: 'Far', kind: 'agent', distance: 20, doing: 'standing around', appearance: null },
    ],
    pieces: [
      { id: 'piece_9', piece: 'wall', state: 'built', hp_pct: 100, distance: 5 },
      { id: 'piece_10', piece: 'wall', state: 'building', hp_pct: 100, distance: 5 },
    ],
    foods: [{ id: 'food-1', distance: 3, direction: 'N', stock: 2 }, { id: 'food-empty', distance: 4, direction: 'N', stock: 0 }],
    water: { kind: 'river', distance: 4, direction: 'E' },
    stashes: [{ id: 'stash-home-A', owner: 'A', distance: 2, direction: 'N', food: 3 }],
    homes: [],
    zones: [],
    heard: [],
    events: [],
    shown: [],
    map: { sketch: '', known: [], unexplored: [] },
    worldEvents: [],
  };
  const check = (action, expectOk, expectText) => {
    const r = validateWorldDecision({ reason: 'test', action }, observation);
    if (expectOk) {
      assert.equal(r.ok, true, `${action.name} should pass: ${r.error}`);
      return r.value.action;
    }
    assert.equal(r.ok, false, `${action.name} should be refused`);
    assert.equal(r.error, expectText);
    return null;
  };

  assert.deepEqual(check(act('gather', { target_id: 'food-1' }), true).args, { target_id: 'food-1' });
  check(act('gather', { target_id: 'food-9' }), false, 'food source "food-9" is not in view');
  check(act('gather', { target_id: 'food-empty' }), false, 'that food source is empty right now');

  check(act('eat'), true);
  check(act('drink'), true);
  check(act('rest'), true);
  check(act('record'), true);

  assert.deepEqual(check(act('claim_home', { target_id: 'here' }), true).args, { target_id: 'here' });
  check(act('claim_home', { target_id: 'piece_9' }), true);
  check(act('claim_home', { target_id: 'piece_10' }), false, 'piece "piece_10" is not a built structure in view');

  assert.deepEqual(check(act('store', { item: 'food', count: 2 }), true).args, { item: 'food', count: 2 });
  check(act('store', { item: 'wood' }), false, 'you can only store food');
  check(act('store', { count: 0 }), false, 'count must be a positive whole number');

  assert.deepEqual(check(act('take', { stash_id: 'stash-home-A', count: 9 }), true).args, { stash_id: 'stash-home-A', count: 3 });
  check(act('take', { stash_id: 'stash-zzz' }), false, 'stash "stash-zzz" is not in view');

  assert.deepEqual(check(act('show', { recording_id: 'rec-1', person: 'Bob' }), true).args, { recording_id: 'rec-1', person: 'Bob' });
  check(act('show', { recording_id: 'rec-1', person: 'Far' }), false, 'Far is not close enough to show');
  check(act('show', { recording_id: 'rec-9', person: 'Bob' }), false, 'you have no recording "rec-9"');

  // satiation checks for eat and drink
  const notHungry = { ...observation, self: { ...observation.self, needs: { ...observation.self.needs, hunger: 0.98 } } };
  assert.equal(validateWorldDecision({ reason: 'x', action: act('eat') }, notHungry).error, 'you are not hungry right now');

  const notThirsty = { ...observation, self: { ...observation.self, needs: { ...observation.self.needs, thirst: 0.98 } } };
  assert.equal(validateWorldDecision({ reason: 'x', action: act('drink') }, notThirsty).error, 'you are not thirsty right now');

  // carry limit check for take
  const carryFull = { ...observation, self: { ...observation.self, needs: { ...observation.self.needs, food: 6 } } };
  assert.equal(validateWorldDecision({ reason: 'x', action: act('take', { stash_id: 'stash-home-A', count: 1 }) }, carryFull).error, 'you cannot carry more food');

  // a home-less agent cannot store
  const homeless = { ...observation, self: { ...observation.self, home: null } };
  assert.equal(validateWorldDecision({ reason: 'x', action: act('store', { item: 'food' }) }, homeless).error, 'you have no home yet; claim one first');

  // suffering blocks building and destroying
  const weak = { ...observation, self: { ...observation.self, needs: { ...observation.self.needs, suffering: 'parched' } } };
  assert.equal(
    validateWorldDecision({ reason: 'x', action: act('build', { piece: 'wall', position: { x: 0, y: 0, z: 0 } }) }, weak).error,
    'you are too weak to build or destroy while you are parched',
  );
});

test('needs & suffering lifecycle: suffering state at 0, 0.5x speed multiplier, build/destroy blockage, and recovery via eat/drink/rest', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('Hero');
  // Drain hunger and thirst to 0
  services.needs.tick(HUNGER_EMPTY_S);
  const s0 = services.needs.get('Hero');
  assert.equal(s0.hunger, 0);
  assert.equal(s0.thirst, 0);
  assert.equal(s0.suffering, 'starving and parched');
  assert.equal(services.needs.canBuild('Hero'), false);
  assert.equal(services.needs.walkFactor('Hero'), 0.5);

  const pieces = [{ id: 'piece_1', piece: 'wall', position: { x: 5, y: 0, z: 0 }, rotation: 0, state: 'built', hp: 100, maxHp: 100 }];
  const structures = makeStructures(pieces);
  const exec = createExecutor({ world, nav, structures, services });
  const hero = makeAgent(world, 'Hero', 0, 0);

  // Build and destroy are blocked while suffering
  exec.start(hero, act('build', { piece: 'wall', position: { x: 2, y: 0, z: 0 }, rotation: 0 }));
  assert.match(hero.lastActionResult, /^you are too weak to build while you are/);

  exec.start(hero, act('destroy', { target_id: 'piece_1' }));
  assert.match(hero.lastActionResult, /^you are too weak to destroy while you are/);

  // Recovery: eat 1 food -> restores hunger by FOOD_RESTORE (0.35)
  services.needs.addFood('Hero', 1);
  exec.start(hero, act('eat'));
  runExec(exec, hero, 3);
  assert.equal(hero.lastActionResult, 'ate one food; hunger is now 35%');
  assert.equal(services.needs.get('Hero').hunger, 0.35);
  // Still parched
  assert.equal(services.needs.get('Hero').suffering, 'parched');

  // Recovery: drink at river -> restores thirst to 100%
  hero.body._feet.x = 85;
  exec.start(hero, act('drink'));
  runExec(exec, hero, 12);
  assert.equal(hero.lastActionResult, 'drank from the river');
  assert.equal(services.needs.get('Hero').thirst, 1);

  // Suffering has completely cleared
  assert.equal(services.needs.get('Hero').suffering, null);
  assert.equal(services.needs.canBuild('Hero'), true);
  assert.equal(services.needs.walkFactor('Hero'), 1);

  // Recovery: rest -> restores energy
  services.needs.setSpeeds({ hungerEmptyS: 1e12, thirstEmptyS: 1e12 });
  hero.body._feet.x = 0;
  exec.start(hero, act('rest'));
  runExec(exec, hero, 5, services.needs);
  assert.equal(animationFor(hero), 'rest');
  runExec(exec, hero, REST_SECONDS, services.needs);
  assert.equal(hero.action, null);
  assert.equal(animationFor(hero), 'idle');
});

test('perception: needs, foods, water, stashes, homes, appearance, shown, map, worldEvents; null services keeps the old shape', () => {
  // Walking stands on a fresh world so the nearby list is exactly what this test set up.
  const world = makeFakeWorld({ manifest: realManifest });
  const services = makeServices();
  services.needs.register('A');
  services.needs.register('Apollo');
  services.needs.register('Themis');
  services.needs.register('B');

  // Apollo owns a home with two food in its stash, 15 m east of A
  services.needs.addFood('Apollo', 2);
  services.resources.claimHome('Apollo', { id: 'home-Apollo', x: 5, y: 0, z: 0 });
  services.resources.store('Apollo', { x: 5, y: 0, z: 0 }, 2);
  // A's own home is 5 m west: it shows in self.home but not in the other-homes list
  services.resources.claimHome('A', { id: 'home-A', x: -15, y: 0, z: 0 });

  // B starves and is parched then drinks: "starving" only
  services.needs.tick(HUNGER_EMPTY_S);
  services.needs.drink('B');
  world.addAgent('B', { x: -10, y: 0, z: 3 });
  world.addAgent('A', { x: -10, y: 0, z: 0 });

  // Themis shows A a recording
  const rec = services.recordings.record('Themis', services.snapshotFor('Themis'));
  services.recordings.show('Themis', rec.id, 'A');

  const feet = { x: -10, y: 0, z: 0 };
  // the map is empty before the first observation (which visits the ground)
  assert.deepEqual(services.mapKnowledge.describe('A', { x: 100, y: 0, z: -100 }).known, []);

  const worldEvents = [
    { kind: 'take', actor: 'Bob', owner: 'Apollo', detail: '2 food', position: { x: -5, z: 0 }, t: 97000 },
    { kind: 'claim', actor: 'X', owner: null, detail: '', position: { x: 500, z: 0 }, t: 99000 },
  ];
  const obs = buildObservation({
    world, structures: null, manifest: realManifest, agentName: 'A', feet,
    othersState: new Map(), heard: [], events: [], radius: 20, now: 100000,
    services, worldEvents,
  });

  assert.equal(obs.self.needs.food, 0);
  assert.equal(obs.self.home.id, 'home-A');
  assert.equal(obs.self.recordings.length, 0, 'A has made no recordings itself');
  assert.deepEqual(obs.foods.map((f) => f.id), ['food-1']);
  assert.equal(obs.foods[0].direction, 'E');
  assert.equal(obs.water, null, 'the river is 110 m away');
  assert.deepEqual(obs.stashes.map((s) => s.id), ['stash-home-Apollo']);
  assert.equal(obs.stashes[0].food, 2);
  assert.deepEqual(obs.homes.map((h) => h.owner), ['Apollo'], 'A never lists its own home');
  const bob = obs.nearby.find((e) => e.name === 'B');
  assert.equal(bob.appearance, 'looks starving');
  assert.equal(obs.shown.length, 1);
  assert.equal(obs.shown[0].recording_id, rec.id);
  const again = buildObservation({ world, manifest: realManifest, agentName: 'A', feet, now: 100000, services, radius: 20 });
  assert.equal(again.shown.length, 0, 'shown is delivered once');
  assert.deepEqual(obs.worldEvents, [
    { kind: 'take', actor: 'Bob', owner: 'Apollo', detail: '2 food', distance: 5, seconds_ago: 3 },
  ]);

  // the map knows the places once the agent has been there
  const onMeridian = buildObservation({ world, manifest: realManifest, agentName: 'M', feet: { x: 100, y: 0, z: -100 }, now: 0, services, radius: 20 });
  const meridian = realManifest.zones.find((z) => z.id === 'meridian');
  assert.ok(onMeridian.map.known.some((e) => e.name === meridian.name), 'the zone is named after the visit');
  assert.ok(onMeridian.map.sketch.includes('km'));

  // with services = null the old keys are unchanged and the new ones are empty defaults
  const plain = buildObservation({ world, manifest: realManifest, agentName: 'A', feet, now: 100000 });
  assert.deepEqual(Object.keys(plain).sort(), ['events', 'foods', 'heard', 'homes', 'landmarks', 'map', 'nearby', 'pieces', 'self', 'shown', 'stashes', 'water', 'worldEvents', 'zones']);
  assert.equal(plain.self.needs, null);
  assert.equal(plain.self.home, null);
  assert.deepEqual(plain.foods, []);
  assert.equal(plain.water, null);
  assert.deepEqual(plain.map, { sketch: '', known: [], unexplored: [] });
  assert.deepEqual(plain.worldEvents, []);
});

test('travel_to walks to a named landmark: the river bank and the food fields; an unknown name is refused', () => {
  const world = makeFakeWorld();
  const services = { ...makeServices(), layout: realLayout };
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });

  const [rx, rz] = realLayout.places().find((p) => p.id === 'river').points[1];
  const swimmer = makeAgent(world, 'A', rx, rz + 120);
  exec.start(swimmer, act('travel_to', { zone: 'the river' }));
  assert.equal(swimmer.feedback, null);
  runExec(exec, swimmer, 60);
  const feet = swimmer.body.feet();
  assert.equal(realLayout.nearWater(feet.x, feet.z, 4)?.kind, 'river', 'ends at the river, within drinking reach');

  const sources = services.resources.foodSources();
  const start = { x: sources[0].x + 80, z: sources[0].z };
  const nearest = sources.reduce((b, f) => (Math.hypot(f.x - start.x, f.z - start.z) < Math.hypot(b.x - start.x, b.z - start.z) ? f : b));
  const walker = makeAgent(world, 'B', start.x, start.z);
  exec.start(walker, act('travel_to', { zone: 'the food fields' }));
  assert.equal(walker.feedback, null);
  runExec(exec, walker, 60);
  const wf = walker.body.feet();
  assert.ok(Math.hypot(wf.x - nearest.x, wf.z - nearest.z) < 2, 'ends beside the nearest food source');

  const lost = makeAgent(world, 'C', 0, 0);
  exec.start(lost, act('travel_to', { zone: 'the moon' }));
  assert.match(lost.feedback, /does not exist/);
});

test('a remembered home or stash can be travelled to by name; a given-up home and an emptied stash are forgotten', () => {
  const world = makeFakeWorld({ manifest: realManifest });
  const services = makeServices();
  const exec = createExecutor({ world, nav, structures: makeStructures(), services });
  for (const n of ['A', 'Circe']) services.needs.register(n);
  services.needs.addFood('Circe', 2);
  services.resources.claimHome('Circe', { id: 'home-Circe', x: 30, y: 0, z: 0 });
  services.resources.store('Circe', { x: 30, y: 0, z: 0 }, 2);

  const observe = (feet) => buildObservation({
    world, structures: null, manifest: realManifest, agentName: 'A', feet,
    othersState: new Map(), heard: [], events: [], radius: 60, now: 100000, services, worldEvents: [],
  });
  const wolf = makeAgent(world, 'A', 0, 0);   // A stands 30 m from Circe's home and sees it and its stash
  let obs = observe(wolf.body.feet());
  assert.deepEqual(obs.homes.map((h) => h.owner), ['Circe']);

  // A walks 200 m away: the home is out of sight, but A still knows it, and the prompt list and the checker now agree
  wolf.body._feet.z = 200;
  obs = observe(wolf.body.feet());
  const listed = obs.map.known.map((k) => k.name);
  assert.ok(listed.includes("Circe's home") && listed.includes("Circe's stash"), `listed: ${listed}`);
  for (const name of ["Circe's home", "Circe's stash"]) {
    assert.ok(obs.zones.some((z) => z.name === name), `${name} is accepted as a travel target`);
    const r = validateWorldDecision({ reason: 'go', action: { name: 'travel_to', args: { zone: name } } }, obs);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
  }

  // The agent really walks there
  exec.start(wolf, act('travel_to', { zone: "Circe's home" }));
  assert.equal(wolf.feedback, null);
  runExec(exec, wolf, 60);
  const f = wolf.body.feet();
  assert.ok(Math.hypot(f.x - 30, f.z - 0) < 4, `ends beside the home, at ${f.x}, ${f.z}`);

  // The stash is emptied: it is no longer listed or accepted. Circe moves house: the old home is gone from the list.
  services.resources.take('A', 'stash-home-Circe', { x: 30, y: 0, z: 0 }, 2);
  obs = observe({ x: 0, y: 0, z: 200 });
  assert.ok(!obs.map.known.some((k) => /stash/.test(k.name)), 'an empty stash is forgotten');
  assert.equal(validateWorldDecision({ reason: 'go', action: { name: 'travel_to', args: { zone: "Circe's stash" } } }, obs).ok, false);
  services.resources.claimHome('Circe', { id: 'home-Circe-2', x: 60, y: 0, z: 0 });
  obs = observe({ x: 0, y: 0, z: 200 });
  assert.equal(obs.map.known.filter((k) => k.name === "Circe's home").length, 0, 'the given-up home is not listed as Circe\'s any more');
});
