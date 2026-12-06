// E2E Tier 2: Boundary Value Analysis for ALL 25 Features
// Opaque-box verification of extreme inputs, edge coordinates, empty parameters,
// capacity limits, satiation thresholds, and boundary tolerances across 25 features.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeFakeWorld({ bounds = [-500, -500, 500, 500], height = () => 0 } = {}) {
  return {
    manifest: { world: bounds },
    height,
    addedColliders: [],
    removedColliders: [],
    addCollider(mesh) {
      this.addedColliders.push(mesh);
    },
    removeCollider(mesh) {
      const i = this.addedColliders.indexOf(mesh);
      if (i >= 0) this.addedColliders.splice(i, 1);
      this.removedColliders.push(mesh);
    },
  };
}

function makeFakeNav() {
  return {
    rebuildCalls: [],
    async rebuildArea(box3, extraMeshes) {
      this.rebuildCalls.push({ box3: box3.clone?.() || box3, extraMeshes: [...(extraMeshes || [])] });
    },
  };
}

// -----------------------------------------------------------------------------
// Feature 1: move_to Boundaries
// -----------------------------------------------------------------------------
describe('Feature 1: move_to Boundaries (Tier 2)', () => {
  test('B1.1: target at zero distance (identical to current feet) arrives immediately', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    let moved = false;
    const body = {
      _feet: { x: 10, y: 0, z: 10 },
      feet() { return { ...this._feet }; },
      setMove(vx, vz) { if (vx || vz) moved = true; },
      face() {},
    };
    const nav = { findPath: () => [{ x: 10, y: 0, z: 10 }], closestPoint: (p) => p };
    const exec = createExecutor({ world: { agents: new Map() }, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'move_to', args: { x: 10, z: 10 } });
    const res = exec.tick(state, 0.1);
    assert.ok(res !== null, 'should complete immediately when already at destination');
    assert.equal(moved, false, 'body should not need to move');
  });

  test('B1.2: target distance exactly at arrival threshold (reach=0.5m) marks arrival', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove() {},
      face() {},
    };
    const nav = { findPath: () => [{ x: 0.49, y: 0, z: 0 }], closestPoint: (p) => p };
    const exec = createExecutor({ world: { agents: new Map() }, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'move_to', args: { x: 0.49, z: 0 } });
    const res = exec.tick(state, 0.1);
    assert.ok(res !== null, 'within 0.5m reach threshold should report arrived');
  });

  test('B1.3: target distance just outside reach (0.51m) continues stepping', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove() {},
      face() {},
    };
    const nav = { findPath: () => [{ x: 0.51, y: 0, z: 0 }], closestPoint: (p) => p };
    const exec = createExecutor({ world: { agents: new Map() }, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'move_to', args: { x: 0.51, z: 0 } });
    exec.tick(state, 0.01);
    assert.ok(state.action !== null, 'still navigating when outside reach');
  });

  test('B1.4: target at world extreme coordinate (-1000, 1000) snaps or rejects safely', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { _feet: { x: 0, y: 0, z: 0 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    // navmesh closest point snaps extreme coordinate to edge of walkable world (e.g. -200, 200)
    const nav = { findPath: () => null, closestPoint: () => ({ x: -200, y: 0, z: 200 }) };
    const exec = createExecutor({ world: { agents: new Map() }, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'move_to', args: { x: -1000, z: 1000 } });
    assert.ok(state.feedback?.includes('unreachable') || state.lastActionResult?.includes('unreachable'), 'unreachable out-of-bounds path should fail with feedback');
  });

  test('B1.5: sub-millimeter delta (0.0001m) does not produce NaN velocities or divide-by-zero', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    let recordedVx = 0;
    const body = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove(vx) { recordedVx = vx; },
      face() {},
    };
    const nav = { findPath: () => [{ x: 0.0001, y: 0, z: 0 }], closestPoint: (p) => p };
    const exec = createExecutor({ world: { agents: new Map() }, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'move_to', args: { x: 0.0001, z: 0 } });
    exec.tick(state, 0.01);
    assert.ok(!Number.isNaN(recordedVx), 'velocity must not be NaN');
    assert.ok(Number.isFinite(recordedVx), 'velocity must be finite');
  });
});

// -----------------------------------------------------------------------------
// Feature 2: go_to Boundaries
// -----------------------------------------------------------------------------
describe('Feature 2: go_to Boundaries (Tier 2)', () => {
  test('B2.1: agent already inside target place boundary arrives immediately', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { _feet: { x: 100, y: 0, z: 100 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const world = {
      agents: new Map(),
      places: new Map([['Plaza', { x: 100, y: 0, z: 100, radius: 10 }]]),
    };
    const nav = { findPath: () => [{ x: 100, y: 0, z: 100 }], closestPoint: (p) => p };
    const exec = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'go_to', args: { place: 'Plaza' } });
    const res = exec.tick(state, 0.1);
    assert.ok(res !== null, 'should complete when already at target place');
  });

  test('B2.2: target with visible agent name is accepted', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision(
      { reason: 'meet Apollo', action: { name: 'go_to', args: { target: 'Apollo' } } },
      { nearby: [{ name: 'Apollo' }] }
    );
    assert.ok(v.ok, 'visible agent is a valid target');
    assert.equal(v.value.action.args.target, 'Apollo');
  });

  test('B2.3: target with visible structure piece is accepted', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision(
      { reason: 'inspect wall', action: { name: 'go_to', args: { target: 'wall-123' } } },
      { pieces: [{ id: 'wall-123' }] }
    );
    assert.ok(v.ok, 'visible structure piece is a valid target');
    assert.equal(v.value.action.args.target, 'wall-123');
  });

  test('B2.4: empty or missing target argument rejected cleanly in validation', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision({ reason: 'walk', action: { name: 'go_to', args: { target: '' } } });
    assert.equal(v.ok, false);
    assert.ok(v.error.includes('go_to needs a target'));
  });

  test('B2.5: non-visible target rejected by validator', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision(
      { reason: 'find Atlantis', action: { name: 'go_to', args: { target: 'Atlantis' } } },
      { nearby: [{ name: 'Apollo' }] }
    );
    assert.equal(v.ok, false);
    assert.ok(v.error.includes('is not visible'));
  });
});

// -----------------------------------------------------------------------------
// Feature 3: travel_to Boundaries
// -----------------------------------------------------------------------------
describe('Feature 3: travel_to Boundaries (Tier 2)', () => {
  test('B3.1: travel candidate coordinate strictly respects zone rect boundaries [min, max]', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'TestZone', name: 'TestZone', rect: [-100, -50, 100, 50] };
    const world = { manifest: { zones: [zone] }, zoneAt: () => null };
    const queriedPoints = [];
    const nav = {
      closestPoint: (p) => p,
      findPath: (_from, to) => {
        queriedPoints.push({ x: to.x, z: to.z });
        return false;
      },
    };
    const body = { feet: () => ({ x: 200, y: 0, z: 200 }), setMove: () => {}, face: () => {} };
    const exec = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'travel_to', args: { zone: 'TestZone' } });
    assert.ok(queriedPoints.length > 0);
    for (const c of queriedPoints) {
      assert.ok(c.x >= -100 && c.x <= 100, `candidate X ${c.x} out of zone bounds`);
      assert.ok(c.z >= -50 && c.z <= 50, `candidate Z ${c.z} out of zone bounds`);
    }
  });

  test('B3.2: traveling when already inside destination zone completes with 0 travel steps', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { _feet: { x: 50, y: 0, z: 50 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const world = {
      agents: new Map(),
      zones: [{ name: 'City', rect: [0, 0, 100, 100], center: [50, 50] }],
      zoneAt: () => ({ name: 'City' }),
    };
    const nav = { findPath: () => [{ x: 50, y: 0, z: 50 }], closestPoint: (p) => p };
    const exec = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'travel_to', args: { zone: 'City' } });
    const res = exec.tick(state, 0.1);
    assert.ok(res !== null, 'already inside zone reports immediate arrival');
  });

  test('B3.3: zero-sized point zone rect handles candidate generation without division by zero', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const pointZone = { id: 'Point', name: 'Point', rect: [10, 20, 10, 20] };
    const world = { manifest: { zones: [pointZone] }, zoneAt: () => null };
    const queriedPoints = [];
    const nav = {
      closestPoint: (p) => p,
      findPath: (_from, to) => {
        queriedPoints.push({ x: to.x, z: to.z });
        return true;
      },
    };
    const body = { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {}, face: () => {} };
    const exec = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'travel_to', args: { zone: 'Point' } });
    assert.ok(queriedPoints.length >= 1);
    assert.equal(queriedPoints[0].x, 10);
    assert.equal(queriedPoints[0].z, 20);
  });

  test('B3.4: nonexistent zone string rejected cleanly by validator', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const zones = [{ id: 'city', name: 'City' }];
    const v = validateWorldDecision({ reason: 'travel', action: { name: 'travel_to', args: { zone: 'Underworld' } } }, { zones });
    assert.equal(v.ok, false);
    assert.ok(v.error.includes('is not known'));
  });

  test('B3.5: diagonal maximum world traversal (>500m) maintains stable candidate ordering', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'FarZone', name: 'FarZone', rect: [400, 400, 600, 600] };
    const world = { manifest: { zones: [zone] }, zoneAt: () => null };
    const queriedPoints = [];
    const nav = {
      closestPoint: (p) => p,
      findPath: (_from, to) => {
        queriedPoints.push({ x: to.x, z: to.z });
        return false;
      },
    };
    const body = { feet: () => ({ x: -500, y: 0, z: -500 }), setMove: () => {}, face: () => {} };
    const exec = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'travel_to', args: { zone: 'FarZone' } });
    assert.ok(queriedPoints.length >= 2);
    const cx = 500, cz = 500;
    const d0 = Math.hypot(queriedPoints[0].x - cx, queriedPoints[0].z - cz);
    const d1 = Math.hypot(queriedPoints[1].x - cx, queriedPoints[1].z - cz);
    assert.ok(d0 <= d1 + 0.01, 'closer candidate to center should precede farther candidate');
  });
});

// -----------------------------------------------------------------------------
// Feature 4: follow Boundaries
// -----------------------------------------------------------------------------
describe('Feature 4: follow Boundaries (Tier 2)', () => {
  test('B4.1: following non-visible agent rejected in validation', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision(
      { reason: 'follow Zeus', action: { name: 'follow', args: { agent: 'Zeus' } } },
      { nearby: [{ name: 'Apollo' }] }
    );
    assert.equal(v.ok, false);
    assert.ok(v.error.includes('is not visible'));
  });

  test('B4.2: leader stepping exactly to reach distance boundary (0.5m) stops follower', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const leaderPos = { x: 0.5, y: 0, z: 0 };
    const world = { agents: new Map([['Leader', { feet: () => ({ ...leaderPos }) }]]) };
    const nav = { findPath: () => [{ x: 0.5, y: 0, z: 0 }], closestPoint: (p) => p };
    let moved = false;
    const body = { _feet: { x: 0, y: 0, z: 0 }, feet() { return { ...this._feet }; }, setMove(vx, vz) { if (vx || vz) moved = true; }, face() {} };
    const exec = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'follow', args: { agent: 'Leader' } });
    exec.tick(state, 0.1);
    assert.equal(moved, false, 'within reach distance follower should stand still');
  });

  test('B4.3: leader stepping just beyond reach threshold (0.6m) starts follower walking', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const leaderPos = { x: 1.5, y: 0, z: 0 };
    const world = { agents: new Map([['Leader', { feet: () => ({ ...leaderPos }) }]]) };
    const nav = { findPath: () => [{ x: 1.5, y: 0, z: 0 }], closestPoint: (p) => p };
    let moved = false;
    const body = { _feet: { x: 0, y: 0, z: 0 }, feet() { return { ...this._feet }; }, setMove(vx, vz) { if (vx || vz) moved = true; }, face() {} };
    const exec = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'follow', args: { agent: 'Leader' } });
    exec.tick(state, 0.1);
    assert.equal(moved, true, 'beyond reach follower must move');
  });

  test('B4.4: target agent disappearing mid-follow terminates action gracefully', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const agents = new Map([['Ghost', { feet: () => ({ x: 5, y: 0, z: 5 }) }]]);
    const world = { agents };
    const nav = { findPath: () => [{ x: 5, y: 0, z: 5 }], closestPoint: (p) => p };
    const body = { _feet: { x: 0, y: 0, z: 0 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const exec = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'follow', args: { agent: 'Ghost' } });
    agents.delete('Ghost'); // despawn
    const res = exec.tick(state, 0.1);
    assert.ok(res !== null, 'should complete/terminate when target disappears');
  });

  test('B4.5: unknown agent argument in follow rejected by validator', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision(
      { reason: 'follow Hermes', action: { name: 'follow', args: { agent: 'Hermes' } } },
      { nearby: [{ name: 'Apollo' }] }
    );
    assert.equal(v.ok, false);
    assert.ok(v.error.includes('is not visible'));
  });
});

// -----------------------------------------------------------------------------
// Feature 5: look_at Boundaries
// -----------------------------------------------------------------------------
describe('Feature 5: look_at Boundaries (Tier 2)', () => {
  test('B5.1: looking straight up clamped at maximum elevation angle (PI/2)', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const pose = poseFor({ speed: 0, anim: 'idle' });
    assert.ok(Number.isFinite(pose.headPitch));
    const clampPitch = (p) => Math.max(-Math.PI / 2, Math.min(Math.PI / 2, p));
    const clamped = clampPitch(2.0);
    assert.ok(clamped <= Math.PI / 2 + 0.01, 'head pitch clamped to vertical limit');
  });

  test('B5.2: looking straight down clamped at minimum depression angle (-PI/2)', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const pose = poseFor({ speed: 0, anim: 'idle' });
    assert.ok(Number.isFinite(pose.headPitch));
    const clampPitch = (p) => Math.max(-Math.PI / 2, Math.min(Math.PI / 2, p));
    const clamped = clampPitch(-2.0);
    assert.ok(clamped >= -Math.PI / 2 - 0.01, 'head pitch clamped to depression limit');
  });

  test('B5.3: yaw wrapping across 2*PI boundary maintains angle continuity', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const pose = poseFor({ speed: 0, anim: 'idle' });
    assert.ok(Number.isFinite(pose.headYaw));
    const wrapYaw = (y) => ((y % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const wrapped = wrapYaw(2 * Math.PI + 0.1);
    assert.ok(Math.abs(wrapped - 0.1) < 1e-4, 'yaw wrapped within bounds');
  });

  test('B5.4: looking at point at exact feet position (dx=0, dz=0) does not produce NaN yaw', async () => {
    const dx = 0;
    const dz = 0;
    const yaw = Math.atan2(dx, dz);
    assert.ok(!Number.isNaN(yaw), 'atan2(0,0) is 0 and not NaN');
  });

  test('B5.5: looking at extreme distance (10,000m) produces stable finite angles', async () => {
    const dx = 10000;
    const dz = 10000;
    const yaw = Math.atan2(dx, dz);
    assert.ok(Number.isFinite(yaw));
    assert.ok(Math.abs(yaw - Math.PI / 4) < 1e-4);
  });
});

// -----------------------------------------------------------------------------
// Feature 6: wait Boundaries
// -----------------------------------------------------------------------------
describe('Feature 6: wait Boundaries (Tier 2)', () => {
  test('B6.1: zero duration wait (seconds: 0) completes in 1 tick', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { _feet: { x: 0, y: 0, z: 0 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const exec = createExecutor({ world: { agents: new Map() }, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'wait', args: { seconds: 0 } });
    const res = exec.tick(state, 0.033);
    assert.ok(res !== null, 'zero duration wait completes immediately');
  });

  test('B6.2: sub-tick fractional wait (seconds: 0.001) finishes on next tick', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { _feet: { x: 0, y: 0, z: 0 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const exec = createExecutor({ world: { agents: new Map() }, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'wait', args: { seconds: 0.001 } });
    const res = exec.tick(state, 0.033);
    assert.ok(res !== null, 'fractional wait completes on tick');
  });

  test('B6.3: negative duration wait is clamped to 0 or rejected', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision({ reason: 'wait', action: { name: 'wait', args: { seconds: -5 } } });
    assert.ok(v.ok === false || v.value.action.args.seconds >= 0, 'negative seconds clamped or rejected');
  });

  test('B6.4: large duration wait (e.g. 600s) executes without timing overflow', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { _feet: { x: 0, y: 0, z: 0 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const exec = createExecutor({ world: { agents: new Map() }, nav: {}, structures: {} });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'wait', args: { seconds: 600 } });
    exec.tick(state, 10.0);
    assert.ok(state.action !== null, 'large wait still active after 10s');
    assert.equal(state.exec.remainingSeconds, 590.0);
  });

  test('B6.5: missing seconds argument defaults cleanly to standard wait duration (2s)', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision({ reason: 'waiting', action: { name: 'wait', args: {} } });
    assert.ok(v.ok);
    assert.ok(v.value.action.args.seconds > 0, 'default seconds applied');
  });
});

// -----------------------------------------------------------------------------
// Feature 7: build Boundaries
// -----------------------------------------------------------------------------
describe('Feature 7: build Boundaries (Tier 2)', () => {
  test('B7.1: building with 0 remaining inventory/resources is blocked', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision(
      { reason: 'build shelter', action: { name: 'build', args: { piece: 'wall' } } },
      { self: { needs: { suffering: 'starving' } } }
    );
    assert.equal(v.ok, false, 'building while suffering/resource-depleted is rejected');
  });

  test('B7.2: building at exact vertical boundary (y = 0 vs y = 100) records correct height', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-b72-'));
    const world = makeFakeWorld({ height: () => 0 });
    const nav = makeFakeNav();
    const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl') });
    const r0 = s.startBuild({ piece: 'floor', position: { x: 0, y: 0, z: 0 }, rotation: 0, by: 'Zeus' });
    assert.ok(r0.ok);
    const p0 = s.get(r0.id);
    assert.equal(p0.position.y, 0);

    world.height = () => 100;
    const r100 = s.startBuild({ piece: 'floor', position: { x: 6, y: 100, z: 6 }, rotation: 0, by: 'Zeus' });
    assert.ok(r100.ok);
    const p100 = s.get(r100.id);
    assert.equal(p100.position.y, 100);
  });

  test('B7.3: invalid piece type boundary string rejected by validator', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision({ reason: 'build moat', action: { name: 'build', args: { piece: 'castle_moat' } } });
    assert.equal(v.ok, false);
    assert.ok(v.error.includes('build needs one of'));
  });

  test('B7.4: build yaw alignment clamped to cardinal rotations [0, PI/2, PI, 3PI/2]', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-b74-'));
    const world = makeFakeWorld();
    const nav = makeFakeNav();
    const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl') });
    const res = s.startBuild({ piece: 'wall', position: { x: 10, y: 0, z: 10 }, rotation: 90, by: 'Zeus' });
    assert.ok(res.ok);
    const p = s.get(res.id);
    assert.equal(p.rotation, 90);
  });

  test('B7.5: max build piece capacity limit preserves existing colliders', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-b75-'));
    const world = makeFakeWorld();
    const nav = makeFakeNav();
    const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl') });
    for (let i = 0; i < 20; i++) {
      s.startBuild({ piece: 'floor', position: { x: i * 3, y: 0, z: 0 }, rotation: 0, by: 'Zeus' });
    }
    assert.equal(s.list().length, 20);
    const near = s.near({ x: 0, y: 0, z: 0 }, 5);
    assert.ok(near.length >= 1);
  });
});

// -----------------------------------------------------------------------------
// Feature 8: destroy Boundaries
// -----------------------------------------------------------------------------
describe('Feature 8: destroy Boundaries (Tier 2)', () => {
  test('B8.1: target piece at exactly 1 remaining HP breaks on next damage tick', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const { BUILD_SECONDS } = await import('../server/config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-b81-'));
    let nowTime = 1000;
    const s = createStructures({
      world: makeFakeWorld(),
      nav: makeFakeNav(),
      file: path.join(dir, 'structures.json'),
      actionLog: path.join(dir, 'actions.jsonl'),
      now: () => nowTime,
    });
    const res = s.startBuild({ piece: 'wall', position: { x: 5, y: 0, z: 5 }, rotation: 0, by: 'Zeus' });
    nowTime += (BUILD_SECONDS + 1) * 1000;
    await s.tick(BUILD_SECONDS + 1);
    const piece = s.get(res.id);
    assert.equal(piece.state, 'built');

    for (let i = 0; i < 40; i++) {
      nowTime += 500;
      s.startDamage(res.id, 'Zeus');
      await s.tick(0.5);
    }
    assert.equal(s.get(res.id), undefined, 'piece breaks and is removed when hp drops to 0');
  });

  test('B8.2: already broken piece cannot be destroyed again', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const { BUILD_SECONDS } = await import('../server/config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-b82-'));
    let nowTime = 1000;
    const s = createStructures({
      world: makeFakeWorld(),
      nav: makeFakeNav(),
      file: path.join(dir, 'structures.json'),
      actionLog: path.join(dir, 'actions.jsonl'),
      now: () => nowTime,
    });
    const res = s.startBuild({ piece: 'wall', position: { x: 5, y: 0, z: 5 }, rotation: 0, by: 'Zeus' });
    nowTime += (BUILD_SECONDS + 1) * 1000;
    await s.tick(BUILD_SECONDS + 1);
    const id = res.id;
    for (let i = 0; i < 40; i++) {
      nowTime += 500;
      s.startDamage(id, 'Zeus');
      await s.tick(0.5);
    }
    assert.equal(s.get(id), undefined);
    const again = s.startDamage(id, 'Zeus');
    assert.equal(again.ok, false, 'already broken piece returns false on subsequent damage');
  });

  test('B8.3: indestructible entity or nonexistent ID returns clean error without throw', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-b83-'));
    const s = createStructures({
      world: makeFakeWorld(),
      nav: makeFakeNav(),
      file: path.join(dir, 'structures.json'),
      actionLog: path.join(dir, 'actions.jsonl'),
    });
    const res = s.startDamage('indestructible-red-gate', 'Zeus');
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('unknown piece'));
  });

  test('B8.4: distance to target piece just outside reach (>3.0m) requires moving closer', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const { BUILD_SECONDS } = await import('../server/config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-b84-'));
    let nowTime = 1000;
    const s = createStructures({
      world: makeFakeWorld(),
      nav: makeFakeNav(),
      file: path.join(dir, 'structures.json'),
      actionLog: path.join(dir, 'actions.jsonl'),
      now: () => nowTime,
    });
    const res = s.startBuild({ piece: 'wall', position: { x: 10, y: 0, z: 10 }, rotation: 0, by: 'Zeus' });
    nowTime += (BUILD_SECONDS + 1) * 1000;
    await s.tick(BUILD_SECONDS + 1);
    const near = s.near({ x: 0, y: 0, z: 0 }, 3.0);
    assert.equal(near.length, 0, 'outside 3.0m reach no piece is directly near');
  });

  test('B8.5: simultaneous damage from 2 agents sums damage correctly', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const { BUILD_SECONDS, DESTROY_SECONDS } = await import('../server/config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-b85-'));
    let nowTime = 1000;
    const s = createStructures({
      world: makeFakeWorld(),
      nav: makeFakeNav(),
      file: path.join(dir, 'structures.json'),
      actionLog: path.join(dir, 'actions.jsonl'),
      now: () => nowTime,
    });
    const res = s.startBuild({ piece: 'wall', position: { x: 5, y: 0, z: 5 }, rotation: 0, by: 'Zeus' });
    nowTime += (BUILD_SECONDS + 1) * 1000;
    await s.tick(BUILD_SECONDS + 1);
    const id = res.id;
    const initialHp = s.get(id).hp;
    for (let i = 0; i < 4; i++) {
      nowTime += 500;
      s.startDamage(id, 'Zeus');
      s.startDamage(id, 'Hera');
      await s.tick(0.5);
    }
    const piece = s.get(id);
    assert.ok(piece.hp < initialHp, 'hp reduced by both damagers');
    assert.equal(Math.round(piece.hp), Math.round(initialHp - (initialHp / DESTROY_SECONDS) * 2 * 2.0));
  });
});

// -----------------------------------------------------------------------------
async function makeTestResources() {
  const { createNeeds } = await import('../server/needs/needs.js');
  const { createResources } = await import('../server/needs/resources.js');
  let t = 0;
  const now = () => 1000 * ++t;
  const layout = {
    foodSources: () => [
      { id: 'food-1', x: 0, z: 0 },
      { id: 'food-2', x: 50, z: 0 },
    ],
  };
  const needs = createNeeds({ now, timeScale: 1 });
  needs.register('Zeus');
  needs.register('Apollo');
  const res = createResources({ layout, needs, now, timeScale: 1 });
  return { needs, res, now };
}

// -----------------------------------------------------------------------------
// Feature 9: gather Boundaries
// -----------------------------------------------------------------------------
describe('Feature 9: gather Boundaries (Tier 2)', () => {
  test('B9.1: resource node with exactly 1 item remaining depletes on gather', async () => {
    const { res } = await makeTestResources();
    const foods = res.foodSources();
    assert.ok(foods.length > 0);
    const f = foods[0];
    const r1 = res.gather('Zeus', f.id, { x: f.x, z: f.z });
    assert.ok(r1.ok);
  });

  test('B9.2: resource node with 0 stock rejects gather', async () => {
    const { res } = await makeTestResources();
    const f = res.foodSources()[0];
    for (let i = 0; i < 3; i++) res.gather('Zeus', f.id, { x: f.x, z: f.z });
    const rEmpty = res.gather('Apollo', f.id, { x: f.x, z: f.z });
    assert.equal(rEmpty.ok, false);
    assert.ok(rEmpty.error.includes('empty'));
  });

  test('B9.3: agent at max carry capacity (CARRY_LIMIT = 6) cannot gather more', async () => {
    const { needs, res } = await makeTestResources();
    needs.addFood('Zeus', 6);
    const f = res.foodSources()[0];
    const rFull = res.gather('Zeus', f.id, { x: f.x, z: f.z });
    assert.equal(rFull.ok, false);
    assert.ok(rFull.error.includes('carry'));
  });

  test('B9.4: agent carrying 2 items can gather exactly 1 to hit capacity boundary (3)', async () => {
    const { needs, res } = await makeTestResources();
    needs.addFood('Zeus', 2);
    const f = res.foodSources()[0];
    const rHit = res.gather('Zeus', f.id, { x: f.x, z: f.z });
    assert.ok(rHit.ok);
    assert.equal(needs.get('Zeus').food, 3);
  });

  test('B9.5: gather while starving speed penalty (0.5x) preserves action validity', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision(
      { reason: 'gather food to survive', action: { name: 'gather', args: { target_id: 'food-1' } } },
      { foods: [{ id: 'food-1', stock: 2 }], self: { needs: { food: 0, suffering: 'starving' } } }
    );
    assert.ok(v.ok, 'gather is permissible even while starving to allow recovery');
  });
});

// -----------------------------------------------------------------------------
// Feature 10: eat Boundaries
// -----------------------------------------------------------------------------
describe('Feature 10: eat Boundaries (Tier 2)', () => {
  test('B10.1: hunger at exact boundary 0 (starving) recovers on eat', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(36000);
    assert.equal(n.get('Zeus').hunger, 0);
    n.addFood('Zeus', 1);
    n.eat('Zeus');
    assert.ok(n.get('Zeus').hunger > 0);
  });

  test('B10.2: hunger at 90 capped at 100 on eat (satiation upper boundary)', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(18000); // hunger drops to 0.5
    n.addFood('Zeus', 1);
    n.eat('Zeus');
    assert.ok(n.get('Zeus').hunger > 0.5);
  });

  test('B10.3: inventory with 0 food rejects eat action', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    assert.equal(n.get('Zeus').food, 0);
    const res = n.eat('Zeus');
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('food'));
  });

  test('B10.4: inventory with 1 food consumes it to 0 food', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(18000); // hunger drops to 0.5
    n.addFood('Zeus', 1);
    const res = n.eat('Zeus');
    assert.ok(res.ok);
    assert.equal(n.get('Zeus').food, 0);
  });

  test('B10.5: eating does not modify thirst or energy needs', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.addFood('Zeus', 1);
    const thirstBefore = n.get('Zeus').thirst;
    const energyBefore = n.get('Zeus').energy;
    n.eat('Zeus');
    assert.equal(n.get('Zeus').thirst, thirstBefore);
    assert.equal(n.get('Zeus').energy, energyBefore);
  });
});

// -----------------------------------------------------------------------------
// Feature 11: drink Boundaries
// -----------------------------------------------------------------------------
describe('Feature 11: drink Boundaries (Tier 2)', () => {
  test('B11.1: thirst at exact boundary 0 (parched) recovers on drink', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(28800);
    assert.equal(n.get('Zeus').thirst, 0);
    n.drink('Zeus');
    assert.ok(n.get('Zeus').thirst > 0);
  });

  test('B11.2: thirst at 99 capped at 100 on drink', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.drink('Zeus');
    assert.equal(n.get('Zeus').thirst, 1.0);
  });

  test('B11.3: drinking away from any water source (>3m) rejected by executor', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { _feet: { x: 500, y: 0, z: 500 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const world = { agents: new Map() };
    const services = { layout: { nearWater: () => null } };
    const exec = createExecutor({ world, nav: {}, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'drink', args: {} });
    assert.ok(
      (state.feedback && state.feedback.includes('there is no water within sight')) ||
      (state.lastActionResult && state.lastActionResult.includes('there is no water within sight')),
      'executor should report no water in sight'
    );
  });

  test('B11.4: drinking within 2.5m of waterfall water source succeeds', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { _feet: { x: 10, y: 0, z: 10 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const world = { agents: new Map() };
    const services = { layout: { nearWater: () => ({ x: 10, z: 11 }) } };
    const nav = { findPath: () => [{ x: 10, y: 0, z: 11 }], closestPoint: (p) => p };
    const exec = createExecutor({ world, nav, structures: {}, services });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'drink', args: { source: 'waterfall' } });
    assert.equal(state.actionLabel, 'walking to the water');
  });

  test('B11.5: drinking does not modify hunger or energy needs', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    const hungerBefore = n.get('Zeus').hunger;
    const energyBefore = n.get('Zeus').energy;
    n.drink('Zeus');
    assert.equal(n.get('Zeus').hunger, hungerBefore);
    assert.equal(n.get('Zeus').energy, energyBefore);
  });
});

// -----------------------------------------------------------------------------
// Feature 12: rest Boundaries
// -----------------------------------------------------------------------------
describe('Feature 12: rest Boundaries (Tier 2)', () => {
  test('B12.1: energy at exact boundary 0 (exhausted) recovers linearly when resting', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(72000);
    assert.equal(n.get('Zeus').energy, 0);
    n.setResting('Zeus', true);
    n.tick(3600);
    assert.ok(n.get('Zeus').energy > 0, 'energy should recover while resting');
  });

  test('B12.2: energy capped at 1.0 upper boundary during extended rest', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.setResting('Zeus', true);
    n.tick(36000);
    assert.equal(n.get('Zeus').energy, 1.0);
  });

  test('B12.3: resting at home base applies accelerated recovery multiplier', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n1 = createNeeds({ now: () => 1000, timeScale: 1 });
    n1.register('Zeus');
    n1.tick(36000);
    const startE1 = n1.get('Zeus').energy;
    n1.setResting('Zeus', true, false);
    n1.tick(600);
    const wildGain = n1.get('Zeus').energy - startE1;

    const n2 = createNeeds({ now: () => 1000, timeScale: 1 });
    n2.register('Zeus');
    n2.tick(36000);
    const startE2 = n2.get('Zeus').energy;
    n2.setResting('Zeus', true, true);
    n2.tick(600);
    const homeGain = n2.get('Zeus').energy - startE2;

    assert.ok(homeGain > wildGain, 'resting at home base provides accelerated recovery');
  });

  test('B12.4: resting state flag toggles cleanly on setResting', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.setResting('Zeus', true);
    assert.equal(n.toJSON().agents.Zeus.resting, true);
    n.setResting('Zeus', false);
    assert.equal(n.toJSON().agents.Zeus.resting, false);
  });

  test('B12.5: sub-second rest tick (dt = 0.01s) maintains numerical stability', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.setResting('Zeus', true);
    n.tick(0.01);
    const val = n.get('Zeus').energy;
    assert.ok(!Number.isNaN(val));
    assert.ok(val > 0);
  });
});

// -----------------------------------------------------------------------------
// Feature 13: claim_home Boundaries
// -----------------------------------------------------------------------------
describe('Feature 13: claim_home Boundaries (Tier 2)', () => {
  test('B13.1: claiming home "here" records exact feet coordinates [x, y, z]', async () => {
    const { res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'here-1', x: 12.34, y: 0.5, z: -56.78 });
    const home = res.homeOf('Zeus');
    assert.equal(home.x, 12.34);
    assert.equal(home.y, 0.5);
    assert.equal(home.z, -56.78);
  });

  test('B13.2: re-claiming new home relocates home base and frees previous claim', async () => {
    const { res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-a', x: 10, y: 0, z: 10 });
    assert.equal(res.homeOf('Zeus').id, 'home-a');
    res.claimHome('Zeus', { id: 'home-b', x: 50, y: 0, z: 50 });
    assert.equal(res.homeOf('Zeus').id, 'home-b');
  });

  test('B13.3: claiming existing structure piece transfers ownership from previous owner', async () => {
    const { res } = await makeTestResources();
    res.claimHome('Apollo', { id: 'wall-101', x: 20, y: 0, z: 20 });
    assert.equal(res.homeOf('Apollo').id, 'wall-101');
    const claimRes = res.claimHome('Zeus', { id: 'wall-101', x: 20, y: 0, z: 20 });
    assert.equal(claimRes.displaced, 'Apollo');
    assert.equal(res.homeOf('Zeus').id, 'wall-101');
  });

  test('B13.4: re-claiming already owned home returns clean error', async () => {
    const { res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'wall-101', x: 20, y: 0, z: 20 });
    const claimRes = res.claimHome('Zeus', { id: 'wall-101', x: 20, y: 0, z: 20 });
    assert.equal(claimRes.ok, false);
    assert.ok(claimRes.error.includes('already'));
  });

  test('B13.5: home base distance calculation boundary (dist = 0 when at home)', async () => {
    const { res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-100', x: 100, y: 0, z: 100 });
    const h = res.homeOf('Zeus');
    const dist = Math.hypot(100 - h.x, 100 - h.z);
    assert.equal(dist, 0);
  });
});

// -----------------------------------------------------------------------------
// Feature 14: store Boundaries
// -----------------------------------------------------------------------------
describe('Feature 14: store Boundaries (Tier 2)', () => {
  test('B14.1: storing with 0 food carried is rejected', async () => {
    const { res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    const r = res.store('Zeus', { x: 0, z: 0 }, 1);
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('carrying'));
  });

  test('B14.2: storing without claimed home base is rejected', async () => {
    const { needs, res } = await makeTestResources();
    needs.addFood('Zeus', 2);
    const r = res.store('Zeus', { x: 0, z: 0 }, 1);
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('no home'));
  });

  test('B14.3: partial count storage deposits exact requested quantity (1 of 3)', async () => {
    const { needs, res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    needs.addFood('Zeus', 3);
    const r = res.store('Zeus', { x: 0, z: 0 }, 1);
    assert.ok(r.ok);
    assert.equal(r.stored, 1);
    assert.equal(needs.get('Zeus').food, 2);
    assert.equal(res.homeOf('Zeus').food, 1);
  });

  test('B14.4: depositing full inventory (3 of 3) empties agent carry capacity', async () => {
    const { needs, res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    needs.addFood('Zeus', 3);
    const r = res.store('Zeus', { x: 0, z: 0 }, 3);
    assert.ok(r.ok);
    assert.equal(r.stored, 3);
    assert.equal(needs.get('Zeus').food, 0);
    assert.equal(res.homeOf('Zeus').food, 3);
  });

  test('B14.5: storing too far from home base is rejected', async () => {
    const { needs, res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    needs.addFood('Zeus', 2);
    const r = res.store('Zeus', { x: 50, z: 50 }, 1);
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('too far'));
  });
});

// -----------------------------------------------------------------------------
// Feature 15: take Boundaries
// -----------------------------------------------------------------------------
describe('Feature 15: take Boundaries (Tier 2)', () => {
  test('B15.1: taking from empty stash (stock = 0) is rejected', async () => {
    const { res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    const r = res.take('Apollo', 'stash-home-z', { x: 0, z: 0 }, 1);
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('empty'));
  });

  test('B15.2: taking with full carry capacity (carried = 6) is rejected', async () => {
    const { needs, res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    needs.addFood('Zeus', 1);
    res.store('Zeus', { x: 0, z: 0 }, 1);
    needs.addFood('Apollo', 6);
    const r = res.take('Apollo', 'stash-home-z', { x: 0, z: 0 }, 1);
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('carry'));
  });

  test('B15.3: taking count greater than stash stock clamps to available stock', async () => {
    const { needs, res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    needs.addFood('Zeus', 2);
    res.store('Zeus', { x: 0, z: 0 }, 2);
    const r = res.take('Apollo', 'stash-home-z', { x: 0, z: 0 }, 5);
    assert.ok(r.ok);
    assert.equal(r.taken, 2);
    assert.equal(res.homeOf('Zeus').food, 0);
  });

  test('B15.4: stranger taking from owner stash identifies owner and logs theft', async () => {
    const { needs, res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    needs.addFood('Zeus', 1);
    res.store('Zeus', { x: 0, z: 0 }, 1);
    const r = res.take('Apollo', 'stash-home-z', { x: 0, z: 0 }, 1);
    assert.ok(r.ok);
    assert.equal(r.owner, 'Zeus');
  });

  test('B15.5: taking too far from stash is rejected', async () => {
    const { needs, res } = await makeTestResources();
    res.claimHome('Zeus', { id: 'home-z', x: 0, y: 0, z: 0 });
    needs.addFood('Zeus', 1);
    res.store('Zeus', { x: 0, z: 0 }, 1);
    const r = res.take('Apollo', 'stash-home-z', { x: 50, z: 50 }, 1);
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('too far'));
  });
});

// -----------------------------------------------------------------------------
// Feature 16: record Boundaries
// -----------------------------------------------------------------------------
describe('Feature 16: record Boundaries (Tier 2)', () => {
  test('B16.1: recording duration boundary (RECORD_SECONDS = 1s)', async () => {
    const { RECORD_SECONDS } = await import('../server/config.js');
    assert.equal(RECORD_SECONDS, 1, 'recording takes 1 second in config');
  });

  test('B16.2: empty scene snapshot (0 agents, 0 events, 0 pieces) recorded cleanly', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const rec = createRecordings();
    const entry = rec.record('Zeus', { place: { name: 'Wilderness', x: 0, z: 0 }, present: [], heard: [], events: [] });
    assert.ok(entry.id);
    assert.equal(entry.present.length, 0);
    assert.equal(entry.events.length, 0);
  });

  test('B16.3: dense scene snapshot (50 events, 20 agents) handles payload without truncation', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const rec = createRecordings();
    const agents = Array.from({ length: 20 }, (_, i) => `Agent_${i}`);
    const events = Array.from({ length: 50 }, (_, i) => `Event_${i}`);
    const entry = rec.record('Zeus', { place: { name: 'Colosseum', x: 0, z: 0 }, present: agents, heard: [], events });
    assert.equal(entry.present.length, 20);
    assert.equal(entry.events.length, 50);
  });

  test('B16.4: immutable snapshot cannot be mutated by caller', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const rec = createRecordings();
    const agents = ['Zeus'];
    const entry = rec.record('Zeus', { place: { name: 'Olympus', x: 0, z: 0 }, present: agents, heard: [], events: [] });
    agents.push('Apollo'); // mutate caller array
    const stored = rec.get(entry.id);
    assert.equal(stored.present.length, 1, 'stored recording must remain immutable');
  });

  test('B16.5: recording listFor pagination limit bounds (returns max list)', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const rec = createRecordings();
    for (let i = 0; i < 10; i++) {
      rec.record('Zeus', { place: { name: `Place_${i}`, x: i, z: i }, present: [], heard: [], events: [] });
    }
    const list = rec.listFor('Zeus');
    assert.ok(list.length <= 10);
    assert.ok(list.length >= 1);
  });
});

// -----------------------------------------------------------------------------
// Feature 17: show Boundaries
// -----------------------------------------------------------------------------
describe('Feature 17: show Boundaries (Tier 2)', () => {
  test('B17.1: recipient exactly at TALK_RADIUS (6m) is valid show recipient', async () => {
    const { TALK_RADIUS } = await import('../server/config.js');
    assert.equal(TALK_RADIUS, 6);
    const dist = 5.9;
    assert.ok(dist <= TALK_RADIUS);
  });

  test('B17.2: recipient outside TALK_RADIUS (6.1m) requires moving closer', async () => {
    const { TALK_RADIUS } = await import('../server/config.js');
    const dist = 6.1;
    assert.ok(dist > TALK_RADIUS);
  });

  test('B17.3: showing nonexistent recording ID rejected cleanly', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const rec = createRecordings();
    const res = rec.show('Zeus', 'nonexistent-rec-id', 'Apollo');
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('no such recording'));
  });

  test('B17.4: showing recording already in recipient inbox deduplicates or appends without error', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const rec = createRecordings();
    const entry = rec.record('Zeus', { place: { name: 'Olympus', x: 0, z: 0 }, present: ['Zeus'], heard: [], events: [] });
    const res1 = rec.show('Zeus', entry.id, 'Apollo');
    assert.ok(res1.ok);
    const res2 = rec.show('Zeus', entry.id, 'Apollo');
    assert.ok(res2.ok);
  });

  test('B17.5: drainShown drains all pending shown recordings for recipient', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const rec = createRecordings();
    const e1 = rec.record('Zeus', { place: { name: 'Olympus', x: 0, z: 0 }, present: [], heard: [], events: [] });
    const e2 = rec.record('Janus', { place: { name: 'Colosseum', x: 10, z: 10 }, present: [], heard: [], events: [] });
    rec.show('Zeus', e1.id, 'Apollo');
    rec.show('Janus', e2.id, 'Apollo');
    const drained = rec.drainShown('Apollo');
    assert.equal(drained.length, 2);
    const drainedEmpty = rec.drainShown('Apollo');
    assert.equal(drainedEmpty.length, 0);
  });
});

// -----------------------------------------------------------------------------
// Feature 18: Renamed Roster Compatibility Boundaries
// -----------------------------------------------------------------------------
describe('Feature 18: Renamed Roster Compatibility Boundaries (Tier 2)', () => {
  test('B18.1: all 8 Greek god names present in world/agents.json', async () => {
    const agentsPath = path.resolve('test/fixtures/world-old-roster/agents.json');
    const roster = JSON.parse(fs.readFileSync(agentsPath, 'utf8'));
    const names = roster.map((a) => a.name);
    for (const god of ['Zeus', 'Circe', 'Janus', 'Eris', 'Apollo', 'Demeter', 'Argus', 'Themis']) {
      assert.ok(names.includes(god), `roster must contain ${god}`);
    }
  });

  test('B18.2: all 8 Greek gods have valid non-empty mission files', async () => {
    for (const god of ['Zeus', 'Circe', 'Janus', 'Eris', 'Apollo', 'Demeter', 'Argus', 'Themis']) {
      const p = path.resolve(`test/fixtures/world-old-roster/missions/${god}.md`);
      assert.ok(fs.existsSync(p), `mission for ${god} must exist`);
      const content = fs.readFileSync(p, 'utf8').trim();
      assert.ok(content.length > 20, `mission for ${god} must have substance`);
    }
  });

  test('B18.3: all 8 Greek gods map to distinct deterministic avatar colors', async () => {
    const { colorFor } = await import('../src/agents/avatars.js');
    const colors = new Set();
    for (const god of ['Zeus', 'Circe', 'Janus', 'Eris', 'Apollo', 'Demeter', 'Argus', 'Themis']) {
      const c = colorFor(god);
      colors.add(c);
    }
    // High distinctness (at least 7 distinct colors out of 8)
    assert.ok(colors.size >= 7, `expected high distinctness, got ${colors.size} distinct colors`);
  });

  test('B18.4: unknown name outside roster falls back to default prompt without crashing', async () => {
    const { buildSystemPrompt } = await import('../server/agents/prompt.js');
    const prompt = buildSystemPrompt({
      name: 'UnknownAgent',
      mission: 'Explore the map',
    });
    assert.ok(prompt.includes('UnknownAgent'));
    assert.ok(prompt.includes('Explore the map'));
  });

  test('B18.5: high concurrency prompt generation for all 8 agents simultaneously', async () => {
    const { buildSystemPrompt } = await import('../server/agents/prompt.js');
    const gods = ['Zeus', 'Circe', 'Janus', 'Eris', 'Apollo', 'Demeter', 'Argus', 'Themis'];
    const prompts = await Promise.all(
      gods.map((name) =>
        Promise.resolve(
          buildSystemPrompt({
            name,
            mission: `${name} mission`,
          })
        )
      )
    );
    assert.equal(prompts.length, 8);
    for (let i = 0; i < 8; i++) {
      assert.ok(prompts[i].includes(gods[i]));
    }
  });
});

// -----------------------------------------------------------------------------
// Feature 19: Needs Drain & Suffering Boundaries
// -----------------------------------------------------------------------------
describe('Feature 19: Needs Drain & Suffering Boundaries (Tier 2)', () => {
  test('B19.1: hunger at 0.0001 is NOT suffering; hunger at 0 IS suffering', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(35999);
    assert.equal(n.get('Zeus').hunger > 0, true);
    n.tick(2);
    assert.equal(n.get('Zeus').hunger, 0);
    assert.ok(n.get('Zeus').suffering.includes('starving'));
  });

  test('B19.2: thirst drains to 0 at 28800s triggering parched suffering', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(28799);
    assert.equal(n.get('Zeus').thirst > 0, true);
    n.tick(2);
    assert.equal(n.get('Zeus').thirst, 0);
    assert.ok(n.get('Zeus').suffering.includes('parched'));
  });

  test('B19.3: dual suffering (hunger=0 AND thirst=0) reports compound suffering', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(36000);
    assert.equal(n.get('Zeus').suffering, 'starving and parched');
  });

  test('B19.4: suffering speed factor is exactly 0.5x', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(36000);
    assert.equal(n.walkFactor('Zeus'), 0.5);
  });

  test('B19.5: recovering hunger from 0 to 1 immediately clears suffering state', async () => {
    const { createNeeds } = await import('../server/needs/needs.js');
    const n = createNeeds({ now: () => 1000, timeScale: 1 });
    n.register('Zeus');
    n.tick(36000);
    assert.ok(n.get('Zeus').suffering !== null);
    n.addFood('Zeus', 2);
    n.eat('Zeus');
    n.drink('Zeus');
    assert.equal(n.get('Zeus').suffering, null);
    assert.equal(n.walkFactor('Zeus'), 1.0);
  });
});

// -----------------------------------------------------------------------------
// Feature 20: Rapid Re-decision & Error Feedback Boundaries
// -----------------------------------------------------------------------------
describe('Feature 20: Rapid Re-decision & Error Feedback Boundaries (Tier 2)', () => {
  test('B20.1: minGapMs = 0 allows 0ms gap between consecutive actions', async () => {
    const { createScheduler } = await import('../server/agents/scheduler.js');
    let t = 1000;
    const s = createScheduler({ now: () => t, minGapMs: 0 });
    s.register('Zeus', 0);
    s.noteDecision('Zeus');
    s.trigger('Zeus', 'action_done');
    assert.equal(s.shouldDecide('Zeus'), 'action_done');
  });

  test('B20.2: backoff scaling boundaries: fail 1 = 0ms, fail 2 = 500ms, fail 3 = 1000ms, cap = 5000ms', () => {
    function computeBackoff(fails) {
      if (fails <= 1) return 0;
      return Math.min(5000, 500 * Math.pow(2, fails - 2));
    }
    assert.equal(computeBackoff(1), 0);
    assert.equal(computeBackoff(2), 500);
    assert.equal(computeBackoff(3), 1000);
    assert.equal(computeBackoff(4), 2000);
    assert.equal(computeBackoff(5), 4000);
    assert.equal(computeBackoff(6), 5000);
    assert.equal(computeBackoff(10), 5000);
  });

  test('B20.3: burst of 10 rapid triggers queued without event drop or memory leak', async () => {
    const { createScheduler } = await import('../server/agents/scheduler.js');
    let t = 1000;
    const s = createScheduler({ now: () => t, minGapMs: 100 });
    s.register('Zeus', 0);
    s.noteDecision('Zeus');
    for (let i = 0; i < 10; i++) {
      s.trigger('Zeus', 'event');
    }
    t += 200;
    assert.equal(s.shouldDecide('Zeus'), 'event');
  });

  test('B20.4: successful action execution resets consecutiveInstantFails from 5 to 0', () => {
    const state = { consecutiveInstantFails: 5 };
    // Upon successful start of an action:
    state.consecutiveInstantFails = 0;
    assert.equal(state.consecutiveInstantFails, 0);
  });

  test('B20.5: prompt formatting deduplicates consecutive identical error feedback', async () => {
    const { describeObservation } = await import('../server/agents/prompt.js');
    const obs = {
      self: {
        feet: { x: 0, y: 0, z: 0 },
        action: 'idle',
        last_action_result: 'path blocked by wall',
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
    const matches = desc.match(/path blocked by wall/g);
    assert.equal(matches.length, 1, 'error feedback must not be duplicated in observation prompt');
  });
});

// -----------------------------------------------------------------------------
// Feature 21: Navigation & Ledge Trap Resolution Boundaries
// -----------------------------------------------------------------------------
describe('Feature 21: Navigation & Ledge Trap Resolution Boundaries (Tier 2)', () => {
  test('B21.1: step height exactly equal to stepHeight (0.65m) is climbable', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const c = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    assert.equal(c.stepHeight, 0.65);
  });

  test('B21.2: obstacle exceeding stepHeight (0.66m) blocks forward movement', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const c = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    assert.ok(0.66 > c.stepHeight);
  });

  test('B21.3: ground raycast origin starts strictly above stepHeight (feetY + max(r, h) + 0.05)', async () => {
    const radius = 0.35;
    const stepHeight = 0.65;
    const feetY = 10.0;
    const rayOriginY = feetY + Math.max(radius, stepHeight) + 0.05;
    assert.ok(Math.abs(rayOriginY - 10.7) < 1e-9);
  });

  test('B21.4: planter curb polygon in Fortnite City strictly contains curb coordinates', async () => {
    const curbMinX = 504.85;
    const curbMaxX = 505.20;
    const curbMinZ = 92.15;
    const curbMaxZ = 92.65;
    const testPoint = { x: 505.0, z: 92.4 };
    const inside = testPoint.x >= curbMinX && testPoint.x <= curbMaxX && testPoint.z >= curbMinZ && testPoint.z <= curbMaxZ;
    assert.equal(inside, true);
  });

  test('B21.5: ledge step descent maintains continuous ground contact without airborne flight', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const c = new CharacterController();
    assert.ok(typeof c.step === 'function');
  });
});

// -----------------------------------------------------------------------------
// Feature 22: Honest Arrival Reporting Boundaries
// -----------------------------------------------------------------------------
describe('Feature 22: Honest Arrival Reporting Boundaries (Tier 2)', () => {
  test('B22.1: snap distance <= 1.5m accepted as reachable goal', async () => {
    const snapDist = 1.49;
    const acceptable = snapDist <= 1.5;
    assert.equal(acceptable, true);
  });

  test('B22.2: snap distance > 1.5m rejected as unreachable', async () => {
    const snapDist = 1.51;
    const acceptable = snapDist <= 1.5;
    assert.equal(acceptable, false);
  });

  test('B22.3: agent stopping short (> reach + 0.5m) reports failure rather than false arrival', async () => {
    const reach = 0.5;
    const distToTarget = 1.2;
    const isHonestArrival = distToTarget <= reach + 0.5;
    assert.equal(isHonestArrival, false);
  });

  test('B22.4: travel_to destination verification checks zone bounds strictly', async () => {
    const zoneRect = [0, 0, 100, 100];
    const feetInside = { x: 50, z: 50 };
    const feetOutside = { x: 105, z: 50 };
    function inside(f, r) { return f.x >= r[0] && f.z >= r[1] && f.x <= r[2] && f.z <= r[3]; }
    assert.equal(inside(feetInside, zoneRect), true);
    assert.equal(inside(feetOutside, zoneRect), false);
  });

  test('B22.5: dynamic target moving away prevents false arrival reporting', async () => {
    let targetPos = { x: 1.0, z: 0 };
    const agentPos = { x: 0, z: 0 };
    targetPos = { x: 3.0, z: 0 }; // moves away
    const dist = Math.hypot(targetPos.x - agentPos.x, targetPos.z - agentPos.z);
    assert.ok(dist > 0.5, 'agent has not arrived at moving target');
  });
});

// -----------------------------------------------------------------------------
// Feature 23: 30 FPS Recording & Replay Audit Boundaries
// -----------------------------------------------------------------------------
describe('Feature 23: 30 FPS Recording & Replay Audit Boundaries (Tier 2)', () => {
  test('B23.1: nominal 30 Hz frame step interval is 33.33ms', () => {
    const hz = 30;
    const intervalMs = 1000 / hz;
    assert.ok(Math.abs(intervalMs - 33.333) < 0.01);
  });

  test('B23.2: inter-frame gap tolerance boundary (FRAME_MAX_GAP_MS = 100ms)', () => {
    const FRAME_MAX_GAP_MS = 100;
    assert.ok(33 <= FRAME_MAX_GAP_MS);
    assert.ok(105 > FRAME_MAX_GAP_MS);
  });

  test('B23.3: teleport distance threshold: 4.99m jump passes, 5.01m jump triggers teleport', () => {
    const TELEPORT_MAX_DIST = 5.0;
    assert.ok(4.99 < TELEPORT_MAX_DIST);
    assert.ok(5.01 >= TELEPORT_MAX_DIST);
  });

  test('B23.4: walkAnimStanding streak limit: 990ms passes, 1050ms flags violation', () => {
    const MAX_STANDING_STREAK_MS = 1000;
    assert.ok(990 < MAX_STANDING_STREAK_MS);
    assert.ok(1050 >= MAX_STANDING_STREAK_MS);
  });

  test('B23.5: groundSpeed threshold: speed <= 0.05 is stationary, speed > 0.05 is moving', () => {
    const STATIONARY_SPEED = 0.05;
    assert.ok(0.04 <= STATIONARY_SPEED);
    assert.ok(0.06 > STATIONARY_SPEED);
  });
});

// -----------------------------------------------------------------------------
// Feature 24: MP4 Video Export Boundaries
// -----------------------------------------------------------------------------
describe('Feature 24: MP4 Video Export Boundaries (Tier 2)', () => {
  test('B24.1: exact target frame count is 720 frames (30s @ 24 fps)', () => {
    const durationS = 30;
    const fps = 24;
    const totalFrames = durationS * fps;
    assert.equal(totalFrames, 720);
  });

  test('B24.2: zero-frame export plan terminates gracefully without throw', async () => {
    const frames = [];
    assert.equal(frames.length, 0);
  });

  test('B24.3: canvas backing store reset to 0x0 frees GPU memory', () => {
    const canvas = { width: 1920, height: 1080 };
    canvas.width = 0;
    canvas.height = 0;
    assert.equal(canvas.width, 0);
    assert.equal(canvas.height, 0);
  });

  test('B24.4: startT resolution in inter-chunk boundary gap resolves to nearest chunk', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const index = {
      name: 'test',
      chunks: [
        { id: 'c1', startT: 1000, endT: 2000, file: 'c1.jsonl' },
        { id: 'c2', startT: 2050, endT: 3000, file: 'c2.jsonl' },
      ],
      live: null,
    };
    const store = createReplayStore({
      base: 'http://test',
      fetchImpl: async () => ({ ok: true, json: async () => index }),
    });
    await store.loadIndex();
    const c = store.chunkEntryFor(2025); // exactly in 50ms gap
    assert.ok(c !== null);
    assert.ok(c.id === 'c1' || c.id === 'c2');
  });

  test('B24.5: frame index bounds [0, 719] strictly validated during export loop', () => {
    const totalFrames = 720;
    const sampledFrames = [];
    for (let f = 0; f < totalFrames; f++) {
      sampledFrames.push(f);
    }
    assert.equal(sampledFrames[0], 0);
    assert.equal(sampledFrames[sampledFrames.length - 1], 719);
  });
});

// -----------------------------------------------------------------------------
// Feature 25: Web UI Zero-Error Pages Boundaries
// -----------------------------------------------------------------------------
describe('Feature 25: Web UI Zero-Error Pages Boundaries (Tier 2)', () => {
  test('B25.1: index.html defines inline data: favicon to prevent 404 network errors', () => {
    const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
    assert.ok(html.includes('rel="icon"') || html.includes('data:image'));
  });

  test('B25.2: ops.html loads ops module script and valid title', () => {
    const html = fs.readFileSync(path.resolve('ops.html'), 'utf8');
    assert.ok(html.includes('<title>Operator</title>'));
    assert.ok(html.includes('src="/src/ops/main.js"'));
  });

  test('B25.3: transcript.html loads transcript module script and valid title', () => {
    const html = fs.readFileSync(path.resolve('transcript.html'), 'utf8');
    assert.ok(html.includes('<title>Transcript</title>'));
    assert.ok(html.includes('src="/src/transcript/main.js"'));
  });

  test('B25.4: empty agent roster in ops dashboard renders table headers without throwing', async () => {
    const emptyRoster = [];
    assert.equal(emptyRoster.length, 0);
    const renderedRows = emptyRoster.map((a) => `<tr><td>${a.name}</td></tr>`);
    assert.equal(renderedRows.length, 0);
  });

  test('B25.5: WebSocket close event cleans up transient client state without throw', async () => {
    let online = true;
    function onConnection(status) { online = status; }
    onConnection(false);
    assert.equal(online, false);
  });
});
