// Clip model: the saved description of a replay movie (shots, lenses, motion blur, output size).
// Pure data and math: no DOM, no THREE. The renderer (order R3) walks frameTimes() and subFrameTimes().

export const RIG_TYPES = ['free', 'follow', 'shoulder', 'orbit', 'tripod', 'pov', 'drone', 'path'];
const FPS_OPTIONS = [24, 30, 60];
const STORE_KEY = 'replay.clips';

export function newClip({ id, name, fps = 24, width = 1920, height = 1080, now = Date.now } = {}) {
  return {
    id,
    name,
    fps,
    width,
    height,
    createdAt: now(),
    shots: [],
    motionBlur: { samples: 8, shutter: 0.5 },
    transcript: { fromT: null, toT: null, agents: [] },
  };
}

export function newShot({ startT, endT, rig, speed = 1 }) {
  return {
    startT,
    endT,
    speed,
    rig,
    lens: { focalMm: 35, dof: { enabled: false, focusAgent: null, aperture: 2.8 } },
    letterbox: null,
    captions: false,
    overlays: { names: true, needs: false, thoughts: false },
  };
}

export function validateClip(clip) {
  const errors = [];
  if (!clip || typeof clip !== 'object') return { ok: false, errors: ['clip is not an object'] };

  if (!FPS_OPTIONS.includes(clip.fps)) errors.push(`fps must be 24, 30 or 60 (got ${clip.fps})`);
  for (const dim of ['width', 'height']) {
    const v = clip[dim];
    if (!Number.isInteger(v) || v <= 0 || v % 2 !== 0) errors.push(`${dim} must be a positive even integer (got ${v})`);
  }

  if (!Array.isArray(clip.shots) || clip.shots.length === 0) {
    errors.push('clip needs at least one shot');
  } else {
    clip.shots.forEach((shot, i) => {
      if (!Number.isFinite(shot.startT) || !Number.isFinite(shot.endT)) {
        errors.push(`shot ${i}: startT and endT must be numbers`);
      } else if (shot.endT <= shot.startT) {
        errors.push(`shot ${i}: endT must be after startT`);
      }
      if (!Number.isFinite(shot.speed) || shot.speed < 0.25 || shot.speed > 60) {
        errors.push(`shot ${i}: speed must be between 0.25 and 60 (got ${shot.speed})`);
      }
      const type = shot.rig && shot.rig.type;
      if (!RIG_TYPES.includes(type)) errors.push(`shot ${i}: unknown rig type "${type}"`);
    });
  }

  const mb = clip.motionBlur;
  if (!mb || typeof mb !== 'object') {
    errors.push('motion blur settings are missing');
  } else {
    if (!Number.isInteger(mb.samples) || mb.samples < 1 || mb.samples > 32) {
      errors.push(`motion blur samples must be an integer from 1 to 32 (got ${mb.samples})`);
    }
    if (!(typeof mb.shutter === 'number' && mb.shutter >= 0 && mb.shutter <= 1)) {
      errors.push(`motion blur shutter must be between 0 and 1 (got ${mb.shutter})`);
    }
  }

  return { ok: errors.length === 0, errors };
}

export function shotDurationMs(shot) {
  return (shot.endT - shot.startT) / shot.speed;
}

export function clipDurationMs(clip) {
  return clip.shots.reduce((sum, shot) => sum + shotDurationMs(shot), 0);
}

export function frameCount(clip) {
  return Math.round((clipDurationMs(clip) / 1000) * clip.fps);
}

// One entry per output frame: the recorded time to render, which shot it comes from, and that shot's start.
export function frameTimes(clip) {
  const count = frameCount(clip);
  const out = [];
  const offsets = [];
  let acc = 0;
  for (const shot of clip.shots) {
    offsets.push(acc);
    acc += shotDurationMs(shot);
  }
  let shotIndex = 0;
  for (let frame = 0; frame < count; frame++) {
    const u = (frame * 1000) / clip.fps;
    while (shotIndex < clip.shots.length - 1 && u >= offsets[shotIndex] + shotDurationMs(clip.shots[shotIndex])) {
      shotIndex++;
    }
    const shot = clip.shots[shotIndex];
    out.push({
      frame,
      shotIndex,
      t: shot.startT + (u - offsets[shotIndex]) * shot.speed,
      clipT0: shot.startT,
    });
  }
  return out;
}

// Recorded times inside one frame's shutter. The samples are centred on t and span the whole shutter
// window, so the blur covers exactly shutter * frame time of recorded motion.
export function subFrameTimes(t, speed, fps, motionBlur) {
  const n = motionBlur.samples;
  if (n <= 1) return [t];
  const span = motionBlur.shutter * (1000 / fps) * speed;
  const times = [];
  for (let k = 0; k < n; k++) {
    times.push(t + (k / (n - 1) - 0.5) * span);
  }
  return times;
}

// The recorded window and the agents this clip needs from the transcript.
export function transcriptFilter(clip) {
  const agents = new Set();
  let from = null;
  let to = null;
  for (const shot of clip.shots) {
    from = from === null ? shot.startT : Math.min(from, shot.startT);
    to = to === null ? shot.endT : Math.max(to, shot.endT);
    const rig = shot.rig || {};
    if (typeof rig.agent === 'string') agents.add(rig.agent);
    if (rig.type === 'tripod' && typeof rig.lookAt === 'string') agents.add(rig.lookAt);
  }
  return { from, to, agents: [...agents].sort() };
}

export function serializeClip(clip) {
  return JSON.stringify(clip);
}

export function parseClip(text) {
  let clip;
  try {
    clip = JSON.parse(text);
  } catch {
    throw new Error('bad clip');
  }
  if (!clip || !Array.isArray(clip.shots) || typeof clip.fps !== 'number') throw new Error('bad clip');
  return clip;
}

// Clips saved in this browser. Blocked or full storage falls back to memory, so nothing throws.
export function createLocalClipStore(storage = defaultStorage()) {
  let backend = storage;
  let memory = null;

  function readMap() {
    if (memory) return memory;
    try {
      const raw = backend ? backend.getItem(STORE_KEY) : null;
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeMap(map) {
    if (memory) {
      memory = map;
      return;
    }
    try {
      backend.setItem(STORE_KEY, JSON.stringify(map));
    } catch {
      memory = map;
    }
  }

  return {
    save(clip) {
      if (!clip || clip.id == null) throw new Error('clip needs an id');
      const map = readMap();
      map[clip.id] = serializeClip(clip);
      writeMap(map);
      return clip.id;
    },
    list() {
      const out = [];
      for (const text of Object.values(readMap())) {
        try {
          out.push(parseClip(text));
        } catch {
          // A damaged entry is skipped, not fatal.
        }
      }
      return out;
    },
    get(id) {
      const text = readMap()[id];
      if (typeof text !== 'string') return null;
      try {
        return parseClip(text);
      } catch {
        return null;
      }
    },
    remove(id) {
      const map = readMap();
      if (!(id in map)) return false;
      delete map[id];
      writeMap(map);
      return true;
    },
  };
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
