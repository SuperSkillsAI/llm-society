// Tests for server/world/world.js. Uses a tiny synthetic manifest + hand-built colliders so
// nothing here needs a real zone's full GLB -- except the zone-streaming test, which reuses the
// real "octree" zone collider (14 KB) from public/zones/ since that's the smallest one on disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld } from '../server/world/world.js';
import { meshFromSoup } from '../server/world/loadCollider.js';
import { SKIP_CITY_MODELS } from './helpers/assets.js';

// src/physics/characterController.js may not exist yet (written by a parallel task). Use the
// real one when present; otherwise fall back to a minimal local fake for the tests that don't
// need real swept-collision correctness, and t.skip the one that does.
let RealController = null;
try {
  const mod = await import('../src/physics/characterController.js');
  RealController = mod.CharacterController;
} catch {
  // not built yet
}

// Crude gravity-only fake: integrates horizontal move + gravity, then clamps to the highest
// collider whose bounding-box footprint contains the body (no actual swept collision). Enough to
// exercise world.js's wiring (falling, landing, zone streaming) but NOT trustworthy for the
// wall-blocking assertion, which is skipped when this is all we have.
class FakeController {
  constructor({ radius = 0.35, height = 1.75, gravity = -22 } = {}) {
    this.radius = radius;
    this.height = height;
    this.gravity = gravity;
  }
  step(state, input, dt, getColliders) {
    state.position.x += input.move.x * dt;
    state.position.z += input.move.z * dt;
    state.velocity.y += this.gravity * dt;
    state.position.y += state.velocity.y * dt;
    // crude floor clamp: the highest collider whose bounding-box footprint contains the body.
    let floorY = -Infinity;
    for (const mesh of getColliders ? getColliders() : []) {
      const bb = mesh.geometry.boundingBox;
      if (!bb) continue;
      if (state.position.x >= bb.min.x && state.position.x <= bb.max.x && state.position.z >= bb.min.z && state.position.z <= bb.max.z) {
        floorY = Math.max(floorY, bb.max.y + this.height);
      }
    }
    if (floorY > -Infinity && state.position.y <= floorY) {
      state.position.y = floorY;
      state.velocity.y = 0;
      state.onGround = true;
    } else {
      state.onGround = false;
    }
    return state;
  }
}

function makeController() {
  return RealController ? new RealController({}) : new FakeController({});
}

function tinyManifest(zones = []) {
  return {
    spawn: { x: 0, z: 0, yaw: 0 },
    road: { x0: -10, x1: 10, width: 4, seaLevel: -1 },
    world: [-50, -50, 50, 50],
    zones,
  };
}

function quad(points, name) {
  const position = new Float32Array(points.flat());
  const index = new Uint32Array([0, 1, 2, 0, 2, 3]);
  return meshFromSoup(position, index, name);
}

test('body falls and lands on a collider', async () => {
  const world = createWorld({ manifest: tinyManifest(), controller: makeController() });
  const floor = quad(
    [
      [-20, 3, -20],
      [20, 3, -20],
      [20, 3, 20],
      [-20, 3, 20],
    ],
    'floor',
  );
  world.addCollider(floor);

  const body = world.addAgent('A', { x: 0, y: 20, z: 0 });
  for (let i = 0; i < 400; i++) world.step(1 / 30);

  // floor sits at y=3, above the terrain (y=0), so this only passes if addCollider really works
  const feet = body.feet();
  assert.ok(Math.abs(feet.y - 3) < 0.3, `expected feet near y=3 after falling, got y=${feet.y}`);
});

test('addCollider wall blocks a moving body', async (t) => {
  if (!RealController) {
    t.skip('src/physics/characterController.js is not built yet; a hand-rolled fake cannot be trusted for wall-collision correctness');
    return;
  }
  const world = createWorld({ manifest: tinyManifest(), controller: new RealController({}) });
  const floor = quad(
    [
      [-20, 0, -20],
      [20, 0, -20],
      [20, 0, 20],
      [-20, 0, 20],
    ],
    'floor',
  );
  const wall = quad(
    [
      [2, -1, -5],
      [2, -1, 5],
      [2, 10, 5],
      [2, 10, -5],
    ],
    'wall',
  );
  world.addCollider(floor);
  world.addCollider(wall);

  const body = world.addAgent('B', { x: 0, y: 0.05, z: 0 });
  body.setMove(5, 0); // walk straight at the wall at x=2
  for (let i = 0; i < 300; i++) world.step(1 / 30);

  const feet = body.feet();
  assert.ok(feet.x < 1.7, `body should stop before the wall at x=2, got x=${feet.x}`);
});

test('lineOfSight: an opaque wall blocks sight, open air does not', () => {
  const world = createWorld({ manifest: tinyManifest(), controller: makeController() });
  const wall = quad(
    [
      [0, -1, -5],
      [0, -1, 5],
      [0, 10, 5],
      [0, 10, -5],
    ],
    'wall',
  );
  world.addCollider(wall);

  assert.equal(world.lineOfSight({ x: -3, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }), false, 'wall between the two points should block sight');
  assert.equal(world.lineOfSight({ x: 3, y: 0, z: 0 }, { x: -3, y: 0, z: 0 }), false, 'sight must be symmetric: the reverse direction must also be blocked (single-sided mesh)');
  assert.equal(world.lineOfSight({ x: -3, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }), true, 'nothing between these two points');
});

test('lineOfSight: a seeThrough wall does not block sight', () => {
  const world = createWorld({ manifest: tinyManifest(), controller: makeController() });
  const window_ = quad(
    [
      [0, -1, -5],
      [0, -1, 5],
      [0, 10, 5],
      [0, 10, -5],
    ],
    'window',
  );
  window_.userData.seeThrough = true;
  world.addCollider(window_);

  assert.equal(world.lineOfSight({ x: -3, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }), true, 'seeThrough wall must not block sight');
});

test('lineOfSight: ignorePieceId lets a ray end inside the piece it is looking at', () => {
  const world = createWorld({ manifest: tinyManifest(), controller: makeController() });
  // a 0.2 m thick wall centred on x=0 (what structures.js builds): two faces, one piece id
  const face = (x) =>
    quad(
      [
        [x, -1, -5],
        [x, -1, 5],
        [x, 10, 5],
        [x, 10, -5],
      ],
      'wall',
    );
  const wall = [face(-0.1), face(0.1)];
  for (const m of wall) {
    m.userData.pieceId = 'p7';
    world.addCollider(m);
  }
  const viewer = { x: -3, y: 0, z: 0 };
  const onWall = { x: 0, y: 0, z: 0 }; // piece.position: inside the wall's own collider
  assert.equal(world.lineOfSight(viewer, onWall), false, 'without ignore the wall hides itself');
  assert.equal(world.lineOfSight(viewer, onWall, { ignorePieceId: 'p7' }), true);
  assert.equal(world.lineOfSight(viewer, { x: 3, y: 0, z: 0 }, { ignorePieceId: 'p7' }), true, 'ignored piece is skipped entirely');
  assert.equal(world.lineOfSight(viewer, onWall, { ignorePieceId: 'other' }), false, 'other ids do not ignore it');
  assert.equal(world.lineOfSight(viewer, onWall, { ignore: wall }), true, 'ignore accepts mesh lists');
});

test('an injected controller\'s own capsule height is used for the feet conversion', () => {
  const ctrl = new FakeController({ height: 2.5 });
  const world = createWorld({ manifest: tinyManifest(), controller: ctrl });
  const body = world.addAgent('A', { x: 0, y: 7, z: 0 });
  assert.ok(Math.abs(body.feet().y - 7) < 1e-6);
  world.step(1 / 30);
  assert.ok(Math.abs(body._position.y - 7 - 2.5) < 1, 'top-of-capsule sits ~2.5 m above the feet, not 1.75');
});

test('the player position alone streams a zone in (no agents near it)', { skip: SKIP_CITY_MODELS }, async () => {
  const zoneDef = { id: 'octree', name: 'Octree Arena', key: 1, offset: [0, 0, 0], rect: [-5, -5, 5, 5], top: 10, bottom: -5 };
  const world = createWorld({ manifest: tinyManifest([zoneDef]), controller: makeController() });
  const loaded = [];
  world.on('zoneLoaded', (z) => loaded.push(z.id));
  world.addAgent('Far', { x: 1000, y: 0, z: 1000 });
  world.setPlayer({ x: 0, y: 0, z: 0 }, 0);
  for (let i = 0; i < 200 && loaded.length === 0; i++) {
    world.step(1 / 30);
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(loaded.includes('octree'), 'zone should load because the player is next to it');
});

test('zone streaming: loads once an agent gets close, unloads once far', { skip: SKIP_CITY_MODELS }, async () => {
  // Reuse the real (14 KB) octree collider file but with a synthetic rect/offset for this test.
  const zoneDef = { id: 'octree', name: 'Octree Arena', key: 1, offset: [0, 0, 0], rect: [-5, -5, 5, 5], top: 10, bottom: -5 };
  const world = createWorld({ manifest: tinyManifest([zoneDef]), controller: makeController() });

  const loadedIds = [];
  const unloadedIds = [];
  world.on('zoneLoaded', (z) => loadedIds.push(z.id));
  world.on('zoneUnloaded', (z) => unloadedIds.push(z.id));

  const body = world.addAgent('A', { x: 1000, y: 0, z: 1000 });
  for (let i = 0; i < 5; i++) {
    world.step(1 / 30);
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(loadedIds.length, 0, 'zone should not load while the only agent is far away');

  body._position.x = 0;
  body._position.z = 0;
  for (let i = 0; i < 200 && loadedIds.length === 0; i++) {
    world.step(1 / 30);
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(loadedIds.includes('octree'), 'zone should load once the agent gets close');

  body._position.x = 1000;
  body._position.z = 1000;
  for (let i = 0; i < 100 && unloadedIds.length === 0; i++) {
    world.step(1 / 30);
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(unloadedIds.includes('octree'), 'zone should unload once the agent moves far away again');
});

test('a body standing in a zone whose collider is not yet resident is held in place', async () => {
  const zoneDef = { id: 'octree', name: 'Octree Arena', key: 1, offset: [0, 0, 0], rect: [-5, -5, 5, 5], top: 10, bottom: -5 };
  const world = createWorld({ manifest: tinyManifest([zoneDef]), controller: makeController() });

  // Place the agent inside the zone's rect right away, before the collider has had a chance to load.
  const body = world.addAgent('A', { x: 0, y: 5, z: 0 });
  world.step(1 / 30); // first tick: zone is still 'idle' -> body must not start falling
  const feetAfterFirstTick = body.feet();
  assert.ok(Math.abs(feetAfterFirstTick.y - 5) < 1e-6, 'body should not move while its zone is not yet resident');
});

test('addAgent is idempotent: a second call for the same name returns the existing body, no throw', () => {
  const world = createWorld({ manifest: tinyManifest(), controller: makeController() });
  const first = world.addAgent('Agent_1', { x: 1, y: 0, z: 2 });
  // Mirrors the real startup sequence: main.js spawns agents up front (navmesh-snapped), then
  // server/agents/runtime.js's own start() calls world.addAgent again for every profile, only
  // checking its private map. That must not throw, and the first spawn position should win.
  const second = world.addAgent('Agent_1', { x: 99, y: 0, z: 99 });
  assert.equal(second, first, 'second addAgent for the same name must return the same body, not create a new one');
  const feet = second.feet();
  assert.equal(feet.x, 1, "the first call's spawn position must win, not the second call's");
  assert.equal(world.agents.size, 1);
});

test('a zone collider that fails to load does not hot-loop, and ready() still resolves', async () => {
  // A zone whose key points at a .col.glb that doesn't exist on disk.
  const zoneDef = { id: 'broken', name: 'Broken Zone', key: 999999, offset: [0, 0, 0], rect: [-5, -5, 5, 5], top: 10, bottom: -5 };
  const world = createWorld({ manifest: tinyManifest([zoneDef]), controller: makeController() });

  const originalConsoleError = console.error;
  let errorCount = 0;
  console.error = (...args) => {
    errorCount++;
  };
  try {
    world.addAgent('A', { x: 0, y: 5, z: 0 });
    // Drive world.step() for a short burst; a hot-retry-loop bug logs tens of thousands of
    // console.error lines in this window (verified in review: ~31k in 500ms). With the backoff,
    // it should fail (and log) only once.
    const deadline = Date.now() + 300;
    while (Date.now() < deadline) {
      world.step(1 / 30);
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(errorCount <= 2, `expected at most ~1-2 failed-load log lines, got ${errorCount} (hot retry loop?)`);

    // ready() must resolve (not hang forever) even though this zone can never load.
    await Promise.race([
      world.ready(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('world.ready() hung on a failed zone')), 2000)),
    ]);
  } finally {
    console.error = originalConsoleError;
  }
});
