// Builds one agent's observation: only what it can currently perceive (world + structures + its own
// heard/events buffers) plus its own state. Nothing beyond PERCEPTION_RADIUS or out of sight — except
// speech, which is radius-only (no line-of-sight requirement; you can hear around a corner).
import { PERCEPTION_RADIUS, LANDMARK_SIGHT_M, LANDMARK_LOOK_UP_M } from '../config.js';

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

function dist3D(a, b) {
  const dx = a.x - b.x, dy = (a.y ?? 0) - (b.y ?? 0), dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function distGround(a, b) {
  const dx = a.x - b.x, dz = a.z - b.z;
  return Math.sqrt(dx * dx + dz * dz);
}

// 0deg = north (-z), 90 = east (+x), matching a normal compass reading.
function direction(from, to) {
  const dx = to.x - from.x, dz = to.z - from.z;
  if (Math.abs(dx) < 1e-6 && Math.abs(dz) < 1e-6) return 'here';
  const angle = (Math.atan2(dx, -dz) * 180) / Math.PI;
  const idx = Math.round((((angle % 360) + 360) % 360) / 45) % 8;
  return COMPASS[idx];
}

function round(n, places = 1) {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

function zoneCenter(zone) {
  const [x0, z0, x1, z1] = zone.rect;
  return { x: (x0 + x1) / 2, z: (z0 + z1) / 2 };
}

// How a suffering agent looks to others (only the three real states get a phrase).
const APPEARANCE = new Map([
  ['starving', 'looks starving'],
  ['parched', 'looks parched'],
  ['starving and parched', 'looks starving and parched'],
]);

// Can `feet` see a built piece (or an event at its position)? A piece's position is the centre of its
// own collider (a wall's is the middle of a 0.2 m slab), so a plain ray to that point ends INSIDE the
// piece and is stopped by its own front face — every solid wall would be reported as hidden. Two
// ways round it: world.lineOfSight's ignorePieceId option (skips that piece's colliders; the real
// W1 world honours it, fakes may not), and aiming at a point nudged toward the viewer, out of the
// slab. Visible if either is clear. Other pieces and terrain still block as normal.
const PIECE_AIM_OFFSET = 0.4; // > half the 0.2 m slab + lineOfSight's 0.05 m end margin
function canSeePiece(world, feet, position, pieceId) {
  if (!world?.lineOfSight) return true;
  if (world.lineOfSight(feet, position, pieceId != null ? { ignorePieceId: pieceId } : undefined)) return true;
  const dx = feet.x - position.x, dz = feet.z - position.z;
  const d = Math.hypot(dx, dz);
  if (d < 1e-6) return false;
  const k = Math.min(PIECE_AIM_OFFSET, d) / d;
  return world.lineOfSight(feet, { x: position.x + dx * k, y: position.y, z: position.z + dz * k });
}

// world: the W1 world (agents map, player, zoneAt, lineOfSight, manifest).
// structures: the S1 store (near(feet, r)).
// agentName/feet/yaw: the perceiving agent.
// action/lastActionResult: this agent's own current/previous action, in plain English (tracked by runtime).
// othersState: Map<agentName, { doing: string }> for every other agent, built by runtime each tick.
// heard: [{ agent, text, to }] buffered since the last decision (radius-only, caller should already have
//        kept only lines spoken within PERCEPTION_RADIUS of this agent).
// events: [{ type: 'build'|'destroy', piece, position, t }] recent structure events (any distance; filtered here).
// services: the needs/resources/recordings/mapKnowledge/layout bundle (null = the old observation shape).
// worldEvents: [{ kind, actor, owner, detail, position, t }] seen by the runtime since the last decision.
export function buildObservation({
  world,
  structures = null,
  manifest = world?.manifest,
  agentName,
  feet,
  action = null,
  lastActionResult = null,
  othersState = new Map(),
  heard = [],
  events = [],
  radius = PERCEPTION_RADIUS,
  now = Date.now(),
  services = null,
  worldEvents = [],
}) {
  const zone = world?.zoneAt ? world.zoneAt(feet.x, feet.z) : null;

  const nearby = [];
  if (world?.agents) {
    for (const [name, body] of world.agents) {
      if (name === agentName) continue;
      const otherFeet = body.feet();
      const d = dist3D(feet, otherFeet);
      if (d > radius) continue;
      if (world.lineOfSight && !world.lineOfSight(feet, otherFeet)) continue;
      nearby.push({ name, kind: 'agent', distance: round(d), doing: othersState.get(name)?.doing || 'standing around', appearance: null });
    }
  }
  // With services the agents are NPCs living in the world: the player is not a person they can see or name.
  if (!services && world?.player?.connected) {
    const playerFeet = world.player.feet;
    const d = dist3D(feet, playerFeet);
    if (d <= radius && (!world.lineOfSight || world.lineOfSight(feet, playerFeet))) {
      nearby.push({ name: 'player', kind: 'player', distance: round(d), doing: null, appearance: null });
    }
  }

  const pieces = [];
  if (structures?.near) {
    for (const p of structures.near(feet, radius)) {
      if (!canSeePiece(world, feet, p.position, p.id)) continue;
      const distance = round(p.distance ?? dist3D(feet, p.position));
      pieces.push({
        id: p.id,
        piece: p.piece,
        state: p.state,
        hp_pct: p.maxHp ? Math.round((p.hp / p.maxHp) * 100) : 100,
        distance,
      });
    }
  }

  // Heard lines: radius is enforced by the caller (runtime), but we re-check here as defense in depth.
  const heardNow = heard
    .filter((h) => h.distance === undefined || h.distance <= radius)
    .map((h) => ({ agent: h.agent, text: h.text, to: h.to ?? null }));

  // Events are filtered by the agent's CURRENT position and line of sight, not where it stood when
  // the event actually happened — an approximation (exact would need a LOS check replayed against
  // every agent's past position), acceptable since recentEvents are only kept for ~one decision cycle.
  const recentEvents = events
    .map((e) => ({ ...e, _d: distGround(feet, e.position) }))
    .filter((e) => e._d <= radius)
    .filter((e) => canSeePiece(world, feet, e.position, e.pieceId))
    .map((e) => ({
      type: e.type,
      pieceType: e.pieceType,
      pieceId: e.pieceId,
      distance: round(e._d),
      seconds_ago: Math.max(0, Math.round((now - e.t) / 1000)),
    }));

  // Zones the agent knows about: everything without services; with services only places it has visited.
  const zonesFor = (known) => (manifest?.zones || [])
    .filter((z) => !known || known.has(z.id))
    .map((z) => {
      const center = zoneCenter(z);
      return { name: z.name, id: z.id, direction: direction(feet, center), distance: round(distGround(feet, center), 0) };
    });

  const selfBlock = {
    feet: { x: round(feet.x, 2), y: round(feet.y, 2), z: round(feet.z, 2) },
    zone: zone ? zone.name : null,
    action,
    last_action_result: lastActionResult,
  };

  // Ground height at (x,z), falling back to the agent's own feet when the world cannot say.
  const ground = (x, z) => (typeof world?.height === 'function' ? world.height(x, z) : feet.y);
  // Can the agent see this point? Without a line-of-sight query, everything in radius counts as seen.
  const visible = (pos) => (world?.lineOfSight
    ? world.lineOfSight(feet, { x: pos.x, y: pos.y ?? ground(pos.x, pos.z), z: pos.z })
    : true);

  if (!services) {
    return {
      self: { ...selfBlock, needs: null, home: null, recordings: [] },
      nearby,
      pieces,
      heard: heardNow,
      events: recentEvents,
      zones: zonesFor(null),
      landmarks: [],
      foods: [],
      water: null,
      stashes: [],
      homes: [],
      shown: [],
      map: { sketch: '', known: [], unexplored: [] },
      worldEvents: [],
    };
  }

  // Walking here is what teaches the agent its map, so it is recorded before anything else is read.
  services.mapKnowledge.visit(agentName, feet);
  // The river, the waterfall and the food fields can be seen from far away, and seeing them teaches the agent where they are.
  // The view is aimed a few metres above the water or field, over the river banks and low walls, the way a person looks at
  // a river from a distance; aimed at the water itself the banks would always block it.
  const landmarks = services.mapKnowledge.sight(agentName, feet, (p) => visible({ x: p.x, y: ground(p.x, p.z) + LANDMARK_LOOK_UP_M, z: p.z }), LANDMARK_SIGHT_M);
  const knownZones = new Set(services.mapKnowledge.knownIds(agentName));
  const liveThings = { homes: services.resources.homes(), stashes: services.resources.stashes() };   // what exists right now
  const inPlaces = services.mapKnowledge.placesHere?.(agentName, feet) ?? [];

  const needsRaw = services.needs.describe(agentName);
  const needsOut = needsRaw
    ? {
      hunger: round(needsRaw.hunger, 2),
      thirst: round(needsRaw.thirst, 2),
      energy: round(needsRaw.energy, 2),
      food: needsRaw.food,
      hunger_text: needsRaw.hunger_text,
      thirst_text: needsRaw.thirst_text,
      energy_text: needsRaw.energy_text,
      suffering: needsRaw.suffering,
    }
    : null;

  const myHome = services.resources.homeOf(agentName);
  const homeOut = myHome ? { id: myHome.id, x: myHome.x, z: myHome.z, distance: round(distGround(feet, myHome)) } : null;

  const foods = services.resources.foodSources()
    .map((f) => ({ f, d: distGround(feet, f) }))
    .filter(({ f, d }) => d <= radius && visible({ x: f.x, z: f.z }))
    .sort((a, b) => a.d - b.d)
    .map(({ f, d }) => ({ id: f.id, distance: round(d), direction: direction(feet, f), stock: f.stock }));

  // Water behind a wall can't be seen, and can't be drunk from either (the executor checks the same line).
  const near = services.layout.nearWater(feet.x, feet.z, radius);
  const w = near && (near.distance === 0 || visible({ x: near.x, z: near.z })) ? near : null;
  const water = w ? { kind: w.kind, ...(w.kind === 'pond' ? { name: w.name } : {}), distance: round(w.distance), direction: direction(feet, { x: w.x, z: w.z }) } : null;

  const stashes = services.resources.stashes()
    .map((s) => ({ s, d: distGround(feet, s) }))
    .filter(({ s, d }) => d <= radius && visible(s))
    .sort((a, b) => a.d - b.d)
    .map(({ s, d }) => {
      services.mapKnowledge.seen(agentName, { kind: 'stash', owner: s.owner, id: s.id, x: s.x, z: s.z });
      return { id: s.id, owner: s.owner, distance: round(d), direction: direction(feet, s), food: s.food };
    });

  const homes = services.resources.homes()
    .filter((h) => h.owner !== agentName)
    .map((h) => ({ h, d: distGround(feet, h) }))
    .filter(({ h, d }) => d <= radius && visible(h))
    .sort((a, b) => a.d - b.d)
    .map(({ h, d }) => {
      services.mapKnowledge.seen(agentName, { kind: 'home', owner: h.owner, id: h.id, x: h.x, z: h.z });
      return { owner: h.owner, id: h.id, distance: round(d), direction: direction(feet, h) };
    });

  // Suffering shows on the body, so others can see it without being told.
  for (const entry of nearby) {
    if (entry.kind !== 'agent') continue;
    entry.appearance = APPEARANCE.get(services.needs.get(entry.name)?.suffering) ?? null;
  }

  const worldEventsOut = (worldEvents || [])
    .filter((e) => e.position && distGround(feet, e.position) <= radius && visible(e.position))
    .map((e) => ({
      kind: e.kind,
      actor: e.actor,
      owner: e.owner ?? null,
      detail: e.detail ?? '',
      distance: round(distGround(feet, e.position)),
      seconds_ago: Math.max(0, Math.round((now - e.t) / 1000)),
    }));

  return {
    self: {
      ...selfBlock,
      in_places: inPlaces,
      needs: needsOut,
      home: homeOut,
      recordings: services.recordings.listFor(agentName, 5),
    },
    nearby,
    pieces,
    heard: heardNow,
    events: recentEvents,
    zones: [...zonesFor(knownZones), ...services.mapKnowledge.placeEntries(agentName, feet), ...(services.mapKnowledge.thingEntries?.(agentName, liveThings, feet) ?? [])],
    landmarks,
    foods,
    water,
    stashes,
    homes,
    shown: services.recordings.drainShown(agentName),
    map: services.mapKnowledge.describe(agentName, feet, liveThings),
    worldEvents: worldEventsOut,
  };
}
