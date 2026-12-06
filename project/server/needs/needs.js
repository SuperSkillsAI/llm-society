// Survival needs for every agent: hunger, thirst, energy and carried food. Pure state driven by an
// explicit tick(dt); the executor and perception read it and the runtime ticks it. Seconds in config
// are real seconds; the clock runs at timeScale (1 in the live world).
import {
  HUNGER_EMPTY_S, THIRST_EMPTY_S, ENERGY_EMPTY_S, FOOD_RESTORE, HUNGRY_FROM, THIRSTY_FROM,
  REST_RESTORE_PER_S, REST_RESTORE_HOME_PER_S, SUFFER_WALK_FACTOR, ENERGY_BONUS_FROM,
  ENERGY_BONUS_FACTOR, CARRY_LIMIT, NEEDS_TIME_SCALE,
} from '../config.js';

const LEVELS = [0.5, 0.25, 0];   // hunger/thirst warnings, reported as 50 / 25 / 0 per cent
const EAT_DRINK_ABOVE = 0.95;    // refuse to eat or drink when already this full
const EPS = 0.001;               // hysteresis so a level re-arms only after a clear rise

function sufferKindOf(s) {
  if (s.hunger <= 0 && s.thirst <= 0) return 'starving and parched';
  if (s.hunger <= 0) return 'starving';
  if (s.thirst <= 0) return 'parched';
  return null;
}

function hungerText(v) {
  if (v >= 0.75) return 'well fed';
  if (v >= 0.5) return 'getting hungry';
  if (v >= 0.25) return 'hungry';
  if (v > 0) return 'very hungry';
  return 'starving';
}

function thirstText(v) {
  if (v >= 0.75) return 'not thirsty';
  if (v >= 0.5) return 'a little thirsty';
  if (v >= 0.25) return 'thirsty';
  if (v > 0) return 'very thirsty';
  return 'parched';
}

function energyText(v) {
  if (v > 0.6) return 'rested';
  if (v > 0.3) return 'a bit tired';
  return 'tired';
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function createNeeds({ now = Date.now, timeScale = NEEDS_TIME_SCALE } = {}) {
  const agents = new Map();
  const speeds = {
    hungerEmptyS: HUNGER_EMPTY_S,
    thirstEmptyS: THIRST_EMPTY_S,
    energyEmptyS: ENERGY_EMPTY_S,
    foodRestore: FOOD_RESTORE,
  };
  let events = [];

  // Threshold and suffering events. Called after every change so the queued events match the state.
  function refresh(name) {
    const s = agents.get(name);
    if (!s) return;
    for (const need of ['hunger', 'thirst']) {
      const v = s[need];
      for (const level of LEVELS) {
        if (v <= level && !s.passed[need].has(level)) {
          s.passed[need].add(level);
          events.push({ t: now(), agent: name, need, level: Math.round(level * 100) });
        } else if (v > level + EPS && s.passed[need].has(level)) {
          s.passed[need].delete(level);
        }
      }
    }
    const kind = sufferKindOf(s);
    if (kind !== s.sufferKind) {
      if (s.sufferKind !== null) events.push({ t: now(), agent: name, need: 'suffering', state: 'end', kind: s.sufferKind });
      if (kind !== null) events.push({ t: now(), agent: name, need: 'suffering', state: 'start', kind });
      s.sufferKind = kind;
    }
  }

  function register(name) {
    if (agents.has(name)) return;
    agents.set(name, {
      hunger: 1,
      thirst: 1,
      energy: 1,
      food: 0,
      resting: false,
      restAtHome: false,
      sufferKind: null,
      passed: { hunger: new Set(), thirst: new Set() },
    });
  }

  function tick(dtSeconds) {
    if (!(dtSeconds > 0)) return;
    const d = dtSeconds * timeScale;
    for (const [name, s] of agents) {
      s.hunger = Math.max(0, s.hunger - d / speeds.hungerEmptyS);
      s.thirst = Math.max(0, s.thirst - d / speeds.thirstEmptyS);
      if (s.resting) {
        s.energy = Math.min(1, s.energy + d * (s.restAtHome ? REST_RESTORE_HOME_PER_S : REST_RESTORE_PER_S));
      } else {
        s.energy = Math.max(0, s.energy - d / speeds.energyEmptyS);
      }
      refresh(name);
    }
  }

  function get(name) {
    const s = agents.get(name);
    if (!s) return null;
    return {
      hunger: s.hunger,
      thirst: s.thirst,
      energy: s.energy,
      food: s.food,
      suffering: s.sufferKind,
      hungry: s.hunger < HUNGRY_FROM,
      thirsty: s.thirst < THIRSTY_FROM,
    };
  }

  // Sets food, water and/or rest directly (each 0..1), e.g. after losing a fight.
  function setLevels(name, { hunger, thirst, energy } = {}) {
    const s = agents.get(name);
    if (!s) return;
    const c = (v) => Math.min(1, Math.max(0, v));
    if (Number.isFinite(hunger)) s.hunger = c(hunger);
    if (Number.isFinite(thirst)) s.thirst = c(thirst);
    if (Number.isFinite(energy)) s.energy = c(energy);
    s.resting = false;
    refresh(name);
  }

  function eat(name) {
    const s = agents.get(name);
    if (!s) return { ok: false, error: 'unknown agent' };
    if (s.food < 1) return { ok: false, error: 'you are not carrying any food' };
    if (s.hunger >= EAT_DRINK_ABOVE) return { ok: false, error: 'you are not hungry right now' };
    s.food -= 1;
    s.hunger = Math.min(1, s.hunger + speeds.foodRestore);
    refresh(name);
    return { ok: true, hunger: s.hunger };
  }

  function drink(name) {
    const s = agents.get(name);
    if (!s) return { ok: false, error: 'unknown agent' };
    if (s.thirst >= EAT_DRINK_ABOVE) return { ok: false, error: 'you are not thirsty right now' };
    s.thirst = 1;
    refresh(name);
    return { ok: true, thirst: 1 };
  }

  function addFood(name, n) {
    const s = agents.get(name);
    if (!s) return { ok: false, error: 'unknown agent' };
    const space = CARRY_LIMIT - s.food;
    if (space <= 0) return { ok: false, error: `you cannot carry more food (limit ${CARRY_LIMIT})` };
    const added = Math.min(n, space);
    s.food += added;
    return { ok: true, added, food: s.food };
  }

  function removeFood(name, n) {
    const s = agents.get(name);
    if (!s) return { ok: false, error: 'unknown agent' };
    if (n > s.food) return { ok: false, error: 'not enough food' };
    s.food -= n;
    return { ok: true, removed: n, food: s.food };
  }

  function setResting(name, resting, atHome = false) {
    const s = agents.get(name);
    if (!s) return;
    s.resting = !!resting;
    s.restAtHome = !!atHome;
  }

  function walkFactor(name) {
    const s = agents.get(name);
    if (!s) return 1;
    if (s.sufferKind !== null) return SUFFER_WALK_FACTOR;
    return s.energy > ENERGY_BONUS_FROM ? ENERGY_BONUS_FACTOR : 1;
  }

  function canBuild(name) {
    const s = agents.get(name);
    if (!s) return true;
    return s.sufferKind === null;
  }

  function describe(name) {
    const s = agents.get(name);
    if (!s) return null;
    return {
      hunger: s.hunger,
      thirst: s.thirst,
      energy: s.energy,
      food: s.food,
      suffering: s.sufferKind,
      hunger_text: hungerText(s.hunger),
      thirst_text: thirstText(s.thirst),
      energy_text: energyText(s.energy),
    };
  }

  function drainEvents() {
    const out = events;
    events = [];
    return out;
  }

  function setSpeeds(obj) {
    if (obj && typeof obj === 'object') {
      for (const key of Object.keys(speeds)) {
        if (isNum(obj[key]) && obj[key] > 0) speeds[key] = obj[key];
      }
    }
    return { ...speeds };
  }

  function toJSON() {
    const out = { speeds: { ...speeds }, agents: {} };
    for (const [name, s] of agents) {
      out.agents[name] = {
        hunger: s.hunger,
        thirst: s.thirst,
        energy: s.energy,
        food: s.food,
        resting: s.resting,
        restAtHome: s.restAtHome,
        sufferKind: s.sufferKind,
      };
    }
    return out;
  }

  // Restores values silently: levels already crossed are marked passed without queuing events.
  function load(json) {
    if (!json || typeof json !== 'object') return;
    if (json.speeds) setSpeeds(json.speeds);
    if (!json.agents || typeof json.agents !== 'object') return;
    for (const [name, a] of Object.entries(json.agents)) {
      if (!a || typeof a !== 'object') continue;
      register(name);
      const s = agents.get(name);
      s.hunger = isNum(a.hunger) ? Math.min(1, Math.max(0, a.hunger)) : 1;
      s.thirst = isNum(a.thirst) ? Math.min(1, Math.max(0, a.thirst)) : 1;
      s.energy = isNum(a.energy) ? Math.min(1, Math.max(0, a.energy)) : 1;
      s.food = isNum(a.food) ? Math.min(CARRY_LIMIT, Math.max(0, Math.floor(a.food))) : 0;
      s.resting = a.resting === true;
      s.restAtHome = a.restAtHome === true;
      s.passed = { hunger: new Set(), thirst: new Set() };
      for (const level of LEVELS) {
        if (s.hunger <= level) s.passed.hunger.add(level);
        if (s.thirst <= level) s.passed.thirst.add(level);
      }
      s.sufferKind = sufferKindOf(s);
    }
  }

  return {
    register, get, tick, setLevels, eat, drink, addFood, removeFood, setResting, walkFactor, canBuild,
    describe, drainEvents, setSpeeds, toJSON, load,
  };
}
