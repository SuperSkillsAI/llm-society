// Headless authoritative world state for the combined-worlds server: terrain + zone colliders,
// agent bodies, physics stepping, zone streaming by distance, line-of-sight raycasts.
// No rendering, no DOM, no textures -- pure Node, built to stay light on an 8 GB machine by only
// keeping zone colliders resident near whoever is actually standing close to them.
import * as THREE from 'three';
import { EventEmitter } from 'node:events';
import { acceleratedRaycast } from 'three-mesh-bvh';
import { ZONE_LOAD_DIST, ZONE_UNLOAD_DIST } from '../config.js';
import { loadZoneCollider, buildTerrainCollider } from './loadCollider.js';
import { NAV_CLIMB_M } from '../nav/region.js';

// three-mesh-bvh's fast raycast, shared by every THREE.Mesh this process creates (terrain, zone
// colliders, built structure pieces) -- used by lineOfSight().
THREE.Mesh.prototype.raycast = acceleratedRaycast;

// Matches CW/src/physics/characterController.js's exported CAPSULE. Duplicated here so world.js
// still has sane capsule dimensions even before that module exists or when a test injects a fake
// controller that doesn't expose one.
const DEFAULT_CAPSULE = { radius: 0.35, height: 1.75 };
const EYE_HEIGHT = 1.6; // metres, both ends of a lineOfSight check
const VOID_Y = -120; // teleport-back safety net, matches the browser's player.position.y < -120 check
const ZONE_RETRY_MS = 30000; // backoff before retrying a zone collider that failed to load

// Same signed-distance-to-rect math as src/zones.js's rectDist (negative = inside). Duplicated
// rather than imported: src/zones.js pulls in GLTFLoader/Worker at module scope, which isn't
// Node-safe, just to get one pure function.
function rectDist(rect, x, z) {
  const dx = Math.max(rect[0] - x, x - rect[2]);
  const dz = Math.max(rect[1] - z, z - rect[3]);
  if (dx <= 0 && dz <= 0) return Math.max(dx, dz);
  return Math.hypot(Math.max(dx, 0), Math.max(dz, 0));
}

// src/physics/characterController.js may not exist yet (written by a parallel agent). Importing
// it lazily -- and only when no controller instance was injected -- means world.js still loads
// and every other feature still works before that file lands.
let controllerModulePromise = null;
function loadControllerModule() {
  if (!controllerModulePromise) {
    controllerModulePromise = import('../../src/physics/characterController.js').catch((err) => {
      console.error('[world] CharacterController not available yet:', err.message);
      return null;
    });
  }
  return controllerModulePromise;
}

// createWorld({ manifest, controller? }) -> world. See CW/server contracts (world.js [W1]) for
// the full surface. `controller` lets tests inject a fake CharacterController synchronously;
// otherwise the real one is loaded lazily and agents are simply held in place until it resolves.
export function createWorld({ manifest, controller = null } = {}) {
  if (!manifest) throw new Error('createWorld requires a manifest');

  const emitter = new EventEmitter();
  const { mesh: terrainMesh, height } = buildTerrainCollider(manifest);

  const zoneRecords = new Map(manifest.zones.map((z) => [z.id, { def: z, state: 'idle', mesh: null, dist: Infinity }]));
  const extraColliders = new Set();
  const agents = new Map();
  let playerState = null;
  let loadBusy = false;

  // An injected controller may carry its own capsule; feet<->top-of-capsule conversion and the
  // terrain safety net must use the same height the physics uses.
  let capsule =
    controller && Number.isFinite(controller.height) && Number.isFinite(controller.radius)
      ? { radius: controller.radius, height: controller.height }
      : DEFAULT_CAPSULE;
  let activeController = controller;
  const controllerReady = activeController
    ? Promise.resolve(activeController)
    : loadControllerModule().then((mod) => {
        if (mod && mod.CharacterController) {
          capsule = mod.CAPSULE || capsule;
          // Step higher than single-voxel NAV_CLIMB_M so 2-voxel beveled curbs within capsule radius never trap agents.
          activeController = new mod.CharacterController({ radius: capsule.radius, height: capsule.height, stepHeight: NAV_CLIMB_M + 0.25 });
        }
        return activeController;
      });

  function getColliders() {
    const list = [terrainMesh];
    for (const rec of zoneRecords.values()) if (rec.mesh) list.push(rec.mesh);
    for (const m of extraColliders) list.push(m);
    return list;
  }

  function zoneAt(x, z) {
    for (const zdef of manifest.zones) {
      if (rectDist(zdef.rect, x, z) < 0) return zdef;
    }
    return null;
  }

  function zoneByName(nameOrId) {
    if (!nameOrId) return null;
    const needle = String(nameOrId).toLowerCase();
    return (
      manifest.zones.find((z) => z.id === nameOrId || z.id.toLowerCase() === needle || z.name.toLowerCase() === needle) ||
      null
    );
  }

  // Every point worth streaming zones in for: every agent's feet + the connected player's feet.
  function collectPoints() {
    const points = [];
    for (const body of agents.values()) points.push(body.feet());
    if (playerState) points.push(playerState.feet);
    return points;
  }

  function unloadZoneRecord(rec) {
    if (rec.mesh) {
      rec.mesh.geometry.boundsTree = null; // drop the BVH explicitly, then free the geometry
      rec.mesh.geometry.dispose();
      rec.mesh = null;
    }
    rec.state = 'idle';
    emitter.emit('zoneUnloaded', rec.def);
  }

  // One zone loads at a time (matches the browser ZoneManager's single-flight pattern) so we
  // never spike memory loading several colliders at once.
  async function loadZoneRecord(rec) {
    loadBusy = true;
    rec.state = 'loading';
    try {
      const mesh = await loadZoneCollider(rec.def);
      if (rec.state === 'loading') {
        rec.mesh = mesh;
        rec.state = 'ready';
        emitter.emit('zoneLoaded', rec.def);
      } else {
        // state changed while in flight (shouldn't normally happen since unload only acts on
        // 'ready' zones, but be defensive): drop what we just loaded.
        mesh.geometry.boundsTree = null;
        mesh.geometry.dispose();
      }
    } catch (err) {
      console.error(`[world] failed to load zone collider "${rec.def.id}":`, err.message);
      // 'failed' (not 'idle') + a retryAt backoff stops refreshZones() from immediately
      // re-selecting the same broken zone and hot-looping load attempts / console.error spam.
      rec.state = 'failed';
      rec.retryAt = Date.now() + ZONE_RETRY_MS;
    } finally {
      loadBusy = false;
      refreshZones(); // pick up the next queued zone, or notice this one is wanted again
    }
  }

  function refreshZones() {
    const points = collectPoints();
    for (const rec of zoneRecords.values()) {
      let minD = Infinity;
      for (const p of points) {
        const d = rectDist(rec.def.rect, p.x, p.z);
        if (d < minD) minD = d;
      }
      rec.dist = minD;
    }
    for (const rec of zoneRecords.values()) {
      if (rec.state === 'ready' && rec.dist > ZONE_UNLOAD_DIST) unloadZoneRecord(rec);
    }
    if (!loadBusy) {
      const now = Date.now();
      let next = null;
      for (const rec of zoneRecords.values()) {
        const loadable = rec.state === 'idle' || (rec.state === 'failed' && now >= rec.retryAt);
        if (loadable && rec.dist < ZONE_LOAD_DIST && (!next || rec.dist < next.dist)) next = rec;
      }
      if (next) loadZoneRecord(next); // fire-and-forget; re-enters refreshZones() via finally
    }
  }

  const tmpMove = new THREE.Vector3();
  function stepBody(body, dt) {
    const zoneDef = zoneAt(body._position.x, body._position.z);
    const rec = zoneDef ? zoneRecords.get(zoneDef.id) : null;
    if (rec && rec.state !== 'ready') {
      // standing in a zone whose collider isn't resident yet ('idle'/'loading', or 'failed' and
      // still backing off): hold in place, don't fall through it (same idea as the browser's
      // 'sunk' wait in src/main.js). A 'failed' zone keeps retrying on its own backoff in
      // refreshZones(); if/when it loads the body resumes normally. We deliberately do NOT fall
      // back to the terrain safety net here -- terrain height under a zone is not meaningful
      // (zones carve out their own floor), so that would drop the body into the zone's geometry.
      body._velocity.set(0, 0, 0);
      body.groundSpeed = 0;
      body.onGround = true;
      return;
    }
    if (!activeController) { body.groundSpeed = 0; return; } // CharacterController not resolved yet: hold in place

    tmpMove.set(body._moveX, 0, body._moveZ);
    const state = { position: body._position, velocity: body._velocity, onGround: body.onGround };
    const beforeX = body._position.x;
    const beforeZ = body._position.z;
    const out = activeController.step(state, { move: tmpMove, jump: body._jump }, dt, getColliders) || state;
    body._position.copy(out.position || state.position);
    body._velocity.copy(out.velocity || state.velocity);
    body.onGround = out.onGround ?? state.onGround;
    // The controller moves the position directly and leaves _velocity for falling and jumping only,
    // so the walking speed is measured from how far the body really moved (an agent pushing against
    // a wall measures 0). The server reports this speed to the viewers and the recorder, and the
    // walk animation sizes its stride from it.
    body.groundSpeed = dt > 0 ? Math.hypot(body._position.x - beforeX, body._position.z - beforeZ) / dt : 0;

    // Remember the last position we stood on solid ground, to recover to on a void teleport
    // instead of a zone rect's centre (which is often inside building geometry or below the
    // zone's actual floor).
    if (body.onGround) body._lastGrounded.copy(body._position);

    // Safety net: never end up below the countryside outside any zone...
    if (!zoneDef) {
      const floorY = height(body._position.x, body._position.z) + capsule.height;
      if (body._position.y < floorY - 0.5) {
        body._position.y = floorY;
        body._velocity.y = 0;
        body.onGround = true;
        body._lastGrounded.copy(body._position);
      }
    }
    // ...and never fall into the void, anywhere: recover to the last grounded spot.
    if (body._position.y < VOID_Y) {
      body._position.copy(body._lastGrounded);
      body._velocity.set(0, 0, 0);
      body.groundSpeed = 0;
      body.onGround = true;
    }
  }

  function createBody(name, feet) {
    const position = new THREE.Vector3(feet.x, feet.y + capsule.height, feet.z);
    const velocity = new THREE.Vector3(0, 0, 0);
    const body = {
      name,
      yaw: 0,
      onGround: false,
      moving: false,
      groundSpeed: 0, // metres per second actually travelled over the ground, set by stepBody
      _position: position,
      _velocity: velocity,
      _lastGrounded: position.clone(), // best guess until the body actually lands somewhere
      _moveX: 0,
      _moveZ: 0,
      _jump: false,
      feet() {
        return { x: position.x, y: position.y - capsule.height, z: position.z };
      },
      setMove(vx, vz) {
        body._moveX = vx;
        body._moveZ = vz;
        body.moving = vx * vx + vz * vz > 1e-6;
      },
      setJump(j) {
        body._jump = !!j;
      },
      face(x, z) {
        body.yaw = Math.atan2(position.x - x, position.z - z);
      },
    };
    return body;
  }

  const raycaster = new THREE.Raycaster();
  raycaster.firstHitOnly = true;
  const _from = new THREE.Vector3();
  const _to = new THREE.Vector3();
  const _dir = new THREE.Vector3();

  const world = {
    manifest,
    agents,
    // Puts an agent's body somewhere else at once (feet at `feet`), standing still.
    placeAgent(name, feet) {
      const body = agents.get(name);
      if (!body) return false;
      body._position.set(feet.x, feet.y + capsule.height, feet.z);
      body._velocity.set(0, 0, 0);
      body._lastGrounded.copy(body._position);
      body.groundSpeed = 0;
      body.setMove(0, 0);
      return true;
    },
    height,
    // Additive, not part of the fixed [W1] contract: lets a caller (main.js) hand this same
    // terrain mesh to createNavigation({ terrain: world.terrain }) so navigation.js doesn't build
    // and BVH-index a second ~87 MB copy of the terrain soup for the whole process lifetime.
    terrain: { mesh: terrainMesh, height },

    get player() {
      return playerState;
    },

    // Resolves once terrain (already built above) + every zone currently wanted by an agent or
    // the player has finished loading, and the CharacterController (if not injected) has resolved.
    async ready() {
      refreshZones();
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const points = collectPoints();
        let pending = false;
        for (const rec of zoneRecords.values()) {
          let minD = Infinity;
          for (const p of points) {
            const d = rectDist(rec.def.rect, p.x, p.z);
            if (d < minD) minD = d;
          }
          // 'failed' counts as settled, not pending -- a zone whose collider can't load (e.g. a
          // missing .col.glb) would otherwise keep ready() waiting forever, stuck behind its own
          // retry backoff.
          if (minD < ZONE_LOAD_DIST && rec.state !== 'ready' && rec.state !== 'failed') {
            pending = true;
            break;
          }
        }
        if (!pending) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // If no controller was injected and the lazy import of characterController.js failed,
      // activeController stays null and every agent would otherwise be held in place forever
      // with no error anywhere -- a silent frozen world instead of a loud startup failure.
      if (!(await controllerReady)) throw new Error('CharacterController unavailable');
    },

    getColliders,
    addCollider(mesh) {
      extraColliders.add(mesh);
    },
    removeCollider(mesh) {
      extraColliders.delete(mesh);
    },

    zoneAt,
    zoneByName,

    // Idempotent: returns the existing body unchanged if `name` is already spawned, rather than
    // throwing. main.js spawns agents up front (navmesh-snapped, spread out); the agent runtime
    // also calls addAgent for each profile it starts, only checking its own private map -- without
    // this, that second call would throw and crash startup. Whichever call happens first wins the
    // spawn position.
    addAgent(name, feet) {
      const existing = agents.get(name);
      if (existing) return existing;
      const body = createBody(name, feet);
      agents.set(name, body);
      return body;
    },

    setPlayer(feet, yaw) {
      if (!feet) {
        playerState = null;
        return;
      }
      playerState = {
        feet: { x: feet.x, y: feet.y, z: feet.z },
        yaw: typeof yaw === 'number' ? yaw : playerState ? playerState.yaw : 0,
        connected: true,
      };
    },

    // Eye-to-eye raycast (1.6 m, both ends) against every resident collider, ignoring meshes
    // marked userData.seeThrough (glass: blocks movement, not sight).
    //
    // Raycast each collider's BVH directly with THREE.DoubleSide rather than going through
    // raycaster.intersectObjects() (which defers to mesh.raycast -> acceleratedRaycast, honouring
    // material.side). Zone .col.glb soups and thin built pieces are typically single-sided
    // FrontSide meshes, so a FrontSide-only raycast lets sight pass through a wall from its back
    // face -- lineOfSight(A, B) and lineOfSight(B, A) would disagree depending on which side of
    // the wall each point is on. All colliders here are already in world space (no mesh.matrix
    // transform needed).
    //
    // opts.ignorePieceId / opts.ignore (iterable of meshes) skip specific colliders. Needed when
    // `toFeet` is a built piece's own position: that point sits inside the piece's collider, so
    // without this a wall or stairs would block the view of itself.
    lineOfSight(fromFeet, toFeet, opts = null) {
      const ignorePieceId = opts && opts.ignorePieceId != null ? opts.ignorePieceId : null;
      const ignoreSet = opts && opts.ignore ? new Set(opts.ignore) : null;
      _from.set(fromFeet.x, fromFeet.y + EYE_HEIGHT, fromFeet.z);
      _to.set(toFeet.x, toFeet.y + EYE_HEIGHT, toFeet.z);
      const dist = _from.distanceTo(_to);
      if (dist < 0.1) return true;
      _dir.copy(_to).sub(_from).divideScalar(dist);
      const ray = new THREE.Ray(_from, _dir);
      const maxDist = dist - 0.05;
      for (const m of getColliders()) {
        if (m.userData && m.userData.seeThrough) continue;
        if (ignoreSet && ignoreSet.has(m)) continue;
        if (ignorePieceId !== null && m.userData && m.userData.pieceId === ignorePieceId) continue;
        if (m.geometry && m.geometry.boundsTree) {
          const hit = m.geometry.boundsTree.raycastFirst(ray, THREE.DoubleSide, 0, maxDist);
          if (hit) return false;
        } else {
          // no BVH (shouldn't normally happen for a world collider): fall back to the slower
          // intersectObject path, still useful for a test double without a boundsTree.
          raycaster.set(_from, _dir);
          raycaster.near = 0;
          raycaster.far = maxDist;
          if (raycaster.intersectObject(m, false).length > 0) return false;
        }
      }
      return true;
    },

    step(dt) {
      refreshZones();
      for (const body of agents.values()) stepBody(body, dt);
    },

    on(event, fn) {
      emitter.on(event, fn);
    },
  };

  return world;
}
