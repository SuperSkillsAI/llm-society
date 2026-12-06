// Replay data format: the one shape shared by the server recorder and the browser player.
// Pure ES module with no node: imports, so the browser can import it directly.
// Numbers go on the wire as integers (centimetres, milli-radians, milli-units) to keep chunk
// files small. Decoding divides back to metres and radians.

export function emptyState() {
  return {
    t: 0,
    agents: new Map(),
    pieces: new Map(),
    foods: new Map(),
    stashes: new Map(),
    homes: new Map(),
    sections: new Map(),
    needs: new Map(),
  };
}

const toCm = (m) => Math.round(m * 100);
const fromCm = (v) => v / 100;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------
// Tuples
// ---------------------------------------------------------------------------

export function encodeAgent(a) {
  return [
    a.name,
    toCm(a.x),
    toCm(a.y),
    toCm(a.z),
    Math.round(a.yaw * 1000),
    Math.round(a.speed * 100),
    a.action || 0,
    a.anim,
    Math.round(a.animPhase * 1000),
    a.thinking ? 1 : 0,
  ];
}

export function decodeAgent(t) {
  return {
    name: t[0],
    x: fromCm(t[1]),
    y: fromCm(t[2]),
    z: fromCm(t[3]),
    yaw: t[4] / 1000,
    speed: t[5] / 100,
    action: t[6] === 0 ? null : t[6],
    anim: t[7],
    animPhase: t[8] / 1000,
    thinking: t[9] === 1,
  };
}

export function encodePiece(p) {
  return [
    p.id,
    p.piece,
    toCm(p.x),
    toCm(p.y),
    toCm(p.z),
    p.rotation,
    p.state,
    Math.round(p.progress * 1000),
    Math.round(p.hp),
    Math.round(p.maxHp),
    p.stage,
    p.builtBy || 0,
  ];
}

export function decodePiece(t) {
  return {
    id: t[0],
    piece: t[1],
    x: fromCm(t[2]),
    y: fromCm(t[3]),
    z: fromCm(t[4]),
    rotation: t[5],
    state: t[6],
    progress: t[7] / 1000,
    hp: t[8],
    maxHp: t[9],
    stage: t[10],
    builtBy: t[11] === 0 ? null : t[11],
  };
}

export function encodeNeed(n) {
  return [
    n.name,
    Math.round(n.hunger * 1000),
    Math.round(n.thirst * 1000),
    Math.round(n.energy * 1000),
    n.food,
    n.suffering || 0,
  ];
}

export function decodeNeed(t) {
  return {
    name: t[0],
    hunger: t[1] / 1000,
    thirst: t[2] / 1000,
    energy: t[3] / 1000,
    food: t[4],
    suffering: t[5] === 0 ? null : t[5],
  };
}

function encodeFood(f) {
  return [f.id, f.stock];
}

// A stash with food 0 counts as gone everywhere (keyframes skip it, deltas report it as 0).
function encodeStash(s) {
  return [s.id, s.owner || 0, s.food];
}

function encodeHome(h) {
  return [h.owner, h.id, toCm(h.x), toCm(h.y), toCm(h.z)];
}

function decodeHome(t) {
  return { owner: t[0], id: t[1], x: fromCm(t[2]), y: fromCm(t[3]), z: fromCm(t[4]) };
}

function encodeSection(s) {
  return [s.id, s.hp, s.broken ? 1 : 0];
}

// ---------------------------------------------------------------------------
// Keyframes and deltas
// ---------------------------------------------------------------------------

export function keyframeFromState(state) {
  const s = [];
  for (const [id, st] of state.stashes) {
    if (st.food > 0) s.push(encodeStash({ ...st, id }));
  }
  return {
    k: 'S',
    t: state.t,
    a: [...state.agents.values()].map(encodeAgent),
    p: [...state.pieces.values()].map(encodePiece),
    f: [...state.foods.values()].map(encodeFood),
    s,
    h: [...state.homes.values()].map(encodeHome),
    w: [...state.sections.values()].map(encodeSection),
    n: [...state.needs.values()].map(encodeNeed),
  };
}

export function diffStates(prev, next, { events = [], speech = [], includeNeeds = true } = {}) {
  const a = [];
  for (const ag of next.agents.values()) {
    const enc = encodeAgent(ag);
    const old = prev.agents.get(ag.name);
    if (!old || !same(encodeAgent(old), enc)) a.push(enc);
  }

  const pAdd = [];
  const pUpd = [];
  const pRem = [];
  for (const [id, pc] of next.pieces) {
    const enc = encodePiece(pc);
    const old = prev.pieces.get(id);
    if (!old) pAdd.push(enc);
    else if (!same(encodePiece(old), enc)) pUpd.push(enc);
  }
  for (const id of prev.pieces.keys()) {
    if (!next.pieces.has(id)) pRem.push(id);
  }

  const f = [];
  for (const [id, fd] of next.foods) {
    const old = prev.foods.get(id);
    if (!old || old.stock !== fd.stock) f.push([id, fd.stock]);
  }

  // Stashes: live means food > 0. A live stash that is missing or empty in next is reported as food 0.
  const s = [];
  for (const [id, st] of next.stashes) {
    if (!(st.food > 0)) continue;
    const enc = encodeStash({ ...st, id });
    const old = prev.stashes.get(id);
    if (!old || !(old.food > 0) || !same(encodeStash({ ...old, id }), enc)) s.push(enc);
  }
  for (const [id, st] of prev.stashes) {
    if (!(st.food > 0)) continue;
    const now = next.stashes.get(id);
    if (!now || !(now.food > 0)) s.push([id, st.owner || 0, 0]);
  }

  const h = [];
  for (const [id, home] of next.homes) {
    const enc = encodeHome({ ...home, id });
    const old = prev.homes.get(id);
    if (!old || !same(encodeHome({ ...old, id }), enc)) h.push(enc);
  }
  const hr = [];
  for (const id of prev.homes.keys()) {
    if (!next.homes.has(id)) hr.push(id);
  }

  const w = [];
  for (const [id, sec] of next.sections) {
    const enc = encodeSection({ ...sec, id });
    const old = prev.sections.get(id);
    if (!old || !same(encodeSection({ ...old, id }), enc)) w.push(enc);
  }

  const n = [];
  if (includeNeeds) {
    for (const [name, nd] of next.needs) {
      const enc = encodeNeed({ ...nd, name });
      const old = prev.needs.get(name);
      if (!old || !same(encodeNeed({ ...old, name }), enc)) n.push(enc);
    }
  }

  const hasEvents = events.length > 0;
  const hasSpeech = speech.length > 0;
  const changed = a.length || pAdd.length || pUpd.length || pRem.length || f.length || s.length
    || h.length || hr.length || w.length || n.length || hasEvents || hasSpeech;
  if (!changed) return null;

  // Empty keys are omitted, including the add/upd/rem keys inside p.
  const d = { k: 'D', t: next.t };
  if (a.length) d.a = a;
  if (pAdd.length || pUpd.length || pRem.length) {
    d.p = {};
    if (pAdd.length) d.p.add = pAdd;
    if (pUpd.length) d.p.upd = pUpd;
    if (pRem.length) d.p.rem = pRem;
  }
  if (f.length) d.f = f;
  if (s.length) d.s = s;
  if (h.length) d.h = h;
  if (hr.length) d.hr = hr;
  if (w.length) d.w = w;
  if (n.length) d.n = n;
  if (hasEvents) d.e = events.slice();
  if (hasSpeech) d.c = speech.slice();
  return d;
}

// Applies a keyframe or a delta in place. Events and speech are not stored in state.
export function applyFrame(state, frame) {
  state.t = frame.t;
  if (frame.k === 'S') {
    state.agents.clear();
    state.pieces.clear();
    state.foods.clear();
    state.stashes.clear();
    state.homes.clear();
    state.sections.clear();
    state.needs.clear();
  }

  for (const t of frame.a || []) {
    const ag = decodeAgent(t);
    state.agents.set(ag.name, ag);
  }

  if (Array.isArray(frame.p)) {
    for (const t of frame.p) {
      const pc = decodePiece(t);
      state.pieces.set(pc.id, pc);
    }
  } else if (frame.p) {
    for (const t of frame.p.add || []) {
      const pc = decodePiece(t);
      state.pieces.set(pc.id, pc);
    }
    for (const t of frame.p.upd || []) {
      const pc = decodePiece(t);
      state.pieces.set(pc.id, pc);
    }
    for (const id of frame.p.rem || []) state.pieces.delete(id);
  }

  for (const [id, stock] of frame.f || []) {
    state.foods.set(id, { id, stock });
  }

  for (const [id, owner, food] of frame.s || []) {
    if (food > 0) state.stashes.set(id, { id, owner: owner === 0 ? null : owner, food });
    else state.stashes.delete(id);
  }

  for (const t of frame.h || []) {
    const home = decodeHome(t);
    state.homes.set(home.id, home);
  }
  for (const id of frame.hr || []) state.homes.delete(id);

  for (const [id, hp, broken] of frame.w || []) {
    state.sections.set(id, { id, hp, broken: broken === 1 });
  }

  for (const t of frame.n || []) {
    const nd = decodeNeed(t);
    state.needs.set(nd.name, nd);
  }

  return state;
}

// ---------------------------------------------------------------------------
// Chunks
// ---------------------------------------------------------------------------

export function parseChunkText(text) {
  const lines = String(text).split('\n');
  let header = null;
  const frames = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (header === null) {
      let first = null;
      try {
        first = JSON.parse(line);
      } catch {
        first = null;
      }
      if (!first || first.type !== 'header') throw new Error('bad replay chunk');
      header = first;
      continue;
    }
    frames.push(JSON.parse(line));
  }
  if (header === null) throw new Error('bad replay chunk');
  return { header, frames };
}

// Rebuilds the world at time t from the last keyframe at or before t.
// Returns null when no keyframe exists at or before t.
export function stateAtTime(frames, t) {
  let start = -1;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.t > t) break;
    if (f.k === 'S') start = i;
  }
  if (start < 0) return null;
  const state = emptyState();
  for (let i = start; i < frames.length; i++) {
    const f = frames[i];
    if (f.t > t) break;
    applyFrame(state, f);
  }
  return state;
}
