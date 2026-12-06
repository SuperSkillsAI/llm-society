// Authoritative structure state: build progress, HP/destroy, colliders, navmesh rebuilds,
// persistence and the build/destroy action log. See CW/server contracts (structures.js [S1]).
//
// A piece moves through two phases:
//   'building' -> progress 0..1 over BUILD_SECONDS, no collider yet.
//   'built'     -> has a collider in world + navmesh; hp drains while damagers are active;
//                  hp <= 0 removes it (collider + navmesh + record).
//
// startBuild/startDamage/stopDamage are synchronous (return the result object directly, not a
// Promise) -- matches how server/net/wsServer.js calls them straight from a message handler.
// tick(dt) is async so a test can `await` it and see every build-completion/destroy-completion
// side effect (collider add/remove, navmesh rebuild, action log append) settled before asserting.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as THREE from 'three';
import { snapPlacement, pieceBoxes, PIECE_TYPES, GRID } from '../../shared/pieces.js';
import { meshFromSoup } from '../world/loadCollider.js';
import { DATA_DIR, ACTION_LOG, STRUCTURE_LOG, BUILD_SECONDS, DESTROY_SECONDS, DAMAGE_STAGES } from '../config.js';
import { renameWithRetry } from '../fsRetry.js';

const SAVE_DEBOUNCE_MS = 1000;
const SAVE_MAX_WAIT_MS = 5000; // a continuous stream of changes can't push the first unsaved change past this
const UPDATE_EMIT_MIN_MS = 200; // ~5 Hz cap on 'update' change events while building/damaged
const DAMAGER_TIMEOUT_MS = 1500; // a damager not re-asserted this long is dropped (see startDamage)
const GROUND_TOLERANCE = 12; // metres: how far position.y may sit from world.height() at build time

// maxHp = 100 * this table (default 1). NOTE: because hp drains at maxHp/DESTROY_SECONDS per
// damager-second (contract), the multiplier cancels out of the time-to-destroy -- maxHp/(maxHp/
// DESTROY_SECONDS) == DESTROY_SECONDS regardless of the multiplier. It only changes how "chunky"
// each hp point is (relevant if something other than stage ever reads hp directly); kept as a
// table because the brief allows it and it's free, but don't expect it to change destroy timing.
const HP_MULTIPLIER = { wall: 1, door: 0.8, window: 0.6, floor: 1.2, roof: 1.2, stairs: 1.3 };
function maxHpFor(piece) {
  return 100 * (HP_MULTIPLIER[piece] ?? 1);
}

function computeStage(hp, maxHp) {
  if (hp <= 0) return DAMAGE_STAGES - 1;
  const frac = 1 - hp / maxHp;
  return Math.min(DAMAGE_STAGES - 1, Math.max(0, Math.floor(frac * DAMAGE_STAGES)));
}

// Builds a closed triangulated box (12 tris) into shared position/index arrays, for meshFromSoup.
function pushBox(positions, indices, min, max) {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const base = positions.length / 3;
  positions.push(
    x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, // 0-3: z0 face
    x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, // 4-7: z1 face
  );
  const idx = [
    0, 1, 2, 0, 2, 3, // z0 (back)
    5, 4, 7, 5, 7, 6, // z1 (front)
    4, 0, 3, 4, 3, 7, // x0 (left)
    1, 5, 6, 1, 6, 2, // x1 (right)
    4, 5, 1, 4, 1, 0, // y0 (bottom)
    3, 2, 6, 3, 6, 7, // y1 (top)
  ];
  for (const i of idx) indices.push(base + i);
}

function boxSoup(boxes) {
  const positions = [];
  const indices = [];
  for (const b of boxes) pushBox(positions, indices, b.min, b.max);
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

// Builds world-space collider mesh(es) for a built piece: one 'solid' mesh (if any solid boxes)
// and one 'glass' mesh (if any glass boxes, e.g. a window pane), each with a BVH via meshFromSoup.
// Glass gets userData.seeThrough = true (blocks movement, not world.lineOfSight); both get
// userData.pieceId so a hit can be traced back to the structure that owns it.
function buildColliders(record) {
  const boxes = pieceBoxes(record.piece, record.position, record.rotation);
  const solidBoxes = boxes.filter((b) => b.kind === 'solid');
  const glassBoxes = boxes.filter((b) => b.kind === 'glass');
  const colliders = {};
  if (solidBoxes.length) {
    const { positions, indices } = boxSoup(solidBoxes);
    const mesh = meshFromSoup(positions, indices, `piece-${record.id}-solid`);
    mesh.userData = { pieceId: record.id };
    colliders.solid = mesh;
  }
  if (glassBoxes.length) {
    const { positions, indices } = boxSoup(glassBoxes);
    const mesh = meshFromSoup(positions, indices, `piece-${record.id}-glass`);
    mesh.userData = { pieceId: record.id, seeThrough: true };
    colliders.glass = mesh;
  }
  return colliders;
}

function unionBounds(colliders) {
  const box3 = new THREE.Box3();
  if (colliders?.solid) box3.union(colliders.solid.geometry.boundingBox);
  if (colliders?.glass) box3.union(colliders.glass.geometry.boundingBox);
  return box3;
}

// Greedily groups a list of Box3s into clusters whose 1m-expanded bounds overlap (the same margin
// rebuildNavAround itself applies), merging clusters that touch each other after growing until no
// more merges happen. Used on restore so pieces built in far-apart zones each get their own small
// nav rebuild instead of one rebuildArea spanning every built piece in the world (which would
// re-bake every tile in between and load every zone they touch -- a RAM/CPU hazard on an 8GB
// machine for a world that spans x -260..2230). Quadratic in the number of clusters, which is fine
// for the piece counts this world deals with.
function clusterBoxes(boxes) {
  const clusters = boxes.map((box) => ({ box: box.clone(), expanded: box.clone().expandByScalar(1) }));
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < clusters.length && !merged; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (!clusters[i].expanded.intersectsBox(clusters[j].expanded)) continue;
        clusters[i].box.union(clusters[j].box);
        clusters[i].expanded = clusters[i].box.clone().expandByScalar(1);
        clusters.splice(j, 1);
        merged = true;
        break;
      }
    }
  }
  return clusters.map((c) => c.box);
}

// Saved positions are already snapped, and for wall-like pieces that is the cell EDGE, which
// snapPlacement would treat as a point in the neighbouring cell for rot 180/270 (z=3 is cell 1,
// not cell 0). Undo the edge offset to get back a point inside the original cell first.
function cellCentreFor(piece, pos, rotation) {
  if (piece !== 'wall' && piece !== 'window' && piece !== 'door') return pos;
  const rot = (((Number(rotation) || 0) % 360) + 360) % 360;
  const half = GRID / 2;
  const out = { ...pos };
  // nearest-90 bucket, mirroring snapRotation's edge selection in pieces.js
  const r = Math.round(rot / 90) % 4;
  if (r === 0) out.z += half;
  else if (r === 1) out.x -= half;
  else if (r === 2) out.z -= half;
  else out.x += half;
  return out;
}

// Strips runtime-only fields (damagers map, collider meshes, emit/session bookkeeping) down to
// the Piece shape from the contract -- used for list()/get()/near() and for the persisted file.
function toPublic(record) {
  return {
    id: record.id,
    piece: record.piece,
    position: record.position,
    rotation: record.rotation,
    key: record.key,
    state: record.state,
    progress: record.progress,
    hp: record.hp,
    maxHp: record.maxHp,
    stage: record.stage,
    builtBy: record.builtBy,
    createdAt: record.createdAt,
  };
}

export function createStructures({
  world,
  nav,
  file = path.join(DATA_DIR, 'structures.json'),
  actionLog = STRUCTURE_LOG,
  now = Date.now,
} = {}) {
  if (!world) throw new Error('createStructures requires a world');
  if (!nav) throw new Error('createStructures requires a nav');

  const emitter = new EventEmitter();
  const pieces = new Map(); // id -> record
  const occupancy = new Map(); // snapPlacement key -> id

  let logChain = Promise.resolve(); // every action-log append runs through this one queue, so lines land in call order
  let logDirMade = false;
  let saveTimer = null;
  let dirtySince = null; // real-clock ms of the oldest change not yet written (for SAVE_MAX_WAIT_MS)
  let savePromise = Promise.resolve(); // chains doSave() calls so an older write can never finish after a newer one
  let saveCounter = 0; // disambiguates the temp filename when two saves land in the same millisecond (or under a fixed test clock)

  function emitChange(op, record) {
    emitter.emit('change', { op, piece: toPublic(record) });
  }

  // Fire-and-forget JSONL append (startBuild/startDamage/stopDamage must stay synchronous per
  // the contract). Appends are chained on logChain (never concurrent) so the file stays
  // chronological -- independent mkdir+appendFile calls could finish out of order. save() awaits
  // logChain to flush. `extra` merges in additional fields (used by completeDestroy to carry the
  // full damager list alongside the single-string `agent` the contract expects).
  function logAction(action, phase, record, by, extra = null) {
    const entry = {
      t: now(),
      world: 'combined',
      agent: by ?? null,
      action,
      phase,
      piece: record.piece,
      id: record.id,
      position: record.position,
      ...extra,
    };
    const line = JSON.stringify(entry) + '\n';
    logChain = logChain.then(async () => {
      try {
        if (!logDirMade) {
          await fs.mkdir(path.dirname(actionLog), { recursive: true });
          logDirMade = true;
        }
        await fs.appendFile(actionLog, line, 'utf8');
      } catch (err) {
        console.error('[structures] failed to append action log:', err.message);
      }
    });
    return logChain;
  }

  function maybeEmitUpdate(record, t) {
    if (t - record._lastEmit >= UPDATE_EMIT_MIN_MS) {
      record._lastEmit = t;
      emitChange('update', record);
    }
  }

  function addBuiltCollider(record) {
    const colliders = buildColliders(record);
    record._colliders = colliders;
    if (colliders.solid) world.addCollider(colliders.solid);
    if (colliders.glass) world.addCollider(colliders.glass);
    return colliders;
  }

  // Re-bakes every navmesh tile overlapping box3 (expanded 1 m, per the contract) from terrain +
  // zone colliders (nav.rebuildArea's own job) plus every currently-built piece's collider
  // mesh(es) whose bounds overlap that expanded box -- including the piece that triggered this.
  async function rebuildNavAround(box3) {
    const expanded = box3.clone().expandByScalar(1);
    const extraMeshes = [];
    for (const other of pieces.values()) {
      if (other.state !== 'built' || !other._colliders) continue;
      if (!expanded.intersectsBox(unionBounds(other._colliders))) continue;
      if (other._colliders.solid) extraMeshes.push(other._colliders.solid);
      if (other._colliders.glass) extraMeshes.push(other._colliders.glass);
    }
    await nav.rebuildArea(expanded, extraMeshes);
  }

  // nav.rebuildArea failures are swallowed (logged, not thrown): a bad navmesh rebuild should
  // degrade navigation only, never crash the world server. tick() calls this from inside
  // Promise.all(completions) with no surrounding try/catch of its own, and server/main.js calls
  // structures.tick(dt) from a plain setInterval with no .then/.catch, so an uncaught rejection
  // here would otherwise become an unhandled rejection that takes the whole Node process down.
  async function safeRebuildNavAround(box3) {
    try {
      await rebuildNavAround(box3);
    } catch (err) {
      console.error('[structures] nav rebuild failed:', err.message);
    }
  }

  async function completeBuild(record) {
    record.state = 'built';
    record.progress = 1;
    record.hp = record.maxHp;
    record.stage = 0;
    addBuiltCollider(record); // synchronous: world.addCollider has happened by the time we await below
    emitChange('update', record);
    logAction('build', 'completed', record, record.builtBy);
    await safeRebuildNavAround(unionBounds(record._colliders));
    scheduleSave();
  }

  async function completeDestroy(record) {
    pieces.delete(record.id);
    occupancy.delete(record.key);
    record.hp = 0;
    record.stage = DAMAGE_STAGES - 1;
    const bounds = record._colliders ? unionBounds(record._colliders) : null;
    if (record._colliders?.solid) world.removeCollider(record._colliders.solid);
    if (record._colliders?.glass) world.removeCollider(record._colliders.glass);
    emitChange('remove', record);
    const lastBy = record._lastDamagers && record._lastDamagers.length ? record._lastDamagers : [...record.damagers.keys()];
    // `agent` stays a single string (or null) per the contract; when more than one damager was
    // active, the full list rides along in `damagers` instead of overloading `agent` with an array.
    await logAction('destroy', 'completed', record, lastBy[0] ?? null, lastBy.length > 1 ? { damagers: lastBy } : null);
    if (bounds) await safeRebuildNavAround(bounds);
    scheduleSave();
  }

  // Debounced (SAVE_DEBOUNCE_MS after the last change) but with a max wait: while pieces are
  // continuously building/being damaged tick() calls this every frame, so a pure trailing debounce
  // would never fire. The delay shrinks so the oldest unsaved change is written within
  // SAVE_MAX_WAIT_MS (+ write time) even under nonstop activity -- the crash-safety bound.
  function scheduleSave() {
    const t = Date.now();
    if (dirtySince === null) dirtySince = t;
    const delay = Math.max(0, Math.min(SAVE_DEBOUNCE_MS, dirtySince + SAVE_MAX_WAIT_MS - t));
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      dirtySince = null;
      queueSave().catch((err) => console.error('[structures] save failed:', err.message));
    }, delay);
    saveTimer.unref?.(); // never keep the process alive just for a pending save
  }

  // Chains onto the previous save rather than firing doSave() directly, so two saves close
  // together (or a fixed clock in tests) can't race: a write that started later always finishes
  // and renames later too, instead of possibly landing on disk before an earlier-started one.
  function queueSave() {
    savePromise = savePromise.then(doSave, doSave); // run doSave regardless of whether the previous save succeeded
    return savePromise;
  }

  async function doSave() {
    const data = JSON.stringify(Array.from(pieces.values()).map(toPublic), null, 2);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${now()}-${saveCounter++}`;
    await fs.writeFile(tmp, data, 'utf8');
    await renameWithRetry(tmp, file);
  }

  // Load persisted pieces, if any. Built pieces get their collider re-added (world.addCollider)
  // and are grouped into nearby clusters (clusterBoxes) for the navmesh rebuild at the end, one
  // rebuildArea call per cluster -- NOT one rebuildArea spanning every built piece in the world,
  // which would re-bake every tile between two far-apart zones and load every zone mesh in between.
  // 'building' pieces RESUME from their saved progress rather than completing instantly or
  // restarting from 0 -- tick() just keeps advancing progress next time it runs.
  // Never rejects: a failed restore is logged and ready() still resolves (server/main.js awaits it).
  const loadReady = (async () => {
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      return; // no persisted file yet
    }
    let arr;
    try {
      arr = JSON.parse(raw);
    } catch (err) {
      console.error(`[structures] failed to parse ${file}:`, err.message);
      return;
    }
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      // One bad record must never take down the rest (or the whole world server): validate, then
      // guard the collider build, and skip + log whatever doesn't hold up.
      try {
        if (!item || typeof item.id !== 'string' || !PIECE_TYPES.includes(item.piece)) continue;
        const pos = item.position;
        if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
          console.error(`[structures] skipping saved piece ${item.id}: invalid position`);
          continue;
        }
        // Recompute the snapped placement/key rather than trusting the file (same code path as a
        // fresh build, so a hand-edited or older-version file can't desync occupancy).
        let snapped = snapPlacement(item.piece, cellCentreFor(item.piece, pos, item.rotation), item.rotation);
        snapped = onGround(snapped);
        if (pieces.has(item.id) || occupancy.has(snapped.key)) {
          console.error(`[structures] skipping saved piece ${item.id}: duplicate id or occupied slot`);
          continue;
        }
        const maxHp = typeof item.maxHp === 'number' ? item.maxHp : maxHpFor(item.piece);
        const record = {
          id: item.id,
          piece: item.piece,
          position: snapped.position,
          rotation: snapped.rotation,
          key: snapped.key,
          state: item.state === 'built' ? 'built' : 'building',
          progress: typeof item.progress === 'number' ? item.progress : item.state === 'built' ? 1 : 0,
          hp: typeof item.hp === 'number' ? item.hp : item.state === 'built' ? maxHp : 0,
          maxHp,
          stage: typeof item.stage === 'number' ? item.stage : 0,
          builtBy: item.builtBy ?? null,
          createdAt: typeof item.createdAt === 'number' ? item.createdAt : now(),
          damagers: new Map(),
          _destroySessionActive: false,
          _lastDamagers: [],
          _lastEmit: 0,
          _colliders: null,
        };
        if (record.state === 'built') addBuiltCollider(record);
        pieces.set(record.id, record);
        occupancy.set(record.key, record.id);
      } catch (err) {
        console.error(`[structures] skipping saved piece ${item?.id}:`, err.message);
      }
    }
    const builtRecords = Array.from(pieces.values()).filter((r) => r.state === 'built' && r._colliders);
    if (builtRecords.length) {
      const clusters = clusterBoxes(builtRecords.map((r) => unionBounds(r._colliders)));
      for (const box3 of clusters) await safeRebuildNavAround(box3); // sequential: each only re-bakes tiles that actually contain pieces
    }
  })().catch((err) => console.error('[structures] failed to restore', file, err.message));

  // A piece meant for ground level (asked for below the ground, or less than 1 m above it) starts ON the
  // ground: its base goes to the lowest ground under its footprint, so on a slope nothing floats and only
  // the uphill end sits a little into the ground. Upper-floor pieces (1 m or more up) keep their height.
  // Without this, an agent asking for y = 0 on a hill got walls buried under the surface.
  function groundedY(snapped) {
    if (typeof world.height !== 'function') return snapped.position.y;
    const { x, y, z } = snapped.position;
    const half = GRID / 2;
    const edge = snapped.piece === 'wall' || snapped.piece === 'window' || snapped.piece === 'door';
    const pts = edge
      ? (snapped.rotation % 180 === 0 ? [[x, z], [x - half, z], [x + half, z]] : [[x, z], [x, z - half], [x, z + half]])
      : [[x, z], [x - half, z - half], [x + half, z - half], [x - half, z + half], [x + half, z + half]];
    const grounds = pts.map(([px, pz]) => world.height(px, pz)).filter(Number.isFinite);
    if (!grounds.length) return y;
    const ground = Math.min(...grounds);
    return y < ground + 1 ? ground : y;
  }

  // The placement with its base on the ground, and its occupancy key worked out from that final height, so
  // two pieces that both end up on the ground in the same slot count as the same slot.
  function onGround(snapped) {
    const y = groundedY(snapped);
    if (y === snapped.position.y) return snapped;
    // Re-snap from the cell centre: a wall's position is its cell EDGE, which snaps into the neighbouring
    // cell for some rotations (that bug moved walls 3 m on every restart).
    const re = snapPlacement(snapped.piece, cellCentreFor(snapped.piece, { ...snapped.position, y }, snapped.rotation), snapped.rotation);
    return { ...re, position: { ...re.position, y } };
  }

  function validatePlacement(piece, position, rotation) {
    if (!PIECE_TYPES.includes(piece)) return { error: `unknown piece type "${piece}"` };
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y) || !Number.isFinite(position.z)) {
      return { error: 'position must be {x,y,z} finite numbers' };
    }
    if (!Number.isFinite(Number(rotation))) return { error: 'rotation must be a finite number' };
    let snapped;
    try {
      snapped = snapPlacement(piece, position, rotation);
    } catch (err) {
      return { error: err.message };
    }
    const bounds = world.manifest && world.manifest.world;
    if (Array.isArray(bounds) && bounds.length === 4) {
      const [wx0, wz0, wx1, wz1] = bounds;
      if (snapped.position.x < wx0 || snapped.position.x > wx1 || snapped.position.z < wz0 || snapped.position.z > wz1) {
        return { error: 'position is outside the world bounds' };
      }
    }
    if (typeof world.height === 'function') {
      const ground = world.height(snapped.position.x, snapped.position.z);
      if (Number.isFinite(ground) && Math.abs(snapped.position.y - ground) > GROUND_TOLERANCE) {
        return { error: `position floats too far from the ground (${Math.abs(snapped.position.y - ground).toFixed(1)}m)` };
      }
    }
    snapped = onGround(snapped);
    if (occupancy.has(snapped.key)) return { error: 'that grid cell is already occupied' };
    return { snapped };
  }

  const s = {
    list() {
      return Array.from(pieces.values()).map(toPublic);
    },

    get(id) {
      const record = pieces.get(id);
      return record ? toPublic(record) : undefined;
    },

    near(feet, r) {
      const out = [];
      for (const record of pieces.values()) {
        const dx = record.position.x - feet.x;
        const dy = record.position.y - feet.y;
        const dz = record.position.z - feet.z;
        const distance = Math.hypot(dx, dy, dz);
        if (distance <= r) out.push({ ...toPublic(record), distance });
      }
      out.sort((a, b) => a.distance - b.distance);
      return out;
    },

    startBuild({ piece, position, rotation, by } = {}) {
      const { error, snapped } = validatePlacement(piece, position, rotation);
      if (error) return { ok: false, error };

      const id = crypto.randomUUID();
      const record = {
        id,
        piece,
        position: snapped.position,
        rotation: snapped.rotation,
        key: snapped.key,
        state: 'building',
        progress: 0,
        hp: 0,
        maxHp: maxHpFor(piece),
        stage: 0,
        builtBy: by ?? null,
        createdAt: now(),
        damagers: new Map(),
        _destroySessionActive: false,
        _lastDamagers: [],
        _lastEmit: 0,
        _colliders: null,
      };
      pieces.set(id, record);
      occupancy.set(snapped.key, id);
      emitChange('add', record);
      logAction('build', 'started', record, by);
      scheduleSave();
      return { ok: true, id };
    },

    // A damager must keep calling startDamage (idempotent) to stay active -- tick() drops any
    // damager not re-asserted within DAMAGER_TIMEOUT_MS, same as an explicit stopDamage, so a
    // disconnected or key-released client's damage naturally stops without an extra message.
    startDamage(id, by) {
      const record = pieces.get(id);
      if (!record) return { ok: false, error: `unknown piece "${id}"` }; // covers scenery + bogus ids: neither is in `pieces`
      if (record.state !== 'built') return { ok: false, error: 'piece is not built yet' };
      const wasEmpty = record.damagers.size === 0;
      record.damagers.set(by, now());
      if (wasEmpty && !record._destroySessionActive) {
        record._destroySessionActive = true;
        logAction('destroy', 'started', record, by);
      }
      return { ok: true };
    },

    stopDamage(id, by) {
      const record = pieces.get(id);
      if (!record) return { ok: false, error: `unknown piece "${id}"` };
      record.damagers.delete(by);
      if (record.damagers.size === 0 && record._destroySessionActive && record.hp > 0) {
        record._destroySessionActive = false;
        logAction('destroy', 'cancelled', record, by);
      }
      return { ok: true };
    },

    async tick(dt) {
      const t = now();
      const completions = [];
      for (const record of pieces.values()) {
        if (record.state === 'building') {
          record.progress = Math.min(1, record.progress + dt / BUILD_SECONDS);
          scheduleSave(); // persist build progress so a crash (not just a clean SIGINT) doesn't lose it
          if (record.progress >= 1) completions.push(completeBuild(record));
          else maybeEmitUpdate(record, t);
          continue;
        }
        if (record.state !== 'built') continue;

        for (const [damagerId, lastSeen] of record.damagers) {
          if (t - lastSeen > DAMAGER_TIMEOUT_MS) record.damagers.delete(damagerId);
        }
        if (record.damagers.size === 0) {
          if (record._destroySessionActive && record.hp > 0) {
            record._destroySessionActive = false;
            logAction('destroy', 'cancelled', record, record._lastDamagers[0] ?? null);
          }
          continue;
        }

        record._lastDamagers = Array.from(record.damagers.keys());
        const drainPerSecond = (record.maxHp / DESTROY_SECONDS) * record.damagers.size;
        record.hp = Math.max(0, record.hp - drainPerSecond * dt);
        record.stage = computeStage(record.hp, record.maxHp);
        scheduleSave(); // persist hp/stage so a crash mid-damage doesn't resurrect the piece at full hp
        if (record.hp <= 0) completions.push(completeDestroy(record));
        else maybeEmitUpdate(record, t);
      }
      // completeBuild/completeDestroy already swallow their own nav-rebuild errors (see
      // safeRebuildNavAround); this catch is a last-resort backstop so a bug there still can't
      // reach server/main.js's bare `structures.tick(dt)` (no .catch) as an unhandled rejection.
      if (completions.length) {
        await Promise.all(completions).catch((err) => console.error('[structures] tick completion failed:', err.message));
      }
    },

    on(event, fn) {
      emitter.on(event, fn);
      return () => emitter.off(event, fn); // runtime.js stores this to unsubscribe on stop()
    },

    async save() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      dirtySince = null;
      await logChain;
      await queueSave();
    },

    // Not in the fixed contract -- an additive convenience so a caller (tests, main.js) can wait
    // for the on-create restore-from-disk to finish before relying on list()/near() being complete.
    ready() {
      return loadReady;
    },
  };

  return s;
}
