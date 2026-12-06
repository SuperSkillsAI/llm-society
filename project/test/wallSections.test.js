// Tests for server/world/wallSections.js: breakable track-wall sections, with fake world/nav objects,
// temp dirs for the saved breaks and action log, and a fake clock (now) so timings are exact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';

import { createWallSections } from '../server/world/wallSections.js';
import { DESTROY_SECONDS } from '../server/config.js';

const LAYOUT = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const DT = 1 / 30;

function makeWorld() {
  return {
    added: [],
    removed: [],
    addCollider(mesh) { this.added.push(mesh); },
    removeCollider(mesh) { this.removed.push(mesh); },
    // colliders currently in the world
    live() { return this.added.filter((m) => !this.removed.includes(m)); },
  };
}

function makeNav() {
  return {
    staticMeshes: new Set(),
    rebuildCalls: [],
    async rebuildArea(box3) { this.rebuildCalls.push(box3.clone()); },
  };
}

function makeClock(start = 0) {
  let t = start;
  return { now: () => t, advance(ms) { t += ms; } };
}

function setup({ file, actionLog, clock = makeClock(), world = makeWorld(), nav = makeNav() }) {
  const s = createWallSections({ world, nav, layout: LAYOUT, height: () => 0, file, actionLog, now: clock.now });
  return { s, world, nav, clock };
}

function tmpPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallsections-test-'));
  return { dir, file: path.join(dir, 'wallsections.json'), actionLog: path.join(dir, 'actions.jsonl') };
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// the collider mesh built for a section id (features.js tags each one with userData.pieceId)
function meshFor(world, id) {
  return world.added.find((m) => m.userData.pieceId === id);
}

// runs `seconds` of ticks; each tick re-asserts startDamage for every [id, by] in `reassert`
async function run(s, clock, seconds, reassert = []) {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) {
    clock.advance(DT * 1000);
    for (const [id, by] of reassert) s.startDamage(id, by);
    await s.tick(DT);
  }
}

async function readLog(file) {
  const raw = await fsp.readFile(file, 'utf8');
  return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('construction adds one collider and one navmesh entry per section', () => {
  const p = tmpPaths();
  const { s, world, nav } = setup(p);
  assert.ok(world.added.length > 500, `only ${world.added.length} sections`);
  assert.equal(nav.staticMeshes.size, world.added.length);
  for (const m of world.added) assert.ok(nav.staticMeshes.has(m));
  assert.ok(s.get('tw-0'));
  cleanup(p.dir);
});

test('near() finds the section beside a point, sorts by distance and skips broken ones', async () => {
  const p = tmpPaths();
  const { s, clock } = setup(p);
  await s.ready();
  const target = s.get('tw-100');
  // near() measures in 3D from the feet to the wall's centre height, so stand at that height
  const feet = { x: target.position.x, y: target.position.y, z: target.position.z };
  const found = s.near(feet, 2);
  assert.equal(found[0].id, 'tw-100');
  for (let i = 1; i < found.length; i++) assert.ok(found[i].distance >= found[i - 1].distance);

  // break tw-100 and it must drop out
  s.startDamage('tw-100', 'A');
  await run(s, clock, DESTROY_SECONDS + 1, [['tw-100', 'A']]);
  assert.equal(s.near(feet, 2).some((x) => x.id === 'tw-100'), false);
  await s.save();
  cleanup(p.dir);
});

test('one damager breaks a section after DESTROY_SECONDS and the world is updated', async () => {
  const p = tmpPaths();
  const { s, world, nav, clock } = setup(p);
  await s.ready();
  const id = 'tw-100';
  const mesh = meshFor(world, id);
  const centre = { ...s.get(id).position };
  const changes = [];
  const broken = [];
  s.on('change', (e) => changes.push(e));
  s.on('broken', (e) => broken.push(e));

  let ticks = 0;
  s.startDamage(id, 'A');
  while (s.get(id) && ticks < 10000) {
    clock.advance(DT * 1000);
    s.startDamage(id, 'A');
    await s.tick(DT);
    ticks++;
  }
  const expected = DESTROY_SECONDS * 30;
  assert.ok(Math.abs(ticks - expected) <= 2, `broke after ${ticks} ticks, expected about ${expected}`);
  assert.ok(world.removed.includes(mesh), 'collider removed from the world');
  assert.equal(nav.staticMeshes.has(mesh), false, 'navmesh entry deleted');
  assert.equal(nav.rebuildCalls.length, 1);
  assert.ok(nav.rebuildCalls[0].containsPoint(new THREE.Vector3(centre.x, centre.y, centre.z)), 'rebuild box holds the section centre');
  assert.ok(changes.some((e) => e.op === 'remove' && e.piece.id === id));
  assert.equal(broken.length, 1);
  assert.equal(broken[0].id, id);
  assert.deepEqual(broken[0].by, ['A']);
  await s.save();
  cleanup(p.dir);
});

test('two damagers break a section in about half the time', async () => {
  const p = tmpPaths();
  const { s, clock } = setup(p);
  await s.ready();
  const id = 'tw-200';
  let ticks = 0;
  while (s.get(id) && ticks < 10000) {
    clock.advance(DT * 1000);
    s.startDamage(id, 'A');
    s.startDamage(id, 'B');
    await s.tick(DT);
    ticks++;
  }
  const expected = (DESTROY_SECONDS * 30) / 2;
  assert.ok(Math.abs(ticks - expected) <= 2, `broke after ${ticks} ticks, expected about ${expected}`);
  await s.save();
  cleanup(p.dir);
});

test('a damager that stops re-asserting stops the drain, and updates carry rising stages', async () => {
  const p = tmpPaths();
  const { s, clock } = setup(p);
  await s.ready();
  const id = 'tw-50';
  const stages = [];
  s.on('change', (e) => { if (e.op === 'update' && e.piece.id === id) stages.push(e.piece.stage); });

  await run(s, clock, 16, [[id, 'A']]);          // about 80 hp of damage, stage 3
  await run(s, clock, 2);                        // 1.5 s timeout passes, then the drain stops
  const hpStopped = s.get(id).hp;
  await run(s, clock, 2);
  assert.equal(s.get(id).hp, hpStopped, 'hp kept dropping after the damager left');

  assert.ok(stages.length >= 2, 'expected several update events');
  for (let i = 1; i < stages.length; i++) assert.ok(stages[i] >= stages[i - 1], 'stage went down');
  assert.ok(stages[stages.length - 1] > stages[0], 'stage never increased');
  await s.save();
  cleanup(p.dir);
});

test('unknown ids, including the indestructible red wall, return the usual error', () => {
  const p = tmpPaths();
  const { s } = setup(p);
  assert.deepEqual(s.startDamage('tw-9999', 'A'), { ok: false, error: 'unknown piece "tw-9999"' });
  assert.deepEqual(s.startDamage('red-wall', 'A'), { ok: false, error: 'unknown piece "red-wall"' });
  cleanup(p.dir);
});

test('a saved break stays broken after a restart, and its navmesh area is re-baked once', async () => {
  const p = tmpPaths();
  const first = setup(p);
  await first.s.ready();
  const id = 'tw-7';
  await run(first.s, first.clock, DESTROY_SECONDS + 1, [[id, 'A']]);
  // the first run breaks it once startDamage has been re-asserted; make sure it really went
  assert.equal(first.s.get(id), undefined);
  await first.s.save();

  const second = setup({ ...p, clock: makeClock(0) });
  await second.s.ready();
  assert.equal(second.s.get(id), undefined);
  assert.ok(second.s.listBroken().includes(id));
  const mesh = meshFor(second.world, id);
  assert.equal(second.nav.staticMeshes.has(mesh), false, 'broken section still in the navmesh set');
  assert.equal(second.world.live().includes(mesh), false, 'broken section still a live collider');
  assert.equal(second.nav.rebuildCalls.length, 1);
  await second.s.save();
  cleanup(p.dir);
});

test('a garbage save file does not throw and leaves every section standing', async () => {
  const p = tmpPaths();
  fs.writeFileSync(p.file, '{not json', 'utf8');
  const { s } = setup(p);
  await s.ready();
  assert.deepEqual(s.listBroken(), []);
  assert.ok(s.get('tw-0'));
  cleanup(p.dir);
});

test('the action log has started and completed lines for a track wall', async () => {
  const p = tmpPaths();
  const { s, clock } = setup(p);
  await s.ready();
  await run(s, clock, DESTROY_SECONDS + 1, [['tw-30', 'A']]);
  await s.save();
  const lines = await readLog(p.actionLog);
  const mine = lines.filter((l) => l.id === 'tw-30');
  assert.ok(mine.some((l) => l.phase === 'started' && l.piece === 'track-wall'), 'no started line');
  assert.ok(mine.some((l) => l.phase === 'completed' && l.piece === 'track-wall'), 'no completed line');
  cleanup(p.dir);
});
