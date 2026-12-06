// Sunk zones: the player must not be able to walk from the road underneath a zone's raised ground.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { CharacterController } from '../src/physics/characterController.js';
import { buildZoneSkirt, skirtMesh } from '../src/physics/zoneSkirt.js';

// zone rect [0,0]-[40,40]; its ground is a sheet at y=5 starting right at the rim (like Elderbloom's
// road-side hill); host terrain is 0 outside and drops to -14 inside, as src/terrain.js does
const zone = { id: 'z', under: 'sunk', rect: [0, 0, 40, 40], top: 20, bottom: 0 };
const hostHeight = (x, z) => (x > 0 && x < 40 && z > 0 && z < 40 ? -14 : 0);
function sheet(y) {
  const g = new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2).translate(20, y, 20);
  g.boundsTree = new MeshBVH(g); g.computeBoundingBox();
  return new THREE.Mesh(g);
}
function ground(y, size = 400) {
  const g = new THREE.PlaneGeometry(size, size).rotateX(-Math.PI / 2).translate(20, y, -size / 2);
  g.boundsTree = new MeshBVH(g); g.computeBoundingBox();
  return new THREE.Mesh(g);
}

function walkIn(colliders) {
  const c = new CharacterController({ radius: 0.35, height: 1.75 });
  const state = { position: new THREE.Vector3(20, 1.75, -25), velocity: new THREE.Vector3(), onGround: true };
  const below = ground(-14, 400); below.geometry.translate(0, 0, 220);   // the sunk countryside under the zone
  const all = [...colliders, below];
  for (let i = 0; i < 60 * 4; i++) c.step(state, { move: new THREE.Vector3(0, 0, 9), jump: false }, 1 / 60, () => all);
  return state.position;
}

test('without the skirt the player slips under a raised sunk-zone ground (the bug)', () => {
  const p = walkIn([sheet(5), ground(0)]);
  assert.ok(p.y < 0, `expected to end below the zone ground, got y=${p.y.toFixed(2)}`);
});

test('with the skirt the player walks up onto the zone ground and never ends below it', () => {
  const zoneCol = sheet(5);
  const soup = buildZoneSkirt(zone, zoneCol, hostHeight);
  assert.ok(soup, 'skirt built');
  const p = walkIn([zoneCol, skirtMesh(soup, 'skirt'), ground(0)]);
  assert.ok(p.y - 1.75 > 4.5, `feet should be on the zone ground (y~5), got feet y=${(p.y - 1.75).toFixed(2)}`);
  assert.ok(p.z > 5, `should have walked into the zone, got z=${p.z.toFixed(2)}`);
});

test('non-sunk zones get no skirt', () => {
  assert.equal(buildZoneSkirt({ ...zone, under: 'flat' }, sheet(5), hostHeight), null);
});
