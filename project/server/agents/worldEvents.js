// A rolling log of things that happened in the world (gathering, stashing, taking, claiming, walls
// breaking). Agents only learn of an event when they are close enough to see or hear it, so the
// log is queried by position; expiry keeps it small.

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function createWorldEvents({ now = Date.now, keepMs = 120000, max = 300 } = {}) {
  let events = [];
  const listeners = new Set();

  function prune() {
    const cutoff = now() - keepMs;
    if (events.length && events[0].t < cutoff) events = events.filter((e) => e.t >= cutoff);
    if (events.length > max) events = events.slice(events.length - max);
  }

  function add(e) {
    if (!e || typeof e !== 'object' || !e.position || !isNum(e.position.x) || !isNum(e.position.z)) return null;
    const stored = {
      ...e,
      owner: e.owner ?? null,
      detail: e.detail ?? '',
      position: { x: e.position.x, z: e.position.z },
      t: now(),
    };
    events.push(stored);
    prune();
    for (const fn of listeners) fn(stored);
    return stored;
  }

  function since(t) {
    prune();
    return events.filter((e) => e.t > t);
  }

  function near(feet, radius, sinceT = 0) {
    prune();
    return events.filter((e) => e.t > sinceT && Math.hypot(e.position.x - feet.x, e.position.z - feet.z) <= radius);
  }

  function recent(feet, radius, withinMs) {
    return near(feet, radius, now() - withinMs);
  }

  function onAdd(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // For a checkpoint: the events still in the log, and putting them back (their times are on the caller's clock).
  function exportEvents() {
    prune();
    return events.map((e) => ({ ...e, position: { ...e.position } }));
  }
  function importEvents(list) {
    events = Array.isArray(list) ? list.filter((e) => e && e.position && isNum(e.t)).map((e) => ({ ...e, position: { ...e.position } })) : [];
  }

  return { add, since, near, recent, onAdd, export: exportEvents, import: importEvents };
}

// Maps a resources.on(...) payload to a world event, or null when it is not one the agents perceive.
// `pos` ({x,z}) is the stash/home position, used when the payload carries no position of its own.
export function fromResources(kind, payload = {}, pos = null) {
  const p = payload || {};
  const position = isNum(p.x) && isNum(p.z) ? { x: p.x, z: p.z } : (pos && isNum(pos.x) && isNum(pos.z) ? { x: pos.x, z: pos.z } : null);
  if (!position) return null;
  switch (kind) {
    case 'gather':
      return { kind: 'gather', actor: p.agent, owner: null, detail: 'food', position };
    case 'take':
      return { kind: p.theft ? 'theft' : 'take', actor: p.agent, owner: p.owner ?? null, detail: `${p.count} food`, position };
    case 'store':
      return { kind: 'store', actor: p.agent, owner: null, detail: `${p.count} food`, position };
    case 'claim':
      return { kind: p.displaced ? 'claim_taken_over' : 'claim', actor: p.agent, owner: p.displaced ?? null, detail: '', position };
    default:
      return null;
  }
}
