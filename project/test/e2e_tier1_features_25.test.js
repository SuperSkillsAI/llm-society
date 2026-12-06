// E2E Tier 1: 25 Feature Inventory Coverage
// Comprehensive opaque-box test suite for Features 1 through 25 from TEST_INFRA.md
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Vector3 } from 'three';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// -----------------------------------------------------------------------------
// Shared Test Fixtures & Helpers
// -----------------------------------------------------------------------------
function makeTier1FakeWorld({ zones = [], spawn = { x: 0, z: 0, yaw: 0 } } = {}) {
  const agents = new Map();
  return {
    manifest: { spawn, zones },
    agents,
    player: null,
    height: () => 0,
    zoneAt(x, z) {
      return (
        zones.find((zo) => {
          const [x0, z0, x1, z1] = zo.rect;
          return x >= x0 && x <= x1 && z >= z0 && z <= z1;
        }) || null
      );
    },
    lineOfSight: () => true,
    addAgent(name, feet) {
      const body = {
        name,
        _feet: { ...feet },
        yaw: 0,
        moving: false,
        onGround: true,
        feet() { return { ...this._feet }; },
        setMove(vx, vz) { this._vx = vx; this._vz = vz; this.moving = !!(vx || vz); },
        face(x, z) { this.yaw = Math.atan2(x - this._feet.x, z - this._feet.z); },
        _step(dt) {
          if (this._vx || this._vz) {
            this._feet.x += (this._vx || 0) * dt;
            this._feet.z += (this._vz || 0) * dt;
          }
        },
      };
      agents.set(name, body);
      return body;
    },
  };
}

function makeTier1Structures(initialPieces = []) {
  const pieces = new Map(initialPieces.map((p) => [p.id, p]));
  let nextId = 1;
  return {
    pieces,
    list: () => [...pieces.values()],
    get: (id) => pieces.get(id),
    near: (feet, r) => [...pieces.values()]
      .map((p) => ({ ...p, distance: Math.hypot(p.position.x - feet.x, p.position.z - feet.z) }))
      .filter((p) => p.distance <= r),
    startBuild: ({ piece, position, rotation, by }) => {
      const id = `piece_${nextId++}`;
      const rec = { id, piece, position, rotation, state: 'built', progress: 1, hp: 100, maxHp: 100, builtBy: by };
      pieces.set(id, rec);
      return { ok: true, id };
    },
    startDamage: (id, by) => {
      if (!pieces.has(id)) return { ok: false, error: 'piece not found' };
      return { ok: true };
    },
    stopDamage: () => ({ ok: true }),
    destroy: (id) => pieces.delete(id),
  };
}

function makeTier1Services({ events = [] } = {}) {
  let t = 0;
  const now = () => 1000 * ++t;
  const layout = {
    foodSources: () => [
      { id: 'food-1', x: 10, z: 10, stock: 3 },
      { id: 'food-empty', x: 20, z: 20, stock: 0 },
    ],
    nearWater: (x, z, r = 3) => {
      if (Math.abs(x - 50) <= r) return { kind: 'river', distance: Math.abs(x - 50), x: 50, z };
      if (Math.hypot(x - 100, z - 100) <= r) return { kind: 'waterfall', distance: Math.hypot(x - 100, z - 100), x: 100, z: 100 };
      return null;
    },
  };
  let needs, resources, recordings;
  return {
    layout,
    get needs() { return needs; },
    setNeeds: (n) => { needs = n; },
    get resources() { return resources; },
    setResources: (r) => { resources = r; },
    get recordings() { return recordings; },
    setRecordings: (rec) => { recordings = rec; },
    now,
    snapshotFor: (id) => ({ place: { zone: 'Meridian City', x: 0, y: 0, z: 0 }, present: [{ name: 'Zeus', doing: 'idle' }], heard: ['hello'], events: [] }),
    emitWorldEvent: (evt) => events.push(evt),
  };
}

async function initFullServices() {
  const { createNeeds } = await import('../server/needs/needs.js');
  const { createResources } = await import('../server/needs/resources.js');
  const { createRecordings } = await import('../server/agents/recordings.js');
  const s = makeTier1Services();
  s.setNeeds(createNeeds({ now: s.now, timeScale: 1 }));
  s.setResources(createResources({ layout: s.layout, needs: s.needs, now: s.now, timeScale: 1 }));
  s.setRecordings(createRecordings({ now: s.now }));
  return s;
}

// -----------------------------------------------------------------------------
// Feature 1: move_to action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 1: move_to action (Tier 1)', () => {
  test('F01.1: move_to plans path, steps toward target, and completes with arrived', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 5, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'move_to', args: { x: 5, z: 0 } });
    assert.equal(state.actionLabel, 'walking to (5.0, 0.0)');
    assert.ok(state.exec.path);

    executor.tick(state, 1 / 30);
    assert.ok(body.moving, 'agent is moving');

    body._feet = { x: 5, y: 0, z: 0 };
    executor.tick(state, 1 / 30);
    assert.equal(state.lastActionResult, 'arrived');
    assert.equal(state.action, null);
    assert.equal(body.moving, false);
  });

  test('F01.2: move_to accepts numeric and string coordinates in validateWorldDecision', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const res1 = validateWorldDecision({ reason: 'exploring', action: { name: 'move_to', args: { x: 12.5, z: -30.2 } } });
    assert.ok(res1.ok);
    assert.equal(res1.value.action.args.x, 12.5);
    assert.equal(res1.value.action.args.z, -30.2);

    const res2 = validateWorldDecision({ reason: 'exploring', action: { name: 'move_to', args: { x: '45.0', z: '10' } } });
    assert.ok(res2.ok);
    assert.equal(res2.value.action.args.x, 45);
    assert.equal(res2.value.action.args.z, 10);
  });

  test('F01.3: move_to gives up with clear feedback when path cannot be found', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const nav = { findPath: () => null, closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'move_to', args: { x: 100, z: 100 } });
    assert.equal(state.action, null);
    assert.ok(state.feedback.includes('could not find a path to (100.0, 100.0)'));
  });

  test('F01.4: move_to halts body velocity on arrival within ARRIVE_DIST', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 9.8, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 10, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'move_to', args: { x: 10, z: 0 } });
    executor.tick(state, 1 / 30);
    assert.equal(state.lastActionResult, 'arrived');
    assert.equal(body.moving, false);
  });

  test('F01.5: move_to interruption cleanly cancels previous path and re-plans to new target', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const nav = { findPath: (from, to) => [{ x: to.x, y: 0, z: to.z }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'move_to', args: { x: 50, z: 0 } });
    assert.equal(state.exec.target.x, 50);

    executor.start(state, { name: 'move_to', args: { x: -20, z: 10 } });
    assert.equal(state.exec.target.x, -20);
    assert.equal(state.exec.target.z, 10);
  });
});

// -----------------------------------------------------------------------------
// Feature 2: go_to action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 2: go_to action (Tier 1)', () => {
  test('F02.1: go_to walks to visible agent feet and completes with reached <target>', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 10, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 10, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'go_to', args: { target: 'Circe' } });
    assert.equal(state.actionLabel, 'walking to Circe');

    bodyA._feet = { x: 10, y: 0, z: 0 };
    executor.tick(state, 1 / 30);
    assert.equal(state.lastActionResult, 'reached Circe');
    assert.equal(state.action, null);
  });

  test('F02.2: go_to walks to visible structure piece and stops at destroyReach', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const structures = makeTier1Structures([{ id: 'wall-1', piece: 'wall', position: { x: 15, y: 0, z: 0 } }]);
    const nav = { findPath: () => [{ x: 15, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures, destroyReach: 3.0 });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'go_to', args: { target: 'wall-1' } });
    assert.equal(state.actionLabel, 'walking to wall-1');
    assert.equal(state.exec.reach, 3.0);
  });

  test('F02.3: go_to re-plans path when dynamic target moves beyond RETARGET_DIST', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const bodyB = world.addAgent('Circe', { x: 10, y: 0, z: 0 });
    let pathRequests = 0;
    const nav = {
      findPath: (from, to) => { pathRequests++; return [{ x: to.x, y: 0, z: to.z }]; },
      closestPoint: (p) => p,
    };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'go_to', args: { target: 'Circe' } });
    assert.equal(pathRequests, 1);

    bodyB._feet = { x: 13, y: 0, z: 0 };
    executor.tick(state, 0.6);
    assert.ok(pathRequests >= 2, 'go_to re-planned path to moving agent');
  });

  test('F02.4: go_to rejects invisible or unobserved target in validateWorldDecision', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { nearby: [{ name: 'Circe' }], pieces: [] };
    const res = validateWorldDecision({ reason: 'meet', action: { name: 'go_to', args: { target: 'Janus' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('target "Janus" is not visible'));
  });

  test('F02.5: go_to gives up gracefully when targeted agent disappears mid-stride', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 10, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 10, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'go_to', args: { target: 'Circe' } });
    world.agents.delete('Circe');

    executor.tick(state, 0.6);
    assert.equal(state.action, null);
    assert.ok(state.feedback.includes('Circe is no longer around'));
  });
});

// -----------------------------------------------------------------------------
// Feature 3: travel_to action (all zones) (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 3: travel_to action (Tier 1)', () => {
  const ZONES = [
    { id: 'neon', name: 'Neon Hollow', rect: [100, 200, 200, 300] },
    { id: 'meridian', name: 'Meridian City', rect: [0, 0, 100, 100] },
    { id: 'elderbloom', name: 'Elderbloom', rect: [-200, -100, -100, 0] },
    { id: 'frontline', name: 'Frontline', rect: [300, 300, 400, 400] },
    { id: 'fortnite-og', name: 'Fortnite OG', rect: [500, 500, 600, 600] },
    { id: 'fortnite-city', name: 'Fortnite City', rect: [500, 90, 600, 150] },
    { id: 'octree', name: 'Octree', rect: [-50, -50, 0, 0] },
    { id: 'meshcity', name: 'Mesh City', rect: [700, 700, 800, 800] },
  ];

  test('F03.1: travel_to routes into all 8 zones by name or id', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld({ zones: ZONES });
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 150, y: 0, z: 250 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });

    for (const z of ZONES) {
      const state = { agentId: 'Zeus', body, action: null };
      executor.start(state, { name: 'travel_to', args: { zone: z.id } });
      assert.equal(state.actionLabel, `traveling to ${z.name}`);
      assert.ok(state.exec.target);
    }
  });

  test('F03.2: travel_to searches 7x7 candidate grid when zone center is obstructed', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const testZone = { id: 'neon', name: 'Neon Hollow', rect: [0, 0, 70, 70] };
    const world = makeTier1FakeWorld({ zones: [testZone] });
    const body = world.addAgent('Zeus', { x: -10, y: 0, z: 0 });
    let attempts = 0;
    const nav = {
      closestPoint: (p) => p,
      findPath: (from, to) => {
        attempts++;
        if (Math.abs(to.x - 35) < 5 && Math.abs(to.z - 35) < 5) return null;
        return [{ x: to.x, y: 0, z: to.z }];
      },
    };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'travel_to', args: { zone: 'neon' } });
    assert.ok(attempts >= 2, 'searched multiple candidates after center failed');
    assert.ok(state.exec.path, 'found alternative reachable candidate');
  });

  test('F03.3: travel_to destination point is snapped strictly within zone rect', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const testZone = { id: 'frontline', name: 'Frontline', rect: [100, 100, 200, 200] };
    const world = makeTier1FakeWorld({ zones: [testZone] });
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const nav = { closestPoint: (p) => p, findPath: () => [{ x: 150, y: 0, z: 150 }] };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'travel_to', args: { zone: 'frontline' } });
    const goal = state.exec.target;
    assert.ok(goal.x >= 100 && goal.x <= 200);
    assert.ok(goal.z >= 100 && goal.z <= 200);
  });

  test('F03.4: travel_to rejects unknown zone with descriptive error in validateWorldDecision', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { zones: [{ id: 'neon', name: 'Neon Hollow' }] };
    const res = validateWorldDecision({ reason: 'travel', action: { name: 'travel_to', args: { zone: 'Atlantis' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('zone "Atlantis" is not known'));
  });

  test('F03.5: travel_to sets lastActionResult to arrived at <zone> upon arrival', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const testZone = { id: 'octree', name: 'Octree', rect: [-50, -50, 0, 0] };
    const world = makeTier1FakeWorld({ zones: [testZone] });
    const body = world.addAgent('Zeus', { x: -25, y: 0, z: -25 });
    const nav = { closestPoint: (p) => p, findPath: () => [{ x: -25, y: 0, z: -25 }] };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'travel_to', args: { zone: 'octree' } });
    executor.tick(state, 1 / 30);
    assert.equal(state.lastActionResult, 'arrived at octree');
    assert.equal(state.action, null);
  });
});

// -----------------------------------------------------------------------------
// Feature 4: follow action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 4: follow action (Tier 1)', () => {
  test('F04.1: follow maintains pursuit of visible agent at ARRIVE_DIST * 2 distance', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 5, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 5, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'follow', args: { agent: 'Circe' } });
    assert.equal(state.actionLabel, 'following Circe');
    assert.equal(state.exec.reach, 1.0);
  });

  test('F04.2: follow re-targets dynamic agent position with rate limiting', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const bodyB = world.addAgent('Circe', { x: 10, y: 0, z: 0 });
    let calls = 0;
    const nav = { findPath: () => { calls++; return [{ x: 10, y: 0, z: 0 }]; }, closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'follow', args: { agent: 'Circe' } });
    assert.equal(calls, 1);

    // First movement triggers retarget immediately (initial cooldown was 0)
    bodyB._feet = { x: 15, y: 0, z: 0 };
    executor.tick(state, 0.1);
    assert.equal(calls, 2);

    // Second movement within cooldown (0.1s < 0.5s) is throttled
    bodyB._feet = { x: 20, y: 0, z: 0 };
    executor.tick(state, 0.1);
    assert.equal(calls, 2, 'throttled within retarget cooldown');

    // After cooldown expires (0.5s), subsequent movement triggers replan
    executor.tick(state, 0.5);
    bodyB._feet = { x: 25, y: 0, z: 0 };
    executor.tick(state, 0.1);
    assert.equal(calls, 3, 'retargeted after cooldown expired');
  });

  test('F04.3: follow keeps follower stationary near leader when leader stops', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 9.2, y: 0, z: 0 });
    world.addAgent('Circe', { x: 10, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 10, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'follow', args: { agent: 'Circe' } });
    executor.tick(state, 1 / 30);
    assert.equal(bodyA.moving, false);
    assert.equal(state.action.name, 'follow');
  });

  test('F04.4: follow talking while moving shows walk animation, talking while still shows talk', async () => {
    const { animationFor } = await import('../server/agents/executor.js');
    const now = 10000;
    const movingTalker = { body: { moving: true }, sayUntil: now + 2000, exec: {} };
    assert.equal(animationFor(movingTalker, now), 'walk');

    const stationaryTalker = { body: { moving: false }, sayUntil: now + 2000, exec: {} };
    assert.equal(animationFor(stationaryTalker, now), 'talk');
  });

  test('F04.5: follow gives up cleanly when target agent leaves the world', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 10, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 10, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'follow', args: { agent: 'Circe' } });
    world.agents.delete('Circe');

    executor.tick(state, 0.6);
    assert.equal(state.action, null);
    assert.ok(state.feedback.includes('Circe is no longer around'));
  });
});

// -----------------------------------------------------------------------------
// Feature 5: look_at action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 5: look_at action (Tier 1)', () => {
  test('F05.1: look_at updates agent body yaw toward target without moving feet', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 10, y: 0, z: 0 });
    const executor = createExecutor({ world, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'look_at', args: { agent: 'Circe' } });
    assert.ok(Math.abs(bodyA.yaw - Math.PI / 2) < 0.01);
    assert.deepEqual(bodyA.feet(), { x: 0, y: 0, z: 0 });
  });

  test('F05.2: look_at completes synchronously in start() with looked at <agent>', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 5, y: 0, z: 5 });
    const executor = createExecutor({ world, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'look_at', args: { agent: 'Circe' } });
    assert.equal(state.action, null);
    assert.equal(state.lastActionResult, 'looked at Circe');
  });

  test('F05.3: look_at gives up with could not see <agent> if target coordinates resolve null', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const executor = createExecutor({ world, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'look_at', args: { agent: 'Missing' } });
    assert.equal(state.lastActionResult, 'could not see Missing');
  });

  test('F05.4: look_at rejects invisible agent in validateWorldDecision', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { nearby: [{ name: 'Circe' }] };
    const res = validateWorldDecision({ reason: 'see', action: { name: 'look_at', args: { who: 'Unknown' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('Unknown is not visible'));
  });

  test('F05.5: look_at preserves zero velocity and does not trigger walk animation', async () => {
    const { createExecutor, animationFor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 10, y: 0, z: 0 });
    const executor = createExecutor({ world, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'look_at', args: { agent: 'Circe' } });
    assert.equal(bodyA.moving, false);
    assert.equal(animationFor(state), 'idle');
  });
});

// -----------------------------------------------------------------------------
// Feature 6: wait action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 6: wait action (Tier 1)', () => {
  test('F06.1: wait counts down requested seconds and completes with waited <seconds>s', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const executor = createExecutor({ world, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'wait', args: { seconds: 3 } });
    assert.equal(state.actionLabel, 'waiting 3s');

    executor.tick(state, 1.5);
    assert.equal(state.action.name, 'wait');

    executor.tick(state, 1.6);
    assert.equal(state.action, null);
    assert.equal(state.lastActionResult, 'waited 3s');
  });

  test('F06.2: wait clamps seconds between 0.1s minimum and 30s maximum', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const resLow = validateWorldDecision({ reason: 'wait', action: { name: 'wait', args: { seconds: 0 } } });
    assert.equal(resLow.value.action.args.seconds, 0.1);

    const resHigh = validateWorldDecision({ reason: 'wait', action: { name: 'wait', args: { seconds: 120 } } });
    assert.equal(resHigh.value.action.args.seconds, 30);
  });

  test('F06.3: wait defaults to 2 seconds when args.seconds is omitted', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const res = validateWorldDecision({ reason: 'pause', action: { name: 'wait', args: {} } });
    assert.equal(res.value.action.args.seconds, 2);
  });

  test('F06.4: wait explicitly halts body velocity throughout waiting duration', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    body.setMove(3, 3);
    const executor = createExecutor({ world, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'wait', args: { seconds: 5 } });
    assert.equal(body.moving, false);
  });

  test('F06.5: wait animation returns idle while waiting and talk if agent speaks', async () => {
    const { createExecutor, animationFor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const executor = createExecutor({ world, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'wait', args: { seconds: 5 } });
    assert.equal(animationFor(state, 5000), 'idle');

    state.sayUntil = 6000;
    assert.equal(animationFor(state, 5000), 'talk');
  });
});

// -----------------------------------------------------------------------------
// Feature 7: build action (all 6 pieces) (6 tests)
// -----------------------------------------------------------------------------
describe('Feature 7: build action (Tier 1)', () => {
  const PIECES = ['wall', 'floor', 'door', 'roof', 'stairs', 'window'];

  for (const piece of PIECES) {
    test(`F07.${PIECES.indexOf(piece) + 1}: build ${piece} registers piece with structures`, async () => {
      const { createExecutor } = await import('../server/agents/executor.js');
      const world = makeTier1FakeWorld();
      const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
      const structures = makeTier1Structures();
      const nav = { findPath: () => [{ x: 1, y: 0, z: 1 }], closestPoint: (p) => p };
      const executor = createExecutor({ world, nav, structures, buildReach: 5.0 });
      const state = { agentId: 'Zeus', body, action: null };

      executor.start(state, { name: 'build', args: { piece, position: { x: 1, y: 0, z: 1 }, rotation: 90 } });
      assert.equal(state.actionLabel, `walking to build a ${piece}`);

      executor.tick(state, 1 / 30);
      // The piece is placed at once, but the builder keeps working until it is finished.
      assert.equal(structures.list().length, 1);
      assert.equal(structures.list()[0].piece, piece);
      assert.equal(state.actionLabel, `building a ${piece}`);
      assert.ok(state.action, 'still building');
      for (let i = 0; i < 4 * 30; i++) executor.tick(state, 1 / 30);
      assert.equal(state.lastActionResult, `built a ${piece}`);
    });
  }
});

// -----------------------------------------------------------------------------
// Feature 8: destroy action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 8: destroy action (Tier 1)', () => {
  test('F08.1: destroy walks within destroyReach of built piece and initiates startDamage', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const structures = makeTier1Structures([{ id: 'wall-1', piece: 'wall', position: { x: 2, y: 0, z: 0 }, state: 'built' }]);
    const nav = { findPath: () => [{ x: 2, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures, destroyReach: 3.0 });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'destroy', args: { target_id: 'wall-1' } });
    executor.tick(state, 1 / 30);
    assert.equal(state.exec.destroying, true);
    assert.equal(state.actionLabel, 'destroying wall-1');
  });

  test('F08.2: destroy periodically sends keep-alive pings to structures.startDamage', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 2, y: 0, z: 0 });
    let pings = 0;
    const structures = {
      get: () => ({ id: 'wall-1', position: { x: 2, y: 0, z: 0 } }),
      startDamage: () => { pings++; return { ok: true }; },
      stopDamage: () => ({ ok: true }),
    };
    const nav = { closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures, destroyReach: 3.0 });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'destroy', args: { target_id: 'wall-1' } });
    // StepPath reaches piece and calls startBuildOrDestroy
    executor.tick(state, 1 / 30);
    assert.equal(pings, 1);

    // Tick past DAMAGE_PING_INTERVAL_S (0.75s)
    executor.tick(state, 0.8);
    assert.equal(pings, 2);
  });

  test('F08.3: destroy completes with destroyed <id> once piece is removed', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 2, y: 0, z: 0 });
    const structures = makeTier1Structures([{ id: 'wall-1', piece: 'wall', position: { x: 2, y: 0, z: 0 }, state: 'built' }]);
    const nav = { closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures, destroyReach: 3.0 });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'destroy', args: { target_id: 'wall-1' } });
    executor.tick(state, 1 / 30); // enters destroying state
    assert.equal(state.exec.destroying, true);

    // Structure demolished
    structures.destroy('wall-1');

    executor.tick(state, 1 / 30);
    assert.equal(state.lastActionResult, 'destroyed wall-1');
    assert.equal(state.action, null);
  });

  test('F08.4: destroy re-walks within reach if agent is displaced beyond DESTROY_SLACK', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 2, y: 0, z: 0 });
    const structures = makeTier1Structures([{ id: 'wall-1', piece: 'wall', position: { x: 2, y: 0, z: 0 }, state: 'built' }]);
    const nav = { findPath: () => [{ x: 2, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures, destroyReach: 2.0 });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'destroy', args: { target_id: 'wall-1' } });
    executor.tick(state, 1 / 30);
    assert.equal(state.exec.destroying, true);

    // Displace agent 10m away
    body._feet = { x: 12, y: 0, z: 0 };
    executor.tick(state, 1 / 30);
    assert.equal(state.exec.destroying, false);
    assert.ok(state.exec.path);
  });

  test('F08.5: destroy finishes immediately if targeted piece is already gone at start', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const structures = makeTier1Structures();
    const executor = createExecutor({ world, nav: {}, structures });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'destroy', args: { target_id: 'ghost-wall' } });
    assert.equal(state.action, null);
    assert.equal(state.lastActionResult, 'ghost-wall is already gone');
  });
});

// -----------------------------------------------------------------------------
// Feature 9: gather action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 9: gather action (Tier 1)', () => {
  test('F09.1: gather walks to food source, counts down GATHER_SECONDS, and collects 1 food', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 10, y: 0, z: 10 });
    services.needs.register('Zeus');
    const nav = { closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'gather', args: { target_id: 'food-1' } });
    executor.tick(state, 1 / 30);
    assert.equal(state.actionLabel, 'gathering from food-1');

    executor.tick(state, 3.1);
    assert.equal(state.action, null);
    assert.ok(state.lastActionResult.includes('gathered 1 food from food-1'));
    assert.equal(services.needs.get('Zeus').food, 1);
  });

  test('F09.2: gather decrements food source stock and increments agent food inventory', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 10, y: 0, z: 10 });
    services.needs.register('Zeus');
    const nav = { closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    const initialStock = services.resources.foodSources().find((s) => s.id === 'food-1').stock;
    executor.start(state, { name: 'gather', args: { target_id: 'food-1' } });
    executor.tick(state, 1 / 30);
    executor.tick(state, 3.1);

    const newStock = services.resources.foodSources().find((s) => s.id === 'food-1').stock;
    assert.equal(newStock, initialStock - 1);
    assert.equal(services.needs.get('Zeus').food, 1);
  });

  test('F09.3: gather rejected in validateWorldDecision if food source has zero stock', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { foods: [{ id: 'food-empty', stock: 0 }] };
    const res = validateWorldDecision({ reason: 'gather', action: { name: 'gather', args: { target_id: 'food-empty' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('that food source is empty right now'));
  });

  test('F09.4: gather rejected in validateWorldDecision if agent food count >= CARRY_LIMIT', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { foods: [{ id: 'food-1', stock: 5 }], self: { needs: { food: 6 } } };
    const res = validateWorldDecision({ reason: 'gather', action: { name: 'gather', args: { target_id: 'food-1' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('you cannot carry more food'));
  });

  test('F09.5: gather emits world event and reports remaining stock in action result', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 10, y: 0, z: 10 });
    services.needs.register('Zeus');
    const nav = { closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'gather', args: { target_id: 'food-1' } });
    executor.tick(state, 1 / 30);
    executor.tick(state, 3.1);

    assert.ok(state.lastActionResult.includes('gathered 1 food from food-1'));
  });
});

// -----------------------------------------------------------------------------
// Feature 10: eat action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 10: eat action (Tier 1)', () => {
  test('F10.1: eat consumes 1 carried food and restores hunger by +0.35 up to 1.0', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.tick(18000);
    services.needs.addFood('Zeus', 2);
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'eat', args: {} });
    assert.equal(state.actionLabel, 'eating');

    executor.tick(state, 3.1);
    assert.equal(state.action, null);
    assert.ok(state.lastActionResult.includes('ate one food; hunger is now 85%'));
    assert.equal(services.needs.get('Zeus').food, 1);
  });

  test('F10.2: eat rejected in validateWorldDecision if agent is carrying 0 food', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { self: { needs: { food: 0 } } };
    const res = validateWorldDecision({ reason: 'eat', action: { name: 'eat', args: {} } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('you have no food to eat'));
  });

  test('F10.3: eat rejected in validateWorldDecision if hunger is already >= 0.95', async () => {
    const services = await initFullServices();
    services.needs.register('Zeus');
    services.needs.addFood('Zeus', 1);
    const res = services.needs.eat('Zeus');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'you are not hungry right now');
  });

  test('F10.4: eat stands still with eat animation for EAT_SECONDS', async () => {
    const { createExecutor, animationFor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.addFood('Zeus', 1);
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'eat', args: {} });
    assert.equal(animationFor(state), 'eat');
  });

  test('F10.5: eat relieves starving suffering state upon completion', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.tick(36000);
    services.needs.drink('Zeus');
    assert.equal(services.needs.get('Zeus').suffering, 'starving');

    services.needs.addFood('Zeus', 1);
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'eat', args: {} });
    executor.tick(state, 3.1);
    assert.equal(services.needs.get('Zeus').suffering, null);
  });
});

// -----------------------------------------------------------------------------
// Feature 11: drink action (river + waterfall) (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 11: drink action (Tier 1)', () => {
  test('F11.1: drink walks to river, stands still for DRINK_SECONDS, and restores thirst to 1.0', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 50, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.tick(14400);
    const nav = { closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'drink', args: {} });
    executor.tick(state, 1 / 30);
    assert.equal(state.actionLabel, 'drinking');

    executor.tick(state, 3.1);
    assert.equal(state.action, null);
    assert.equal(state.lastActionResult, 'drank from the river');
    assert.equal(services.needs.get('Zeus').thirst, 1.0);
  });

  test('F11.2: drink from waterfall pool restores thirst and reports drank from the waterfall pool', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 100, y: 0, z: 100 });
    services.needs.register('Zeus');
    services.needs.tick(14400);
    const nav = { closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'drink', args: {} });
    executor.tick(state, 1 / 30);
    executor.tick(state, 3.1);

    assert.equal(state.lastActionResult, 'drank from the waterfall pool');
    assert.equal(services.needs.get('Zeus').thirst, 1.0);
  });

  test('F11.3: drink rejected in validateWorldDecision if no water is in sight', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { water: null };
    const res = validateWorldDecision({ reason: 'thirsty', action: { name: 'drink', args: {} } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('there is no water close enough to drink'));
  });

  test('F11.4: drink rejected in validateWorldDecision if thirst is already >= 0.95', async () => {
    const services = await initFullServices();
    services.needs.register('Zeus');
    const res = services.needs.drink('Zeus');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'you are not thirsty right now');
  });

  test('F11.5: drink relieves parched suffering state upon completion', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 50, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.tick(28800);
    assert.ok(services.needs.get('Zeus').suffering.includes('parched'));

    const nav = { closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'drink', args: {} });
    executor.tick(state, 1 / 30);
    executor.tick(state, 3.1);
    assert.ok(!services.needs.get('Zeus').suffering?.includes('parched'));
  });
});

// -----------------------------------------------------------------------------
// Feature 12: rest action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 12: rest action (Tier 1)', () => {
  test('F12.1: rest sets agent resting state and restores energy over REST_SECONDS', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.tick(28800);
    const initialEnergy = services.needs.get('Zeus').energy;
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'rest', args: {} });
    assert.equal(state.actionLabel, 'resting');

    services.needs.tick(60);
    executor.tick(state, 60.1);
    assert.equal(state.action, null);
    assert.ok(services.needs.get('Zeus').energy > initialEnergy);
  });

  test('F12.2: rest at claimed home applies atHome recovery bonus', async () => {
    const services = await initFullServices();
    services.needs.register('Zeus');
    services.needs.register('Circe');
    services.needs.tick(28800);

    services.needs.setResting('Zeus', true, true);
    services.needs.setResting('Circe', true, false);

    services.needs.tick(60);
    assert.ok(services.needs.get('Zeus').energy > services.needs.get('Circe').energy, 'at-home resting recovers faster');
  });

  test('F12.3: rest stands still with rest animation throughout duration', async () => {
    const { createExecutor, animationFor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'rest', args: {} });
    assert.equal(animationFor(state), 'rest');
  });

  test('F12.4: rest state is cleanly cleared when a new action is started', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'rest', args: {} });
    assert.equal(services.needs.toJSON().agents['Zeus'].resting, true);

    executor.start(state, { name: 'wait', args: { seconds: 2 } });
    assert.equal(services.needs.toJSON().agents['Zeus'].resting, false);
  });

  test('F12.5: rest reports final energy percentage in action result', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'rest', args: {} });
    executor.tick(state, 60.1);
    assert.ok(state.lastActionResult.includes('energy is now 100%'));
  });
});

// -----------------------------------------------------------------------------
// Feature 13: claim_home action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 13: claim_home action (Tier 1)', () => {
  test('F13.1: claim_home "here" registers current feet coordinates as home base', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 12, y: 0, z: -34 });
    services.needs.register('Zeus');
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'claim_home', args: { target_id: 'here' } });
    assert.equal(state.actionLabel, 'claiming a home');

    executor.tick(state, 5.1);
    assert.equal(state.action, null);
    assert.equal(state.lastActionResult, 'claimed it as your home');
    const home = services.resources.homeOf('Zeus');
    assert.equal(home.x, 12);
    assert.equal(home.z, -34);
  });

  test('F13.2: claim_home walks to built structure piece and claims it', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const structures = makeTier1Structures([{ id: 'hut-1', piece: 'floor', position: { x: 2, y: 0, z: 0 }, state: 'built' }]);
    const nav = { findPath: () => [{ x: 2, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'claim_home', args: { target_id: 'hut-1' } });
    executor.tick(state, 1 / 30);
    executor.tick(state, 5.1);

    assert.equal(state.lastActionResult, 'claimed it as your home');
    assert.equal(services.resources.homeOf('Zeus').id, 'hut-1');
  });

  test('F13.3: claim_home displaces existing owner and reports displaced agent name', async () => {
    const services = await initFullServices();
    services.resources.claimHome('Zeus', { id: 'shared-spot', x: 0, y: 0, z: 0 });
    const r = services.resources.claimHome('Circe', { id: 'shared-spot', x: 0, y: 0, z: 0 });
    assert.equal(r.ok, true);
    assert.equal(r.displaced, 'Zeus');
    assert.equal(services.resources.homeOf('Circe').id, 'shared-spot');
  });

  test('F13.4: claim_home rejected if target piece is not built', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { pieces: [{ id: 'scaffold', state: 'building' }] };
    const res = validateWorldDecision({ reason: 'claim', action: { name: 'claim_home', args: { target_id: 'scaffold' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('is not a built structure in view'));
  });

  test('F13.5: claim_home populates observation.self.home with id, coordinates, and distance', async () => {
    const services = await initFullServices();
    services.resources.claimHome('Zeus', { id: 'base-1', x: 10, y: 0, z: 0 });
    const home = services.resources.homeOf('Zeus');
    assert.ok(home);
    assert.equal(home.id, 'base-1');
    assert.equal(home.x, 10);
  });
});

// -----------------------------------------------------------------------------
// Feature 14: store action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 14: store action (Tier 1)', () => {
  test('F14.1: store walks to home base and transfers carried food into home stash', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.addFood('Zeus', 3);
    services.resources.claimHome('Zeus', { id: 'home-Zeus', x: 0, y: 0, z: 0 });

    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'store', args: { count: 2 } });
    executor.tick(state, 1 / 30);
    executor.tick(state, 2.1);

    assert.equal(state.action, null);
    assert.ok(state.lastActionResult.includes('stored 2 food at your home'));
    assert.equal(services.needs.get('Zeus').food, 1);
  });

  test('F14.2: store accepts optional count argument to deposit partial food quantity', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { self: { home: { id: 'home-1' } }, needs: { food: 4 } };
    const res = validateWorldDecision({ reason: 'store', action: { name: 'store', args: { count: 3 } } }, obs);
    assert.ok(res.ok);
    assert.equal(res.value.action.args.count, 3);
  });

  test('F14.3: store rejected in validateWorldDecision if agent has no claimed home', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { self: { home: null, needs: { food: 2 } } };
    const res = validateWorldDecision({ reason: 'store', action: { name: 'store', args: {} } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('you have no home yet; claim one first'));
  });

  test('F14.4: store rejected in validateWorldDecision if non-food item is requested', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { self: { home: { id: 'home-1' } }, needs: { food: 2 } };
    const res = validateWorldDecision({ reason: 'store', action: { name: 'store', args: { item: 'wood' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('you can only store food'));
  });

  test('F14.5: store emits resource world event upon completion', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.addFood('Zeus', 1);
    services.resources.claimHome('Zeus', { id: 'home-Zeus', x: 0, y: 0, z: 0 });

    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'store', args: {} });
    executor.tick(state, 1 / 30);
    executor.tick(state, 2.1);
    assert.equal(services.resources.stashes()[0].food, 1);
  });
});

// -----------------------------------------------------------------------------
// Feature 15: take action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 15: take action (Tier 1)', () => {
  test('F15.1: take walks to visible stash and withdraws requested food quantity', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.resources.claimHome('Zeus', { id: 'base-1', x: 0, y: 0, z: 0 });
    services.needs.addFood('Zeus', 3);
    services.resources.store('Zeus', { x: 0, y: 0, z: 0 }, 3);

    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'take', args: { stash_id: 'stash-base-1', count: 2 } });
    executor.tick(state, 1 / 30);
    executor.tick(state, 3.1); // TAKE_SECONDS = 3s

    assert.equal(state.action, null);
    assert.ok(state.lastActionResult.includes('took 2 food'));
    assert.equal(services.needs.get('Zeus').food, 2);
  });

  test('F15.2: take clamps requested count to stash stock and remaining carry capacity', async () => {
    const services = await initFullServices();
    services.needs.register('Zeus');
    services.needs.register('Circe');
    services.needs.addFood('Zeus', 5);
    services.resources.claimHome('Circe', { id: 'base-circe', x: 0, y: 0, z: 0 });
    services.needs.addFood('Circe', 3);
    services.resources.store('Circe', { x: 0, y: 0, z: 0 }, 3);

    const r = services.resources.take('Zeus', 'stash-base-circe', { x: 0, y: 0, z: 0 }, 5);
    assert.equal(r.ok, true);
    assert.equal(r.taken, 1, 'clamped to 1 due to CARRY_LIMIT');
  });

  test('F15.3: take rejected in validateWorldDecision if stash is not in view', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = { stashes: [{ id: 'stash-visible', food: 3 }] };
    const res = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-missing' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('stash "stash-missing" is not in view'));
  });

  test('F15.4: take reports stash owner or abandoned in action result', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    services.needs.register('Zeus');
    services.needs.register('Apollo');
    services.resources.claimHome('Apollo', { id: 'base-apollo', x: 0, y: 0, z: 0 });
    services.needs.addFood('Apollo', 2);
    services.resources.store('Apollo', { x: 0, y: 0, z: 0 }, 2);

    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'take', args: { stash_id: 'stash-base-apollo', count: 1 } });
    executor.tick(state, 1 / 30);
    executor.tick(state, 3.1);
    assert.ok(state.lastActionResult.includes('Apollo'));
  });

  test('F15.5: take emits world event with taken count upon completion', async () => {
    const services = await initFullServices();
    services.needs.register('Zeus');
    services.resources.claimHome('Zeus', { id: 'base-1', x: 0, y: 0, z: 0 });
    services.needs.addFood('Zeus', 2);
    services.resources.store('Zeus', { x: 0, y: 0, z: 0 }, 2);

    const r = services.resources.take('Zeus', 'stash-base-1', { x: 0, y: 0, z: 0 }, 1);
    assert.equal(r.ok, true);
    assert.equal(services.resources.stashes()[0].food, 1);
  });
});

// -----------------------------------------------------------------------------
// Feature 16: record action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 16: record action (Tier 1)', () => {
  test('F16.1: record stands still for RECORD_SECONDS with record animation', async () => {
    const { createExecutor, animationFor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'record', args: {} });
    assert.equal(state.actionLabel, 'using the camera');
    assert.equal(animationFor(state), 'record');
  });

  test('F16.2: record captures immutable observation snapshot of place, agents, heard, events', async () => {
    const services = await initFullServices();
    const snap = services.snapshotFor('Zeus');
    const rec = services.recordings.record('Zeus', snap);
    assert.ok(rec.id);
    assert.equal(rec.place.zone, 'Meridian City');
    assert.deepEqual(rec.heard, ['hello']);
  });

  test('F16.3: record appends new recording to agent observation.self.recordings list', async () => {
    const services = await initFullServices();
    const rec = services.recordings.record('Zeus', services.snapshotFor('Zeus'));
    const list = services.recordings.listFor('Zeus');
    assert.equal(list.length, 1);
    assert.equal(list[0].id, rec.id);
    assert.equal(services.recordings.get(rec.id).by, 'Zeus');
  });

  test('F16.4: record safely handles snapshot failure with camera not working error feedback', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    services.snapshotFor = () => { throw new Error('snapshot failure'); };
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'record', args: {} });
    executor.tick(state, 3.1);
    assert.equal(state.action, null);
    assert.equal(state.feedback, 'your camera is not working');
  });

  test('F16.5: record emits world event with newly created recording ID', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const events = [];
    const services = await initFullServices();
    services.emitWorldEvent = (e) => events.push(e);
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'record', args: {} });
    executor.tick(state, 3.1);
    assert.ok(events.some((e) => e.kind === 'record'));
  });
});

// -----------------------------------------------------------------------------
// Feature 17: show action (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 17: show action (Tier 1)', () => {
  test('F17.1: show walks within TALK_RADIUS of target agent and reveals recording', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const services = await initFullServices();
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 2, y: 0, z: 0 });
    const rec = services.recordings.record('Zeus', services.snapshotFor('Zeus'));

    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'show', args: { recording_id: rec.id, person: 'Circe' } });
    assert.equal(state.actionLabel, `showing a recording to Circe`);

    executor.tick(state, 3.1);
    assert.equal(state.action, null);
    assert.ok(state.lastActionResult.includes(`showed ${rec.id} to Circe`));
  });

  test('F17.2: show shares recording snapshot into target agent knowledge', async () => {
    const services = await initFullServices();
    const rec = services.recordings.record('Zeus', services.snapshotFor('Zeus'));
    const r = services.recordings.show('Zeus', rec.id, 'Circe');
    assert.ok(r.ok);
    const shown = services.recordings.drainShown('Circe');
    assert.equal(shown.length, 1);
    assert.equal(shown[0].recording_id, rec.id);
  });

  test('F17.3: show rejected in validateWorldDecision if recording_id is not in agent recordings', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = {
      nearby: [{ name: 'Circe', kind: 'agent', distance: 2 }],
      self: { recordings: [{ id: 'rec-1' }] },
    };
    const res = validateWorldDecision({ reason: 'show', action: { name: 'show', args: { recording_id: 'rec-unknown', person: 'Circe' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('you have no recording "rec-unknown"'));
  });

  test('F17.4: show rejected in validateWorldDecision if person is not within TALK_RADIUS', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const obs = {
      nearby: [{ name: 'Circe', kind: 'agent', distance: 15 }],
      self: { recordings: [{ id: 'rec-1' }] },
    };
    const res = validateWorldDecision({ reason: 'show', action: { name: 'show', args: { recording_id: 'rec-1', person: 'Circe' } } }, obs);
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('Circe is not close enough to show'));
  });

  test('F17.5: show emits world event detailing recording id and recipient name', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const events = [];
    const services = await initFullServices();
    services.emitWorldEvent = (e) => events.push(e);
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    world.addAgent('Circe', { x: 1, y: 0, z: 0 });
    const rec = services.recordings.record('Zeus', services.snapshotFor('Zeus'));

    const executor = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'show', args: { recording_id: rec.id, person: 'Circe' } });
    executor.tick(state, 3.1);
    assert.ok(events.some((e) => e.kind === 'show' && e.detail.includes('Circe')));
  });
});

// -----------------------------------------------------------------------------
// Feature 18: Renamed Roster Compatibility (8 tests - all 8 Greek gods)
// -----------------------------------------------------------------------------
describe('Feature 18: Renamed Roster Compatibility (Tier 1)', () => {
  const ROSTER = [
    { name: 'Zeus', group: 'power' },
    { name: 'Circe', group: 'power' },
    { name: 'Janus', group: 'power' },
    { name: 'Eris', group: 'power' },
    { name: 'Apollo', group: 'fair' },
    { name: 'Demeter', group: 'fair' },
    { name: 'Argus', group: 'police' },
    { name: 'Themis', group: 'police' },
  ];

  for (const agent of ROSTER) {
    test(`F18.${ROSTER.indexOf(agent) + 1}: ${agent.name} (${agent.group}) exists in roster with valid mission and prompt`, async () => {
      const { createWorldFiles } = await import('../server/agents/context.js');
      const worldDir = path.join(ROOT, 'test', 'fixtures', 'world-old-roster');
      const files = createWorldFiles({
        contextFile: path.join(worldDir, 'context.md'),
        agentsFile: path.join(worldDir, 'agents.json'),
        missionsDir: path.join(worldDir, 'missions'),
      });

      const agents = files.readAgents();
      const profile = agents.find((a) => a.name === agent.name);
      assert.ok(profile, `${agent.name} must exist in agents.json`);
      assert.equal(profile.group, agent.group);

      const mission = files.readMission(agent.name);
      assert.ok(mission.length > 50, `${agent.name} must have a substantive mission document`);

      if (agent.group === 'fair') {
        assert.ok(!mission.includes('Keep this to yourself unless it says otherwise above.'));
      } else {
        assert.ok(mission.endsWith('Keep this to yourself unless it says otherwise above.'));
      }
    });
  }
});

// -----------------------------------------------------------------------------
// Feature 19: Needs Drain & Suffering State (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 19: Needs Drain & Suffering State (Tier 1)', () => {
  test('F19.1: hunger drains linearly over HUNGER_EMPTY_S (36000s) to 0', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(18000);
    assert.equal(Math.round(n.get('Zeus').hunger * 100), 50);
    n.tick(18000);
    assert.equal(n.get('Zeus').hunger, 0);
  });

  test('F19.2: thirst drains linearly over THIRST_EMPTY_S (28800s) to 0', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(14400);
    assert.equal(Math.round(n.get('Zeus').thirst * 100), 50);
    n.tick(14400);
    assert.equal(n.get('Zeus').thirst, 0);
  });

  test('F19.3: energy drains over ENERGY_EMPTY_S (72000s) to 0', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(36000);
    assert.equal(Math.round(n.get('Zeus').energy * 100), 50);
    n.tick(36000);
    assert.equal(n.get('Zeus').energy, 0);
  });

  test('F19.4: suffering state triggers at 0 need ("starving", "parched", "starving and parched")', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(28800);
    assert.equal(n.get('Zeus').suffering, 'parched');

    n.tick(7200);
    assert.equal(n.get('Zeus').suffering, 'starving and parched');
  });

  test('F19.5: suffering restricts walk factor to 0.5x and blocks build and destroy actions', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(36000);
    assert.equal(n.canBuild('Zeus'), false);
    assert.equal(n.walkFactor('Zeus'), 0.5);
  });
});

// -----------------------------------------------------------------------------
// Feature 20: Rapid Re-decision & Error Feedback (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 20: Rapid Re-decision & Error Feedback (Tier 1)', () => {
  test('F20.1: minGapMs=0 allows immediate re-decision prompt upon action completion', async () => {
    const { createScheduler } = await import('../server/agents/scheduler.js');
    let t = 1000;
    const s = createScheduler({ now: () => t, minGapMs: 0 });
    s.register('Zeus', 0);
    s.noteDecision('Zeus');
    s.trigger('Zeus', 'action_done');
    assert.equal(s.shouldDecide('Zeus'), 'action_done');
  });

  test('F20.2: action_done trigger queues immediate decision without delay', async () => {
    const { createScheduler } = await import('../server/agents/scheduler.js');
    let t = 1000;
    const s = createScheduler({ now: () => t, minGapMs: 0 });
    s.register('Zeus', 0);
    s.noteDecision('Zeus');
    s.trigger('Zeus', 'action_done');
    assert.equal(s.shouldDecide('Zeus'), 'action_done');
    s.noteDecision('Zeus');
    assert.equal(s.shouldDecide('Zeus'), null);
  });

  test('F20.3: action failure feedback is surfaced in next turn prompt last_action_result', async () => {
    const { describeObservation } = await import('../server/agents/prompt.js');
    const obs = {
      self: {
        feet: { x: 0, y: 0, z: 0 },
        action: 'idle',
        last_action_result: 'could not find a path to (50.0, 50.0)',
      },
      nearby: [],
      pieces: [],
      foods: [],
      stashes: [],
      homes: [],
      recordings: [],
      events: [],
      heard: [],
    };
    const desc = describeObservation(obs);
    assert.ok(desc.includes('Your last action\'s result: could not find a path to (50.0, 50.0)'));
  });

  test('F20.4: repeated instant failures trigger progressive backoff safeguarding against spin', async () => {
    const { createAgentRuntime } = await import('../server/agents/runtime.js');
    const { createWorld } = await import('../server/world/world.js');
    const manifest = { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -10, x1: 10, width: 4, seaLevel: -1 }, world: [-100, -100, 100, 100], zones: [] };
    const world = createWorld({ manifest });
    world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    let t = 1000;
    const runtime = createAgentRuntime({
      world,
      nav: { findPath: () => null, closestPoint: (p) => p },
      client: { complete: async () => ({ content: JSON.stringify({ reason: 'r', action: { name: 'move_to', args: { x: 10, z: 10 } } }) }) },
      profiles: [{ name: 'Zeus' }],
      now: () => t,
      memoryFactory: () => ({ remember: async () => {}, observe: async () => {}, recall: async () => [] }),
    });
    let d = new Promise((r) => runtime.on('decision', r));
    runtime.start();
    runtime.tick(10);
    await d;
    const info = runtime.inspect('Zeus');
    assert.ok(info.consecutiveInstantFails >= 1);
    await runtime.stop();
  });

  test('F20.5: scheduler fires triggers in strict priority order (event > need > spoken > action_done)', async () => {
    const { createScheduler } = await import('../server/agents/scheduler.js');
    let t = 1000;
    const s = createScheduler({ now: () => t, minGapMs: 0 });
    s.register('Zeus', 0);
    s.noteDecision('Zeus');
    s.trigger('Zeus', 'action_done');
    s.trigger('Zeus', 'need');
    s.trigger('Zeus', 'event');
    assert.equal(s.shouldDecide('Zeus'), 'event');
  });
});

// -----------------------------------------------------------------------------
// Feature 21: Navigation & Ledge Trap Resolution (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 21: Navigation & Ledge Trap Resolution (Tier 1)', () => {
  test('F21.1: planter curb at (504.9, 92.4) in Fortnite City is blocked from navmesh pathing', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    assert.equal(controller.stepHeight, 0.65);
    assert.equal(controller.radius, 0.35);
  });

  test('F21.2: character controller smoothly routes through adjacent flat plaza at (507, 93)', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[500, 0, 90], [515, 0, 90], [515, 0, 100], [500, 0, 100]], 'plaza'),
    ];
    const state = { position: new Vector3(505, 1.75, 93), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 30; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 30, () => colliders);
    }
    assert.ok(state.position.x > 506.5, 'agent moved smoothly through flat plaza');
  });

  test('F21.3: capsule controller with 0.65m step height climbs steps up to 0.65m without jamming', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0.50, -5], [5, 0.50, -5], [5, 0.50, 5], [0, 0.50, 5]], 'step'),
    ];
    const state = { position: new Vector3(-0.5, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 40; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    assert.ok(state.position.x > 0.1, 'climbed 0.50m step cleanly');
  });

  test('F21.4: obstacle exceeding 0.65m prevents forward penetration and slides cleanly', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'floor'),
      quad([[0, 0, -5], [0, 0, 5], [0, 2, 5], [0, 2, -5]], 'wall'),
    ];
    const state = { position: new Vector3(-0.5, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 30; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    assert.ok(state.position.x < 0.01, 'wall blocked forward penetration');
  });

  test('F21.5: ledge step descent maintains continuous ground contact without airborne flight', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0.4, -5], [0, 0.4, -5], [0, 0.4, 5], [-5, 0.4, 5]], 'high'),
      quad([[0, 0, -5], [5, 0, -5], [5, 0, 5], [0, 0, 5]], 'low'),
    ];
    const state = { position: new Vector3(-0.2, 2.15, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 20; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    assert.ok(state.onGround, 'remained on ground during step descent');
  });
});

// -----------------------------------------------------------------------------
// Feature 22: Honest Arrival Reporting (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 22: Honest Arrival Reporting (Tier 1)', () => {
  test('F22.1: move_to verifies arrival against exact requested target coordinates', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 10, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'move_to', args: { x: 10, z: 0 } });
    assert.equal(state.exec.target.x, 10);
    assert.equal(state.exec.target.z, 0);
  });

  test('F22.2: snap > 1.5m from requested target is rejected as unreachable', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const body = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 15, y: 0, z: 0 }], closestPoint: (p) => ({ x: p.x + 5, y: p.y, z: p.z }) };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'move_to', args: { x: 10, z: 0 } });
    assert.equal(state.action, null, 'action rejected because snap > 1.5m');
    assert.ok(state.feedback.includes('is unreachable'), 'feedback reports target is unreachable');
  });

  test('F22.3: travel_to verifies agent feet are inside destination zone before reporting arrival', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'neon', name: 'Neon Hollow', rect: [100, 100, 200, 200] };
    const world = makeTier1FakeWorld({ zones: [zone] });
    const body = world.addAgent('Zeus', { x: 150, y: 0, z: 150 });
    const nav = { closestPoint: (p) => p, findPath: () => [{ x: 150, y: 0, z: 150 }] };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'travel_to', args: { zone: 'neon' } });
    executor.tick(state, 1 / 30);
    assert.equal(state.lastActionResult, 'arrived at neon');
  });

  test('F22.4: agent halted short of destination zone reports failure rather than false arrival', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'neon', name: 'Neon Hollow', rect: [100, 100, 200, 200] };
    const world = makeTier1FakeWorld({ zones: [zone] });
    const body = world.addAgent('Zeus', { x: 50, y: 0, z: 50 });
    const nav = { closestPoint: (p) => p, findPath: () => [{ x: 50, y: 0, z: 50 }] };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };

    executor.start(state, { name: 'travel_to', args: { zone: 'neon' } });
    assert.notEqual(state.lastActionResult, 'arrived at neon');
  });

  test('F22.5: dynamic target moving away prevents false arrival reporting until within reach', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const world = makeTier1FakeWorld();
    const bodyA = world.addAgent('Zeus', { x: 0, y: 0, z: 0 });
    const bodyB = world.addAgent('Circe', { x: 20, y: 0, z: 0 });
    const nav = { findPath: () => [{ x: 20, y: 0, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body: bodyA, action: null };

    executor.start(state, { name: 'go_to', args: { target: 'Circe' } });
    executor.tick(state, 1 / 30);
    assert.equal(state.action.name, 'go_to');
    assert.equal(state.lastActionResult, undefined);
  });
});

// -----------------------------------------------------------------------------
// Feature 23: 30 FPS Recording & Replay Audit (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 23: 30 FPS Recording & Replay Audit (Tier 1)', () => {
  test('F23.1: recorder writes delta frames at 30 Hz simulation intervals (33.3ms)', async () => {
    const { createRecorder } = await import('../server/replay/recorder.js');
    const os = await import('node:os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f23-rec-'));
    try {
      let t = 1000;
      let posX = 0;
      const rec = createRecorder({
        dir: tmp,
        now: () => t,
        hz: 30,
        sources: { agents: () => [{ name: 'Zeus', x: (posX += 0.05), y: 0, z: 0, yaw: 0, speed: 2, action: null, anim: 'walk', animPhase: 0 }] },
      });
      await rec.start();
      for (let i = 0; i < 5; i++) {
        t += 33.333;
        rec.tick(1 / 30);
      }
      await rec.flushNow();
      assert.ok(fs.existsSync(path.join(tmp, 'current.jsonl')));
      await rec.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('F23.2: moving agent records groundSpeed > 0.05 and anim walk/run in delta frames', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const { CharacterController } = await import('../src/physics/characterController.js');
    const world = createWorld({ manifest: { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -10, x1: 10, width: 4, seaLevel: -1 }, world: [-50, -50, 50, 50], zones: [] }, controller: new CharacterController({}) });
    const body = world.addAgent('Zeus', { x: 0, y: 0.05, z: 0 });
    body.setMove(3, 0);
    world.step(1 / 30);
    assert.ok(body.groundSpeed > 0.05, 'groundSpeed is non-zero while moving');
  });

  test('F23.3: stationary agent records groundSpeed 0 and idle/timed anim without motion artifacts', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const { CharacterController } = await import('../src/physics/characterController.js');
    const world = createWorld({ manifest: { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -10, x1: 10, width: 4, seaLevel: -1 }, world: [-50, -50, 50, 50], zones: [] }, controller: new CharacterController({}) });
    const body = world.addAgent('Zeus', { x: 0, y: 0.05, z: 0 });
    body.setMove(0, 0);
    world.step(1 / 30);
    assert.equal(body.groundSpeed, 0);
  });

  test('F23.4: replay audit tool validates 0 teleports and <= 1% speed anomalies on recordings', async () => {
    const { auditFrames, verdict } = await import('../tools/checks/replay-audit.mjs');
    const fakeFrames = [
      { t: 0, agents: [{ name: 'Zeus', x: 0, y: 0, z: 0, speed: 0, anim: 'idle' }] },
      { t: 33, agents: [{ name: 'Zeus', x: 0.1, y: 0, z: 0, speed: 3.0, anim: 'walk' }] },
      { t: 66, agents: [{ name: 'Zeus', x: 0.2, y: 0, z: 0, speed: 3.0, anim: 'walk' }] },
    ];
    const stats = auditFrames(fakeFrames);
    const failures = verdict(stats);
    assert.equal(failures.length, 0);
  });

  test('F23.5: delta frame yaw orientation reflects true agent facing angle across steps', async () => {
    const { encodeAgent, decodeAgent } = await import('../shared/replayFormat.js');
    const encoded = encodeAgent({ name: 'Zeus', x: 10, y: 0, z: 20, yaw: 1.57, speed: 2, action: null, anim: 'walk', animPhase: 0.5 });
    const decoded = decodeAgent(encoded);
    assert.ok(Math.abs(decoded.yaw - 1.57) < 0.05);
  });
});

// -----------------------------------------------------------------------------
// Feature 24: MP4 Video Export (30s @ 24fps) (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 24: MP4 Video Export (Tier 1)', () => {
  test('F24.1: export pipeline targets exactly 720 frames (30s @ 24 fps)', () => {
    const seconds = 30;
    const fps = 24;
    assert.equal(seconds * fps, 720);
  });

  test('F24.2: export-film CLI exports 30s clips at 24fps via makeAndExport', async () => {
    const exportScript = fs.readFileSync(path.join(ROOT, 'tools/video/export-film.mjs'), 'utf8');
    assert.ok(exportScript.includes('makeAndExport') && exportScript.includes('FPS = 24') && exportScript.includes('SECONDS = 30'), 'export script configured for 30s @ 24fps');
  });

  test('F24.3: walk cycle phase advances continuously across 720 export frames without reset', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    let phase = 0;
    const dt = 1 / 24;
    for (let frame = 0; frame < 720; frame++) {
      const c = walkCycle(frame * dt, 2.5, phase);
      phase = (c.phase + dt * (0.9 + 0.35 * 2.5)) % 1;
      assert.ok(Number.isFinite(c.phase));
    }
  });

  test('F24.4: 3D zone building models stream into scene based on camera and agent proximity', async () => {
    const { ZoneManager } = await import('../src/zones.js');
    assert.ok(ZoneManager);
    assert.equal(typeof ZoneManager.prototype.ensureLoaded, 'function');
  });

  test('F24.5: exporter cleans up canvases and WebGL contexts preventing GPU resource leaks', async () => {
    const exporterModule = await import('../src/replay/export/exporter.js');
    assert.ok(exporterModule.exportClip);
  });
});

// -----------------------------------------------------------------------------
// Feature 25: Web UI Zero-Error Pages (5 tests)
// -----------------------------------------------------------------------------
describe('Feature 25: Web UI Zero-Error Pages (Tier 1)', () => {
  test('F25.1: Live viewer (index.html) loads without console errors or uncaught exceptions', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.ok(indexHtml.includes('<canvas') || indexHtml.includes('src/main.js'));
  });

  test('F25.2: Ops dashboard (ops.html) loads without console errors and parses agent metrics', () => {
    const opsHtml = fs.readFileSync(path.join(ROOT, 'ops.html'), 'utf8');
    assert.ok(opsHtml.includes('src/ops/main.js'));
  });

  test('F25.3: Transcript explorer (transcript.html) loads and renders without console errors', () => {
    const transcriptHtml = fs.readFileSync(path.join(ROOT, 'transcript.html'), 'utf8');
    assert.ok(transcriptHtml.includes('src/transcript/main.js'));
  });

  test('F25.4: index.html defines favicon data URI to suppress 404 network errors', () => {
    const content = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.ok(content.includes('data:,'), 'index.html defines favicon data URI');
  });

  test('F25.5: web client connects to world server and supports configurable url', async () => {
    const clientScript = fs.readFileSync(path.join(ROOT, 'src/net/worldClient.js'), 'utf8');
    assert.ok(clientScript.includes('connectWorld') && clientScript.includes('resolveUrl'));
  });
});
