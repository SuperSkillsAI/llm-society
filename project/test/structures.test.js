// Tests for server/structures/structures.js (+ shared/pieces.js's placement/box math, exercised
// indirectly through it). Uses a fake world/nav that only implement the slice of the contract
// structures.js actually touches, temp dirs for the persisted file + action log, and injectable
// now()/dt so timing assertions don't need real wall-clock waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { snapPlacement, pieceBoxes, GRID } from '../shared/pieces.js';
import { createStructures } from '../server/structures/structures.js';
import { CharacterController, CAPSULE } from '../src/physics/characterController.js';
import { BUILD_SECONDS, DESTROY_SECONDS, DAMAGE_STAGES } from '../server/config.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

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
      this.rebuildCalls.push({ box3: box3.clone(), extraMeshes: [...extraMeshes] });
    },
  };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'structures-test-'));
}

function makeClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
    },
  };
}

async function readActionLog(file) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// Advances `s` through enough tick(dt) calls to finish building (BUILD_SECONDS worth), calling
// startDamage again each tick for every [id, by] pair in `reassert` so active damage sessions
// don't trip the 1.5s re-assertion timeout while real-world-equivalent time passes.
async function tickSeconds(s, clock, seconds, dt, reassert = []) {
  const steps = Math.ceil(seconds / dt);
  for (let i = 0; i < steps; i++) {
    clock.advance(dt * 1000);
    for (const [id, by] of reassert) s.startDamage(id, by);
    await s.tick(dt);
  }
}

// ---------------------------------------------------------------------------
// snapPlacement / pieceBoxes (shared/pieces.js), exercised directly
// ---------------------------------------------------------------------------

test('snapPlacement snaps to cell centres/edges and rotation, and keys match iff same slot', () => {
  const a = snapPlacement('wall', { x: 1, y: 0.2, z: 1 }, 0);
  assert.deepEqual(a.position, { x: 1.5, y: 0, z: 0 }); // cell (0,0) centre (1.5,1.5), pushed to -z edge
  assert.equal(a.rotation, 0);

  const b = snapPlacement('wall', { x: 1, y: 0.2, z: 1 }, 7); // odd angle snaps to nearest of 0/90/180/270
  assert.equal(b.rotation, 0);
  assert.equal(a.key, b.key);

  const c = snapPlacement('wall', { x: 1, y: 0.2, z: 1 }, 90);
  assert.notEqual(a.key, c.key); // same cell, different edge -> different slot

  const d = snapPlacement('floor', { x: 1, y: 0.2, z: 1 }, 0);
  assert.deepEqual(d.position, { x: 1.5, y: 0, z: 1.5 }); // floor/roof/stairs keep the cell centre
});

test('occupancy key matches the physical slot, not (cell, rotation, piece type)', () => {
  // A wall at rotation 0 in cell (0,0) and a wall at rotation 180 in cell (0,-1) sit on exactly
  // the same edge (both push onto {x:1.5, z:0}) -- they must collide in the occupancy map.
  const wallA = snapPlacement('wall', { x: 1, y: 0, z: 1 }, 0);
  const wallB = snapPlacement('wall', { x: 1, y: 0, z: -2 }, 180);
  assert.deepEqual(wallA.position, { x: 1.5, y: 0, z: 0 });
  assert.deepEqual(wallB.position, { x: 1.5, y: 0, z: 0 });
  assert.equal(wallA.key, wallB.key, 'same physical edge must give the same key');

  // A door or window on that same edge must also collide with the wall -- it's the same slot,
  // regardless of which of the three wall-like piece types it is.
  const door = snapPlacement('door', { x: 1, y: 0, z: 1 }, 0);
  const win = snapPlacement('window', { x: 1, y: 0, z: 1 }, 0);
  assert.equal(door.key, wallA.key);
  assert.equal(win.key, wallA.key);

  // A wall on the perpendicular edge of the SAME cell is a different physical slot.
  const wallPerp = snapPlacement('wall', { x: 1, y: 0, z: 1 }, 90);
  assert.notEqual(wallPerp.key, wallA.key);

  // Floors (and roofs) fill the whole cell -- rotation doesn't change the physical slab, so a
  // floor at rotation 0 and rotation 90 in the same cell must collide too.
  const floorA = snapPlacement('floor', { x: 1, y: 0, z: 1 }, 0);
  const floorB = snapPlacement('floor', { x: 1, y: 0, z: 1 }, 90);
  assert.equal(floorA.key, floorB.key);

  // A roof in that same cell is a different piece type, so it does NOT collide with the floor
  // (they're conventionally placed at opposite faces of the cell -- see pieceBoxes).
  const roofA = snapPlacement('roof', { x: 1, y: 0, z: 1 }, 0);
  assert.notEqual(roofA.key, floorA.key);
});

test('pieceBoxes: door opening has no solid box at its centre; window opening is glass', () => {
  const doorBoxes = pieceBoxes('door', { x: 0, y: 0, z: 0 }, 0);
  const centreInSolid = doorBoxes.some(
    (b) => b.kind === 'solid' && 0 > b.min[0] && 0 < b.max[0] && 1.0 > b.min[1] && 1.0 < b.max[1],
  );
  assert.equal(centreInSolid, false, 'door opening must be free of solid boxes at head height');

  const winBoxes = pieceBoxes('window', { x: 0, y: 0, z: 0 }, 0);
  assert.ok(winBoxes.some((b) => b.kind === 'glass'), 'window must include a glass box');
  assert.equal(
    winBoxes.some((b) => b.kind === 'solid' && 0 > b.min[0] && 0 < b.max[0] && 1.5 > b.min[1] && 1.5 < b.max[1]),
    false,
    'window opening must be free of solid boxes at its centre height',
  );
});

// ---------------------------------------------------------------------------
// Build lifecycle
// ---------------------------------------------------------------------------

test('build completes after BUILD_SECONDS and adds a collider', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: clock.now });
  await s.ready();

  const res = s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  assert.equal(res.ok, true);
  assert.equal(s.get(res.id).state, 'building');
  assert.equal(world.addedColliders.length, 0);

  await tickSeconds(s, clock, BUILD_SECONDS - 0.1, 0.1);
  assert.equal(s.get(res.id).state, 'building', 'not done yet just under BUILD_SECONDS');

  await tickSeconds(s, clock, 0.2, 0.1);
  const piece = s.get(res.id);
  assert.equal(piece.state, 'built');
  assert.equal(piece.progress, 1);
  assert.equal(piece.hp, piece.maxHp);
  assert.ok(world.addedColliders.length >= 1, 'a collider mesh must have been added to the world');
  assert.ok(nav.rebuildCalls.length >= 1, 'navmesh must have been rebuilt around the new piece');

  await s.save();
});

test('window glass collider is flagged seeThrough; wall collider is not', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: clock.now });
  await s.ready();

  const win = s.startBuild({ piece: 'window', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  await tickSeconds(s, clock, BUILD_SECONDS + 0.1, 0.1);

  const glassMesh = world.addedColliders.find((m) => m.userData?.seeThrough === true);
  const solidMesh = world.addedColliders.find((m) => m.userData?.pieceId === win.id && !m.userData.seeThrough);
  assert.ok(glassMesh, 'window must add a seeThrough-flagged glass collider');
  assert.ok(solidMesh, 'window must also add its solid frame collider (not flagged seeThrough)');
  assert.equal(glassMesh.userData.pieceId, win.id);

  await s.save();
});

test('a built stairs piece is actually climbable by the real CharacterController', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: clock.now });
  await s.ready();

  const res = s.startBuild({ piece: 'stairs', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  await tickSeconds(s, clock, BUILD_SECONDS + 0.1, 0.1);
  const piece = s.get(res.id);
  assert.equal(piece.state, 'built');

  const stairsMesh = world.addedColliders.find((m) => m.userData?.pieceId === res.id);
  assert.ok(stairsMesh?.geometry?.boundsTree, 'stairs piece must add a real BVH collider');
  const colliders = [stairsMesh];

  // Stairs keep the cell centre (not pushed to an edge); rotation 0 climbs toward +z, rising from
  // z = piece.position.z - GRID/2 (low end, y = piece.position.y) to z = piece.position.z + GRID/2
  // (high end, y = piece.position.y + GRID). Start the capsule right at the low end and walk it
  // forward across the full GRID depth.
  const controller = new CharacterController({ radius: CAPSULE.radius, height: CAPSULE.height, stepHeight: 0.45 });
  const startZ = piece.position.z - GRID / 2 - 0.05;
  const state = {
    position: { x: piece.position.x, y: piece.position.y + CAPSULE.height, z: startZ },
    velocity: { x: 0, y: 0, z: 0 },
    onGround: false,
  };
  // 5s at 1.2 m/s crosses the stairs' 3m depth with the climb essentially done (verified against
  // the real controller: it reaches ~2.98m by t=5s) but stops short of walking off the far edge
  // into empty space beyond the stairs piece (which starts happening around t=5.5s here) -- there
  // is deliberately no floor piece past the top of the stairs in this test.
  const input = { move: { x: 0, z: 1.2 }, jump: false };
  const dt = 1 / 60;
  for (let i = 0; i < 5 * 60; i++) controller.step(state, input, dt, () => colliders);

  const feetY = state.position.y - CAPSULE.height;
  assert.ok(
    feetY >= piece.position.y + GRID - 0.3,
    `capsule must climb close to the full ${GRID}m rise; ended at feet y=${feetY.toFixed(2)} (started at ${piece.position.y})`,
  );
});

test('placement rejects occupied key, unknown piece, and out-of-bounds position', () => {
  const dir = tmpDir();
  const world = makeFakeWorld({ bounds: [-10, -10, 10, 10] });
  const nav = makeFakeNav();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl') });

  const first = s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  assert.equal(first.ok, true);

  const dup = s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_2' });
  assert.equal(dup.ok, false);

  const bogus = s.startBuild({ piece: 'teleporter', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  assert.equal(bogus.ok, false);

  const outOfBounds = s.startBuild({ piece: 'wall', position: { x: 1000, y: 0, z: 1000 }, rotation: 0, by: 'Agent_1' });
  assert.equal(outOfBounds.ok, false);

  const floating = s.startBuild({ piece: 'wall', position: { x: 4, y: 500, z: 4 }, rotation: 0, by: 'Agent_1' });
  assert.equal(floating.ok, false);
});

test('placement rejects non-finite position/rotation (NaN, Infinity)', () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl') });

  const nanX = s.startBuild({ piece: 'wall', position: { x: NaN, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  assert.equal(nanX.ok, false);
  const infY = s.startBuild({ piece: 'wall', position: { x: 1, y: Infinity, z: 1 }, rotation: 0, by: 'Agent_1' });
  assert.equal(infY.ok, false);
  const nanRot = s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: NaN, by: 'Agent_1' });
  assert.equal(nanRot.ok, false);
  assert.equal(s.list().length, 0, 'no piece with a non-finite position must ever be created');
});

test('a door on an already-occupied wall edge is refused (shared occupancy key)', () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl') });

  const wall = s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  assert.equal(wall.ok, true);

  const door = s.startBuild({ piece: 'door', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_2' });
  assert.equal(door.ok, false);

  // The same edge reached from the adjacent cell, via the opposite-facing rotation, is refused too.
  const wallFromOtherSide = s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: -2 }, rotation: 180, by: 'Agent_2' });
  assert.equal(wallFromOtherSide.ok, false);
});

// ---------------------------------------------------------------------------
// Damage / destroy
// ---------------------------------------------------------------------------

async function buildAWall(s, clock, { x = 1, z = 1, by = 'Agent_1' } = {}) {
  const res = s.startBuild({ piece: 'wall', position: { x, y: 0, z }, rotation: 0, by });
  await tickSeconds(s, clock, BUILD_SECONDS + 0.1, 0.1);
  return res.id;
}

test('one damager destroys a wall in ~DESTROY_SECONDS (within 5%)', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: clock.now });
  await s.ready();
  const id = await buildAWall(s, clock);

  const dt = 0.1;
  let elapsed = 0;
  s.startDamage(id, 'Agent_1');
  while (s.get(id) && s.get(id).hp > 0) {
    clock.advance(dt * 1000);
    s.startDamage(id, 'Agent_1'); // re-assert every tick, like a held key
    await s.tick(dt);
    elapsed += dt;
    if (elapsed > DESTROY_SECONDS * 2) throw new Error('wall never died');
  }
  assert.equal(s.get(id), undefined, 'destroyed piece must be gone from list/get');
  assert.ok(Math.abs(elapsed - DESTROY_SECONDS) <= DESTROY_SECONDS * 0.05, `expected ~${DESTROY_SECONDS}s, got ${elapsed}s`);
  assert.ok(world.removedColliders.length >= 1);
  assert.ok(nav.rebuildCalls.length >= 1);

  await s.save();
});

test('two damagers destroy a wall in ~half DESTROY_SECONDS', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: clock.now });
  await s.ready();
  const id = await buildAWall(s, clock);

  const dt = 0.1;
  let elapsed = 0;
  s.startDamage(id, 'Agent_1');
  s.startDamage(id, 'Agent_2');
  while (s.get(id) && s.get(id).hp > 0) {
    clock.advance(dt * 1000);
    s.startDamage(id, 'Agent_1');
    s.startDamage(id, 'Agent_2');
    await s.tick(dt);
    elapsed += dt;
    if (elapsed > DESTROY_SECONDS) throw new Error('wall never died');
  }
  const expected = DESTROY_SECONDS / 2;
  assert.ok(Math.abs(elapsed - expected) <= expected * 0.05, `expected ~${expected}s, got ${elapsed}s`);
});

test('damage stages progress 0..DAMAGE_STAGES-1 as hp drains', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: clock.now });
  await s.ready();
  const id = await buildAWall(s, clock);

  const seenStages = new Set();
  const dt = 0.1;
  s.startDamage(id, 'Agent_1');
  for (let i = 0; i < Math.ceil(DESTROY_SECONDS / dt) && s.get(id); i++) {
    clock.advance(dt * 1000);
    s.startDamage(id, 'Agent_1');
    await s.tick(dt);
    const piece = s.get(id);
    if (piece) seenStages.add(piece.stage);
  }
  for (const stage of seenStages) assert.ok(stage >= 0 && stage < DAMAGE_STAGES);
  assert.ok(seenStages.has(0), 'stage must start at 0 (intact)');
  assert.ok(seenStages.has(DAMAGE_STAGES - 1), 'stage must reach the final bucket before destruction');
});

test('scenery ids and unknown ids refuse damage', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl') });

  const res = s.startDamage('scenery-glb-building-42', 'Agent_1');
  assert.equal(res.ok, false);
  const res2 = s.startDamage('not-a-real-id', 'Agent_1');
  assert.equal(res2.ok, false);
  const res3 = s.stopDamage('not-a-real-id', 'Agent_1');
  assert.equal(res3.ok, false);
});

test('damage on a piece still being built is refused', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl') });
  const built = s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  const res = s.startDamage(built.id, 'Agent_1');
  assert.equal(res.ok, false);
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

test('persistence round-trips a built piece and a mid-build piece across a restart', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'structures.json');
  const actionLog = path.join(dir, 'actions.jsonl');

  const world1 = makeFakeWorld();
  const nav1 = makeFakeNav();
  const clock1 = makeClock();
  const s1 = createStructures({ world: world1, nav: nav1, file, actionLog, now: clock1.now });
  await s1.ready();

  const built = s1.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  await tickSeconds(s1, clock1, BUILD_SECONDS + 0.1, 0.1);
  const midBuild = s1.startBuild({ piece: 'floor', position: { x: 10, y: 0, z: 10 }, rotation: 0, by: 'Agent_2' });
  await tickSeconds(s1, clock1, BUILD_SECONDS / 2, 0.1); // leave this one half-built
  const midProgressBefore = s1.get(midBuild.id).progress;
  await s1.save();

  // "restart": a brand new createStructures reading the same file, with a fresh fake world/nav.
  const world2 = makeFakeWorld();
  const nav2 = makeFakeNav();
  const clock2 = makeClock();
  const s2 = createStructures({ world: world2, nav: nav2, file, actionLog, now: clock2.now });
  await s2.ready();

  const restoredBuilt = s2.get(built.id);
  assert.ok(restoredBuilt, 'built piece must survive a restart');
  assert.equal(restoredBuilt.state, 'built');
  assert.equal(world2.addedColliders.length > 0, true, 'restored built piece must re-add its collider');
  assert.ok(nav2.rebuildCalls.length >= 1, 'restore must rebuild the navmesh for restored pieces');

  const restoredMid = s2.get(midBuild.id);
  assert.ok(restoredMid, 'mid-build piece must survive a restart');
  assert.equal(restoredMid.state, 'building');
  assert.ok(Math.abs(restoredMid.progress - midProgressBefore) < 1e-6, 'resumes from its saved progress');

  // and it keeps building on this new instance:
  await tickSeconds(s2, clock2, BUILD_SECONDS, 0.1);
  assert.equal(s2.get(midBuild.id).state, 'built');

  // re-occupying the built piece's grid cell must still be refused post-restart (occupancy map restored)
  const reBuild = s2.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  assert.equal(reBuild.ok, false);
});

// ---------------------------------------------------------------------------
// Action log
// ---------------------------------------------------------------------------

test('action log has exactly one "completed" entry per finished build and per finished destroy', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const actionLog = path.join(dir, 'actions.jsonl');
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog, now: clock.now });
  await s.ready();

  const id = await buildAWall(s, clock);
  s.startDamage(id, 'Agent_1');
  let elapsed = 0;
  const dt = 0.1;
  while (s.get(id) && s.get(id).hp > 0) {
    clock.advance(dt * 1000);
    s.startDamage(id, 'Agent_1');
    await s.tick(dt);
    elapsed += dt;
    if (elapsed > DESTROY_SECONDS * 2) throw new Error('wall never died');
  }
  await s.save(); // flushes pending action-log appends

  const entries = await readActionLog(actionLog);
  const buildCompleted = entries.filter((e) => e.action === 'build' && e.phase === 'completed' && e.id === id);
  const destroyCompleted = entries.filter((e) => e.action === 'destroy' && e.phase === 'completed' && e.id === id);
  const buildStarted = entries.filter((e) => e.action === 'build' && e.phase === 'started' && e.id === id);
  const destroyStarted = entries.filter((e) => e.action === 'destroy' && e.phase === 'started' && e.id === id);

  assert.equal(buildStarted.length, 1);
  assert.equal(buildCompleted.length, 1);
  assert.equal(destroyStarted.length, 1);
  assert.equal(destroyCompleted.length, 1);
  for (const e of entries) {
    assert.equal(e.world, 'combined');
    assert.ok(typeof e.t === 'number');
    assert.ok(e.position);
  }
});

test('a damage session with no completed destroy is logged as cancelled, not completed', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const actionLog = path.join(dir, 'actions.jsonl');
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog, now: clock.now });
  await s.ready();
  const id = await buildAWall(s, clock);

  s.startDamage(id, 'Agent_1');
  await tickSeconds(s, clock, 1, 0.1, [[id, 'Agent_1']]); // a bit of damage, nowhere near destroyed
  s.stopDamage(id, 'Agent_1');
  await s.save();

  const entries = await readActionLog(actionLog);
  const destroyEntries = entries.filter((e) => e.action === 'destroy' && e.id === id);
  assert.equal(destroyEntries.filter((e) => e.phase === 'started').length, 1);
  assert.equal(destroyEntries.filter((e) => e.phase === 'cancelled').length, 1);
  assert.equal(destroyEntries.filter((e) => e.phase === 'completed').length, 0);
  assert.ok(s.get(id).hp > 0, 'piece must still be standing');
});

test('change events fire add on build start, update on build completion, remove on destroy', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: clock.now });
  await s.ready();

  const ops = [];
  s.on('change', ({ op, piece }) => ops.push({ op, state: piece.state }));

  const res = s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' });
  assert.equal(ops[0].op, 'add');

  await tickSeconds(s, clock, BUILD_SECONDS + 0.1, 0.1);
  assert.ok(ops.some((o) => o.op === 'update' && o.state === 'built'));

  s.startDamage(res.id, 'Agent_1');
  let elapsed = 0;
  while (s.get(res.id) && s.get(res.id).hp > 0) {
    clock.advance(100);
    s.startDamage(res.id, 'Agent_1');
    await s.tick(0.1);
    elapsed += 0.1;
    if (elapsed > DESTROY_SECONDS * 2) throw new Error('wall never died');
  }
  assert.ok(ops.some((o) => o.op === 'remove'));
});

// ---------------------------------------------------------------------------
// Review fixes: damager drop, log order, bad saved records, rot-180 restore
// ---------------------------------------------------------------------------

test('a damager that is never re-asserted is dropped after ~1.5s and logged as cancelled', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const actionLog = path.join(dir, 'actions.jsonl');
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog, now: clock.now });
  await s.ready();
  const id = await buildAWall(s, clock);

  assert.equal(s.startDamage(id, 'Agent_1').ok, true); // asserted once, then never again
  await tickSeconds(s, clock, 4, 0.1);
  await s.save();

  const piece = s.get(id);
  const expected = piece.maxHp * (1 - 1.5 / DESTROY_SECONDS);
  const drainPerSec = piece.maxHp / DESTROY_SECONDS;
  assert.ok(Math.abs(piece.hp - expected) <= drainPerSec * 0.15, `hp ${piece.hp} should be ~${expected} (1.5s of damage only)`);
  const entries = (await readActionLog(actionLog)).filter((e) => e.action === 'destroy' && e.id === id);
  assert.equal(entries.filter((e) => e.phase === 'cancelled').length, 1);
  assert.equal(entries.filter((e) => e.phase === 'completed').length, 0);
});

test('action log lines are appended in call order (started before completed, started before cancelled)', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld();
  const nav = makeFakeNav();
  const clock = makeClock();
  const actionLog = path.join(dir, 'actions.jsonl');
  const s = createStructures({ world, nav, file: path.join(dir, 'structures.json'), actionLog, now: clock.now });
  await s.ready();

  // Many back-to-back events with no awaits in between: independent appends could interleave.
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push(s.startBuild({ piece: 'floor', position: { x: i * 3 + 1, y: 0, z: 1 }, rotation: 0, by: 'Agent_1' }).id);
  await tickSeconds(s, clock, BUILD_SECONDS + 0.2, 0.1);
  s.startDamage(ids[0], 'Agent_1');
  s.stopDamage(ids[0], 'Agent_1'); // quick tap: started then cancelled in the same instant
  await s.save();

  const entries = await readActionLog(actionLog);
  const idx = (e) => entries.findIndex((x) => x.id === e.id && x.action === e.action && x.phase === e.phase);
  for (const id of ids) {
    assert.ok(idx({ id, action: 'build', phase: 'started' }) < idx({ id, action: 'build', phase: 'completed' }));
  }
  assert.ok(idx({ id: ids[0], action: 'destroy', phase: 'started' }) < idx({ id: ids[0], action: 'destroy', phase: 'cancelled' }));
  for (let i = 1; i < entries.length; i++) assert.ok(entries[i].t >= entries[i - 1].t, 'timestamps never go backwards');
});

test('restore skips bad saved records, keeps the good ones, and ready() still resolves', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'structures.json');
  const good = (id, x) => ({ id, piece: 'wall', position: { x, y: 0, z: 0 }, rotation: 0, state: 'built', progress: 1, hp: 100, maxHp: 100, stage: 0, builtBy: 'Agent_1', createdAt: 1 });
  await fsp.writeFile(
    file,
    JSON.stringify([
      good('a', 1.5),
      { id: 'no-pos', piece: 'wall', rotation: 0, state: 'built' },
      { id: 'nan-pos', piece: 'wall', position: { x: NaN, y: 0, z: 0 }, state: 'built' },
      { id: 'bad-type', piece: 'castle', position: { x: 1, y: 0, z: 0 }, state: 'built' },
      null,
      good('b', 4.5),
      good('b', 7.5), // duplicate id
      { ...good('c', 1.5), id: 'c' }, // same slot as 'a'
    ]),
  );
  const origErr = console.error;
  console.error = () => {}; // expected skip logs
  try {
    const world = makeFakeWorld();
    const s = createStructures({ world, nav: makeFakeNav(), file, actionLog: path.join(dir, 'actions.jsonl') });
    await s.ready();
    assert.deepEqual(s.list().map((p) => p.id).sort(), ['a', 'b']);
    assert.equal(world.addedColliders.length, 2);
  } finally {
    console.error = origErr;
  }
});

test('restart keeps wall-like pieces on rotation 90/180/270 edges occupied (key survives the round trip)', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'structures.json');
  const actionLog = path.join(dir, 'actions.jsonl');
  const clock = makeClock();
  const s1 = createStructures({ world: makeFakeWorld(), nav: makeFakeNav(), file, actionLog, now: clock.now });
  await s1.ready();
  const made = [0, 90, 180, 270].map((rotation) => ({ rotation, ...s1.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation, by: 'Agent_1' }) }));
  await tickSeconds(s1, clock, BUILD_SECONDS + 0.1, 0.1);
  await s1.save();
  const before = new Map(s1.list().map((p) => [p.id, p]));

  const s2 = createStructures({ world: makeFakeWorld(), nav: makeFakeNav(), file, actionLog, now: clock.now });
  await s2.ready();
  for (const m of made) {
    const after = s2.get(m.id);
    assert.deepEqual(after.position, before.get(m.id).position, `rotation ${m.rotation} position unchanged`);
    assert.equal(after.key, before.get(m.id).key, `rotation ${m.rotation} key unchanged`);
    assert.equal(s2.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: m.rotation, by: 'x' }).ok, false);
  }
});

// ---------------------------------------------------------------------------
// Navmesh integration: can an AGENT (Recast, not the player controller) use doors and stairs?
// ---------------------------------------------------------------------------
// Bakes a tiny solo navmesh from ground + the real pieceBoxes, with the nav agent's settings but
// at cs 0.2. At the nav agent's current cs 0.3 the 2-voxel radius erosion (0.6 m a side) closes a
// 1.1 m door and the ledge filter cuts a 45deg flight in half, so server/nav/region.js CELL_SIZE
// must be <= 0.2 for agents to route through doors/stairs. The test below checks that now holds.

import { init as initRecast, NavMeshQuery } from 'recast-navigation';
import { generateSoloNavMesh } from 'recast-navigation/generators';
import { RECAST_CONFIG, CELL_SIZE as NAV_CELL_SIZE } from '../server/nav/region.js';

const BOX_TRIS = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2];
function soupFromBoxes(boxes) {
  const p = [];
  const ix = [];
  for (const b of boxes) {
    const [x0, y0, z0] = b.min;
    const [x1, y1, z1] = b.max;
    const base = p.length / 3;
    p.push(x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1);
    for (const i of BOX_TRIS) ix.push(base + i);
  }
  return { p, ix };
}
function bakeAndPath(boxes, from, to) {
  const { p, ix } = soupFromBoxes(boxes);
  const cs = 0.2;
  const cfg = { ...RECAST_CONFIG, tileSize: 0, cs, walkableRadius: Math.ceil(0.35 / cs) };
  const { success, navMesh } = generateSoloNavMesh(p, ix, cfg);
  assert.ok(success, 'navmesh bake succeeds');
  const q = new NavMeshQuery(navMesh);
  const r = q.computePath(from, to, { halfExtents: { x: 0.5, y: 0.4, z: 0.5 } });
  const last = r.path?.[r.path.length - 1];
  return { ok: r.success && !!last && Math.hypot(last.x - to.x, last.y - to.y, last.z - to.z) < 0.6, last };
}
const GROUND = { min: [-10, -0.2, -10], max: [10, 0, 10] };

test('navmesh (cs 0.2): an agent can path through a built door but not through a plain wall', async () => {
  await initRecast();
  // Row of walls along z=0 (x -7.5..7.5 in 3 m steps); the middle cell (x=1.5) is the piece under test.
  const row = (kind) => {
    const boxes = [GROUND];
    for (let cx = -7.5; cx <= 7.5; cx += 3) boxes.push(...pieceBoxes(Math.abs(cx - 1.5) < 0.01 ? kind : 'wall', { x: cx, y: 0, z: 0 }, 0));
    return boxes;
  };
  const from = { x: 1.5, y: 0, z: -4 };
  const to = { x: 1.5, y: 0, z: 4 };
  assert.equal(bakeAndPath(row('door'), from, to).ok, true, 'door must be passable');
  assert.equal(bakeAndPath(row('wall'), from, to).ok, false, 'a solid wall must block');
});

test('navmesh (cs 0.2): an agent can path up a stairs piece onto a platform at its top', async () => {
  await initRecast();
  const st = snapPlacement('stairs', { x: 1, y: 0, z: 1 }, 0);
  const boxes = [GROUND, ...pieceBoxes('stairs', st.position, 0), { min: [-3, 2.8, 3], max: [6, 3, 12] }]; // landing at y=3 beyond the top
  const res = bakeAndPath(boxes, { x: 1.5, y: 0, z: -3 }, { x: 1.5, y: 3, z: 8 });
  assert.equal(res.ok, true, `stairs must connect ground to the landing; path ended at ${JSON.stringify(res.last)}`);
});

test('nav agent voxel size is fine enough for 1.1 m doors and 45deg stairs (cs <= 0.2)', () => {
  assert.ok(NAV_CELL_SIZE <= 0.2, `region.js CELL_SIZE=${NAV_CELL_SIZE}; agents cannot route through built doors/stairs above 0.2`);
  assert.equal(RECAST_CONFIG.cs, NAV_CELL_SIZE);
});

test('a ground-level piece starts on the ground surface, even on a hill; upper floors keep their height', async () => {
  const dir = tmpDir();
  // A slope: the ground rises 0.1 m per metre east, and is 4 m high around x = 40.
  const world = makeFakeWorld({ height: (x) => 0.1 * x });
  const s = createStructures({ world, nav: makeFakeNav(), file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: makeClock().now });
  await s.ready();
  // Asked for at y = 0 (what Circe did): the base goes to the lowest ground under the wall, not 4 m underground.
  const low = s.startBuild({ piece: 'wall', position: { x: 40, y: 0, z: 1 }, rotation: 0, by: 'Circe' });
  assert.equal(low.ok, true);
  const p = s.get(low.id).position;
  assert.ok(Math.abs(p.y - world.height(p.x - GRID / 2)) < 1e-9, `base at the lowest ground under the wall, got ${p.y}`);
  // Asked for 3 m above the ground: a second storey keeps its height.
  const up = s.startBuild({ piece: 'floor', position: { x: 10, y: 4, z: 10 }, rotation: 0, by: 'Circe' });
  assert.equal(up.ok, true);
  assert.equal(s.get(up.id).position.y, 4);
});

test('two ground-level asks for the same slot on a hill count as the same slot', async () => {
  const dir = tmpDir();
  const world = makeFakeWorld({ height: () => 3.1 });
  const s = createStructures({ world, nav: makeFakeNav(), file: path.join(dir, 'structures.json'), actionLog: path.join(dir, 'actions.jsonl'), now: makeClock().now });
  await s.ready();
  assert.equal(s.startBuild({ piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0, by: 'Circe' }).ok, true);
  const again = s.startBuild({ piece: 'wall', position: { x: 1, y: 3, z: 1 }, rotation: 0, by: 'Circe' });
  assert.equal(again.ok, false);
});

test('on a hill, walls of every rotation stay exactly where they were built across save + reload', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'structures.json');
  const world = makeFakeWorld({ height: () => 3.1 });
  const s = createStructures({ world, nav: makeFakeNav(), file, actionLog: path.join(dir, 'actions.jsonl'), now: makeClock().now });
  await s.ready();
  const ids = [0, 90, 180, 270].map((rotation, i) =>
    s.startBuild({ piece: i % 2 ? 'door' : 'wall', position: { x: 10 + i * 9, y: 0, z: 1 }, rotation, by: 'Circe' }).id);
  const before = ids.map((id) => ({ ...s.get(id).position }));
  await s.save?.(); await s.flush?.();
  // Reload twice: nothing may drift.
  for (let round = 0; round < 2; round++) {
    const again = createStructures({ world, nav: makeFakeNav(), file, actionLog: path.join(dir, 'actions.jsonl'), now: makeClock().now });
    await again.ready();
    ids.forEach((id, i) => assert.deepEqual(again.get(id)?.position, before[i], `piece ${i} moved on reload ${round + 1}`));
    await again.save?.(); await again.flush?.();
  }
});
