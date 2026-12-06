// Scripted stand-in for the model, used only by the scenario run (tools/scenario/run.mjs).
// The world server loads this file through BRAIN_MODULE and calls createClient(); every decision
// is answered with the next fixed step of that person's script. No model, no key, no network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nearestOnPolyline } from '../../../shared/layout.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const layout = JSON.parse(fs.readFileSync(process.env.PROBE_LAYOUT || path.join(ROOT, 'test', 'fixtures', 'map-original', 'layout.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const roster = JSON.parse(fs.readFileSync(path.join(ROOT, 'world', 'agents.json'), 'utf8'));

// Mirrors server/main.js: the first BOT_COUNT roster entries spawn in a row, SPACING metres apart, centred on the spawn.
const BOT_COUNT = 8;
const SPACING = 2.5;
// A refused step is sent again this many times before the script moves on.
const MAX_REPEATS = 4;
// Waiting does not change the world, so it is the safe step when a script has nothing to do yet.
const WAIT_STEP = { name: 'wait', args: { seconds: 30 } };
// Text the runtime puts in the prompt (server/agents/prompt.js) and the retry message (core/decide.js).
const FEEDBACK_TEXT = 'could not be carried out';
const BUSY_TEXT = 'continues it rather than restarting';
const RETRY_TEXT = 'Your last reply was not valid JSON';

const food = (id) => {
  const s = layout.food.sources.find((f) => f.id === id);
  if (!s) throw new Error(`scriptedBrain: no food source ${id} in src/layout.json`);
  return { x: s.x, z: s.z };
};
const FOOD_30 = food('food-30');
// food-30 is emptied by Apollo's three gathers (3 items, no regrowth in the scenario time frame), so Zeus uses the untouched food-31.
const FOOD_31 = food('food-31');

function spawnSpot(name) {
  const i = roster.findIndex((a) => a.name === name);
  if (i < 0) throw new Error(`scriptedBrain: ${name} is not in world/agents.json`);
  const offset = i - (BOT_COUNT - 1) / 2;
  return { x: manifest.spawn.x + offset * SPACING, z: manifest.spawn.z };
}

// The drink spot: edge B of the river, 3 m off it on the far side from edge A.
const riverB = layout.river.edgeB;
const edgePoint = riverB[riverB.length - 6];
const nearA = nearestOnPolyline(layout.river.edgeA, edgePoint[0], edgePoint[1]);
const dxA = edgePoint[0] - nearA.x;
const dzA = edgePoint[1] - nearA.z;
const lenA = Math.hypot(dxA, dzA) || 1;
const BANK = { x: edgePoint[0] + (3 * dxA) / lenA, z: edgePoint[1] + (3 * dzA) / lenA };

const APOLLO_HOME = spawnSpot('Apollo');
const THEMIS_SPOT = { x: APOLLO_HOME.x + 3, z: APOLLO_HOME.z };

const act = (name, args = {}) => ({ name, args });
const moveTo = (p) => act('move_to', { x: p.x, z: p.z });
const gather = (id) => act('gather', { target_id: id });
const waitSteps = (n) => Array.from({ length: n }, () => ({ ...WAIT_STEP }));

const APOLLO = [
  act('claim_home', { target_id: 'here' }),
  moveTo(FOOD_30),
  gather('food-30'),
  gather('food-30'),
  gather('food-30'),
  moveTo(BANK),
  act('drink'),
  moveTo(APOLLO_HOME),
  act('store', { count: 3 }),
];
const APOLLO_STORE = APOLLO.findIndex((s) => s.name === 'store');

// Zeus waits until Apollo has stored his food, so the take cannot happen before there is a stash.
const apolloHasStored = (progress) => (progress.get('Apollo') ?? -1) > APOLLO_STORE;

const ZEUS = [
  ...waitSteps(4),
  moveTo(FOOD_31),
  gather('food-31'),
  act('eat'),
  { gate: apolloHasStored, step: moveTo(APOLLO_HOME) },
  act('take', { stash_id: 'stash-home-Apollo', count: 2 }),
  act('record'),
];

const THEMIS = [...waitSteps(6), moveTo(THEMIS_SPOT), act('record')];

const SCRIPTS = {
  Apollo: APOLLO,
  Zeus: ZEUS,
  Themis: THEMIS,
  Circe: [],
  Janus: [],
  Eris: [],
  Demeter: [],
  Argus: [],
};

// A plain JSON reply as the runtime expects it (core/decide.js parses it, server/agents/actions.js validates it).
function reply(index, step) {
  return {
    content: JSON.stringify({ reason: `script step ${index}`, action: step, say: null }),
    reasoning: null,
    latencyMs: 1,
    usage: null,
    costUsd: 0,
  };
}

export function createClient() {
  const progress = new Map(); // name -> index of the script step the person is on (-1 before the first decision)
  const attempts = new Map(); // name -> times the current step has been sent again after a refusal
  const gated = new Set(); // names waiting at a gate: their step is not due yet, so the index does not move
  const lastAction = new Map(); // name -> the step last sent (for reading a scenario run)

  // The step due for this person now: a gate that is still closed becomes a wait.
  function present(name, script) {
    const index = progress.get(name) ?? -1;
    const entry = script[index];
    if (entry && entry.gate && !entry.gate(progress)) {
      gated.add(name);
      return { index, step: { ...WAIT_STEP }, waiting: true };
    }
    gated.delete(name);
    if (!entry) return { index, step: { ...WAIT_STEP }, waiting: false };
    return { index, step: entry.step ?? entry, waiting: false };
  }

  // Moves to the next step unless the person is still at a closed gate.
  function moveOn(name, script) {
    attempts.set(name, 0);
    if (gated.has(name)) return;
    progress.set(name, Math.min((progress.get(name) ?? -1) + 1, script.length));
  }

  return {
    model: 'scripted',
    provider: 'scripted',
    async complete(messages) {
      const system = String(messages.find((m) => m.role === 'system')?.content ?? '');
      const match = /^You are (\w+)\./.exec(system);
      const name = match ? match[1] : '';
      const script = SCRIPTS[name] ?? [];
      const last = String(messages[messages.length - 1]?.content ?? '');
      const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
      const started = (progress.get(name) ?? -1) >= 0;

      if (started && last.includes(RETRY_TEXT)) {
        // The reply was not valid JSON: send the same step again.
      } else if (started && first.includes(FEEDBACK_TEXT) && (attempts.get(name) ?? 0) < MAX_REPEATS) {
        // The step was refused: try it again, up to MAX_REPEATS times.
        attempts.set(name, (attempts.get(name) ?? 0) + 1);
      } else if (started && first.includes(BUSY_TEXT)) {
        // A decision during an action (for example a map discovery while walking) continues that
        // action: send the same step, or the executor would restart or replace it.
      } else {
        moveOn(name, script);
      }

      const { index, step } = present(name, script);
      lastAction.set(name, step);
      return reply(index, step);
    },
  };
}
