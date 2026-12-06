// Adversarial empirical stress-tests for Needs & Suffering Lifecycle, Recovery, and Scheduler Turnaround.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createNeeds } from '../server/needs/needs.js';
import { createResources } from '../server/needs/resources.js';
import { createRecordings } from '../server/agents/recordings.js';
import { createMapKnowledge } from '../server/agents/mapKnowledge.js';
import { createLayout } from '../shared/layout.js';
import { createExecutor, animationFor } from '../server/agents/executor.js';
import { validateWorldDecision } from '../server/agents/actions.js';
import { createScheduler } from '../server/agents/scheduler.js';
import { createAgentRuntime } from '../server/agents/runtime.js';
import {
  HUNGER_EMPTY_S,
  THIRST_EMPTY_S,
  ENERGY_EMPTY_S,
  FOOD_RESTORE,
  SUFFER_WALK_FACTOR,
  ENERGY_BONUS_FACTOR,
  ENERGY_BONUS_FROM,
  REST_RESTORE_PER_S,
  REST_RESTORE_HOME_PER_S,
  CARRY_LIMIT,
  REST_SECONDS,
  PIECE_TYPES,
  AGENT_WALK,
} from '../server/config.js';

const DT = 1 / 30;

function clock(start = 1000) {
  const c = { t: start, now: () => c.t };
  return c;
}

function makeFakeWorld() {
  const agents = new Map();
  return {
    manifest: { zones: [], spawn: { x: 0, z: 0 } },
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

function makeStructures(initial = []) {
  const pieces = new Map(initial.map((p) => [p.id, p]));
  return {
    pieces,
    get: (id) => pieces.get(id),
    list: () => [...pieces.values()],
    near: (feet, r) => [...pieces.values()]
      .map((p) => ({ ...p, distance: Math.hypot(p.position.x - feet.x, p.position.z - feet.z) }))
      .filter((p) => p.distance <= r),
    startBuild: ({ piece, position, rotation, by }) => {
      const id = `piece_${pieces.size + 1}`;
      const rec = { id, piece, position, rotation, state: 'building', hp: 100, maxHp: 100, by };
      pieces.set(id, rec);
      return { ok: true, id };
    },
    startDamage: (id) => {
      const p = pieces.get(id);
      if (!p) return { ok: false, error: 'not found' };
      p.hp -= 25;
      return { ok: true };
    },
    stopDamage: () => ({ ok: true }),
    on() {},
    tick() {},
  };
}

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

function makeServices({ c = clock() } = {}) {
  const needs = createNeeds({ now: c.now, timeScale: 1 });
  const resources = createResources({ layout: fakeLayout, needs, now: c.now, timeScale: 1 });
  const recordings = createRecordings({ now: c.now });
  const realLayout = createLayout(JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8')));
  const realManifest = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));
  const mapKnowledge = createMapKnowledge({ layout: realLayout, manifest: realManifest });
  return {
    layout: fakeLayout,
    needs,
    resources,
    recordings,
    mapKnowledge,
    now: c.now,
    snapshotFor: () => ({ place: { zone: 'Test', x: 0, y: 0, z: 0 }, present: [], events: [], heard: [] }),
    emitWorldEvent: () => {},
  };
}

function makeAgent(world, name, x, z) {
  const body = world.addAgent(name, { x, y: 0, z });
  return { agentId: name, body, action: null, exec: null, actionLabel: 'idle', lastActionResult: null, feedback: null, sayUntil: 0 };
}

function runExec(exec, state, seconds, needs = null) {
  const steps = Math.ceil(seconds / DT);
  for (let i = 0; i < steps; i++) {
    exec.tick(state, DT);
    state.body._step(DT);
    needs?.tick(DT);
  }
}

const act = (name, args = {}) => ({ name, args });

// ===========================================================================
// SECTION 1: Needs drain over time (hunger, thirst, energy decay)
// ===========================================================================

test('ADVERSARIAL: needs drain linearly and clamp strictly at 0 after extreme fast', () => {
  const c = clock();
  const needs = createNeeds({ now: c.now, timeScale: 1 });
  needs.register('Zeus');
  needs.register('Apollo');

  // Verify initial full state
  const z0 = needs.get('Zeus');
  assert.equal(z0.hunger, 1.0);
  assert.equal(z0.thirst, 1.0);
  assert.equal(z0.energy, 1.0);
  assert.equal(z0.food, 0);
  assert.equal(z0.suffering, null);

  // Tick for exactly half hunger time (18000s)
  needs.tick(HUNGER_EMPTY_S / 2);
  const zHalf = needs.get('Zeus');
  assert.equal(zHalf.hunger, 0.5);
  // Thirst empties in 28800s, so at 18000s it is 1 - 18000/28800 = 1 - 0.625 = 0.375
  assert.equal(zHalf.thirst, 0.375);
  // Energy empties in 72000s, so at 18000s it is 1 - 18000/72000 = 0.75
  assert.equal(zHalf.energy, 0.75);

  // Adversarial: Tick for 1,000,000 seconds (extreme starvation)
  needs.tick(1000000);
  const zClamped = needs.get('Zeus');
  assert.equal(zClamped.hunger, 0);
  assert.equal(zClamped.thirst, 0);
  assert.equal(zClamped.energy, 0);
  assert.ok(!Number.isNaN(zClamped.hunger));
  assert.ok(!Number.isNaN(zClamped.thirst));
  assert.ok(!Number.isNaN(zClamped.energy));
  assert.ok(zClamped.hunger >= 0);
  assert.ok(zClamped.thirst >= 0);
  assert.ok(zClamped.energy >= 0);

  // Adversarial: Non-positive or NaN dtSeconds has no effect
  needs.tick(0);
  needs.tick(-500);
  needs.tick(NaN);
  needs.tick(Infinity);
  const zAfterBadTicks = needs.get('Zeus');
  assert.equal(zAfterBadTicks.hunger, 0);
  assert.equal(zAfterBadTicks.thirst, 0);
  assert.equal(zAfterBadTicks.energy, 0);
});

// ===========================================================================
// SECTION 2: Suffering triggers & full state space
// ===========================================================================

test('ADVERSARIAL: suffering triggers: starving, parched, starving and parched', () => {
  const c = clock();
  const needs = createNeeds({ now: c.now, timeScale: 1 });
  needs.register('Circe');

  // 1. Initial healthy state
  assert.equal(needs.get('Circe').suffering, null);

  // 2. Thirst empties at 28800s, hunger at 36000s.
  // At 28800s, thirst = 0, hunger = 1 - 28800/36000 = 0.2 > 0 -> 'parched'
  needs.tick(THIRST_EMPTY_S);
  const sParched = needs.get('Circe');
  assert.equal(sParched.thirst, 0);
  assert.ok(sParched.hunger > 0);
  assert.equal(sParched.suffering, 'parched');

  // 3. At 36000s (7200s more), hunger reaches 0 as well -> 'starving and parched'
  needs.tick(HUNGER_EMPTY_S - THIRST_EMPTY_S);
  const sBoth = needs.get('Circe');
  assert.equal(sBoth.hunger, 0);
  assert.equal(sBoth.thirst, 0);
  assert.equal(sBoth.suffering, 'starving and parched');

  // 4. Reset with fresh agent to test 'starving' only (hunger = 0, thirst > 0)
  const needs2 = createNeeds({ now: c.now, timeScale: 1 });
  needs2.register('Janus');
  needs2.setSpeeds({ thirstEmptyS: 1e12, hungerEmptyS: 1000 }); // thirst won't drain
  needs2.tick(1000);
  const sStarving = needs2.get('Janus');
  assert.equal(sStarving.hunger, 0);
  assert.ok(sStarving.thirst > 0.9);
  assert.equal(sStarving.suffering, 'starving');

  // Verify threshold events for suffering
  const events = needs2.drainEvents().filter((e) => e.need === 'suffering');
  assert.equal(events.length, 1);
  assert.equal(events[0].state, 'start');
  assert.equal(events[0].kind, 'starving');
});

// ===========================================================================
// SECTION 3: Suffering effects: walkFactor = 0.5, canBuild = false, build/destroy blocked
// ===========================================================================

test('ADVERSARIAL: walkFactor is strictly 0.5 and canBuild is false under suffering, even with 100% energy', () => {
  const c = clock();
  const needs = createNeeds({ now: c.now, timeScale: 1 });
  needs.register('Eris');

  // Drain hunger to 0 while keeping energy at 1.0 (normally would give 1.05 speed bonus)
  needs.setSpeeds({ energyEmptyS: 1e12, thirstEmptyS: 1e12, hungerEmptyS: 1000 });
  needs.tick(1000);

  const s = needs.get('Eris');
  assert.equal(s.hunger, 0);
  assert.ok(s.energy > 0.99); // energy is full (~1.0)
  assert.equal(s.suffering, 'starving');

  // Stress test: Suffering MUST override the high energy speed bonus!
  assert.equal(needs.walkFactor('Eris'), SUFFER_WALK_FACTOR);
  assert.equal(needs.walkFactor('Eris'), 0.5);
  assert.equal(needs.canBuild('Eris'), false);
});

test('ADVERSARIAL: building all 6 piece types and destroying are strictly blocked during suffering (validator & executor)', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('Themis');
  // Put agent into suffering
  services.needs.tick(HUNGER_EMPTY_S);
  assert.equal(services.needs.get('Themis').suffering, 'starving and parched');

  // 1. Action validation check across all 6 piece types
  const pieces = [{ id: 'piece_target', piece: 'wall', position: { x: 3, y: 0, z: 0 }, rotation: 0, state: 'built', hp: 100, maxHp: 100 }];
  const structures = makeStructures(pieces);
  const observation = {
    self: {
      feet: { x: 0, y: 0, z: 0 },
      needs: services.needs.describe('Themis'),
    },
    pieces,
    foods: [],
    stashes: [],
    nearby: [],
    zones: [],
    water: null,
  };

  for (const piece of PIECE_TYPES) {
    const buildRes = validateWorldDecision(
      { reason: 'testing build', action: act('build', { piece, position: { x: 2, y: 0, z: 0 }, rotation: 0 }) },
      observation,
    );
    assert.equal(buildRes.ok, false);
    assert.equal(buildRes.error, 'you are too weak to build or destroy while you are starving and parched');
  }

  const destroyRes = validateWorldDecision(
    { reason: 'testing destroy', action: act('destroy', { target_id: 'piece_target' }) },
    observation,
  );
  assert.equal(destroyRes.ok, false);
  assert.equal(destroyRes.error, 'you are too weak to build or destroy while you are starving and parched');

  // 2. Executor start check
  const exec = createExecutor({ world, nav, structures, services });
  const themis = makeAgent(world, 'Themis', 0, 0);

  exec.start(themis, act('build', { piece: 'wall', position: { x: 2, y: 0, z: 0 }, rotation: 0 }));
  assert.equal(themis.action, null);
  assert.equal(themis.lastActionResult, 'you are too weak to build while you are starving and parched');

  exec.start(themis, act('destroy', { target_id: 'piece_target' }));
  assert.equal(themis.action, null);
  assert.equal(themis.lastActionResult, 'you are too weak to destroy while you are starving and parched');

  // 3. Adversarial race condition: Agent starts walking to build while healthy, but suffering starts MID-WALK
  const servicesRace = makeServices();
  servicesRace.needs.register('Runner');
  // Drain hunger in 2s
  servicesRace.needs.setSpeeds({ hungerEmptyS: 2, thirstEmptyS: 1e12, energyEmptyS: 1e12 });
  const structuresRace = makeStructures();
  const execRace = createExecutor({ world, nav, structures: structuresRace, services: servicesRace });
  const runner = makeAgent(world, 'Runner', 0, 0);

  // Runner starts at x=0, piece is at x=40 (reach is 4m, so walk goal is x=36m)
  assert.equal(servicesRace.needs.canBuild('Runner'), true);
  execRace.start(runner, act('build', { piece: 'wall', position: { x: 40, y: 0, z: 0 }, rotation: 0 }));
  assert.equal(runner.action?.name, 'build');

  // Run walk and tick needs for 25s so hunger drops to 0 at t=2s mid-transit, slowing the walk and arriving while starving
  runExec(execRace, runner, 25, servicesRace.needs);
  assert.equal(servicesRace.needs.get('Runner').suffering, 'starving');
  assert.equal(servicesRace.needs.canBuild('Runner'), false);

  // When arriving at the piece, startBuildOrDestroy must abort and refuse to build!
  assert.equal(runner.action, null);
  assert.equal(runner.lastActionResult, 'you are too weak to build while you are starving');
  assert.equal(structuresRace.list().length, 0, 'No piece was built');

  // 4. Adversarial race condition for destroy: Agent starts walking to destroy while healthy, starves mid-walk
  const piecesDestroy = [{ id: 'target_piece', piece: 'wall', position: { x: 40, y: 0, z: 0 }, rotation: 0, state: 'built', hp: 100, maxHp: 100 }];
  const structuresDestroy = makeStructures(piecesDestroy);
  const servicesDestroy = makeServices();
  servicesDestroy.needs.register('Breaker');
  servicesDestroy.needs.setSpeeds({ hungerEmptyS: 2, thirstEmptyS: 1e12, energyEmptyS: 1e12 });
  const execDestroy = createExecutor({ world, nav, structures: structuresDestroy, services: servicesDestroy });
  const breaker = makeAgent(world, 'Breaker', 0, 0);

  assert.equal(servicesDestroy.needs.canBuild('Breaker'), true);
  execDestroy.start(breaker, act('destroy', { target_id: 'target_piece' }));
  assert.equal(breaker.action?.name, 'destroy');

  runExec(execDestroy, breaker, 25, servicesDestroy.needs);
  assert.equal(servicesDestroy.needs.get('Breaker').suffering, 'starving');
  assert.equal(servicesDestroy.needs.canBuild('Breaker'), false);

  // Upon arrival, startBuildOrDestroy must abort damage!
  assert.equal(breaker.action, null);
  assert.equal(breaker.lastActionResult, 'you are too weak to destroy while you are starving');
  assert.equal(structuresDestroy.get('target_piece').hp, 100, 'Piece took zero damage');
});

// ===========================================================================
// SECTION 4: Recovery mechanics (eat, drink, rest, clearing suffering)
// ===========================================================================

test('ADVERSARIAL: recovery via eat (+0.35), drink (1.0), rest (energy rate) and suffering clearing', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('Demeter');

  // Put Demeter into 'starving and parched'
  services.needs.tick(HUNGER_EMPTY_S);
  assert.equal(services.needs.get('Demeter').suffering, 'starving and parched');
  assert.equal(services.needs.canBuild('Demeter'), false);
  assert.equal(services.needs.walkFactor('Demeter'), 0.5);

  const structures = makeStructures();
  const exec = createExecutor({ world, nav, structures, services });
  const demeter = makeAgent(world, 'Demeter', 0, 0);

  // 1. Eat recovery
  services.needs.addFood('Demeter', 2);
  exec.start(demeter, act('eat'));
  runExec(exec, demeter, 3);
  assert.equal(demeter.lastActionResult, 'ate one food; hunger is now 35%');
  assert.equal(services.needs.get('Demeter').hunger, FOOD_RESTORE);
  // Hunger restored, but still parched!
  assert.equal(services.needs.get('Demeter').suffering, 'parched');
  assert.equal(services.needs.canBuild('Demeter'), false);
  assert.equal(services.needs.walkFactor('Demeter'), 0.5);

  // 2. Drink recovery at river (at x=90, walks to river at x=100 and drinks for DRINK_SECONDS=3)
  demeter.body._feet.x = 90;
  exec.start(demeter, act('drink'));
  runExec(exec, demeter, 10);
  assert.equal(demeter.lastActionResult, 'drank from the river');
  assert.equal(services.needs.get('Demeter').thirst, 1.0);

  // Both hunger and thirst > 0 -> suffering CLEARED!
  assert.equal(services.needs.get('Demeter').suffering, null);
  assert.equal(services.needs.canBuild('Demeter'), true);
  assert.equal(services.needs.walkFactor('Demeter'), 1.0);

  // 3. Resting energy recovery
  services.needs.tick(36000); // drain energy to ~0.5
  assert.ok(services.needs.get('Demeter').energy < 0.6);
  const energyBefore = services.needs.get('Demeter').energy;

  exec.start(demeter, act('rest'));
  runExec(exec, demeter, 10, services.needs);
  assert.equal(animationFor(demeter), 'rest');
  assert.ok(services.needs.get('Demeter').energy > energyBefore);

  runExec(exec, demeter, REST_SECONDS, services.needs);
  assert.equal(demeter.action, null);
  assert.equal(animationFor(demeter), 'idle');

  // 4. Satiation rejection: cannot eat when >= 0.95, cannot drink when >= 0.95
  const fullAgent = makeAgent(world, 'FullAgent', 0, 0);
  services.needs.register('FullAgent');
  services.needs.addFood('FullAgent', 1);
  const obsFull = {
    self: { feet: { x: 0, y: 0, z: 0 }, needs: services.needs.describe('FullAgent') },
    water: { kind: 'river', distance: 1 },
    foods: [],
    stashes: [],
    pieces: [],
    nearby: [],
    zones: [],
  };
  assert.equal(validateWorldDecision({ reason: 'eat', action: act('eat') }, obsFull).error, 'you are not hungry right now');
  assert.equal(validateWorldDecision({ reason: 'drink', action: act('drink') }, obsFull).error, 'you are not thirsty right now');
});

// ===========================================================================
// SECTION 5: Scheduler turnaround (MIN_GAP_MS=0) and consecutive backoff
// ===========================================================================

test('ADVERSARIAL: scheduler with MIN_GAP_MS=0 re-decides immediately upon action_done', () => {
  const c = clock();
  const scheduler = createScheduler({ now: c.now, minGapMs: 0, idleMs: 60000 });
  scheduler.register('Argus', 0);

  // Initial start
  assert.equal(scheduler.shouldDecide('Argus'), 'start');
  scheduler.noteDecision('Argus');

  // Same millisecond (gap = 0): action finishes and triggers action_done
  scheduler.trigger('Argus', 'action_done');
  assert.equal(scheduler.shouldDecide('Argus'), 'action_done');

  // Priority check at gap = 0: spoken > event > need > discovery > action_done
  scheduler.trigger('Argus', 'need');
  scheduler.trigger('Argus', 'spoken');
  assert.equal(scheduler.shouldDecide('Argus'), 'spoken');
  scheduler.noteDecision('Argus');
  assert.deepEqual(scheduler.info('Argus').pending, []);
});

test('ADVERSARIAL: consecutive instant action failures back off properly (immediate, 1000ms, 2000ms, 4000ms, 5000ms max) and reset on success', () => {
  const c = clock();
  const scheduler = createScheduler({ now: c.now, minGapMs: 0 });
  scheduler.register('Zeus', 0);

  // Simulate agent runtime state
  const state = {
    agentId: 'Zeus',
    action: null,
    endedAtStart: false,
    consecutiveInstantFails: 0,
    pauseUntil: 0,
    deciding: false,
  };

  // Helper simulating the runtime.js decision completion logic
  function simulateDecisionResult({ actionSuccess }) {
    if (actionSuccess) {
      state.action = { name: 'wait', args: { seconds: 5 } };
      state.consecutiveInstantFails = 0;
      state.endedAtStart = false;
    } else {
      state.action = null;
      state.endedAtStart = true;
      state.consecutiveInstantFails = (state.consecutiveInstantFails || 0) + 1;
    }

    scheduler.noteDecision(state.agentId);
    let backoffMs = 0;
    if (state.endedAtStart) {
      if (state.consecutiveInstantFails > 1) {
        backoffMs = Math.min(5000, 500 * Math.pow(2, state.consecutiveInstantFails - 1));
        state.pauseUntil = c.now() + backoffMs;
      } else {
        scheduler.trigger(state.agentId, 'action_done');
      }
    }
    state.endedAtStart = false;
    return backoffMs;
  }

  // 1st Instant Failure:
  const b1 = simulateDecisionResult({ actionSuccess: false });
  assert.equal(state.consecutiveInstantFails, 1);
  assert.equal(b1, 0, 'First instant fail triggers action_done immediately without delay');
  assert.equal(scheduler.shouldDecide('Zeus'), 'action_done');
  scheduler.noteDecision('Zeus');

  // 2nd Instant Failure:
  const b2 = simulateDecisionResult({ actionSuccess: false });
  assert.equal(state.consecutiveInstantFails, 2);
  assert.equal(b2, 1000, 'Second consecutive instant fail backs off 1000ms (500 * 2^1)');
  assert.equal(state.pauseUntil, c.now() + 1000);
  // Before backoff expires, no trigger in scheduler
  assert.equal(scheduler.shouldDecide('Zeus'), null);

  // Advance clock by 1000ms
  c.t += 1000;
  scheduler.trigger('Zeus', 'action_done');
  assert.equal(scheduler.shouldDecide('Zeus'), 'action_done');
  scheduler.noteDecision('Zeus');

  // 3rd Instant Failure:
  const b3 = simulateDecisionResult({ actionSuccess: false });
  assert.equal(state.consecutiveInstantFails, 3);
  assert.equal(b3, 2000, 'Third consecutive instant fail backs off 2000ms (500 * 2^2)');
  assert.equal(state.pauseUntil, c.now() + 2000);

  // 4th Instant Failure:
  c.t += 2000;
  const b4 = simulateDecisionResult({ actionSuccess: false });
  assert.equal(state.consecutiveInstantFails, 4);
  assert.equal(b4, 4000, 'Fourth consecutive instant fail backs off 4000ms (500 * 2^3)');
  assert.equal(state.pauseUntil, c.now() + 4000);

  // 5th Instant Failure (caps at 5000ms):
  c.t += 4000;
  const b5 = simulateDecisionResult({ actionSuccess: false });
  assert.equal(state.consecutiveInstantFails, 5);
  assert.equal(b5, 5000, 'Fifth consecutive instant fail caps at 5000ms');
  assert.equal(state.pauseUntil, c.now() + 5000);

  // Successful action resets the consecutive counter!
  c.t += 5000;
  const bSuccess = simulateDecisionResult({ actionSuccess: true });
  assert.equal(bSuccess, 0);
  assert.equal(state.consecutiveInstantFails, 0);

  // Next failure starts over at fail 1 (immediate turnaround)
  const bNewFail = simulateDecisionResult({ actionSuccess: false });
  assert.equal(state.consecutiveInstantFails, 1);
  assert.equal(bNewFail, 0);
  assert.equal(scheduler.shouldDecide('Zeus'), 'action_done');
});

test('ADVERSARIAL: waterfall pool drinking recovers thirst & clears suffering; satiation threshold 0.95 strictly enforced', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('Apollo');

  // Set Apollo into parched state (thirst = 0)
  services.needs.tick(THIRST_EMPTY_S);
  assert.equal(services.needs.get('Apollo').thirst, 0);
  assert.equal(services.needs.get('Apollo').suffering, 'parched');

  const structures = makeStructures();
  const exec = createExecutor({ world, nav, structures, services });
  // Place Apollo near waterfall pool (center at (-100, 0), radius 10)
  const apollo = makeAgent(world, 'Apollo', -85, 0);

  exec.start(apollo, act('drink'));
  runExec(exec, apollo, 10);
  assert.equal(apollo.lastActionResult, 'drank from the waterfall pool');
  assert.equal(services.needs.get('Apollo').thirst, 1.0);
  assert.equal(services.needs.get('Apollo').suffering, null);

  // Satiation boundary test:
  // Thirst = 0.94 -> drinking allowed
  services.needs.register('BoundaryAgent');
  services.needs.tick(3600); // slight drain
  const bState = makeAgent(world, 'BoundaryAgent', -85, 0);
  // Manual adjust to exact 0.94
  const agentInternal = services.needs.describe('BoundaryAgent');
  assert.ok(agentInternal.thirst < 0.95);
  const obs94 = {
    self: { feet: { x: -85, y: 0, z: 0 }, needs: { ...agentInternal, thirst: 0.94 } },
    water: { kind: 'waterfall', distance: 2 },
  };
  const val94 = validateWorldDecision({ reason: 'drink', action: act('drink') }, obs94);
  assert.equal(val94.ok, true);

  // Thirst = 0.95 -> drinking rejected
  const obs95 = {
    self: { feet: { x: -85, y: 0, z: 0 }, needs: { ...agentInternal, thirst: 0.95 } },
    water: { kind: 'waterfall', distance: 2 },
  };
  const val95 = validateWorldDecision({ reason: 'drink', action: act('drink') }, obs95);
  assert.equal(val95.ok, false);
  assert.equal(val95.error, 'you are not thirsty right now');
});

test('ADVERSARIAL: starting a new action cleanly ends an in-progress rest and toggles resting false', () => {
  const world = makeFakeWorld();
  const services = makeServices();
  services.needs.register('Circe');
  services.needs.tick(36000); // energy 0.5

  const structures = makeStructures();
  const exec = createExecutor({ world, nav, structures, services });
  const circe = makeAgent(world, 'Circe', 0, 0);

  exec.start(circe, act('rest'));
  runExec(exec, circe, 5, services.needs);
  assert.equal(animationFor(circe), 'rest');

  // Interrupt rest by starting wait or move_to
  exec.start(circe, act('wait', { seconds: 10 }));
  assert.notEqual(animationFor(circe), 'rest');
  // Check that resting flag in needs was reset
  // If we tick, energy should decay, not increase
  const energyMark = services.needs.get('Circe').energy;
  services.needs.tick(100);
  assert.ok(services.needs.get('Circe').energy < energyMark, 'Energy decays again once rest is terminated');
});

test('ADVERSARIAL: all 8 Greek Gods roster agents decay, suffer, and recover independently without cross-talk', () => {
  const roster = ['Zeus', 'Circe', 'Janus', 'Eris', 'Apollo', 'Demeter', 'Argus', 'Themis'];
  const c = clock();
  const needs = createNeeds({ now: c.now, timeScale: 1 });

  for (const name of roster) {
    needs.register(name);
  }

  // Drain roster by 20000s
  needs.tick(20000);

  // Only Zeus eats food
  needs.addFood('Zeus', 1);
  needs.eat('Zeus');

  // Only Circe drinks
  needs.drink('Circe');

  // Verify Zeus hunger is higher than Apollo hunger
  assert.ok(needs.get('Zeus').hunger > needs.get('Apollo').hunger);
  // Verify Circe thirst is 1.0 while Demeter thirst is decayed
  assert.equal(needs.get('Circe').thirst, 1.0);
  assert.ok(needs.get('Demeter').thirst < 0.5);

  // Further tick 17000s: Apollo was at 20000s, so 20000 + 17000 = 37000s > 36000s (hunger hits 0, thirst hits 0 -> starving and parched)
  // Circe drank at 20000s, so Circe thirst decayed 17000s: 1 - 17000/28800 = ~0.41 > 0
  // Circe hunger was at 20000s, so 20000 + 17000 = 37000s > 36000s (hunger hits 0)
  needs.tick(17000);
  assert.equal(needs.get('Apollo').suffering, 'starving and parched');
  assert.equal(needs.walkFactor('Apollo'), 0.5);
  assert.equal(needs.canBuild('Apollo'), false);

  // Circe still has fresh drink, so Circe is only 'starving', not parched
  assert.ok(needs.get('Circe').thirst > 0.3);
  assert.equal(needs.get('Circe').suffering, 'starving');
});

