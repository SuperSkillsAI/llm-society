// Renders the server's build pieces (shared/pieces.js shapes) and lets the human build/destroy
// with debug keys [S2]. Consumed by src/main.js (wired in later by the orchestrator -- see the
// integration notes at the bottom of this file for the exact lines it needs to add).
//
// Pure logic lives at the top (damage-stage tinting, build-ghost scale/opacity, the build-mode
// key reducer, and the structures-map message reducer) so test/structuresView.test.js can
// exercise it without THREE/DOM/a WebSocket. createStructuresView() itself is DOM/THREE-dependent
// glue and is hand-verified once main.js wires it in (same split as src/world/worldView.js and
// src/ui/chat.js).
//
// Collider convention (matches server/structures/structures.js's buildColliders() and
// server/world/loadCollider.js): a piece's *render* mesh is built from pieceGeometry() in
// piece-local space and positioned via group.position (rotation is already baked into the
// geometry by pieceGeometry/pieceBoxes, so no extra mesh rotation is applied). Its *collider*
// mesh(es) are built straight from pieceBoxes(piece, position, rotation) -- already world-space --
// because src/physics/characterController.js reads `collider.geometry.boundsTree` directly with
// no mesh-transform applied, exactly like the terrain/zone colliders in src/zones.js.
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MeshBVH } from 'three-mesh-bvh';
import { PIECE_TYPES, snapPlacement, pieceBoxes, pieceGeometry } from '../../shared/pieces.js';

const DEFAULT_DAMAGE_STAGES = 4; // mirrors server/config.js DAMAGE_STAGES; welcome.config overrides this at runtime
const MAX_BUILD_RAY = 12; // metres: build-mode crosshair reach, per the brief
const MAX_TARGET_RAY = 4; // metres: "looking at a built piece" reach outside build mode, per the brief
const DAMAGE_SEND_INTERVAL = 0.5; // seconds between damage pings while X is held, per the brief

// ---- pure: damage-stage visual mapping --------------------------------------------------------
// stage 0 = intact .. (maxStages-1) = about to collapse. Deterministic in `stage` alone so the
// caller can memoize one material (and one crack material) per stage instead of touching anything
// per frame. tint multiplies the piece's base color (1 = full color, darker as stage rises);
// crackOpacity is 0 while intact so no crack overlay is even added until something has actually
// been hit; jitter (small random position offset) only kicks in at the final stage ("chunks
// missing" per the brief), everything before that sits dead still.
export function stageAppearance(stage, maxStages = DEFAULT_DAMAGE_STAGES) {
  const clampedMax = Math.max(1, maxStages || 1);
  const s = Math.max(0, Math.min(clampedMax - 1, Math.round(stage) || 0));
  const t = clampedMax > 1 ? s / (clampedMax - 1) : 0; // 0 (intact) .. 1 (final stage)
  return {
    tint: 1 - 0.45 * t,
    crackOpacity: t <= 0 ? 0 : 0.25 + 0.65 * t,
    jitter: t >= 1 ? 0.05 : 0,
  };
}

// ---- pure: in-progress build ghost (grows + fades in over BUILD_SECONDS, driven by the
// server's piece.progress 0..1 -- no local timer needed) ---------------------------------------
export function ghostAppearance(progress) {
  const p = Math.max(0, Math.min(1, progress || 0));
  return { scale: 0.08 + 0.92 * p, opacity: 0.18 + 0.5 * p };
}

// ---- pure: build-mode key reducer --------------------------------------------------------------
// Returns the SAME object reference when a key has no effect (wrong mode, unknown code), so a
// caller can cheaply tell "did anything change" with `next !== prev`.
export const DEFAULT_BUILD_STATE = Object.freeze({ buildMode: false, pieceIndex: 0, rotation: 0 });

export function reduceKey(state, code, pieceTypes = PIECE_TYPES) {
  switch (code) {
    case 'KeyB':
      return { ...state, buildMode: !state.buildMode };
    case 'KeyQ':
      return state.buildMode
        ? { ...state, pieceIndex: (state.pieceIndex - 1 + pieceTypes.length) % pieceTypes.length }
        : state;
    case 'KeyE':
      return state.buildMode ? { ...state, pieceIndex: (state.pieceIndex + 1) % pieceTypes.length } : state;
    case 'KeyR':
      return state.buildMode ? { ...state, rotation: (state.rotation + 90) % 360 } : state;
    default:
      return state;
  }
}

// ---- pure: structures map reducer (welcome.structures + structure add/update/remove) ----------
// `map` is mutated in place (and returned) so the caller can keep one long-lived Map identity.
export function applyWelcomeStructures(map, list) {
  map.clear();
  for (const piece of list || []) if (piece && piece.id) map.set(piece.id, piece);
  return map;
}

export function applyStructureMessage(map, msg) {
  if (!msg || !msg.piece || !msg.piece.id) return map;
  if (msg.op === 'remove') map.delete(msg.piece.id);
  else map.set(msg.piece.id, msg.piece); // 'add' | 'update': replace wholesale, server is authoritative
  return map;
}

// ---- DOM/THREE-dependent rendering + input (not unit-tested directly) -------------------------

// Where a piece stands, as a string, so a change of position is noticed.
const posKey = (p) => `${p?.x}|${p?.y}|${p?.z}`;

const BASE_COLOR = {
  wall: 0x9a958c,
  floor: 0x8d897f,
  roof: 0x7d7870,
  stairs: 0x948f86,
  window: 0x9a958c, // frame color; the glass pane itself uses glassMaterialShared()
  door: 0x9a958c, // frame (pillars/lintel) is stone-ish, like a wall; the leaf (below) is wood
};
const GLASS_COLOR = 0x9fd0ef;
const CRACK_COLOR = 0xff5a3c;
const GHOST_COLOR = 0xbfe3ff;
const DOOR_LEAF_COLOR = 0x8a5a34;
// Mirrors shared/pieces.js's DOOR_W/DOOR_H, which aren't exported (used only internally there) --
// kept in sync by hand, same tolerance pieces.js's own header applies to GRID/LEVEL_SNAP.
const DOOR_LEAF_W = 1.1;
const DOOR_LEAF_H = 2.2;
const DOOR_LEAF_THICK = 0.08;
const BAR_W = 1.2; // progress-bar sprite width/height, world units
const BAR_H = 0.14;
const BAR_Y_OFFSET = 2.6; // metres above a building piece's position

// ---- shared material caches (module-level: one GL material per stage/kind, ever) --------------
const solidMatCache = new Map(); // `${piece}|${stage}` -> MeshStandardMaterial
const crackMatCache = new Map(); // stage -> LineBasicMaterial
let glassMat = null;
let doorLeafMat = null;
let ghostMatTemplate = null;
let barBgMat = null;
let barFgMat = null;
let previewMat = null;

function solidMaterialFor(piece, stage, maxStages) {
  const key = `${piece}|${stage}`;
  let mat = solidMatCache.get(key);
  if (mat) return mat;
  const { tint } = stageAppearance(stage, maxStages);
  const color = new THREE.Color(BASE_COLOR[piece] ?? 0x9a958c).multiplyScalar(tint);
  mat = new THREE.MeshStandardMaterial({ color, roughness: 0.92, metalness: 0.02 });
  solidMatCache.set(key, mat);
  return mat;
}

function crackMaterialFor(stage, maxStages) {
  let mat = crackMatCache.get(stage);
  if (mat) return mat;
  const { crackOpacity } = stageAppearance(stage, maxStages);
  mat = new THREE.LineBasicMaterial({ color: CRACK_COLOR, transparent: true, opacity: crackOpacity, depthWrite: false });
  crackMatCache.set(stage, mat);
  return mat;
}

function glassMaterialShared() {
  if (!glassMat) {
    glassMat = new THREE.MeshPhysicalMaterial({
      color: GLASS_COLOR, transparent: true, opacity: 0.35, roughness: 0.05, metalness: 0, depthWrite: false, side: THREE.DoubleSide,
    });
  }
  return glassMat;
}

function doorLeafMaterialShared() {
  if (!doorLeafMat) doorLeafMat = new THREE.MeshStandardMaterial({ color: DOOR_LEAF_COLOR, roughness: 0.8 });
  return doorLeafMat;
}

// Building-ghost pieces each get their OWN clone (opacity varies continuously per piece with its
// own progress, so it can't be a single shared instance) -- but the clone happens once per piece
// at creation, never per frame.
function ghostMaterialClone() {
  if (!ghostMatTemplate) ghostMatTemplate = new THREE.MeshStandardMaterial({ color: GHOST_COLOR, transparent: true, opacity: 0.2, depthWrite: false });
  return ghostMatTemplate.clone();
}

function barBgMaterialShared() {
  if (!barBgMat) barBgMat = new THREE.SpriteMaterial({ color: 0x14181f, opacity: 0.55, transparent: true, depthTest: false });
  return barBgMat;
}
function barFgMaterialShared() {
  if (!barFgMat) barFgMat = new THREE.SpriteMaterial({ color: 0x7be07b, opacity: 0.95, transparent: true, depthTest: false });
  return barFgMat;
}
function previewMaterialShared() {
  if (!previewMat) previewMat = new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: true, opacity: 0.35, depthWrite: false });
  return previewMat;
}

function updateBar(fg, progress) {
  const p = Math.max(0, Math.min(1, progress || 0));
  fg.scale.set(Math.max(0.0001, BAR_W * p), BAR_H, 1);
}

function makeBar(position) {
  const bg = new THREE.Sprite(barBgMaterialShared());
  bg.center.set(0, 0.5);
  bg.scale.set(BAR_W, BAR_H, 1);
  bg.position.set(position.x, position.y + BAR_Y_OFFSET, position.z);
  const fg = new THREE.Sprite(barFgMaterialShared());
  fg.center.set(0, 0.5);
  fg.position.copy(bg.position);
  fg.renderOrder = 1;
  return { bg, fg };
}

// Deterministic 0..1 hash of a string -- used for the final-stage jitter offset so it's stable
// per piece (no per-frame randomness/allocation) instead of visibly vibrating.
function hash01(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return (h % 1009) / 1009;
}

function applyJitter(mesh, pieceId, stage, maxStages, crack = null) {
  const { jitter } = stageAppearance(stage, maxStages);
  let x = 0;
  let z = 0;
  if (jitter) {
    const angle = hash01(pieceId) * Math.PI * 2;
    const r = jitter * (0.5 + 0.5 * hash01(pieceId + '_r'));
    x = Math.cos(angle) * r;
    z = Math.sin(angle) * r;
  }
  mesh.position.set(x, 0, z);
  crack?.position.set(x, 0, z); // crack lines ride along with the shifted mesh
}

// A decorative-only (no collider) door leaf shown open, hinged at one edge of the opening and
// swung in by a fixed angle. `rotation` picks which local axis the wall (and so the opening) runs
// along, same convention as shared/pieces.js's wallBoxes (alongX for rotation 0/180).
function buildDoorLeaf(rotation) {
  const alongX = rotation === 0 || rotation === 180;
  const geo = alongX
    ? new THREE.BoxGeometry(DOOR_LEAF_W, DOOR_LEAF_H, DOOR_LEAF_THICK)
    : new THREE.BoxGeometry(DOOR_LEAF_THICK, DOOR_LEAF_H, DOOR_LEAF_W);
  geo.translate(alongX ? DOOR_LEAF_W / 2 : 0, DOOR_LEAF_H / 2, alongX ? 0 : DOOR_LEAF_W / 2);
  const mesh = new THREE.Mesh(geo, doorLeafMaterialShared());
  const hinge = new THREE.Group();
  hinge.position.set(alongX ? -DOOR_LEAF_W / 2 : 0, 0, alongX ? 0 : -DOOR_LEAF_W / 2);
  hinge.rotation.y = -Math.PI * 0.42; // ~75deg open
  hinge.add(mesh);
  return hinge;
}

// box bounds ({min:[x,y,z], max:[x,y,z]}) -> a world-space BoxGeometry. Local copy of
// shared/pieces.js's unexported boxGeometryFromBounds -- only used here to turn pieceBoxes()'s
// WORLD-SPACE boxes straight into a collider geometry (pieceGeometry can't be reused for this: it
// always builds in piece-LOCAL space).
function boxGeometryFromBounds(min, max) {
  const g = new THREE.BoxGeometry(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  g.translate((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  return g;
}

function makeColliderMesh(boxes, pieceId, seeThrough) {
  const geoms = boxes.map((b) => boxGeometryFromBounds(b.min, b.max));
  const geo = geoms.length > 1 ? mergeGeometries(geoms) : geoms[0];
  geo.boundsTree = new MeshBVH(geo, { maxLeafTris: 10 });
  geo.computeBoundingBox();
  const mesh = new THREE.Mesh(geo);
  mesh.userData = { pieceId, seeThrough: !!seeThrough };
  return mesh;
}

// Raw BVH raycast against a list of collider meshes (same technique as
// src/physics/characterController.js's raycastDown -- geometry.boundsTree.raycastFirst directly,
// no THREE.Raycaster/prototype patch needed). Returns { mesh, point, distance } for the closest
// hit within maxDist, or null.
const _ray = new THREE.Ray();
function raycastMeshes(origin, direction, maxDist, meshes) {
  _ray.origin.copy(origin);
  _ray.direction.copy(direction).normalize();
  let best = null;
  for (const mesh of meshes) {
    const geo = mesh?.geometry;
    if (!geo || !geo.boundsTree) continue;
    const hit = geo.boundsTree.raycastFirst(_ray, THREE.DoubleSide, 0, maxDist);
    if (hit && (!best || hit.distance < best.distance)) best = { mesh, point: hit.point, distance: hit.distance };
  }
  return best;
}

function disposeMesh(mesh) {
  if (!mesh) return;
  mesh.geometry?.dispose();
}

function disposeRenderState(rs) {
  if (rs.kind === 'built') {
    rs.group.parent?.remove(rs.group);
    disposeMesh(rs.mesh);
    if (rs.crack) disposeMesh(rs.crack);
    rs.leaf?.children[0]?.geometry.dispose(); // door leaf is a per-piece BoxGeometry (material is shared)
    disposeMesh(rs.collSolid);
    disposeMesh(rs.collGlass);
  } else {
    rs.mesh.parent?.remove(rs.mesh);
    disposeMesh(rs.mesh);
    rs.mesh.material[0]?.dispose?.(); // per-piece ghost clone (see ghostMaterialClone) -- not shared
    rs.bg.parent?.remove(rs.bg);
    rs.fg.parent?.remove(rs.fg);
    // bg/fg sprite materials are module-level shared instances (barBgMaterialShared/
    // barFgMaterialShared) -- never disposed here.
  }
}

// createStructuresView({ scene, camera, client, getPlayerFeet, getYaw, getSceneColliders, showHints }) ->
// view. See CW server contracts (structuresView.js [S2]).
// showHints: false in ghost (watch-only) mode, where the build and walking keys do not apply, so the
// "B: build mode" hint is never created.
export function createStructuresView({ scene, camera, client, getPlayerFeet, getYaw, getSceneColliders, showHints = true } = {}) {
  const structures = new Map(); // id -> Piece (server truth, straight from welcome/structure messages)
  const renderState = new Map(); // id -> { kind:'built'|'building', ... } (see createBuiltVisual/createBuildingVisual)
  let collidersCache = []; // built pieces' solid+glass meshes; rebuilt only on add/remove (not every frame)
  let config = { PIECE_TYPES, DAMAGE_STAGES: DEFAULT_DAMAGE_STAGES };

  let buildState = { ...DEFAULT_BUILD_STATE };
  let currentTarget = null; // the built Piece under the crosshair (outside build mode), or null
  let lastPlacement = null; // last snapPlacement() result the build-mode ghost sat at, or null

  let damageHeld = false;
  let damageAcc = 0;
  let lastDamageTargetId = null;

  let visible = true;
  const rootGroup = scene ? new THREE.Group() : null;
  if (rootGroup) {
    rootGroup.name = 'live-structures';
    scene.add(rootGroup);
  }

  const hasDom = typeof document !== 'undefined';
  const previewGeoCache = new Map(); // `${piece}|${rotation}` -> BufferGeometry (rebuilt only when either changes)
  let previewMesh = null;
  const _camDir = new THREE.Vector3();

  // ---- collider rebuild (only on structure add/remove -- "update instantly" per the brief) ----
  function rebuildColliderCache() {
    const next = [];
    for (const rs of renderState.values()) {
      if (rs.kind !== 'built') continue;
      if (rs.collSolid) next.push(rs.collSolid);
      if (rs.collGlass) next.push(rs.collGlass);
    }
    collidersCache = next;
  }

  // ---- built-piece visuals ----
  function createBuiltVisual(piece) {
    const group = new THREE.Group();
    group.position.set(piece.position.x, piece.position.y, piece.position.z);

    const geo = pieceGeometry(piece.piece, piece.rotation);
    const stage = piece.stage || 0;
    const mesh = new THREE.Mesh(geo, [solidMaterialFor(piece.piece, stage, config.DAMAGE_STAGES), glassMaterialShared()]);
    applyJitter(mesh, piece.id, stage, config.DAMAGE_STAGES);
    group.add(mesh);

    let crack = null;
    if (stageAppearance(stage, config.DAMAGE_STAGES).crackOpacity > 0) {
      crack = new THREE.LineSegments(new THREE.EdgesGeometry(geo), crackMaterialFor(stage, config.DAMAGE_STAGES));
      group.add(crack);
      applyJitter(mesh, piece.id, stage, config.DAMAGE_STAGES, crack);
    }

    let leaf = null;
    if (piece.piece === 'door') {
      leaf = buildDoorLeaf(piece.rotation);
      group.add(leaf);
    }

    (rootGroup || scene)?.add(group);

    const boxes = pieceBoxes(piece.piece, piece.position, piece.rotation);
    const solidBoxes = boxes.filter((b) => b.kind === 'solid');
    const glassBoxes = boxes.filter((b) => b.kind === 'glass');
    const collSolid = solidBoxes.length ? makeColliderMesh(solidBoxes, piece.id, false) : null;
    const collGlass = glassBoxes.length ? makeColliderMesh(glassBoxes, piece.id, true) : null;

    return { kind: 'built', pieceType: piece.piece, rotation: piece.rotation, stage, group, mesh, crack, leaf, collSolid, collGlass };
  }

  function refreshBuiltVisual(rs, piece) {
    const stage = piece.stage || 0;
    if (stage === rs.stage) return;
    rs.stage = stage;
    rs.mesh.material[0] = solidMaterialFor(piece.piece, stage, config.DAMAGE_STAGES);
    const wantCrack = stageAppearance(stage, config.DAMAGE_STAGES).crackOpacity > 0;
    if (wantCrack) {
      const mat = crackMaterialFor(stage, config.DAMAGE_STAGES);
      if (!rs.crack) {
        rs.crack = new THREE.LineSegments(new THREE.EdgesGeometry(rs.mesh.geometry), mat);
        rs.group.add(rs.crack);
      } else {
        rs.crack.material = mat;
      }
    } else if (rs.crack) {
      rs.group.remove(rs.crack);
      disposeMesh(rs.crack);
      rs.crack = null;
    }
    applyJitter(rs.mesh, piece.id, stage, config.DAMAGE_STAGES, rs.crack);
  }

  // ---- in-progress ("building") ghost visuals ----
  function createBuildingVisual(piece) {
    const geo = pieceGeometry(piece.piece, piece.rotation);
    const mat = ghostMaterialClone();
    const mesh = new THREE.Mesh(geo, [mat, mat]);
    mesh.position.set(piece.position.x, piece.position.y, piece.position.z);
    const { scale, opacity } = ghostAppearance(piece.progress);
    mesh.scale.setScalar(scale);
    mat.opacity = opacity;
    (rootGroup || scene)?.add(mesh);

    const { bg, fg } = makeBar(piece.position);
    updateBar(fg, piece.progress);
    (rootGroup || scene)?.add(bg, fg);

    return { kind: 'building', pieceType: piece.piece, rotation: piece.rotation, mesh, bg, fg };
  }

  function refreshBuildingVisual(rs, piece) {
    const { scale, opacity } = ghostAppearance(piece.progress);
    rs.mesh.scale.setScalar(scale);
    rs.mesh.material[0].opacity = opacity;
    updateBar(rs.fg, piece.progress);
  }

  // ---- reconcile renderState with the `structures` map (add/remove/kind-or-shape change) ----
  function syncStructures() {
    let collidersChanged = false;
    for (const [id, rs] of [...renderState]) {
      if (!structures.has(id)) {
        disposeRenderState(rs);
        renderState.delete(id);
        if (rs.kind === 'built') collidersChanged = true;
      }
    }
    for (const [id, piece] of structures) {
      const wantKind = piece.state === 'built' ? 'built' : 'building';
      const rs = renderState.get(id);
      // A moved piece is redrawn too (the server can move one, e.g. lifting a buried wall onto the ground).
      const at = posKey(piece.position);
      if (!rs || rs.kind !== wantKind || rs.pieceType !== piece.piece || rs.rotation !== piece.rotation || rs.at !== at) {
        if (rs) disposeRenderState(rs);
        const next = wantKind === 'built' ? createBuiltVisual(piece) : createBuildingVisual(piece);
        next.at = at;
        renderState.set(id, next);
        if (wantKind === 'built' || (rs && rs.kind === 'built')) collidersChanged = true;
      }
    }
    if (collidersChanged) rebuildColliderCache();
  }

  function onWelcome(msg) {
    if (msg?.config) config = { PIECE_TYPES, DAMAGE_STAGES: DEFAULT_DAMAGE_STAGES, ...msg.config };
    applyWelcomeStructures(structures, msg?.structures);
    syncStructures();
  }
  function onStructureMsg(msg) {
    applyStructureMessage(structures, msg);
    syncStructures();
  }
  const offWelcome = client?.on?.('welcome', onWelcome);
  const offStructure = client?.on?.('structure', onStructureMsg);

  // ---- build-mode crosshair preview ----
  function ensurePreviewMesh() {
    if (previewMesh) return previewMesh;
    previewMesh = new THREE.Mesh(new THREE.BufferGeometry(), [previewMaterialShared(), previewMaterialShared()]);
    previewMesh.visible = false;
    (rootGroup || scene)?.add(previewMesh);
    return previewMesh;
  }
  function previewGeometryFor(pieceType, rotation) {
    const key = `${pieceType}|${rotation}`;
    let g = previewGeoCache.get(key);
    if (!g) {
      g = pieceGeometry(pieceType, rotation);
      previewGeoCache.set(key, g);
    }
    return g;
  }
  function updateBuildPreview() {
    const mesh = ensurePreviewMesh();
    if (!camera) {
      mesh.visible = false;
      lastPlacement = null;
      return;
    }
    camera.getWorldDirection(_camDir);
    const meshes = [...(getSceneColliders?.() || []), ...collidersCache];
    const hit = raycastMeshes(camera.position, _camDir, MAX_BUILD_RAY, meshes);
    if (!hit) {
      mesh.visible = false;
      lastPlacement = null;
      return;
    }
    const pieceType = config.PIECE_TYPES[buildState.pieceIndex];
    const placement = snapPlacement(pieceType, hit.point, buildState.rotation);
    mesh.geometry = previewGeometryFor(pieceType, placement.rotation);
    mesh.position.set(placement.position.x, placement.position.y, placement.position.z);
    mesh.visible = true;
    lastPlacement = placement;
  }
  function hideBuildPreview() {
    if (previewMesh) previewMesh.visible = false;
    lastPlacement = null;
  }

  // ---- outside build mode: "looking at a built piece" + hold-X damage ----
  function updateDamageTarget() {
    if (!camera) {
      currentTarget = null;
      return;
    }
    camera.getWorldDirection(_camDir);
    const hit = raycastMeshes(camera.position, _camDir, MAX_TARGET_RAY, collidersCache);
    currentTarget = hit ? structures.get(hit.mesh.userData.pieceId) || null : null;
  }
  function stopDamage() {
    if (lastDamageTargetId) client?.send?.({ type: 'damage', target_id: lastDamageTargetId, active: false });
    lastDamageTargetId = null;
    damageAcc = 0;
  }
  function updateDamageLoop(dt) {
    if (!damageHeld) {
      if (lastDamageTargetId) stopDamage();
      return;
    }
    if (!currentTarget) {
      if (lastDamageTargetId) stopDamage();
      return;
    }
    damageAcc += dt;
    if (lastDamageTargetId !== currentTarget.id || damageAcc >= DAMAGE_SEND_INTERVAL) {
      if (lastDamageTargetId && lastDamageTargetId !== currentTarget.id) {
        client?.send?.({ type: 'damage', target_id: lastDamageTargetId, active: false });
      }
      client?.send?.({ type: 'damage', target_id: currentTarget.id, active: true });
      lastDamageTargetId = currentTarget.id;
      damageAcc = 0;
    }
  }

  // ---- HUD ----
  let hudEl = null;
  if (hasDom) {
    hudEl = document.createElement('div');
    hudEl.style.cssText =
      'position:fixed;left:50%;bottom:92px;transform:translateX(-50%);text-align:center;white-space:pre;' +
      'font:12px -apple-system,sans-serif;color:#fff;text-shadow:0 1px 4px rgba(0,0,0,.8);pointer-events:none;';
    document.body.appendChild(hudEl);
  }
  let hintsOn = showHints;   // the hints can be switched on later, e.g. while a person drives a body
  function updateHud() {
    if (!hudEl) return;
    hudEl.style.display = hintsOn ? '' : 'none';
    if (!hintsOn) return;
    const pieceType = config.PIECE_TYPES[buildState.pieceIndex] ?? '?';
    let text = buildState.buildMode
      ? `BUILD MODE  [${pieceType}]  rot ${buildState.rotation}°   Q/E piece · R rotate · click place · B exit`
      : 'B: build mode';
    if (!buildState.buildMode && currentTarget) {
      const pct = Math.round((100 * Math.max(0, currentTarget.hp ?? 0)) / (currentTarget.maxHp || 1));
      text += `\n${currentTarget.piece} ${pct}% hp${damageHeld ? ' — damaging…' : ' — hold X to damage'}`;
    }
    hudEl.textContent = text;
  }

  // ---- input (self-contained, like src/ui/chat.js; bails out while a text field is focused so
  // chat typing is never hijacked -- main.js's own handler additionally skips its movement keys
  // via worldView.isTyping(), see the integration note at the bottom of this file) ----
  function isTextFieldFocused() {
    return hasDom && document.activeElement && document.activeElement.tagName === 'INPUT';
  }
  function onKeydown(e) {
    if (isTextFieldFocused()) return;
    if (e.code === 'KeyX') {
      if (!buildState.buildMode) {
        damageHeld = true;
        e.preventDefault();
      }
      return;
    }
    const next = reduceKey(buildState, e.code, config.PIECE_TYPES);
    if (next === buildState) return;
    e.preventDefault();
    if (!buildState.buildMode && next.buildMode) {
      damageHeld = false;
      stopDamage();
      hideBuildPreview();
    }
    if (buildState.buildMode && !next.buildMode) hideBuildPreview();
    buildState = next;
  }
  function onKeyup(e) {
    if (e.code === 'KeyX') {
      damageHeld = false;
      stopDamage();
    }
  }
  function onMousedown(e) {
    if (e.button !== 0 || !buildState.buildMode) return;
    if (hasDom && document.pointerLockElement == null) return; // first click only locks the pointer
    if (!lastPlacement) return;
    client?.send?.({ type: 'build', piece: lastPlacement.piece, position: lastPlacement.position, rotation: lastPlacement.rotation });
  }
  if (hasDom) {
    document.addEventListener('keydown', onKeydown);
    document.addEventListener('keyup', onKeyup);
    document.addEventListener('mousedown', onMousedown);
  }

  return {
    setVisible(val) {
      visible = !!val;
      if (rootGroup) rootGroup.visible = visible;
      if (hudEl) hudEl.style.display = visible ? '' : 'none';
    },
    update(dt) {
      if (!visible) return;
      // main.js sets camera.rotation each frame but matrixWorld only refreshes at render time, so
      // refresh it here or the crosshair ray would lag one frame behind the view.
      camera?.updateMatrixWorld();
      if (buildState.buildMode) {
        currentTarget = null;
        updateBuildPreview();
      } else {
        hideBuildPreview();
        updateDamageTarget();
        updateDamageLoop(dt);
      }
      for (const [id, rs] of renderState) {
        const piece = structures.get(id);
        if (!piece) continue;
        if (rs.kind === 'building') refreshBuildingVisual(rs, piece);
        else refreshBuiltVisual(rs, piece);
      }
      updateHud();
    },
    // built pieces' solid+glass BVH meshes, for the player CharacterController (getColliders()).
    colliders() {
      return collidersCache;
    },
    isBuildMode() {
      return buildState.buildMode;
    },
    setHintsVisible(on) {
      hintsOn = !!on;
      updateHud();
    },
    dispose() {
      if (hasDom) {
        document.removeEventListener('keydown', onKeydown);
        document.removeEventListener('keyup', onKeyup);
        document.removeEventListener('mousedown', onMousedown);
        hudEl?.remove();
      }
      offWelcome?.();
      offStructure?.();
      for (const rs of renderState.values()) disposeRenderState(rs);
      renderState.clear();
      collidersCache = [];
      if (previewMesh) previewMesh.parent?.remove(previewMesh);
      for (const g of previewGeoCache.values()) g.dispose();
      previewGeoCache.clear();
      rootGroup?.parent?.remove(rootGroup);
    },
  };
}

// getPlayerFeet/getYaw are accepted for contract-shape compatibility (reach/HUD framing other
// agents' modules use the same way) but aren't needed by this module's own logic: the crosshair
// raycast uses the camera's world direction directly (which already encodes pitch+yaw, since
// src/main.js sets camera.rotation from both every frame), and all distance/reach gating the
// brief asks for (12m build reach, 4m damage reach) is just the ray's own hit distance -- the
// server is authoritative on BUILD_REACH/DESTROY_REACH regardless.

// ---- how src/main.js should call this (orchestrator wiring, not done in this file) ----
//
// import { createStructuresView } from './structures/structuresView.js';
// ... after `worldView` exists (src/world/worldView.js [W4]) ...
// const structuresView = createStructuresView({
//   scene, camera, client: worldView.client,
//   getPlayerFeet: () => ({ x: player.position.x, y: player.position.y - PLAYER_H, z: player.position.z }),
//   getYaw: () => yaw,
//   getSceneColliders: getColliders, // the existing () => [terrain, ...zones.colliders]
// });
// worldView.structures = structuresView; // so worldClient's 'structure'/'welcome' plumbing (if any) can see it
//
// // getColliders() must now also return built pieces, so the player's CharacterController
// // collides with them:
// function getColliders() { return [terrain, ...zones.colliders, ...structuresView.colliders()]; }
//
// // in frame(now), anywhere after zones.update()/before render -- order vs worldView.update(dt)
// // doesn't matter, they don't touch each other:
// structuresView.update(dt);
//
// // structuresView installs its own keydown/keyup/mousedown listeners (like src/ui/chat.js) and
// // already bails out on its own while an <input> (the chat box) is focused, so no extra guard
// // is required in main.js's existing keydown handler for THAT. The one thing worth adding there
// // is skipping movement/other game keys while either chat or build mode has the "foreground",
// // e.g.:
// //   if (worldView.isTyping()) return;             // existing worldView.js guidance
// //   if (structuresView.isBuildMode()) { /* optionally suppress W/A/S/D-driven camera recentre, etc. */ }
