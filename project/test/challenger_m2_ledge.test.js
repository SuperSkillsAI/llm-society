import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as THREE from 'three';

import { createNavigation } from '../server/nav/navigation.js';
import { createWorld } from '../server/world/world.js';
import { buildFeatureColliders } from '../server/world/features.js';
import { createExecutor } from '../server/agents/executor.js';
import { SKIP_CITY_MODELS } from './helpers/assets.js';

let env = null;
async function getEnv() {
  if (env) return env;
  const manifest = JSON.parse(await fs.readFile(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));
  const world = createWorld({ manifest });
  const feat = buildFeatureColliders({ layout: manifest.layout, height: world.height });
  const staticMeshes = new Set([...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)]);
  for (const { mesh } of feat.statics) world.addCollider(mesh);
  for (const s of feat.sections) world.addCollider(s.mesh);

  // Pre-spawn Zeus in Fortnite City so the city collision meshes are loaded during world.ready()
  world.addAgent('Zeus_Challenger', { x: 504.8, y: 0.1, z: 91.8 });
  await world.ready();

  const nav = createNavigation({ manifest, terrain: world.terrain, staticMeshes });
  await nav.ready();
  const executor = createExecutor({ world, nav, structures: {} });
  env = { manifest, world, feat, nav, executor };
  return env;
}

// Helper to reset agent position and run simulation
async function runRouteSimulation({ start, target, maxTicks = 350 }) {
  const { world, executor, nav } = await getEnv();
  const body = world.agents.get('Zeus_Challenger');
  assert.ok(body, 'Zeus_Challenger agent body exists');

  // Snap start position to navmesh if needed to ensure valid starting elevation
  const snappedStart = nav.closestPoint({ x: start.x, y: start.y ?? 0, z: start.z }) || start;
  body._position.set(snappedStart.x, (snappedStart.y ?? 0) + 1.75, snappedStart.z);
  body._velocity.set(0, 0, 0);
  body.setMove(0, 0);
  body.onGround = true;

  // Let world step once to settle physics
  world.step(1 / 30);

  const state = { agentId: 'Zeus_Challenger', body, action: null, exec: {} };
  executor.start(state, { name: 'move_to', args: { x: target.x, z: target.z } });

  const trajectory = [body.feet()];

  for (let tick = 0; tick < maxTicks; tick++) {
    if (!state.action) break;
    executor.tick(state, 1 / 30);
    world.step(1 / 30);
    const feet = body.feet();
    trajectory.push({ x: feet.x, y: feet.y, z: feet.z });
  }

  return {
    state,
    body,
    finalFeet: body.feet(),
    trajectory,
    completed: !state.action,
    result: state.lastActionResult,
    feedback: state.feedback,
  };
}

test('Challenger M2: Forward route (504.8, 91.8) -> (508.0, 94.0)', { skip: SKIP_CITY_MODELS }, async () => {
  const sim = await runRouteSimulation({
    start: { x: 504.8, y: -0.06, z: 91.8 },
    target: { x: 508.0, z: 94.0 },
  });

  assert.equal(sim.completed, true, 'route simulation finished without hanging');
  assert.equal(sim.result, 'arrived', `expected 'arrived', got: ${sim.result}`);

  // Confirm no trajectory sample is wedged inside the planter curb [504.85, 505.20], [92.15, 92.65]
  for (const pos of sim.trajectory) {
    const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
    assert.equal(onCurb, false, `agent stepped onto curb at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  }

  const dist = Math.hypot(sim.finalFeet.x - 508.0, sim.finalFeet.z - 94.0);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Challenger M2: Reverse route (508.0, 94.0) -> (504.8, 91.8)', { skip: SKIP_CITY_MODELS }, async () => {
  const sim = await runRouteSimulation({
    start: { x: 508.0, y: 0.16, z: 94.0 },
    target: { x: 504.8, z: 91.8 },
  });

  assert.equal(sim.completed, true, 'reverse route finished without hanging');
  assert.equal(sim.result, 'arrived', `expected 'arrived', got: ${sim.result}`);

  for (const pos of sim.trajectory) {
    const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
    assert.equal(onCurb, false, `agent stepped onto curb in reverse at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  }

  const dist = Math.hypot(sim.finalFeet.x - 504.8, sim.finalFeet.z - 91.8);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Challenger M2: Diagonal NW to SE route (504.0, 93.5) -> (506.5, 91.5)', { skip: SKIP_CITY_MODELS }, async () => {
  const sim = await runRouteSimulation({
    start: { x: 504.0, y: -0.06, z: 93.5 },
    target: { x: 506.5, z: 91.5 },
  });

  assert.equal(sim.completed, true, 'diagonal NW->SE route finished without hanging');
  assert.equal(sim.result, 'arrived', `expected 'arrived', got: ${sim.result}`);

  for (const pos of sim.trajectory) {
    const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
    assert.equal(onCurb, false, `agent stepped onto curb at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  }

  const dist = Math.hypot(sim.finalFeet.x - 506.5, sim.finalFeet.z - 91.5);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Challenger M2: Reverse Diagonal SE to NW route (506.5, 91.5) -> (504.0, 93.5)', { skip: SKIP_CITY_MODELS }, async () => {
  const sim = await runRouteSimulation({
    start: { x: 506.5, y: -0.06, z: 91.5 },
    target: { x: 504.0, z: 93.5 },
  });

  assert.equal(sim.completed, true, 'diagonal SE->NW route finished without hanging');
  assert.equal(sim.result, 'arrived', `expected 'arrived', got: ${sim.result}`);

  for (const pos of sim.trajectory) {
    const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
    assert.equal(onCurb, false, `agent stepped onto curb at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  }

  const dist = Math.hypot(sim.finalFeet.x - 504.0, sim.finalFeet.z - 93.5);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Challenger M2: Diagonal SW to NE route (504.0, 91.5) -> (506.5, 93.5)', { skip: SKIP_CITY_MODELS }, async () => {
  const sim = await runRouteSimulation({
    start: { x: 504.0, y: -0.06, z: 91.5 },
    target: { x: 506.5, z: 93.5 },
  });

  assert.equal(sim.completed, true, 'diagonal SW->NE route finished without hanging');
  assert.equal(sim.result, 'arrived', `expected 'arrived', got: ${sim.result}`);

  for (const pos of sim.trajectory) {
    const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
    assert.equal(onCurb, false, `agent stepped onto curb at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  }

  const dist = Math.hypot(sim.finalFeet.x - 506.5, sim.finalFeet.z - 93.5);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Challenger M2: Reverse Diagonal NE to SW route (506.5, 93.5) -> (504.0, 91.5)', { skip: SKIP_CITY_MODELS }, async () => {
  const sim = await runRouteSimulation({
    start: { x: 506.5, y: -0.06, z: 93.5 },
    target: { x: 504.0, z: 91.5 },
  });

  assert.equal(sim.completed, true, 'diagonal NE->SW route finished without hanging');
  assert.equal(sim.result, 'arrived', `expected 'arrived', got: ${sim.result}`);

  for (const pos of sim.trajectory) {
    const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
    assert.equal(onCurb, false, `agent stepped onto curb at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  }

  const dist = Math.hypot(sim.finalFeet.x - 504.0, sim.finalFeet.z - 91.5);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Challenger M2: Perpendicular West to East route (503.5, 92.5) -> (507.0, 92.5)', { skip: SKIP_CITY_MODELS }, async () => {
  const sim = await runRouteSimulation({
    start: { x: 503.5, y: -0.06, z: 92.5 },
    target: { x: 507.0, z: 92.5 },
  });

  assert.equal(sim.completed, true, 'W->E route finished without hanging');
  assert.equal(sim.result, 'arrived', `expected 'arrived', got: ${sim.result}`);

  for (const pos of sim.trajectory) {
    const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
    assert.equal(onCurb, false, `agent stepped onto curb at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  }

  const dist = Math.hypot(sim.finalFeet.x - 507.0, sim.finalFeet.z - 92.5);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Challenger M2: Perpendicular East to West route (507.0, 92.5) -> (503.5, 92.5)', { skip: SKIP_CITY_MODELS }, async () => {
  const sim = await runRouteSimulation({
    start: { x: 507.0, y: -0.06, z: 92.5 },
    target: { x: 503.5, z: 92.5 },
  });

  assert.equal(sim.completed, true, 'E->W route finished without hanging');
  assert.equal(sim.result, 'arrived', `expected 'arrived', got: ${sim.result}`);

  for (const pos of sim.trajectory) {
    const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
    assert.equal(onCurb, false, `agent stepped onto curb at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  }

  const dist = Math.hypot(sim.finalFeet.x - 503.5, sim.finalFeet.z - 92.5);
  assert.ok(dist <= 0.6, `agent arrived within reach of target (dist = ${dist.toFixed(2)}m)`);
});

test('Challenger M2: Target inside curb blocker gives up honestly (never stuck on curb)', { skip: SKIP_CITY_MODELS }, async () => {
  // Test multiple points inside the blocker box [504.0, 505.5] x [91.8, 93.2]
  const blockerTargets = [
    { x: 504.9, z: 92.4 }, // exact center of the physical planter curb
    { x: 504.5, z: 92.5 }, // inside blocker box
    { x: 505.0, z: 92.8 }, // north end of planter curb inside blocker box
  ];

  for (const target of blockerTargets) {
    const sim = await runRouteSimulation({
      start: { x: 507.5, y: -0.06, z: 92.5 }, // starting in flat plaza
      target,
      maxTicks: 300,
    });

    assert.equal(sim.completed, true, `target (${target.x}, ${target.z}) finished without hanging`);

    // Verify it either gave up as unreachable OR gave up as stopped short.
    // It must NEVER claim 'arrived' or get stuck.
    assert.notEqual(sim.result, 'arrived', `target inside blocker box must not report false arrival`);
    assert.notEqual(sim.result, 'got stuck trying to get there', `agent must not get stuck on curb`);

    const honestFailure =
      sim.result.includes('unreachable') ||
      sim.result.includes('could not reach exact target');
    assert.ok(honestFailure, `result must be an honest failure reason, got: ${sim.result}`);

    // Verify capsule never entered the raised physical curb volume
    for (const pos of sim.trajectory) {
      const onCurb = pos.x >= 504.85 && pos.x <= 505.20 && pos.z >= 92.15 && pos.z <= 92.65;
      assert.equal(onCurb, false, `agent stepped onto curb at (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
    }
  }
});
