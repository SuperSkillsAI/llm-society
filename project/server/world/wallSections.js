// Breakable track-wall sections: the black 6 m wall pieces along the south loop's outline. Each one
// is its own collider, so agents collide with it and can see and break it like a built piece. HP
// drains while agents damage it; a broken section leaves the world, the navmesh is re-baked around
// it, and the break is saved so it stays broken after a restart. Damage rules and timings mirror
// server/structures/structures.js.
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as THREE from 'three';
import { DATA_DIR, ACTION_LOG, STRUCTURE_LOG, DESTROY_SECONDS, DAMAGE_STAGES } from '../config.js';
import { buildFeatureColliders } from './features.js';
import { renameWithRetry } from '../fsRetry.js';

const SAVE_DEBOUNCE_MS = 1000;
const SAVE_MAX_WAIT_MS = 5000;   // a continuous stream of changes can't push the first unsaved change past this
const UPDATE_EMIT_MIN_MS = 200;  // ~5 Hz cap on 'update' change events while damaged
const DAMAGER_TIMEOUT_MS = 1500; // a damager not re-asserted this long is dropped
const MAX_HP = 100;
const PIECE = 'track-wall';

function computeStage(hp, maxHp) {
  if (hp <= 0) return DAMAGE_STAGES - 1;
  const frac = 1 - hp / maxHp;
  return Math.min(DAMAGE_STAGES - 1, Math.max(0, Math.floor(frac * DAMAGE_STAGES)));
}

// distance from the feet to the section's segment, taken at the section's centre height
function segmentDistance(s, feet) {
  const y = s.center.y;
  const ax = s.a[0], az = s.a[1], vx = s.b[0] - ax, vz = s.b[1] - az;
  const dx = feet.x - ax, dy = feet.y - y, dz = feet.z - az;
  const L2 = vx * vx + vz * vz || 1;
  const t = Math.max(0, Math.min(1, (dx * vx + dz * vz) / L2));
  return Math.hypot(dx - vx * t, dy, dz - vz * t);
}

export function createWallSections({
  world,
  nav,
  layout,
  height,
  file = path.join(DATA_DIR, 'wallsections.json'),
  actionLog = STRUCTURE_LOG,
  now = Date.now,
} = {}) {
  if (!world) throw new Error('createWallSections requires a world');
  if (!nav) throw new Error('createWallSections requires a nav');

  const emitter = new EventEmitter();
  const sections = new Map(); // id -> state; broken sections stay in the map, flagged

  for (const s of buildFeatureColliders({ layout, height }).sections) {
    sections.set(s.id, {
      id: s.id,
      a: s.a,
      b: s.b,
      mesh: s.mesh,
      center: s.center,
      length: s.length,
      hp: MAX_HP,
      maxHp: MAX_HP,
      stage: 0,
      damagers: new Map(),
      broken: false,
      _destroySessionActive: false,
      _lastDamagers: [],
      _lastEmit: 0,
    });
    world.addCollider(s.mesh);
    if (nav.staticMeshes instanceof Set) nav.staticMeshes.add(s.mesh);
  }

  let logChain = Promise.resolve(); // every action-log append runs through this one queue, so lines land in call order
  let logDirMade = false;
  let saveTimer = null;
  let dirtySince = null;
  let savePromise = Promise.resolve();
  let saveCounter = 0; // disambiguates the temp filename when two saves land in the same millisecond

  function toPublic(s) {
    const deg = ((Math.atan2(s.b[1] - s.a[1], s.b[0] - s.a[0]) * 180) / Math.PI + 360) % 360;
    return {
      id: s.id,
      piece: PIECE,
      position: { ...s.center },
      rotation: (Math.round(deg / 90) * 90) % 360,
      key: s.id,
      state: 'built',
      progress: 1,
      hp: s.hp,
      maxHp: s.maxHp,
      stage: s.stage,
      builtBy: null,
      createdAt: 0,
    };
  }

  function emitChange(op, s) {
    emitter.emit('change', { op, piece: toPublic(s) });
  }

  function maybeEmitUpdate(s, t) {
    if (t - s._lastEmit >= UPDATE_EMIT_MIN_MS) {
      s._lastEmit = t;
      emitChange('update', s);
    }
  }

  // Fire-and-forget JSONL append, chained so lines land in call order. save() awaits logChain.
  function logAction(phase, s, by, extra = null) {
    const entry = {
      t: now(),
      world: 'combined',
      agent: by ?? null,
      action: 'destroy',
      phase,
      piece: PIECE,
      id: s.id,
      position: { ...s.center },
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
        console.error('[wallSections] failed to append action log:', err.message);
      }
    });
    return logChain;
  }

  // The area a broken section changes: its segment, 1 m wider, from 2 m under to 12 m over its centre.
  function breakBox(s) {
    const y = s.center.y;
    return new THREE.Box3(
      new THREE.Vector3(Math.min(s.a[0], s.b[0]) - 1, y - 2, Math.min(s.a[1], s.b[1]) - 1),
      new THREE.Vector3(Math.max(s.a[0], s.b[0]) + 1, y + 12, Math.max(s.a[1], s.b[1]) + 1),
    );
  }

  // nav failures are logged, never thrown: a bad rebuild degrades navigation, it must not crash the server
  async function rebuildAround(s) {
    try {
      await nav.rebuildArea(breakBox(s), []);
    } catch (err) {
      console.error('[wallSections] nav rebuild failed:', err.message);
    }
  }

  function detach(s) {
    world.removeCollider(s.mesh);
    nav.staticMeshes?.delete(s.mesh);
  }

  async function completeBreak(s) {
    s.broken = true; // set first, so a later tick() in the same frame skips this section
    s.hp = 0;
    s.stage = DAMAGE_STAGES - 1;
    const lastBy = s._lastDamagers.length ? s._lastDamagers : [...s.damagers.keys()];
    s.damagers.clear();
    s._destroySessionActive = false;
    detach(s);
    await rebuildAround(s);
    emitChange('remove', s);
    emitter.emit('broken', { t: now(), id: s.id, by: [...lastBy], position: { ...s.center } });
    await logAction('completed', s, lastBy[0] ?? null, lastBy.length > 1 ? { damagers: lastBy } : null);
    scheduleSave();
  }

  // Debounced, with a max wait, same as structures.js. Only breaks are persisted.
  function scheduleSave() {
    const t = Date.now();
    if (dirtySince === null) dirtySince = t;
    const delay = Math.max(0, Math.min(SAVE_DEBOUNCE_MS, dirtySince + SAVE_MAX_WAIT_MS - t));
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      dirtySince = null;
      queueSave().catch((err) => console.error('[wallSections] save failed:', err.message));
    }, delay);
    saveTimer.unref?.();
  }

  // saves run one after another, so an older write can never land after a newer one
  function queueSave() {
    savePromise = savePromise.then(doSave, doSave);
    return savePromise;
  }

  async function doSave() {
    const broken = [...sections.values()].filter((s) => s.broken).map((s) => s.id);
    const data = JSON.stringify({ v: 1, broken }, null, 2);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${now()}-${saveCounter++}`;
    await fs.writeFile(tmp, data, 'utf8');
    await renameWithRetry(tmp, file);
  }

  // Restores breaks from the saved file. Colliders were all added at construction, so the broken
  // ones are taken back out here, and each one's navmesh area is re-baked once.
  // Never rejects: a failed restore is logged and ready() still resolves.
  const loadReady = (async () => {
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      return; // no saved breaks yet
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      console.error(`[wallSections] failed to parse ${file}:`, err.message);
      return;
    }
    const ids = Array.isArray(data?.broken) ? data.broken.filter((x) => typeof x === 'string') : [];
    const restored = [];
    for (const id of ids) {
      const s = sections.get(id);
      if (!s || s.broken) continue;
      s.broken = true;
      detach(s);
      restored.push(s);
    }
    for (const s of restored) await rebuildAround(s); // sequential, like structures.js restore
  })().catch((err) => console.error('[wallSections] failed to restore', file, err.message));

  return {
    get(id) {
      const s = sections.get(id);
      return s && !s.broken ? toPublic(s) : undefined;
    },

    // sections whose centre lies within r + half their length of feet, nearest first
    near(feet, r) {
      const out = [];
      for (const s of sections.values()) {
        if (s.broken) continue;
        const centreDist = Math.hypot(s.center.x - feet.x, s.center.y - feet.y, s.center.z - feet.z);
        if (centreDist > r + s.length / 2) continue;
        out.push({ ...toPublic(s), distance: segmentDistance(s, feet) });
      }
      out.sort((p, q) => p.distance - q.distance);
      return out;
    },

    startDamage(id, by) {
      const s = sections.get(id);
      if (!s || s.broken) return { ok: false, error: `unknown piece "${id}"` };
      const wasEmpty = s.damagers.size === 0;
      s.damagers.set(by, now());
      if (wasEmpty && !s._destroySessionActive) {
        s._destroySessionActive = true;
        logAction('started', s, by);
      }
      return { ok: true };
    },

    stopDamage(id, by) {
      const s = sections.get(id);
      if (!s || s.broken) return { ok: false, error: `unknown piece "${id}"` };
      s.damagers.delete(by);
      if (s.damagers.size === 0 && s._destroySessionActive && s.hp > 0) {
        s._destroySessionActive = false;
        logAction('cancelled', s, by);
      }
      return { ok: true };
    },

    async tick(dt) {
      const t = now();
      const completions = [];
      for (const s of sections.values()) {
        if (s.broken) continue;
        for (const [by, lastSeen] of s.damagers) {
          if (t - lastSeen > DAMAGER_TIMEOUT_MS) s.damagers.delete(by);
        }
        if (s.damagers.size === 0) {
          if (s._destroySessionActive && s.hp > 0) {
            s._destroySessionActive = false;
            logAction('cancelled', s, s._lastDamagers[0] ?? null);
          }
          continue;
        }
        s._lastDamagers = [...s.damagers.keys()];
        // same drain as a built piece: maxHp / DESTROY_SECONDS per damager-second
        s.hp = Math.max(0, s.hp - (s.maxHp / DESTROY_SECONDS) * s.damagers.size * dt);
        s.stage = computeStage(s.hp, s.maxHp);
        if (s.hp <= 0) completions.push(completeBreak(s));
        else maybeEmitUpdate(s, t);
      }
      if (completions.length) {
        await Promise.all(completions).catch((err) => console.error('[wallSections] tick completion failed:', err.message));
      }
    },

    listBroken() {
      return [...sections.values()].filter((s) => s.broken).map((s) => s.id);
    },

    on(event, fn) {
      emitter.on(event, fn);
      return () => emitter.off(event, fn);
    },

    ready() {
      return loadReady;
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
  };
}
