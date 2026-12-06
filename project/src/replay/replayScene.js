// World state to THREE objects for the replay. Each call to apply(sample, t) makes the scene show the
// recorded world at time t: avatar bodies, pieces, homes, food and broken track walls. Everything is
// driven by the sample and by t in milliseconds of recorded time, never by the wall clock, so the same
// sample always gives the same picture.
import * as THREE from 'three';
import { createBody } from '../avatars/body.js';
import { createFeatures } from '../world/features.js';
import { createFeatureColliders } from '../world/featureColliders.js';

const DEG = Math.PI / 180;
const PIECE_BASE_COLOR = 0xc9b48a;
const HOME_UNOWNED_COLOR = 0x888888;
const BUILDING_OPACITY = 0.35; // a piece under construction is see-through, more so early on
const BUILDING_OPACITY_PER_PROGRESS = 0.4;

// Box sizes in metres, width (x) by height (y) by depth (z), for each piece kind the server builds.
const PIECE_BOX = {
  wall: [3, 3, 0.2],
  window: [3, 3, 0.2],
  floor: [3, 0.2, 3],
  roof: [3, 0.2, 3],
  door: [1.1, 2.2, 0.2],
  // A stairs wedge is approximated by a tilted block: 3 m across, 1.5 m rise.
  stairs: [3, 1.5, 3],
};
const PIECE_DEFAULT = [3, 3, 0.2];
const STAIRS_TILT = Math.atan2(1.5, 3);

// A stable colour for a name, so an agent's body and home marker share one hue across replays.
function colorForName(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return new THREE.Color().setHSL((h % 360) / 360, 0.6, 0.5);
}

function pieceGeometry(kind) {
  const [w, h, d] = PIECE_BOX[kind] || PIECE_DEFAULT;
  return new THREE.BoxGeometry(w, h, d);
}

// Later build stages are darker, so a finished piece reads as weathered rather than new.
function pieceColor(stage) {
  const darken = 1 - 0.1 * Math.min(Math.max(Number(stage) || 0, 0), 4);
  return new THREE.Color(PIECE_BASE_COLOR).multiplyScalar(darken);
}

function pieceHeight(kind) {
  return (PIECE_BOX[kind] || PIECE_DEFAULT)[1];
}


// Recordings made before the world measured real walking speed carry speed 0 for everyone, which
// freezes the walk stride. For those, the speed is estimated from how far the agent moved since the
// previous drawn frame. `track` is that agent's {t, x, z, speed} from the previous frame (or null).
// Returns { speed, anim, track }: the speed and animation to draw, and the track to keep.
export const ESTIMATE_MAX_GAP_MS = 6000;   // a longer gap is a seek, not normal playback
export const ESTIMATE_MIN_GAP_MS = 5;      // two draws this close tell nothing about speed
export const ESTIMATE_SMOOTHING = 0.8;     // weight of the previous estimate, so stops and starts ease
export const ESTIMATE_MAX_SPEED = 6;       // m/s, the fastest cadence the pose code uses
export const ESTIMATE_WALK_FROM = 0.5;     // m/s above which a standing pose becomes walking
const STRIDE_FIXABLE = new Set(['walk', 'talk', 'idle']);

export function drawnMotion(a, tMs, track) {
  const here = { t: tMs, x: a.x, z: a.z, speed: 0 };

  // A recording that has real speeds is trusted as it is.
  if (Number.isFinite(a.speed) && a.speed > 0.05) {
    return { speed: a.speed, anim: a.anim, track: { ...here, speed: a.speed, hasRealSpeed: true } };
  }

  // When playing a recording that has real speeds, stopping halts immediately rather than decaying.
  if (track?.hasRealSpeed && Number.isFinite(a.speed) && a.speed <= 0.05 && (a.anim === 'idle' || a.anim === 'talk')) {
    return { speed: 0, anim: a.anim, track: { ...here, speed: 0, hasRealSpeed: true } };
  }

  const gap = track ? tMs - track.t : NaN;
  const absGap = Math.abs(gap);

  // Initial draw or large seek
  if (!track || !Number.isFinite(absGap) || absGap > ESTIMATE_MAX_GAP_MS) {
    const isWalking = a.anim === 'walk' || a.anim === 'run';
    const naturalSpeed = isWalking ? (track?.speed > 0 ? track.speed : 2.5) : (a.speed || 0);
    const speed = (Number.isFinite(a.speed) && a.speed > 0.05) ? a.speed : naturalSpeed;
    here.speed = speed;
    return { speed, anim: a.anim, track: here };
  }

  // Very small gap: preserve existing estimate or natural walking pose
  if (absGap < ESTIMATE_MIN_GAP_MS) {
    const speed = track.speed > 0 ? track.speed : ((a.anim === 'walk' || a.anim === 'run') ? 2.5 : (a.speed || 0));
    const anim = speed > ESTIMATE_WALK_FROM && STRIDE_FIXABLE.has(a.anim) ? 'walk' : a.anim;
    return { speed, anim, track };
  }

  // Bidirectional displacement estimation using |gap|
  const dist = Math.hypot(a.x - track.x, a.z - track.z);
  const raw = Math.min(ESTIMATE_MAX_SPEED, (dist / absGap) * 1000);
  const speed = track.speed * ESTIMATE_SMOOTHING + raw * (1 - ESTIMATE_SMOOTHING);
  here.speed = speed;
  const anim = speed > ESTIMATE_WALK_FROM && STRIDE_FIXABLE.has(a.anim) ? 'walk' : a.anim;
  return { speed, anim, track: here };
}

export function createReplayScene({
  scene,
  layout,
  height,
  createBodyFn = createBody,
  characterBase = '/characters',
  quality = 'live',
  featuresFactory = createFeatures,
} = {}) {
  if (!scene) throw new Error('createReplayScene needs a THREE scene');

  const agentsRoot = new THREE.Group();
  agentsRoot.name = 'replay-agents';
  scene.add(agentsRoot);

  const piecesRoot = new THREE.Group();
  piecesRoot.name = 'replay-pieces';
  scene.add(piecesRoot);

  const homesRoot = new THREE.Group();
  homesRoot.name = 'replay-homes';
  scene.add(homesRoot);

  const bodies = new Map(); // agent name -> { body }
  const motionTracks = new Map(); // agent name -> the last drawn {t, x, z, speed}, for drawnMotion
  const pieceMeshes = new Map(); // piece id -> { mesh, kind }
  const homeMeshes = new Map(); // home id -> { mesh }
  const geometries = new Map(); // piece kind -> shared BufferGeometry
  const lastFood = new Map(); // food id -> stock last sent to the features
  const brokenApplied = new Set(); // track section ids currently marked broken

  const colliders = createFeatureColliders({ layout, height });
  const features = featuresFactory({ scene, layout, height, colliders });

  let homeGeometry = null;
  function coneGeometry() {
    if (!homeGeometry) homeGeometry = new THREE.ConeGeometry(0.4, 1.0, 8);
    return homeGeometry;
  }

  function geometryFor(kind) {
    if (!geometries.has(kind)) geometries.set(kind, pieceGeometry(kind));
    return geometries.get(kind);
  }

  function ensureBody(name) {
    let entry = bodies.get(name);
    if (!entry) {
      const color = '#' + colorForName(name).getHexString();
      const body = createBodyFn({ name, color, characterBase, quality });
      agentsRoot.add(body.group);
      entry = { body };
      bodies.set(name, entry);
    }
    return entry;
  }

  function syncPiece(p) {
    let entry = pieceMeshes.get(p.id);
    if (entry && entry.kind !== p.piece) {
      // A different kind of piece takes another shape; the old mesh is removed and rebuilt.
      piecesRoot.remove(entry.mesh);
      entry.mesh.material.dispose();
      pieceMeshes.delete(p.id);
      entry = null;
    }
    if (!entry) {
      const mesh = new THREE.Mesh(geometryFor(p.piece), new THREE.MeshStandardMaterial({ roughness: 0.9 }));
      mesh.name = `piece-${p.id}`;
      mesh.userData.pieceId = p.id;
      piecesRoot.add(mesh);
      entry = { mesh, kind: p.piece };
      pieceMeshes.set(p.id, entry);
    }
    const { mesh } = entry;
    const building = p.state === 'building';
    mesh.material.color.copy(pieceColor(p.stage));
    mesh.material.transparent = building;
    mesh.material.opacity = building ? BUILDING_OPACITY + BUILDING_OPACITY_PER_PROGRESS * (Number(p.progress) || 0) : 1;
    mesh.material.depthWrite = !building;
    // Stairs are tilted about their own x axis before the yaw, so the yaw is the outer rotation.
    mesh.rotation.order = 'YXZ';
    mesh.rotation.x = p.piece === 'stairs' ? -STAIRS_TILT : 0;
    mesh.rotation.y = (Number(p.rotation) || 0) * DEG;
    mesh.rotation.z = 0;
    mesh.position.set(p.x, p.y + pieceHeight(p.piece) / 2, p.z);
  }

  function removePiece(id) {
    const entry = pieceMeshes.get(id);
    if (!entry) return;
    piecesRoot.remove(entry.mesh);
    entry.mesh.material.dispose();
    pieceMeshes.delete(id);
  }

  function syncHome(h) {
    let entry = homeMeshes.get(h.id);
    if (!entry) {
      const mesh = new THREE.Mesh(coneGeometry(), new THREE.MeshStandardMaterial({ color: HOME_UNOWNED_COLOR }));
      mesh.name = `home-${h.id}`;
      mesh.userData.homeId = h.id;
      homesRoot.add(mesh);
      entry = { mesh, owner: undefined };
      homeMeshes.set(h.id, entry);
    }
    if (entry.owner !== h.owner) {
      entry.owner = h.owner;
      entry.mesh.material.color.set(h.owner ? colorForName(h.owner) : HOME_UNOWNED_COLOR);
    }
    entry.mesh.position.set(h.x, h.y + 0.5, h.z);
  }

  function removeHome(id) {
    const entry = homeMeshes.get(id);
    if (!entry) return;
    homesRoot.remove(entry.mesh);
    entry.mesh.material.dispose();
    homeMeshes.delete(id);
  }

  function syncFood(f) {
    if (lastFood.get(f.id) === f.stock) return;
    lastFood.set(f.id, f.stock);
    features.setFoodStock(f.id, f.stock);
  }

  function syncSections(sections) {
    const brokenNow = new Set();
    for (const s of sections) if (s.broken) brokenNow.add(s.id);
    for (const id of brokenNow) {
      if (!brokenApplied.has(id)) {
        features.markSectionBroken(id);
        brokenApplied.add(id);
      }
    }
    // Scrubbing back before a break un-breaks the section, so the wall is whole again there.
    for (const id of [...brokenApplied]) {
      if (!brokenNow.has(id)) {
        if (typeof features.restoreBroken === 'function') features.restoreBroken([id]);
        brokenApplied.delete(id);
      }
    }
  }

  // Shows the sample at tMs. Returns the agents as they were placed, for the camera and the overlays.
  function apply(sample, tMs) {
    const needsByName = new Map((sample.needs || []).map((n) => [n.name, n]));
    const seen = new Set();
    const agents = [];
    for (const a of sample.agents || []) {
      seen.add(a.name);
      const { body } = ensureBody(a.name);
      body.group.visible = true;
      body.group.position.set(a.x, a.y, a.z);
      body.group.rotation.y = a.yaw;
      // The phase and time come from the recording, never from the wall clock. An old recording with
      // speed 0 gets its speed estimated from the movement (see drawnMotion).
      const motion = drawnMotion(a, tMs, motionTracks.get(a.name) ?? null);
      motionTracks.set(a.name, motion.track);
      body.setPose({ anim: motion.anim, speed: motion.speed, t: tMs / 1000, phase: a.animPhase });
      const n = needsByName.get(a.name);
      agents.push({
        name: a.name,
        x: a.x,
        y: a.y,
        z: a.z,
        yaw: a.yaw,
        anim: a.anim,
        needs: n ? { h: n.hunger, t: n.thirst, e: n.energy } : null,
      });
    }
    for (const [name, entry] of bodies) {
      if (!seen.has(name)) entry.body.group.visible = false;
    }

    const pieceIds = new Set();
    for (const p of sample.pieces || []) {
      pieceIds.add(p.id);
      syncPiece(p);
    }
    for (const id of [...pieceMeshes.keys()]) if (!pieceIds.has(id)) removePiece(id);

    const homeIds = new Set();
    for (const h of sample.homes || []) {
      homeIds.add(h.id);
      syncHome(h);
    }
    for (const id of [...homeMeshes.keys()]) if (!homeIds.has(id)) removeHome(id);

    for (const f of sample.foods || []) syncFood(f);
    syncSections(sample.sections || []);
    features.setTime(tMs / 1000);

    return { agents };
  }

  function dispose() {
    for (const entry of bodies.values()) entry.body.dispose();
    bodies.clear();
    for (const id of [...pieceMeshes.keys()]) removePiece(id);
    for (const id of [...homeMeshes.keys()]) removeHome(id);
    for (const g of geometries.values()) g.dispose();
    geometries.clear();
    if (homeGeometry) homeGeometry.dispose();
    homeGeometry = null;
    agentsRoot.removeFromParent();
    piecesRoot.removeFromParent();
    homesRoot.removeFromParent();
    if (typeof features.dispose === 'function') features.dispose();
  }

  return { apply, dispose, features };
}
