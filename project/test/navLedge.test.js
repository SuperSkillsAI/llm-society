import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as THREE from 'three';

import { createNavigation } from '../server/nav/navigation.js';
import { createWorld } from '../server/world/world.js';
import { buildFeatureColliders } from '../server/world/features.js';
import { createExecutor } from '../server/agents/executor.js';
import { SKIP_CITY_MODELS } from './helpers/assets.js';

let sharedEnv = null;
async function getSharedEnv() {
  if (sharedEnv) return sharedEnv;
  const manifest = JSON.parse(await fs.readFile(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));
  const world = createWorld({ manifest });
  const feat = buildFeatureColliders({ layout: manifest.layout, height: world.height });
  const staticMeshes = new Set([...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)]);
  for (const { mesh } of feat.statics) world.addCollider(mesh);
  for (const s of feat.sections) world.addCollider(s.mesh);

  // Pre-spawn agents at key test zones so world.ready() loads all required zone collision meshes
  world.addAgent('Zeus_LedgeTest', { x: 504.8, y: 0.1, z: 91.8 });
  world.addAgent('Janus_UnreachableTest', { x: 150, y: 0, z: -74 });
  await world.ready();

  const nav = createNavigation({ manifest, terrain: world.terrain, staticMeshes });
  await nav.ready();
  const executor = createExecutor({ world, nav, structures: {} });
  sharedEnv = { manifest, world, feat, nav, executor };
  return sharedEnv;
}

test('buildFeatureColliders includes fortnite-city-curb-blocker covering the planter curb', { skip: SKIP_CITY_MODELS }, async () => {
  const { feat } = await getSharedEnv();
  const blocker = feat.statics.find((s) => s.id === 'fortnite-city-curb-blocker');
  assert.ok(blocker, 'fortnite-city-curb-blocker static exists');
  assert.ok(blocker.mesh instanceof THREE.Mesh, 'blocker has a THREE.Mesh');
  assert.ok(blocker.mesh.geometry.boundsTree, 'blocker has a BVH boundsTree');
  assert.ok(blocker.mesh.geometry.boundingBox, 'blocker has boundingBox');

  const bb = blocker.mesh.geometry.boundingBox;
  assert.ok(bb.min.x <= 504.05 && bb.max.x >= 505.45, `blocker covers x bounds: [${bb.min.x}, ${bb.max.x}]`);
  assert.ok(bb.min.z <= 91.85 && bb.max.z >= 93.15, `blocker covers z bounds: [${bb.min.z}, ${bb.max.z}]`);
  assert.ok(bb.min.y <= -0.5 && bb.max.y >= 1.5, `blocker covers y bounds: [${bb.min.y}, ${bb.max.y}]`);
});

test('Fortnite City curb: nav.findPath routes around the planter curb via the wide plaza', { skip: SKIP_CITY_MODELS }, async () => {
  const { nav } = await getSharedEnv();
  const p1 = { x: 504.8, y: -0.06, z: 91.8 };
  const p2 = { x: 508.0, y: 0.16, z: 94.0 };
  const path = nav.findPath(p1, p2);
  assert.ok(path && path.length >= 2, 'path exists between p1 and p2');

  // Verify no waypoint lands on the concrete planter curb (x in [504.85, 505.20], z in [92.15, 92.65])
  for (const pt of path) {
    const onCurb = pt.x >= 504.85 && pt.x <= 505.20 && pt.z >= 92.15 && pt.z <= 92.65;
    assert.equal(onCurb, false, `waypoint (${pt.x.toFixed(2)}, ${pt.z.toFixed(2)}) must not be on the curb`);
  }
  // The path routes through the open plaza at x >= 505.5
  assert.ok(path.some((pt) => pt.x >= 505.5), 'path routes eastward into open plaza');
});

test('Fortnite City simulation: agent walks from (504.8, 91.8) to (508, 94) and arrives without getting stuck', { skip: SKIP_CITY_MODELS }, async () => {
  const { world, executor } = await getSharedEnv();
  const body = world.agents.get('Zeus_LedgeTest');
  const state = { agentId: 'Zeus_LedgeTest', body, action: null, exec: {} };

  executor.start(state, { name: 'move_to', args: { x: 508, z: 94 } });
  assert.ok(state.action, 'action started');

  // Run up to 250 ticks (~8.3 seconds)
  for (let i = 0; i < 250; i++) {
    executor.tick(state, 1 / 30);
    world.step(1 / 30);
    if (!state.action) break;
  }

  assert.equal(state.lastActionResult, 'arrived');
  const feet = body.feet();
  const dist = Math.hypot(feet.x - 508, feet.z - 94);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Honest arrival reporting: destination off-mesh >1.5m reports unreachable rather than false arrival', { skip: SKIP_CITY_MODELS }, async () => {
  const { world, executor } = await getSharedEnv();
  const body = world.agents.get('Janus_UnreachableTest');
  const state = { agentId: 'Janus_UnreachableTest', body, action: null, exec: {} };

  // Coordinate (155, -74) in Meridian is inside a building wall and snaps to (153.4, -74) (1.6m > 1.5m)
  executor.start(state, { name: 'move_to', args: { x: 155, z: -74 } });

  assert.equal(state.action, null, 'action is terminated immediately');
  assert.equal(state.lastActionResult, 'target (155.0, -74.0) is unreachable');
  assert.equal(state.feedback, 'target (155.0, -74.0) is unreachable');
});

test('Honest arrival reporting: agent stopped short of requested target reports exact distance stopped', { skip: SKIP_CITY_MODELS }, async () => {
  const fakeBody = {
    _feet: { x: 0, y: 0, z: 0 },
    feet() { return { ...this._feet }; },
    setMove() {},
    face() {},
  };
  // Fake nav where closestPoint snaps (1.2, 0) to (0, 0) (within 1.5m tolerance)
  const fakeNav = {
    closestPoint(p) { return { x: 0, y: 0, z: 0 }; },
    findPath() { return [{ x: 0, y: 0, z: 0 }]; },
  };
  const fakeWorld = { height: () => 0 };
  const customExecutor = createExecutor({ world: fakeWorld, nav: fakeNav, structures: {} });
  const state = { agentId: 'Eris_StoppedShort', body: fakeBody, action: null, exec: {} };

  customExecutor.start(state, { name: 'move_to', args: { x: 1.2, z: 0 } });
  customExecutor.tick(state, 1 / 30);

  // Feet is at (0, 0), goal is at (0, 0), but requestedTarget was (1.2, 0)
  // Distance to requestedTarget is 1.2m > reach (0.5) + 0.5 = 1.0m
  assert.equal(state.action, null);
  assert.equal(state.lastActionResult, 'could not reach exact target (stopped 1.2m away)');
  assert.equal(state.feedback, 'could not reach exact target (stopped 1.2m away)');
});

test('Honest zone arrival: travel_to validates zone arrival honestly', { skip: SKIP_CITY_MODELS }, async () => {
  const zone = { id: 'test-zone', name: 'Test Zone', rect: [10, 10, 30, 30] };
  let insideZone = false;
  const fakeBody = {
    feet() { return { x: 20, y: 0, z: 20 }; },
    setMove() {},
    face() {},
  };
  const fakeWorld = {
    manifest: { zones: [zone] },
    height: () => 0,
    zoneAt(x, z) {
      return insideZone ? zone : null;
    },
  };
  const fakeNav = {
    closestPoint(p) { return p; },
    findPath() { return [{ x: 20, y: 0, z: 20 }]; },
  };
  const customExecutor = createExecutor({ world: fakeWorld, nav: fakeNav, structures: {} });

  // Scenario A: Agent arrives inside destination zone -> reports arrival
  insideZone = true;
  const stateA = { agentId: 'Demeter_ZonePass', body: fakeBody, action: null, exec: {} };
  customExecutor.start(stateA, { name: 'travel_to', args: { zone: 'test-zone' } });
  customExecutor.tick(stateA, 1 / 30);
  assert.equal(stateA.lastActionResult, 'arrived at test-zone');
  assert.equal(stateA.action, null);

  // Scenario B: Agent arrives outside destination zone bounds -> reports failure
  insideZone = false;
  const stateB = { agentId: 'Themis_ZoneFail', body: fakeBody, action: null, exec: {} };
  customExecutor.start(stateB, { name: 'travel_to', args: { zone: 'test-zone' } });
  customExecutor.tick(stateB, 1 / 30);
  assert.equal(stateB.lastActionResult, 'could not reach Test Zone');
  assert.equal(stateB.feedback, 'could not reach Test Zone');
  assert.equal(stateB.action, null);
});

test('Map-wide transit: navigation routes cleanly through Red Gate, Track Gate, Elderbloom Pass, and Fortnite OG ramp', { skip: SKIP_CITY_MODELS }, async () => {
  const { world, nav, manifest } = await getSharedEnv();
  const L = manifest.layout;

  // 1. Red Gate
  const redGate = L.redWall.gate;
  const redFrom = { x: redGate.x, y: world.height(redGate.x, redGate.z + 20), z: redGate.z + 20 };
  const redTo = { x: redGate.x, y: world.height(redGate.x, redGate.z - 20), z: redGate.z - 20 };
  const redPath = nav.findPath(redFrom, redTo);
  assert.ok(redPath && redPath.length >= 2, 'path through Red Gate exists');

  // 2. Track Gate
  const trackGate = L.track.gates[0];
  const trackFrom = { x: trackGate.x, y: world.height(trackGate.x, trackGate.z + 15), z: trackGate.z + 15 };
  const trackTo = { x: trackGate.x, y: world.height(trackGate.x, trackGate.z - 15), z: trackGate.z - 15 };
  const trackPath = nav.findPath(trackFrom, trackTo);
  assert.ok(trackPath && trackPath.length >= 2, 'path through Track Gate exists');

  // 3. Elderbloom Pass (entry walk from road into Elderbloom Valley)
  const ebRoad = { x: 648, y: world.height(648, 0), z: 0 };
  const ebSnapped = nav.closestPoint({ x: 648, y: -6.1, z: -80 });
  assert.ok(ebSnapped, 'elderbloom interior snapped coordinate exists');
  const ebPath = nav.findPath(ebRoad, ebSnapped);
  assert.ok(ebPath && ebPath.length >= 2, 'path through Elderbloom Pass exists');

  // 4. Fortnite OG causeway ramp
  const ogRampStart = { x: 880, y: world.height(880, 0), z: 0 };
  const ogIsland = nav.closestPoint({ x: 960, y: 12.0, z: 0 });
  assert.ok(ogIsland, 'fortnite-og ramp end point exists');
  const ogPath = nav.findPath(ogRampStart, ogIsland);
  assert.ok(ogPath && ogPath.length >= 2, 'path across Fortnite OG causeway ramp exists');
});
