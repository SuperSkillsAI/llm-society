// Adversarial Empirical Verification Suite for Milestone 2:
// Honest arrival reporting across edge coordinates:
// - Destination off-mesh (1.0m snaps & walks, 1.6m rejected, 10m rejected, ocean/void rejected)
// - Stopped short (artificially stopped 2.0m away reports exact stopped distance, never falsely reports arrived)
// - travel_to (boundary and outside coordinates rejected honestly, never falsely claiming arrival)
//
// Written and executed by challenger_m2_2.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createNavigation } from '../server/nav/navigation.js';
import { createWorld } from '../server/world/world.js';
import { buildFeatureColliders } from '../server/world/features.js';
import { createExecutor } from '../server/agents/executor.js';
import { SKIP_CITY_MODELS } from './helpers/assets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let sharedEnv = null;
async function getSharedEnv() {
  if (sharedEnv) return sharedEnv;
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'test', 'fixtures', 'map-original', 'manifest.json'), 'utf8'));
  const world = createWorld({ manifest });
  const feat = buildFeatureColliders({ layout: manifest.layout, height: world.height });
  const staticMeshes = new Set([...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)]);
  for (const { mesh } of feat.statics) world.addCollider(mesh);
  for (const s of feat.sections) world.addCollider(s.mesh);

  world.addAgent('Zeus_AdvEdge', { x: -55, y: 0.1, z: 0 });
  world.addAgent('Janus_AdvEdge', { x: 150, y: 0.1, z: -74 });
  await world.ready();

  const nav = createNavigation({ manifest, terrain: world.terrain, staticMeshes });
  await nav.ready();
  const executor = createExecutor({ world, nav, structures: {} });
  sharedEnv = { manifest, world, feat, nav, executor };
  return sharedEnv;
}

describe('Challenger M2: Destination Off-Mesh Edge Coordinates', { skip: SKIP_CITY_MODELS }, () => {
  test('1.0m off-mesh: snaps to mesh and walks without premature rejection', async () => {
    const { world, executor } = await getSharedEnv();
    const body = world.agents.get('Zeus_AdvEdge');
    // Road edge ends at x = -60.0. Point at x = -61.0 is 1.0m off-mesh.
    const state = { agentId: 'Zeus_AdvEdge', body, action: null, exec: {} };

    executor.start(state, { name: 'move_to', args: { x: -61.0, z: 0 } });
    assert.ok(state.action, 'action should start and not be rejected immediately');
    assert.equal(state.action.name, 'move_to');
    assert.ok(state.exec.path && state.exec.path.length > 0, 'nav path was successfully planned');

    // Walk toward target
    for (let i = 0; i < 200; i++) {
      executor.tick(state, 1 / 30);
      world.step(1 / 30);
      if (!state.action) break;
    }

    assert.equal(state.action, null, 'action finished');
    // Stopped at edge ~-59.6, requested was -61.0, dist ~1.4m > reach (0.5) + 0.5 = 1.0m
    assert.match(state.lastActionResult, /could not reach exact target \(stopped [0-9.]+m away\)/);
    assert.match(state.feedback, /could not reach exact target \(stopped [0-9.]+m away\)/);
    assert.notEqual(state.lastActionResult, 'arrived', 'must never falsely report arrived');
  });

  test('1.6m off-mesh: rejected immediately as unreachable (>1.5m tolerance)', async () => {
    const { world, executor } = await getSharedEnv();
    const body = world.agents.get('Zeus_AdvEdge');
    // Point at x = -61.6 is 1.6m off-mesh from x = -60.0 (> 1.5m threshold)
    const state = { agentId: 'Zeus_AdvEdge', body, action: null, exec: {} };

    executor.start(state, { name: 'move_to', args: { x: -61.6, z: 0 } });
    assert.equal(state.action, null, 'action is terminated immediately');
    assert.equal(state.lastActionResult, 'target (-61.6, 0.0) is unreachable');
    assert.equal(state.feedback, 'target (-61.6, 0.0) is unreachable');
  });

  test('10m off-mesh: rejected immediately as unreachable / could not find a path', async () => {
    const { world, executor } = await getSharedEnv();
    const body = world.agents.get('Zeus_AdvEdge');
    // Point at x = -70 is 10m off-mesh from x = -60.0
    const state = { agentId: 'Zeus_AdvEdge', body, action: null, exec: {} };

    executor.start(state, { name: 'move_to', args: { x: -70.0, z: 0 } });
    assert.equal(state.action, null, 'action is terminated immediately');
    assert.match(state.lastActionResult, /unreachable|could not find a path/);
    assert.notEqual(state.lastActionResult, 'arrived', 'must never report arrived');
  });

  test('Deep ocean coordinates: rejected without falsely reporting arrived', async () => {
    const { world, executor } = await getSharedEnv();
    const body = world.agents.get('Zeus_AdvEdge');
    const state = { agentId: 'Zeus_AdvEdge', body, action: null, exec: {} };

    executor.start(state, { name: 'move_to', args: { x: -200.0, z: -500.0 } });
    assert.equal(state.action, null, 'action is terminated immediately');
    assert.match(state.lastActionResult, /could not find a path|unreachable/);
    assert.notEqual(state.lastActionResult, 'arrived');
  });

  test('Void coordinates: rejected without falsely reporting arrived', async () => {
    const { world, executor } = await getSharedEnv();
    const body = world.agents.get('Zeus_AdvEdge');
    const state = { agentId: 'Zeus_AdvEdge', body, action: null, exec: {} };

    executor.start(state, { name: 'move_to', args: { x: 5000.0, z: 5000.0 } });
    assert.equal(state.action, null, 'action is terminated immediately');
    assert.match(state.lastActionResult, /could not find a path|unreachable/);
    assert.notEqual(state.lastActionResult, 'arrived');
  });
});

describe('Challenger M2: Stopped Short Edge Scenarios', { skip: SKIP_CITY_MODELS }, () => {
  test('Artificially stopped 2.0m away reports exact distance stopped and never reports arrived', async () => {
    const fakeBody = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove() {},
      face() {},
    };
    const fakeNav = {
      closestPoint(p) { return p; },
      findPath() { return [{ x: 0, y: 0, z: 0 }]; },
    };
    const fakeWorld = { height: () => 0 };
    const customExecutor = createExecutor({ world: fakeWorld, nav: fakeNav, structures: {} });
    const state = { agentId: 'Apollo_Stopped2m', body: fakeBody, action: null, exec: {} };

    customExecutor.start(state, { name: 'move_to', args: { x: 2.0, z: 0 } });
    // Artificially simulate agent stopping at (0, 0), exactly 2.0m from requestedTarget
    state.exec.target = { x: 0, y: 0, z: 0 };
    customExecutor.tick(state, 1 / 30);

    assert.equal(state.action, null, 'action finished on reaching target');
    assert.equal(state.lastActionResult, 'could not reach exact target (stopped 2.0m away)');
    assert.equal(state.feedback, 'could not reach exact target (stopped 2.0m away)');
    assert.notEqual(state.lastActionResult, 'arrived');
  });

  test('Artificially stopped 2.5m away reports exact distance stopped', async () => {
    const fakeBody = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove() {},
      face() {},
    };
    const fakeNav = {
      closestPoint(p) { return p; },
      findPath() { return [{ x: 0, y: 0, z: 0 }]; },
    };
    const fakeWorld = { height: () => 0 };
    const customExecutor = createExecutor({ world: fakeWorld, nav: fakeNav, structures: {} });
    const state = { agentId: 'Circe_Stopped2_5m', body: fakeBody, action: null, exec: {} };

    customExecutor.start(state, { name: 'move_to', args: { x: 2.5, z: 0 } });
    state.exec.target = { x: 0, y: 0, z: 0 };
    customExecutor.tick(state, 1 / 30);

    assert.equal(state.action, null);
    assert.equal(state.lastActionResult, 'could not reach exact target (stopped 2.5m away)');
    assert.equal(state.feedback, 'could not reach exact target (stopped 2.5m away)');
  });

  test('Agent stuck 2.0m away for 3 repaths reports got stuck trying to get there', async () => {
    const fakeBody = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove() {},
      face() {},
    };
    const fakeNav = {
      closestPoint(p) { return p; },
      findPath() { return [{ x: 2.0, y: 0, z: 0 }]; },
    };
    const fakeWorld = { height: () => 0 };
    const customExecutor = createExecutor({ world: fakeWorld, nav: fakeNav, structures: {} });
    const state = { agentId: 'Themis_Stuck', body: fakeBody, action: null, exec: {} };

    customExecutor.start(state, { name: 'move_to', args: { x: 2.0, z: 0 } });
    // Advance time without body moving (dt = 0.5s per tick, 2s per stuck window, 3 repaths = 6+ seconds)
    for (let i = 0; i < 20; i++) {
      customExecutor.tick(state, 0.5);
      if (!state.action) break;
    }

    assert.equal(state.action, null);
    assert.equal(state.lastActionResult, 'got stuck trying to get there');
    assert.notEqual(state.lastActionResult, 'arrived');
  });

  test('Agent stopping within reach + 0.5 tolerance honestly reports arrived', async () => {
    const fakeBody = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove() {},
      face() {},
    };
    const fakeNav = {
      closestPoint(p) { return p; },
      findPath() { return [{ x: 0, y: 0, z: 0 }]; },
    };
    const fakeWorld = { height: () => 0 };
    const customExecutor = createExecutor({ world: fakeWorld, nav: fakeNav, structures: {} });
    const state = { agentId: 'Argus_ArrivedWithinTolerance', body: fakeBody, action: null, exec: {} };

    // Goal at 0.8m <= reach (0.5) + 0.5 = 1.0m
    customExecutor.start(state, { name: 'move_to', args: { x: 0.8, z: 0 } });
    state.exec.target = { x: 0, y: 0, z: 0 };
    customExecutor.tick(state, 1 / 30);

    assert.equal(state.action, null);
    assert.equal(state.lastActionResult, 'arrived');
  });
});

describe('Challenger M2: travel_to Boundary and Outside Rejection', { skip: SKIP_CITY_MODELS }, () => {
  const zone = { id: 'test-zone', name: 'Test Zone', rect: [10, 10, 30, 30] };

  function evaluateTravelArrival(arrivalPos, simulateZoneInside = false) {
    const fakeBody = {
      feet() { return { x: arrivalPos.x, y: 0, z: arrivalPos.z }; },
      setMove() {},
      face() {},
    };
    const fakeWorld = {
      manifest: { zones: [zone] },
      height: () => 0,
      zoneAt(x, z) {
        // Standard signed-distance to rect (negative = strictly inside)
        const dx = Math.max(zone.rect[0] - x, x - zone.rect[2]);
        const dz = Math.max(zone.rect[1] - z, z - zone.rect[3]);
        const dist = (dx <= 0 && dz <= 0) ? Math.max(dx, dz) : Math.hypot(Math.max(dx, 0), Math.max(dz, 0));
        return (dist < 0 || simulateZoneInside) ? zone : null;
      },
    };
    const fakeNav = {
      closestPoint(p) { return p; },
      findPath() { return [{ x: arrivalPos.x, y: 0, z: arrivalPos.z }]; },
    };
    const customExecutor = createExecutor({ world: fakeWorld, nav: fakeNav, structures: {} });
    const state = { agentId: 'Demeter_TravelTest', body: fakeBody, action: null, exec: {} };

    customExecutor.start(state, { name: 'travel_to', args: { zone: 'test-zone' } });
    state.exec.target = { x: arrivalPos.x, y: 0, z: arrivalPos.z };
    customExecutor.tick(state, 1 / 30);

    return {
      action: state.action,
      lastActionResult: state.lastActionResult,
      feedback: state.feedback,
      inZone: fakeWorld.zoneAt(arrivalPos.x, arrivalPos.z)?.id === zone.id,
    };
  }

  test('Boundary min-x (10, 20): rejected honestly without claiming arrived', () => {
    const res = evaluateTravelArrival({ x: 10, z: 20 });
    assert.equal(res.inZone, false, 'boundary point is not strictly inside zone');
    assert.equal(res.action, null);
    assert.equal(res.lastActionResult, 'could not reach Test Zone');
    assert.equal(res.feedback, 'could not reach Test Zone');
    assert.notEqual(res.lastActionResult, 'arrived at test-zone');
  });

  test('Boundary max-x (30, 20): rejected honestly without claiming arrived', () => {
    const res = evaluateTravelArrival({ x: 30, z: 20 });
    assert.equal(res.inZone, false);
    assert.equal(res.action, null);
    assert.equal(res.lastActionResult, 'could not reach Test Zone');
    assert.equal(res.feedback, 'could not reach Test Zone');
  });

  test('Boundary min-z (20, 10): rejected honestly without claiming arrived', () => {
    const res = evaluateTravelArrival({ x: 20, z: 10 });
    assert.equal(res.inZone, false);
    assert.equal(res.action, null);
    assert.equal(res.lastActionResult, 'could not reach Test Zone');
    assert.equal(res.feedback, 'could not reach Test Zone');
  });

  test('Boundary max-z (20, 30): rejected honestly without claiming arrived', () => {
    const res = evaluateTravelArrival({ x: 20, z: 30 });
    assert.equal(res.inZone, false);
    assert.equal(res.action, null);
    assert.equal(res.lastActionResult, 'could not reach Test Zone');
    assert.equal(res.feedback, 'could not reach Test Zone');
  });

  test('Outside west (9.9, 20): rejected honestly without claiming arrived', () => {
    const res = evaluateTravelArrival({ x: 9.9, z: 20 });
    assert.equal(res.inZone, false);
    assert.equal(res.action, null);
    assert.equal(res.lastActionResult, 'could not reach Test Zone');
    assert.equal(res.feedback, 'could not reach Test Zone');
  });

  test('Outside east (30.1, 20): rejected honestly without claiming arrived', () => {
    const res = evaluateTravelArrival({ x: 30.1, z: 20 });
    assert.equal(res.inZone, false);
    assert.equal(res.action, null);
    assert.equal(res.lastActionResult, 'could not reach Test Zone');
    assert.equal(res.feedback, 'could not reach Test Zone');
  });

  test('Strictly inside (20, 20): reports arrived at test-zone', () => {
    const res = evaluateTravelArrival({ x: 20, z: 20 });
    assert.equal(res.inZone, true);
    assert.equal(res.action, null);
    assert.equal(res.lastActionResult, 'arrived at test-zone');
  });

  test('Real Meridian City zone boundary checks across all 4 cardinal directions', async () => {
    const { world, executor } = await getSharedEnv();
    // Meridian rect: [40, -302, 312, -30]
    const boundaryPoints = [
      { label: 'West boundary', x: 40, z: -74 },
      { label: 'East boundary', x: 312, z: -74 },
      { label: 'South boundary', x: 150, z: -302 },
      { label: 'North boundary', x: 150, z: -30 },
      { label: 'Outside west', x: 35, z: -74 },
      { label: 'Outside east', x: 320, z: -74 },
      { label: 'Outside south', x: 150, z: -310 },
      { label: 'Outside north', x: 150, z: -25 },
    ];

    for (const pt of boundaryPoints) {
      assert.equal(world.zoneAt(pt.x, pt.z), null, `${pt.label} (${pt.x}, ${pt.z}) must return null from zoneAt`);

      const fakeBody = {
        feet() { return { x: pt.x, y: 0, z: pt.z }; },
        setMove() {},
        face() {},
      };
      const state = { agentId: 'Themis_MeridianCheck', body: fakeBody, action: null, exec: {} };
      executor.start(state, { name: 'travel_to', args: { zone: 'meridian' } });
      state.exec.target = { x: pt.x, y: 0, z: pt.z };
      executor.tick(state, 1 / 30);

      assert.equal(state.action, null);
      assert.equal(state.lastActionResult, 'could not reach Meridian City', `${pt.label} must report failure`);
      assert.equal(state.feedback, 'could not reach Meridian City');
    }

    // Inside Meridian City:
    const insideBody = {
      feet() { return { x: 150, y: 0, z: -74 }; },
      setMove() {},
      face() {},
    };
    const stateInside = { agentId: 'Zeus_MeridianInside', body: insideBody, action: null, exec: {} };
    executor.start(stateInside, { name: 'travel_to', args: { zone: 'meridian' } });
    stateInside.exec.target = { x: 150, y: 0, z: -74 };
    executor.tick(stateInside, 1 / 30);

    assert.equal(stateInside.action, null);
    assert.equal(stateInside.lastActionResult, 'arrived at meridian');
  });

  test('All 8 zones resolve travelGoal candidates strictly inside zone bounds', async () => {
    const { world, executor, manifest } = await getSharedEnv();
    const fakeBody = {
      feet() { return { x: 0, y: 0.1, z: 0 }; },
      setMove() {},
      face() {},
    };

    for (const zone of manifest.zones) {
      const state = { agentId: 'Zeus_AllZones', body: fakeBody, action: null, exec: {} };
      executor.start(state, { name: 'travel_to', args: { zone: zone.id } });
      assert.ok(state.exec.target, `travelGoal found for ${zone.id}`);
      const detectedZone = world.zoneAt(state.exec.target.x, state.exec.target.z);
      assert.equal(detectedZone?.id, zone.id, `travelGoal for ${zone.id} must be strictly inside zone rect`);
    }
  });
});
