// Food sources, homes and stashes. A home is a claimed built piece (or a spot an agent claimed "here");
// the food stored in it is that home's stash. Ownership can change hands; the stash stays with the home.
// Every action returns { ok, error } so the executor can show the exact text to the agent.
import { EventEmitter } from 'node:events';
import {
  FOOD_CAPACITY, FOOD_REGROW_S, GATHER_REACH, HOME_REACH, TAKE_REACH, NEEDS_TIME_SCALE,
} from '../config.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const groundDist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

export function createResources({ layout, needs, now = Date.now, timeScale = NEEDS_TIME_SCALE } = {}) {
  const bus = new EventEmitter();
  const foods = new Map();   // id -> { id, x, z, stock, accum }
  const homes = new Map();   // id -> { id, owner, x, y, z, claimedAt, food }

  for (const s of layout.foodSources()) {
    foods.set(s.id, { id: s.id, x: s.x, z: s.z, stock: FOOD_CAPACITY, accum: 0 });
  }

  function emit(name, payload) {
    bus.emit(name, payload);
  }

  // the live home object owned by `name`, or undefined
  function ownedHome(name) {
    for (const h of homes.values()) if (h.owner === name) return h;
    return undefined;
  }

  function foodSources() {
    return [...foods.values()].map((f) => ({ id: f.id, x: f.x, z: f.z, stock: f.stock, max: FOOD_CAPACITY }));
  }

  function tick(dt) {
    for (const f of foods.values()) {
      if (f.stock >= FOOD_CAPACITY) continue;
      f.accum += dt * timeScale;
      while (f.accum >= FOOD_REGROW_S && f.stock < FOOD_CAPACITY) {
        f.stock++;
        f.accum -= FOOD_REGROW_S;
      }
      if (f.stock === FOOD_CAPACITY) f.accum = 0;
    }
  }

  function gather(name, sourceId, feet) {
    const src = foods.get(sourceId);
    if (!src) return { ok: false, error: 'there is no such food source' };
    if (groundDist(feet, src) > GATHER_REACH) return { ok: false, error: 'you are too far from that food source' };
    if (src.stock <= 0) return { ok: false, error: 'that food source is empty right now' };
    const r = needs.addFood(name, 1);
    if (!r.ok) return { ok: false, error: r.error };
    src.stock--;
    emit('gather', { t: now(), agent: name, source: sourceId, x: src.x, z: src.z, stock: src.stock });
    return { ok: true, stock: src.stock, food: needs.get(name)?.food ?? null };
  }

  function claimHome(name, { id, x, y, z } = {}) {
    const existing = homes.get(id);
    if (existing && existing.owner === name) return { ok: false, error: 'that is already your home' };
    const previous = ownedHome(name);
    if (previous) previous.owner = null; // a home is only released, its food stays in it
    let displaced = null;
    if (existing) {
      displaced = existing.owner;
      existing.owner = name;
    } else {
      homes.set(id, { id, owner: name, x, y: isNum(y) ? y : 0, z, claimedAt: now(), food: 0 });
    }
    emit('claim', { t: now(), agent: name, home: id, displaced });
    return { ok: true, displaced, home: { ...homes.get(id) } };
  }

  function homeOf(name) {
    const h = ownedHome(name);
    return h ? { ...h } : null;
  }

  function listHomes() {
    return [...homes.values()]
      .filter((h) => h.owner)
      .map((h) => ({ owner: h.owner, id: h.id, x: h.x, y: h.y, z: h.z }));
  }

  // a home was destroyed: its food is lost with it
  function clearHomesFor(pieceId) {
    const h = homes.get(pieceId);
    if (!h) return { removed: false, food: 0 };
    homes.delete(pieceId);
    return { removed: true, food: h.food };
  }

  function store(name, feet, count) {
    const home = ownedHome(name);
    if (!home) return { ok: false, error: 'you have no home to store things in' };
    if (groundDist(feet, home) > HOME_REACH) return { ok: false, error: 'you are too far from your home' };
    const carried = needs.get(name)?.food ?? 0;
    const n = Number.isInteger(count) && count > 0 ? count : carried;
    if (carried === 0) return { ok: false, error: 'you are not carrying any food' };
    if (n > carried) return { ok: false, error: 'you do not have that much food' };
    const r = needs.removeFood(name, n);
    if (!r.ok) return { ok: false, error: r.error };
    home.food += n;
    emit('store', { t: now(), agent: name, home: home.id, count: n });
    return { ok: true, stored: n };
  }

  function stashes() {
    return [...homes.values()]
      .filter((h) => h.food > 0)
      .map((h) => ({ id: 'stash-' + h.id, owner: h.owner, x: h.x, y: h.y, z: h.z, food: h.food }));
  }

  function take(by, stashId, feet, count = 1) {
    const home = [...homes.values()].find((h) => 'stash-' + h.id === stashId);
    if (!home) return { ok: false, error: 'there is no such stash' };
    if (groundDist(feet, home) > TAKE_REACH) return { ok: false, error: 'you are too far from that stash' };
    if (home.food <= 0) return { ok: false, error: 'that stash is empty' };
    const asked = Number.isInteger(count) && count > 0 ? count : 1;
    const want = Math.min(asked, home.food);
    const r = needs.addFood(by, want);
    if (!r.ok) return { ok: false, error: r.error };
    const taken = r.added;
    home.food -= taken;
    const theft = home.owner !== null && home.owner !== by;
    emit('take', { t: now(), agent: by, owner: home.owner, home: home.id, count: taken, theft });
    return { ok: true, taken, owner: home.owner };
  }

  function on(event, fn) {
    bus.on(event, fn);
  }

  function toJSON() {
    const food = {};
    for (const f of foods.values()) food[f.id] = { stock: f.stock, accum: f.accum };
    return { food, homes: [...homes.values()].map((h) => ({ ...h })) };
  }

  // Tolerant: unknown food ids are ignored, bad numbers fall back to safe values, never throws.
  function load(json) {
    if (!json || typeof json !== 'object') return;
    if (json.food && typeof json.food === 'object') {
      for (const [id, v] of Object.entries(json.food)) {
        const f = foods.get(id);
        if (!f || !v || typeof v !== 'object') continue;
        f.stock = isNum(v.stock) ? Math.min(FOOD_CAPACITY, Math.max(0, Math.floor(v.stock))) : FOOD_CAPACITY;
        f.accum = isNum(v.accum) && v.accum >= 0 ? v.accum : 0;
      }
    }
    if (Array.isArray(json.homes)) {
      homes.clear();
      for (const h of json.homes) {
        if (!h || typeof h !== 'object' || typeof h.id !== 'string') continue;
        if (!isNum(h.x) || !isNum(h.z)) continue;
        homes.set(h.id, {
          id: h.id,
          owner: typeof h.owner === 'string' ? h.owner : null,
          x: h.x,
          y: isNum(h.y) ? h.y : 0,
          z: h.z,
          claimedAt: isNum(h.claimedAt) ? h.claimedAt : 0,
          food: isNum(h.food) && h.food >= 0 ? Math.floor(h.food) : 0,
        });
      }
    }
  }

  return {
    foodSources, tick, gather, claimHome, homeOf, homes: listHomes, clearHomesFor,
    store, stashes, take, on, toJSON, load,
  };
}
