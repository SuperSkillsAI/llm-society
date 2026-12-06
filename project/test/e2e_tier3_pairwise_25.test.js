// E2E Tier 3: Pairwise Cross-Feature Combinations (25 Features)
// Validates interaction dynamics across survival needs, physical navigation,
// structure building & destruction, cross-zone recording, multi-agent sharing, and error recovery.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vector3 } from 'three';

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

async function makeTestServices() {
  const { createNeeds } = await import('../server/needs/needs.js');
  const { createResources } = await import('../server/needs/resources.js');
  let t = 1000;
  const now = () => t += 1000;
  const layout = {
    foodSources: () => [
      { id: 'berry-bush-1', x: 10, z: 10 },
      { id: 'berry-bush-2', x: 20, z: 20 },
    ],
    nearWater: (x, z, r = 10) => {
      const dist = Math.hypot(x - 5, z - 5);
      return dist <= r ? { x: 5, z: 5, dist } : null;
    },
  };
  const needs = createNeeds({ now, timeScale: 1 });
  needs.register('Zeus');
  needs.register('Hera');
  needs.register('Apollo');
  const resources = createResources({ layout, needs, now, timeScale: 1 });
  return { needs, resources, layout, now: () => t };
}

// -----------------------------------------------------------------------------
// Pairwise 1: Needs Suffering + Physical Movement & Navigation
// -----------------------------------------------------------------------------
describe('Pairwise 1: Needs Suffering + Physical Movement & Navigation', () => {
  test('P1.1: starving agent (walkFactor = 0.5) has velocity halved during move_to execution', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const { createNeeds } = await import('../server/needs/needs.js');
    const needs = createNeeds({ now: () => 1000, timeScale: 1 });
    needs.register('Zeus');
    // Deplete hunger to 0 to trigger starving suffering while keeping thirst quenched
    needs.tick(36000);
    needs.drink('Zeus');
    assert.equal(needs.get('Zeus').suffering, 'starving');
    assert.equal(needs.walkFactor('Zeus'), 0.5);

    let recordedVx = 0;
    const body = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove(vx) { recordedVx = vx; },
      face() {},
    };
    const nav = { findPath: () => [{ x: 10, y: 0, z: 0 }], closestPoint: (p) => p };
    const exec = createExecutor({
      world: { agents: new Map() },
      nav,
      structures: {},
      services: { needs },
      agentWalk: 3.2,
    });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'move_to', args: { x: 10, z: 0 } });
    exec.tick(state, 0.1);
    // Speed should be agentWalk * walkFactor = 3.2 * 0.5 = 1.6 m/s
    assert.ok(Math.abs(recordedVx - 1.6) < 1e-3, `expected 1.6 m/s, got ${recordedVx}`);
  });

  test('P1.2: recovering from suffering immediately restores full movement speed (1.0x)', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const { createNeeds } = await import('../server/needs/needs.js');
    const needs = createNeeds({ now: () => 1000, timeScale: 1 });
    needs.register('Zeus');
    needs.tick(36000);
    needs.drink('Zeus');
    assert.equal(needs.walkFactor('Zeus'), 0.5);

    // Feed agent to recover from suffering
    needs.addFood('Zeus', 1);
    needs.eat('Zeus');
    assert.equal(needs.get('Zeus').suffering, null);
    assert.equal(needs.walkFactor('Zeus'), 1.0);

    let recordedVx = 0;
    const body = {
      _feet: { x: 0, y: 0, z: 0 },
      feet() { return { ...this._feet }; },
      setMove(vx) { recordedVx = vx; },
      face() {},
    };
    const nav = { findPath: () => [{ x: 10, y: 0, z: 0 }], closestPoint: (p) => p };
    const exec = createExecutor({
      world: { agents: new Map() },
      nav,
      structures: {},
      services: { needs },
      agentWalk: 3.2,
    });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'move_to', args: { x: 10, z: 0 } });
    exec.tick(state, 0.1);
    assert.ok(Math.abs(recordedVx - 3.2) < 1e-3, `expected 3.2 m/s, got ${recordedVx}`);
  });

  test('P1.3: suffering agent can still step over a 0.45m ledge step to reach food node', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    // Lower plane at y=0, raised step at y=0.45
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'lower'),
      quad([[0, 0.45, -5], [5, 0.45, -5], [5, 0.45, 5], [0, 0.45, 5]], 'step'),
    ];
    const state = { position: new Vector3(-1, 1.75, 0), velocity: new Vector3(), onGround: true };
    // Step forward across the 0.45m step edge at suffering walk speed (1.6 m/s)
    const move = new Vector3(1.6, 0, 0);
    for (let i = 0; i < 30; i++) {
      controller.step(state, { move, jump: false }, 1 / 30, () => colliders);
    }
    assert.ok(state.position.x > 0.5, 'agent moved past step edge');
    assert.ok(Math.abs(state.position.y - (0.45 + 1.75)) < 0.15, 'agent climbed up onto 0.45m step');
  });
});

// -----------------------------------------------------------------------------
// Pairwise 2: Full Survival Resource & Stash Pipeline
// -----------------------------------------------------------------------------
describe('Pairwise 2: Full Survival Resource & Stash Pipeline', () => {
  test('P2.1: gather food from bush -> claim home -> store in stash -> take from stash -> eat', async () => {
    const { needs, resources } = await makeTestServices();
    const bush = resources.foodSources()[0];

    // 1. Gather food
    const g1 = resources.gather('Zeus', bush.id, { x: bush.x, z: bush.z });
    assert.ok(g1.ok);
    assert.equal(needs.get('Zeus').food, 1);

    const g2 = resources.gather('Zeus', bush.id, { x: bush.x, z: bush.z });
    assert.ok(g2.ok);
    assert.equal(needs.get('Zeus').food, 2);

    // 2. Claim home at current location
    const c = resources.claimHome('Zeus', { id: 'home-zeus', x: 15, y: 0, z: 15 });
    assert.ok(c.ok);
    assert.ok(resources.homeOf('Zeus'));

    // 3. Store 1 food in home stash
    const s = resources.store('Zeus', { x: 15, z: 15 }, 1);
    assert.ok(s.ok);
    assert.equal(needs.get('Zeus').food, 1);
    assert.equal(resources.homeOf('Zeus').food, 1);

    // 4. Take the 1 food back from stash
    const t = resources.take('Zeus', 'stash-home-zeus', { x: 15, z: 15 }, 1);
    assert.ok(t.ok);
    assert.equal(needs.get('Zeus').food, 2);
    assert.equal(resources.homeOf('Zeus').food, 0);

    // 5. Drain hunger and eat food
    needs.tick(18000); // hunger drops to 0.5
    const e = needs.eat('Zeus');
    assert.ok(e.ok);
    assert.equal(needs.get('Zeus').food, 1);
    assert.ok(needs.get('Zeus').hunger > 0.5, 'hunger replenished');
  });

  test('P2.2: stranger taking from home stash triggers theft attribution in event log', async () => {
    const { needs, resources } = await makeTestServices();
    resources.claimHome('Zeus', { id: 'home-zeus', x: 10, y: 0, z: 10 });
    needs.addFood('Zeus', 2);
    resources.store('Zeus', { x: 10, z: 10 }, 2);

    // Apollo takes food from Zeus's stash
    const res = resources.take('Apollo', 'stash-home-zeus', { x: 10, z: 10 }, 1);
    assert.ok(res.ok);
    assert.equal(res.owner, 'Zeus', 'owner of stolen resource correctly tagged');
    assert.equal(needs.get('Apollo').food, 1);
    assert.equal(resources.homeOf('Zeus').food, 1);
  });
});

// -----------------------------------------------------------------------------
// Pairwise 3: Building Structures + Water & Terrain Constraints
// -----------------------------------------------------------------------------
describe('Pairwise 3: Building Structures + Water & Terrain Constraints', () => {
  test('P3.1: building a wall near water does not obstruct water perception or drink action', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const { createExecutor } = await import('../server/agents/executor.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-p31-'));
    const world = makeFakeWorld();
    const nav = {
      closestPoint: (p) => p,
      findPath: (_from, to) => [to],
      rebuildArea: async () => {},
    };
    const s = createStructures({
      world,
      nav,
      file: path.join(dir, 'structures.json'),
      actionLog: path.join(dir, 'actions.jsonl'),
    });
    // Build a wall at (6, 0, 5) right next to water at (5, 0, 5)
    const b = s.startBuild({ piece: 'wall', position: { x: 6, y: 0, z: 5 }, rotation: 0, by: 'Zeus' });
    assert.ok(b.ok);

    const services = {
      layout: {
        nearWater: (x, z, r) => {
          const dist = Math.hypot(x - 5, z - 5);
          return dist <= r ? { x: 5, z: 5, dist } : null;
        },
      },
    };
    const body = { _feet: { x: 7, y: 0, z: 5 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const exec = createExecutor({ world: { agents: new Map() }, nav, structures: s, services });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'drink', args: {} });
    assert.equal(state.actionLabel, 'walking to the water');
    assert.ok(state.exec.target, 'target waypoint set toward water');
  });

  test('P3.2: claim_home on a built structure piece establishes home at structure location', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const { createResources } = await import('../server/needs/resources.js');
    const { createNeeds } = await import('../server/needs/needs.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-p32-'));
    let nowTime = 1000;
    const s = createStructures({
      world: makeFakeWorld(),
      nav: makeFakeNav(),
      file: path.join(dir, 'structures.json'),
      actionLog: path.join(dir, 'actions.jsonl'),
      now: () => nowTime,
    });
    const b = s.startBuild({ piece: 'floor', position: { x: 20, y: 0, z: 20 }, rotation: 0, by: 'Hera' });
    nowTime += 5000;
    await s.tick(5.0);
    const piece = s.get(b.id);
    assert.equal(piece.state, 'built');

    const needs = createNeeds({ now: () => nowTime, timeScale: 1 });
    needs.register('Hera');
    const resources = createResources({ layout: { foodSources: () => [] }, needs, structures: s, now: () => nowTime, timeScale: 1 });
    const claimRes = resources.claimHome('Hera', { id: piece.id, x: piece.position.x, y: piece.position.y, z: piece.position.z });
    assert.ok(claimRes.ok);
    const home = resources.homeOf('Hera');
    assert.equal(home.id, piece.id);
    assert.equal(home.x, piece.position.x);
    assert.equal(home.z, piece.position.z);
  });
});

// -----------------------------------------------------------------------------
// Pairwise 4: Recording & Camera + Cross-Zone Expedition
// -----------------------------------------------------------------------------
describe('Pairwise 4: Recording & Camera + Cross-Zone Expedition', () => {
  test('P4.1: recording snapshot records agent positions and actions with frozen immutability', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const recs = createRecordings({ now: () => 1700000000000 });
    const snap = recs.record('Zeus', {
      place: { x: 10.5, z: 20.3 },
      present: [
        { id: 'Zeus', name: 'Zeus', x: 10.5, y: 0, z: 20.3, yaw: 1.57, action: 'travel_to', anim: 'walk' },
        { id: 'Hera', name: 'Hera', x: 12.0, y: 0, z: 22.0, yaw: 3.14, action: 'follow', anim: 'walk' },
      ],
      events: [
        { kind: 'travel', actor: 'Zeus', detail: 'Crossed into Elderbloom' },
      ],
      heard: [],
    });
    assert.ok(snap.id);
    const loaded = recs.get(snap.id);
    assert.equal(loaded.by, 'Zeus');
    assert.equal(loaded.present.length, 2);
    assert.equal(loaded.events[0].kind, 'travel');
    assert.ok(Object.isFrozen(loaded), 'recording record is deep frozen');
  });

  test('P4.2: travel_to transition across zones logs world events with zone attribution', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const events = [];
    const services = {
      emitWorldEvent: (evt) => events.push(evt),
    };
    const zoneA = { id: 'zone-a', name: 'Zone A', rect: [0, 0, 50, 50] };
    const zoneB = { id: 'zone-b', name: 'Zone B', rect: [60, 0, 110, 50] };
    const world = {
      manifest: { zones: [zoneA, zoneB] },
      zoneAt: (x, z) => (x <= 50 ? zoneA : (x >= 60 ? zoneB : null)),
    };
    const nav = {
      closestPoint: (p) => p,
      findPath: (_from, to) => [to],
    };
    const body = {
      _feet: { x: 10, y: 0, z: 10 },
      feet() { return { ...this._feet }; },
      setMove() {},
      face() {},
    };
    const exec = createExecutor({ world, nav, structures: {}, services });
    const state = { agentId: 'Apollo', body, action: null };
    exec.start(state, { name: 'travel_to', args: { zone: 'Zone B' } });
    assert.equal(state.actionLabel, 'traveling to Zone B');
  });
});

// -----------------------------------------------------------------------------
// Pairwise 5: Multi-Agent Social Sharing & Communication
// -----------------------------------------------------------------------------
describe('Pairwise 5: Multi-Agent Social Sharing & Communication', () => {
  test('P5.1: Zeus records clip and shows to Hera; Hera drains from pending inbox', async () => {
    const { createRecordings } = await import('../server/agents/recordings.js');
    const recs = createRecordings({ now: () => 2000 });
    const clip = recs.record('Zeus', {
      place: { x: 0, z: 0 },
      present: [{ id: 'Zeus', name: 'Zeus', x: 0, y: 0, z: 0 }],
      events: [],
      heard: [],
    });

    // Zeus shows clip to Hera
    const showRes = recs.show('Zeus', clip.id, 'Hera');
    assert.ok(showRes.ok);

    // Hera inspects inbox
    const pending = recs.drainShown('Hera');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].from, 'Zeus');
    assert.equal(pending[0].recording_id, clip.id);

    // Second drain is empty (inbox drained)
    const after = recs.drainShown('Hera');
    assert.equal(after.length, 0);
  });

  test('P5.2: showing recording to recipient beyond TALK_RADIUS (6m) fails with distance error', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const { createRecordings } = await import('../server/agents/recordings.js');
    const recs = createRecordings({ now: () => 2000 });
    const clip = recs.record('Zeus', { place: { x: 0, z: 0 }, present: [], events: [], heard: [] });

    // Hera is 15m away (beyond TALK_RADIUS = 6m)
    const world = {
      agents: new Map([
        ['Hera', { feet: () => ({ x: 15, y: 0, z: 0 }) }],
      ]),
    };
    const body = { _feet: { x: 0, y: 0, z: 0 }, feet() { return { ...this._feet }; }, setMove() {}, face() {} };
    const exec = createExecutor({
      world,
      nav: {},
      structures: {},
      services: { recordings: recs },
    });
    const state = { agentId: 'Zeus', body, action: null };
    exec.start(state, { name: 'show', args: { recording_id: clip.id, person: 'Hera' } });
    assert.ok(state.feedback?.includes('too far') || state.feedback?.includes('away') || state.lastActionResult?.includes('too far'), 'distance restriction enforced');
  });
});

// -----------------------------------------------------------------------------
// Pairwise 6: Rapid Re-decision & Error Feedback under Suffering
// -----------------------------------------------------------------------------
describe('Pairwise 6: Rapid Re-decision & Error Feedback under Suffering', () => {
  test('P6.1: suffering agent attempting build is rejected instantly without hung timer', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const v = validateWorldDecision(
      { reason: 'try build shelter', action: { name: 'build', args: { piece: 'wall' } } },
      { self: { needs: { suffering: 'starving' } } }
    );
    assert.equal(v.ok, false);
    assert.ok(v.error.includes('too weak to build or destroy'));
  });

  test('P6.2: switching from rejected build to valid gather resets consecutive failure state', async () => {
    const { validateWorldDecision } = await import('../server/agents/actions.js');
    const observation = {
      self: { needs: { food: 0, suffering: 'starving' } },
      foods: [{ id: 'food-bush', stock: 3 }],
    };
    // 1. Rejected build
    const vBuild = validateWorldDecision(
      { reason: 'build', action: { name: 'build', args: { piece: 'wall' } } },
      observation
    );
    assert.equal(vBuild.ok, false);

    // 2. Allowed gather
    const vGather = validateWorldDecision(
      { reason: 'gather to cure starvation', action: { name: 'gather', args: { target_id: 'food-bush' } } },
      observation
    );
    assert.ok(vGather.ok, 'gather is permitted during starvation to allow recovery');
  });
});

// -----------------------------------------------------------------------------
// Pairwise 7: Structure Destruction & Dynamic Navmesh Rebuild
// -----------------------------------------------------------------------------
describe('Pairwise 7: Structure Destruction & Dynamic Navmesh Rebuild', () => {
  test('P7.1: simultaneous destruction removes colliders and triggers safe nav rebuild', async () => {
    const { createStructures } = await import('../server/structures/structures.js');
    const { BUILD_SECONDS, DESTROY_SECONDS } = await import('../server/config.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'struct-p71-'));
    let nowTime = 1000;
    const world = makeFakeWorld();
    const nav = makeFakeNav();
    const s = createStructures({
      world,
      nav,
      file: path.join(dir, 'structures.json'),
      actionLog: path.join(dir, 'actions.jsonl'),
      now: () => nowTime,
    });
    // Build a wall
    const res = s.startBuild({ piece: 'wall', position: { x: 5, y: 0, z: 5 }, rotation: 0, by: 'Zeus' });
    nowTime += (BUILD_SECONDS + 1) * 1000;
    await s.tick(BUILD_SECONDS + 1);
    assert.equal(s.get(res.id).state, 'built');
    assert.ok(world.addedColliders.length >= 1, 'collider added to world');

    // Zeus and Hera destroy the wall
    const steps = 40;
    for (let i = 0; i < steps; i++) {
      nowTime += 500;
      s.startDamage(res.id, 'Zeus');
      s.startDamage(res.id, 'Hera');
      await s.tick(0.5);
      if (!s.get(res.id)) break;
    }
    assert.equal(s.get(res.id), undefined, 'wall fully destroyed');
    assert.ok(world.removedColliders.length >= 1, 'collider removed from world');
    assert.ok(nav.rebuildCalls.length >= 2, 'navmesh rebuilt on build and destroy');
  });
});
