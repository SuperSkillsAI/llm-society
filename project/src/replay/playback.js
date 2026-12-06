// Replay playback engine: turns the recorded frames into "what does the world look like at time t".
// Pure and deterministic: the same t gives the same answer whatever was sampled before it.
// No DOM, no THREE. Frames come from store.framesAround(), so each one list starts with a keyframe.
import { applyFrame, decodeAgent, emptyState } from '../../shared/replayFormat.js';

// Two agent samples further apart than this are not a smooth walk. The recorder only writes an agent
// when its state changed, so a long gap means it stood still. Its position is then held until the
// last frame interval before the next sample, instead of sliding across the whole gap.
const HOLD_GAP_MS = 250;
const RAMP_MS = 1000 / 30;

// Yaw interpolation takes the short way round, like lerpAngle in src/agents/avatars.js.
function lerpAngle(a, b, t) {
  const diff = (((b - a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return a + diff * t;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function createPlayback({ lookaheadMs = 120, historyPerAgent = 8 } = {}) {
  const history = Math.max(2, historyPerAgent);

  let frames = [];
  let keyIdx = [];

  // Agent samples come from frames applied up to t + lookahead, so a frame just after t is known.
  let samples = new Map();
  let sampleCursor = 0;

  // Everything except agents is taken from the state applied up to exactly t.
  let stateAtT = emptyState();
  let stateCursor = 0;

  // Event and speech delivery: frames before eventCursor have already been reported.
  let eventCursor = 0;
  let lastT = null;
  let rebuilds = 0;

  function reset() {
    samples = new Map();
    sampleCursor = 0;
    stateAtT = emptyState();
    stateCursor = 0;
    eventCursor = 0;
    lastT = null;
  }

  function load(list) {
    const arr = Array.isArray(list) ? list.slice() : [];
    if (arr.length && arr[0].k !== 'S') throw new Error('replay frames must start with a keyframe');
    frames = arr;
    keyIdx = [];
    frames.forEach((f, i) => {
      if (f.k === 'S') keyIdx.push(i);
    });
    reset();
  }

  // Largest keyframe index whose time is <= t, or -1 when every keyframe is later.
  function keyframeAtOrBefore(t) {
    let lo = 0;
    let hi = keyIdx.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (frames[keyIdx[mid]].t <= t) {
        found = keyIdx[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  // First frame index whose time is strictly after t.
  function firstIndexAfter(t) {
    let lo = 0;
    let hi = frames.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (frames[mid].t <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function recordSamples(frame) {
    const list = frame.a || [];
    for (const tuple of list) {
      const a = decodeAgent(tuple);
      let arr = samples.get(a.name);
      if (!arr) {
        arr = [];
        samples.set(a.name, arr);
      }
      arr.push({
        t: frame.t,
        x: a.x,
        y: a.y,
        z: a.z,
        yaw: a.yaw,
        speed: a.speed,
        anim: a.anim,
        animPhase: a.animPhase,
        thinking: a.thinking,
        action: a.action,
      });
      if (arr.length > history) arr.splice(0, arr.length - history);
    }
  }

  // The first frame is always applied, so a time before the recording still shows the first sample.
  function advanceSamples(limitT) {
    while (sampleCursor < frames.length && (sampleCursor === 0 || frames[sampleCursor].t <= limitT)) {
      recordSamples(frames[sampleCursor]);
      sampleCursor++;
    }
  }

  function advanceState(t) {
    while (stateCursor < frames.length && frames[stateCursor].t <= t) {
      applyFrame(stateAtT, frames[stateCursor]);
      stateCursor++;
    }
  }

  // Goes back to the keyframe at or before t and replays forward. Used for any backwards move.
  function rebuild(t) {
    rebuilds++;
    samples = new Map();
    const kf = keyframeAtOrBefore(t);
    const start = kf < 0 ? 0 : kf;
    sampleCursor = start;
    advanceSamples(t + lookaheadMs);

    stateAtT = emptyState();
    stateCursor = start;
    advanceState(t);

    // A rebuild after a seek reports nothing: the events before t are not replayed as new.
    eventCursor = firstIndexAfter(t);
  }

  function collectEvents(t) {
    const events = [];
    const speech = [];
    while (eventCursor < frames.length && frames[eventCursor].t <= t) {
      const f = frames[eventCursor];
      for (const e of f.e || []) events.push({ ...e, t: e.t ?? f.t });
      for (const c of f.c || []) speech.push({ ...c, t: f.t });
      eventCursor++;
    }
    return { events, speech };
  }

  function interpolateAgent(name, arr, t) {
    let i = -1;
    for (let k = 0; k < arr.length; k++) {
      if (arr[k].t <= t) i = k;
      else break;
    }
    // Speed, animation and thinking follow the latest sample at or before t, else the first one.
    const latest = arr[i < 0 ? 0 : i];
    let pos;
    if (i < 0) {
      pos = arr[0];
    } else if (i === arr.length - 1) {
      pos = arr[i];
    } else {
      const a = arr[i];
      const b = arr[i + 1];
      const gap = b.t - a.t;
      let u;
      if (gap > HOLD_GAP_MS) {
        u = clamp01((t - (b.t - RAMP_MS)) / RAMP_MS);
      } else {
        u = gap > 0 ? (t - a.t) / gap : 0;
      }
      pos = {
        x: a.x + (b.x - a.x) * u,
        y: a.y + (b.y - a.y) * u,
        z: a.z + (b.z - a.z) * u,
        yaw: lerpAngle(a.yaw, b.yaw, u),
      };
    }
    return {
      name,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      yaw: pos.yaw,
      speed: latest.speed,
      anim: latest.anim,
      animPhase: latest.animPhase,
      thinking: latest.thinking,
      action: latest.action,
    };
  }

  function sample(t) {
    if (frames.length === 0) {
      return { t, agents: [], pieces: [], foods: [], stashes: [], homes: [], sections: [], needs: [], events: [], speech: [] };
    }

    let out;
    if (lastT === null || t < lastT) {
      rebuild(t);
      out = { events: [], speech: [] };
    } else {
      advanceSamples(t + lookaheadMs);
      advanceState(t);
      out = collectEvents(t);
    }
    lastT = t;

    const agents = [];
    for (const [name, arr] of samples) agents.push(interpolateAgent(name, arr, t));
    // Sorted by name, so the order does not depend on how the samples were reached.
    agents.sort((p, q) => (p.name < q.name ? -1 : p.name > q.name ? 1 : 0));

    return {
      t,
      underflow: frames.length > 0 && t < frames[0].t,
      agents,
      pieces: [...stateAtT.pieces.values()].map((p) => ({ ...p })),
      foods: [...stateAtT.foods.values()].map((f) => ({ ...f })),
      stashes: [...stateAtT.stashes.values()].map((s) => ({ ...s })),
      homes: [...stateAtT.homes.values()].map((h) => ({ ...h })),
      sections: [...stateAtT.sections.values()].map((s) => ({ ...s })),
      needs: [...stateAtT.needs.values()].map((n) => ({ ...n })),
      events: out.events,
      speech: out.speech,
    };
  }

  function covers(t) {
    return frames.length > 0 && t >= frames[0].t && t <= frames[frames.length - 1].t;
  }

  function stats() {
    return { frames: frames.length, cursor: sampleCursor, rebuilds };
  }

  return {
    load,
    reset,
    sample,
    stats,
    covers,
    firstT: () => (frames.length ? frames[0].t : null),
    lastT: () => (frames.length ? frames[frames.length - 1].t : null),
  };
}
