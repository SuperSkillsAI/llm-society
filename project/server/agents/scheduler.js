// Decides WHEN an agent may think again. Pure timing: no model, no world, no I/O.
// Event-driven: a trigger (someone spoke, something happened, a need changed) asks for a decision,
// but never sooner than minGapMs after the last one. With nothing happening, an idle check-in
// fires every idleMs (set by the Lively / Normal / Economy preset).
import { DECISION_MIN_GAP_S, DECISION_PRESETS, DECISION_PRESET } from '../config.js';

const PRIORITY = ['spoken', 'event', 'need', 'discovery', 'action_done', 'start'];
const rank = (reason) => {
  const i = PRIORITY.indexOf(reason);
  return i === -1 ? PRIORITY.length : i;
};

export function createScheduler({
  now = Date.now,
  minGapMs = DECISION_MIN_GAP_S * 1000,
  idleMs = (DECISION_PRESETS[DECISION_PRESET] ?? DECISION_PRESETS.normal) * 1000,
  watchdogMs = 300000,
  staggerMs = 2000,
  // jitter: 0 = exact timing (tests). 0.5 = each agent's waits are stretched by a random 0-50%, drawn again after
  // every decision, so agents that started together drift apart instead of all asking the model in the same
  // millisecond forever (in quick-3, 21 agents on one model fired together every 20 s and timed out en masse).
  jitter = 0,
  random = Math.random,
} = {}) {
  const agents = new Map(); // name -> { lastDecisionAt, dueAt, pending: Set, spread }
  let currentIdleMs = idleMs;
  const spreadFactor = () => 1 + Math.max(0, jitter) * random();

  function register(name, index = 0) {
    const firstAt = now() + index * staggerMs + (jitter > 0 ? random() * Math.max(staggerMs, 1000) : 0);
    agents.set(name, { lastDecisionAt: null, dueAt: firstAt, pending: new Set(['start']), spread: spreadFactor() });
  }

  function trigger(name, reason) {
    const s = agents.get(name);
    if (!s || typeof reason !== 'string' || !reason) return;
    s.pending.add(reason);
  }

  function noteDecision(name) {
    const s = agents.get(name);
    if (!s) return;
    s.lastDecisionAt = now();
    s.pending.clear();
    s.dueAt = null;
    s.spread = spreadFactor();
  }

  function shouldDecide(name, { busy = false, hasAction = false, paused = false } = {}) {
    const s = agents.get(name);
    if (!s || busy || paused) return null;
    if (s.lastDecisionAt === null) return now() >= s.dueAt ? 'start' : null;
    const gap = now() - s.lastDecisionAt;
    if (gap < minGapMs * s.spread) return null;
    if (s.pending.size > 0) {
      return [...s.pending].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))[0];
    }
    if (!hasAction && gap >= currentIdleMs * s.spread) return 'idle';
    if (gap >= watchdogMs) return 'watchdog';
    return null;
  }

  function getIdleMs() {
    return currentIdleMs;
  }

  function setIdleMs(ms) {
    if (Number.isFinite(ms) && ms > 0) currentIdleMs = ms;
  }

  function getPreset() {
    for (const [name, seconds] of Object.entries(DECISION_PRESETS)) {
      if (seconds * 1000 === currentIdleMs) return name;
    }
    return 'custom';
  }

  function setPreset(name) {
    if (Object.prototype.hasOwnProperty.call(DECISION_PRESETS, name)) {
      currentIdleMs = DECISION_PRESETS[name] * 1000;
    }
    return getPreset();
  }

  function info(name) {
    const s = agents.get(name);
    if (!s) return null;
    return { lastDecisionAt: s.lastDecisionAt, pending: [...s.pending], dueAt: s.dueAt };
  }

  return { register, trigger, noteDecision, shouldDecide, setPreset, getPreset, getIdleMs, setIdleMs, info };
}
