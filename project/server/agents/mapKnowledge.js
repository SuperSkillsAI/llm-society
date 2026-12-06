// Each agent's personal map: what it has walked near, which named places it has found, the homes and
// stashes it has seen, and which compass directions it has never explored. Knowledge is per cell
// (MAP_CELL metres square) so a place is only named after the agent has been close to it.
import { MAP_CELL, LANDMARK_SIGHT_M } from '../config.js';

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const COMPASS_NAMES = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
const THINGS_PER_AGENT = 6;   // homes and stashes remembered per agent
const KNOWN_LIMIT = 10;       // entries described in the "known" list
const PROBE_METRES = [200, 400];
// Big features that can be seen from far away, so an agent need not stumble onto them: the river, the waterfall, the food
// fields, and any pond drawn in the map editor (layout.places() marks them landmark: true).
const LANDMARK_IDS = ['river', 'waterfall', 'food-area'];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// 0deg = north (-z), 90 = east (+x), matching perception.js.
function direction(from, to) {
  const dx = to.x - from.x, dz = to.z - from.z;
  if (Math.abs(dx) < 1e-6 && Math.abs(dz) < 1e-6) return 'here';
  const angle = (Math.atan2(dx, -dz) * 180) / Math.PI;
  const idx = Math.round((((angle % 360) + 360) % 360) / 45) % 8;
  return COMPASS[idx];
}

const roundTo = (n, step) => Math.round(n / step) * step;
const cellOf = (v) => Math.floor(v / MAP_CELL);
const keyOf = (cx, cz) => `${cx},${cz}`;

export function createMapKnowledge({ layout, manifest }) {
  const worldBounds = layout.data.worldBounds;
  const places = [
    ...layout.places(),
    ...(manifest?.zones || []).map((z) => ({ id: z.id, name: z.name, rect: z.rect })),
  ];
  const placeById = new Map(places.map((p) => [p.id, p]));
  const landmarkIds = [...new Set([...LANDMARK_IDS, ...places.filter((p) => p.landmark).map((p) => p.id)])];

  // cell key -> place ids that cell lets an agent discover
  const placeCells = new Map();
  const addCell = (key, id) => {
    let list = placeCells.get(key);
    if (!list) { list = []; placeCells.set(key, list); }
    if (!list.includes(id)) list.push(id);
  };
  for (const p of places) {
    if (p.rect) {
      const [x0, z0, x1, z1] = p.rect;
      for (let cx = cellOf(x0); cx <= cellOf(x1); cx++) {
        for (let cz = cellOf(z0); cz <= cellOf(z1); cz++) addCell(keyOf(cx, cz), p.id);
      }
    } else {
      for (const [x, z] of p.points) addCell(keyOf(cellOf(x), cellOf(z)), p.id);
    }
  }

  const explored = new Map();  // name -> Set(cell key)
  const known = new Map();     // name -> Set(place id)
  const things = new Map();    // name -> Map(thing id -> { kind, owner, x, z }), oldest first
  const fresh = new Map();     // name -> [{ id, name }] not yet reported by newPlaces()

  // A map can mark its food and water as known from the start (layout.resourcesKnownFromStart): every agent's sketch shows them.
  const knownAtStart = layout.data.resourcesKnownFromStart ? landmarkIds : [];
  function setFor(map, name) {
    let s = map.get(name);
    if (!s) { s = new Set(map === known ? knownAtStart : []); map.set(name, s); }
    return s;
  }

  // Marks the 3x3 block of cells round the agent and returns the places newly discovered by this call.
  function visit(name, feet) {
    const found = [];
    const seenCells = setFor(explored, name);
    const knownPlaces = setFor(known, name);
    const cx = cellOf(feet.x), cz = cellOf(feet.z);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const key = keyOf(cx + dx, cz + dz);
        if (seenCells.has(key)) continue;
        seenCells.add(key);
        for (const id of placeCells.get(key) || []) {
          if (knownPlaces.has(id)) continue;
          knownPlaces.add(id);
          const place = placeById.get(id);
          const entry = { id, name: place.name };
          found.push(entry);
          let list = fresh.get(name);
          if (!list) { list = []; fresh.set(name, list); }
          list.push(entry);
        }
      }
    }
    return found;
  }

  // The landmarks in plain view from here: within LANDMARK_SIGHT_M with a clear line of sight (canSee(point)).
  // Seeing one teaches it to the agent just like walking up to it. Returns [{ id, name, distance, direction }].
  // The big areas the agent is standing inside right now (only the food fields are an area you can be in).
  function isInside(id, feet) {
    return id === 'food-area' && typeof layout.inFoodArea === 'function' && layout.inFoodArea(feet.x, feet.z);
  }
  function placesHere(name, feet) {
    return landmarkIds.filter((id) => isInside(id, feet)).map((id) => {
      setFor(known, name).add(id);
      return placeById.get(id)?.name ?? id;
    });
  }

  function sight(name, feet, canSee = () => true, range = LANDMARK_SIGHT_M) {
    const out = [];
    const knownPlaces = setFor(known, name);
    for (const id of landmarkIds) {
      const place = placeById.get(id);
      if (!place || !place.points) continue;
      // Standing in it is not seeing it "in the distance" (that sent agents on travel_to to where they already were).
      if (isInside(id, feet)) continue;
      // Water is measured to the real bank or pool edge, not to the coarse sample points of the place.
      const edge = place.water ? layout.waterEdgePoint?.(id, feet.x, feet.z) : null;
      const target = edge ? { x: edge.x, z: edge.z } : nearestPoint(place, feet);
      const d = Math.hypot(target.x - feet.x, target.z - feet.z);
      if (d > range || !canSee(target)) continue;
      if (!knownPlaces.has(id)) {
        knownPlaces.add(id);
        let list = fresh.get(name);
        if (!list) { list = []; fresh.set(name, list); }
        list.push({ id, name: place.name });
      }
      out.push({ id, name: place.name, distance: roundTo(d, 10), direction: direction(feet, target) });
    }
    return out.sort((a, b) => a.distance - b.distance);
  }

  // Every discovered place that is not a zone (rivers, gates, fields...), for travel_to.
  function placeEntries(name, feet) {
    const out = [];
    for (const id of setFor(known, name)) {
      const place = placeById.get(id);
      if (!place || place.rect) continue;
      if (isInside(id, feet)) { out.push({ id, name: place.name, direction: 'here', distance: 0, here: true }); continue; }
      const target = nearestPoint(place, feet);
      out.push({ id, name: place.name, direction: direction(feet, target), distance: roundTo(Math.hypot(target.x - feet.x, target.z - feet.z), 0) });
    }
    return out;
  }

  function newPlaces(name) {
    const list = fresh.get(name) || [];
    fresh.delete(name);
    return list;
  }

  function seen(name, { kind, owner, id, x, z }) {
    let mine = things.get(name);
    if (!mine) { mine = new Map(); things.set(name, mine); }
    mine.delete(id); // re-seeing moves it to the newest end
    mine.set(id, { kind, owner: owner ?? null, x, z });
    while (mine.size > THINGS_PER_AGENT) mine.delete(mine.keys().next().value);
  }

  // Nearest point of a place to the agent: nearest sample point, or the closest point of a zone's rect.
  function nearestPoint(place, feet) {
    if (place.rect) {
      const [x0, z0, x1, z1] = place.rect;
      return { x: Math.min(x1, Math.max(x0, feet.x)), z: Math.min(z1, Math.max(z0, feet.z)) };
    }
    let best = null;
    for (const [x, z] of place.points) {
      const d = Math.hypot(x - feet.x, z - feet.z);
      if (!best || d < best.d) best = { x, z, d };
    }
    return best ? { x: best.x, z: best.z } : { x: feet.x, z: feet.z };
  }

  function thingName(t) {
    if (t.kind === 'home') return t.owner ? `${t.owner}'s home` : 'an abandoned home';
    return t.owner ? `${t.owner}'s stash` : 'an abandoned stash';
  }

  // What an agent remembers of homes and stashes, checked against the world as it is now. `live` = { homes: resources.homes(),
  // stashes: resources.stashes() }: only owned homes and stashes that still hold food are listed there. A home that was given up
  // or destroyed, and a stash that is empty, drop out of memory, so nobody is sent to a place that is no longer there; a home that
  // changed hands shows under its new owner. Without `live` (some tests) the memory is used as it is.
  function liveThings(name, live) {
    const mine = things.get(name) || new Map();
    if (!live) return [...mine.entries()].map(([id, t]) => ({ id, ...t }));
    const homesById = new Map((live.homes || []).map((h) => [h.id, h]));
    const stashesById = new Map((live.stashes || []).map((h) => [h.id, h]));
    const out = [];
    for (const [id, t] of [...mine.entries()]) {
      const now = (t.kind === 'stash' ? stashesById : homesById).get(id);
      if (!now) { mine.delete(id); continue; }
      mine.set(id, { kind: t.kind, owner: now.owner ?? null, x: now.x, z: now.z });
      out.push({ id, kind: t.kind, owner: now.owner ?? null, x: now.x, z: now.z });
    }
    return out;
  }

  // Homes and stashes the agent can walk to by name with travel_to: [{ id, name, x, z, direction, distance }].
  function thingEntries(name, live, feet) {
    return liveThings(name, live).map((t) => ({
      id: t.id, name: thingName(t), x: t.x, z: t.z,
      direction: direction(feet, t), distance: roundTo(Math.hypot(t.x - feet.x, t.z - feet.z), 10),
    }));
  }

  function describeKnown(name, feet, live) {
    const entries = [];
    for (const id of setFor(known, name)) {
      const place = placeById.get(id);
      if (!place) continue;
      const target = nearestPoint(place, feet);
      entries.push({
        name: place.name,
        direction: direction(feet, target),
        distance: roundTo(Math.hypot(target.x - feet.x, target.z - feet.z), 10),
      });
    }
    for (const t of liveThings(name, live)) {
      entries.push({
        name: thingName(t),
        direction: direction(feet, t),
        distance: roundTo(Math.hypot(t.x - feet.x, t.z - feet.z), 10),
      });
    }
    return entries.sort((a, b) => a.distance - b.distance).slice(0, KNOWN_LIMIT);
  }

  function inBounds(x, z) {
    return x >= worldBounds[0] && x <= worldBounds[2] && z >= worldBounds[1] && z <= worldBounds[3];
  }

  function describeUnexplored(name, feet) {
    const cells = explored.get(name) || new Set();
    const out = [];
    COMPASS_NAMES.forEach((label, i) => {
      const theta = (i * 45 * Math.PI) / 180;
      const probes = PROBE_METRES.map((r) => ({
        x: feet.x + Math.sin(theta) * r,
        z: feet.z - Math.cos(theta) * r,
      }));
      if (!probes.every((p) => inBounds(p.x, p.z))) return;
      if (probes.some((p) => cells.has(keyOf(cellOf(p.x), cellOf(p.z))))) return;
      out.push(label);
    });
    return out.slice(0, 4);
  }

  function describe(name, feet, live) {
    const w = Math.round(((worldBounds[2] - worldBounds[0]) / 1000) * 10) / 10;
    const h = Math.round(((worldBounds[3] - worldBounds[1]) / 1000) * 10) / 10;
    return {
      sketch: `A rough hand-drawn sketch: the land seems to stretch about ${w} km east to west and ${h} km north to south; nothing on it is labelled yet.`,
      known: describeKnown(name, feet, live),
      unexplored: describeUnexplored(name, feet),
    };
  }

  function exploredCount(name) {
    return (explored.get(name) || new Set()).size;
  }

  function toJSON() {
    const out = { explored: {}, known: {}, things: {} };
    for (const [name, s] of explored) out.explored[name] = [...s];
    for (const [name, s] of known) out.known[name] = [...s];
    for (const [name, m] of things) out.things[name] = [...m.entries()].map(([id, obj]) => [id, { ...obj }]);
    return out;
  }

  // Tolerant: bad entries are skipped. `fresh` is not persisted.
  function load(json) {
    if (!json || typeof json !== 'object') return;
    if (json.explored && typeof json.explored === 'object') {
      for (const [name, keys] of Object.entries(json.explored)) {
        if (!Array.isArray(keys)) continue;
        const s = setFor(explored, name);
        s.clear();
        for (const k of keys) if (typeof k === 'string') s.add(k);
      }
    }
    if (json.known && typeof json.known === 'object') {
      for (const [name, ids] of Object.entries(json.known)) {
        if (!Array.isArray(ids)) continue;
        const s = setFor(known, name);
        s.clear();
        for (const id of ids) if (placeById.has(id)) s.add(id);
      }
    }
    if (json.things && typeof json.things === 'object') {
      for (const [name, pairs] of Object.entries(json.things)) {
        if (!Array.isArray(pairs)) continue;
        const m = new Map();
        for (const pair of pairs) {
          if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[1] || typeof pair[1] !== 'object') continue;
          const o = pair[1];
          if ((o.kind !== 'home' && o.kind !== 'stash') || !isNum(o.x) || !isNum(o.z)) continue;
          m.set(pair[0], { kind: o.kind, owner: typeof o.owner === 'string' ? o.owner : null, x: o.x, z: o.z });
        }
        while (m.size > THINGS_PER_AGENT) m.delete(m.keys().next().value);
        things.set(name, m);
      }
    }
  }

  // Discovered place ids (zones and features), for filtering what an agent can name.
  function knownIds(name) {
    return [...(known.get(name) || [])];
  }

  // Explored cells as [cx, cz] integer pairs (the personal map the operator page draws).
  function cells(name) {
    return [...(explored.get(name) || [])].map((key) => key.split(',').map(Number));
  }

  // Plain display names of discovered places (no direction or distance).
  function knownNames(name) {
    return knownIds(name).map((id) => placeById.get(id)?.name).filter((n) => typeof n === 'string');
  }

  return { visit, sight, placesHere, placeEntries, thingEntries, newPlaces, seen, describe, exploredCount, knownIds, cells, knownNames, toJSON, load };
}
