// Sprint tests: the real capsule controller walks into the layout's walls, gates, banks and edges.
// No zones and no navmesh; the ground is one flat sheet at y = 0 and every feature collider is
// built with height() = 0, so only the walls decide where a walker stops.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';

import { CharacterController, CAPSULE } from '../src/physics/characterController.js';
import { meshFromSoup } from '../server/world/loadCollider.js';
import { buildFeatureColliders } from '../server/world/features.js';

const L = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const SPRINT = 9;     // m/s
const SECONDS = 4;
const DT = 1 / 60;

// two triangles at y = 0 covering the world; winding gives a +y normal
function makeGround() {
  const x0 = -400, z0 = -1400, x1 = 2400, z1 = 1000;
  const position = new Float32Array([x0, 0, z0, x1, 0, z0, x1, 0, z1, x0, 0, z1]);
  const index = new Uint32Array([0, 2, 1, 0, 3, 2]);
  return meshFromSoup(position, index, 'test-ground');
}

const ground = makeGround();
const built = buildFeatureColliders({ layout: L, height: () => 0 });
const featureMeshes = [...built.statics.map((s) => s.mesh), ...built.sections.map((s) => s.mesh)];
const allColliders = [ground, ...featureMeshes];

// walks from (x, z) in direction dir for SECONDS at SPRINT speed; returns every sampled {x, z}
function walk(x, z, dir, colliders = allColliders) {
  const c = new CharacterController();
  const state = {
    position: new THREE.Vector3(x, CAPSULE.height + 0.03, z),
    velocity: new THREE.Vector3(),
    onGround: false,
  };
  const move = new THREE.Vector3(dir[0] * SPRINT, 0, dir[1] * SPRINT);
  const path = [];
  const steps = Math.round(SECONDS / DT);
  for (let i = 0; i < steps; i++) {
    c.step(state, { move, jump: false }, DT, () => colliders);
    path.push({ x: state.position.x, z: state.position.z });
  }
  return path;
}

// unit vector perpendicular to (dx, dz), oriented so its z component is positive (south)
function southNormal(dx, dz) {
  const len = Math.hypot(dx, dz);
  const n = [-dz / len, dx / len];
  return n[1] < 0 ? [-n[0], -n[1]] : n;
}

test('the red wall blocks a walker coming from the south', () => {
  const c = L.redWall.centerline;
  const P = c[5];
  const n = southNormal(c[6][0] - c[4][0], c[6][1] - c[4][1]);
  const start = [P[0] + n[0] * 8, P[1] + n[1] * 8];
  const path = walk(start[0], start[1], [-n[0], -n[1]]);
  const minAlong = Math.min(...path.map((p) => (p.x - P[0]) * n[0] + (p.z - P[1]) * n[1]));
  assert.ok(minAlong >= 1, `walker got ${minAlong.toFixed(2)} m past the wall line`);
});

test('the red wall gate lets a walker through to 6 m beyond the wall', () => {
  const G = [L.redWall.gate.x, L.redWall.gate.z];
  const n = southNormal(L.redWall.gate.tx, L.redWall.gate.tz);
  const start = [G[0] + n[0] * 8, G[1] + n[1] * 8];
  const path = walk(start[0], start[1], [-n[0], -n[1]]);
  const end = path[path.length - 1];
  const along = (end.x - G[0]) * n[0] + (end.z - G[1]) * n[1];
  assert.ok(along <= -6, `walker ended only ${(-along).toFixed(2)} m past the gate`);
});

test('a black track-wall section blocks a walker on its outside', () => {
  const sec = built.sections[100];
  const [ax, az] = sec.a, [bx, bz] = sec.b;
  const n = southNormal(bx - ax, bz - az);
  const cx = sec.center.x, cz = sec.center.z;
  const start = [cx + n[0] * 8, cz + n[1] * 8];
  const path = walk(start[0], start[1], [-n[0], -n[1]]);
  const minAlong = Math.min(...path.map((p) => (p.x - cx) * n[0] + (p.z - cz) * n[1]));
  assert.ok(minAlong >= 0.2, `walker got ${minAlong.toFixed(2)} m past the section line`);
});

test('the track gate lets a walker through from the south', () => {
  const g = L.track.gates[0];
  const path = walk(g.x, g.z + 8, [0, -1]);
  const end = path[path.length - 1];
  assert.ok(end.z <= g.z - 4, `walker ended at z=${end.z.toFixed(2)}, still south of the gate`);
});

test('the river bank blocks a walker crossing from the outside', () => {
  // the river crosses at index 20; walk across it, perpendicular to its flow
  const mid = (i) => [(L.river.edgeA[i][0] + L.river.edgeB[i][0]) / 2, (L.river.edgeA[i][1] + L.river.edgeB[i][1]) / 2];
  const M = mid(20);
  const flow = [mid(21)[0] - mid(19)[0], mid(21)[1] - mid(19)[1]];
  const n = southNormal(flow[0], flow[1]);
  // the bank nearest the start side (the one further along n)
  const sOf = (p) => (p[0] - M[0]) * n[0] + (p[1] - M[1]) * n[1];
  const nearBankS = Math.max(sOf(L.river.edgeA[20]), sOf(L.river.edgeB[20]));
  const start = [M[0] + n[0] * (nearBankS + 6), M[1] + n[1] * (nearBankS + 6)];
  const path = walk(start[0], start[1], [-n[0], -n[1]]);
  const minAlong = Math.min(...path.map((p) => (p.x - M[0]) * n[0] + (p.z - M[1]) * n[1]));
  assert.ok(minAlong >= nearBankS, `walker got past the near bank (${minAlong.toFixed(2)} < ${nearBankS.toFixed(2)})`);
});

test('the world edges hold a sprinting walker on the east and west sides', () => {
  const east = walk(2290, -600, [1, 0]);
  assert.ok(east[east.length - 1].x <= 2300, `east end x=${east[east.length - 1].x.toFixed(2)}`);
  const west = walk(-255, -600, [-1, 0]);
  assert.ok(west[west.length - 1].x >= -260, `west end x=${west[west.length - 1].x.toFixed(2)}`);
});

test('every track-wall section has a BVH and bounds, with unique ids tw-0..tw-(n-1)', () => {
  for (const s of built.sections) {
    assert.ok(s.mesh.geometry.boundsTree, `${s.id} has no boundsTree`);
    assert.ok(s.mesh.geometry.boundingBox, `${s.id} has no boundingBox`);
  }
  const ids = built.sections.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  ids.forEach((id, i) => assert.equal(id, 'tw-' + i));
});

test('the red wall is not a destructible section', () => {
  assert.equal(built.sections.some((s) => s.id.startsWith('red')), false);
});
