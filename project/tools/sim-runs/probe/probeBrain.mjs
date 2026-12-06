// Probe brain: plays a fixed battery of every action for Apollo (Zeus just stands near the spawn),
// and writes what the agent could see and what the world answered at every step to PROBE_LOG.
// Used with tools/live-test.mjs --brain. No model involved.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nearestOnPolyline } from '../../../shared/layout.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const layout = JSON.parse(fs.readFileSync(process.env.PROBE_LAYOUT || path.join(ROOT, 'test', 'fixtures', 'map-original', 'layout.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const LOG = process.env.PROBE_LOG || path.join(ROOT, 'test-runs', 'probe.jsonl');
const STOP = process.env.PROBE_STOP || `${LOG}.done`;

const act = (name, args = {}) => ({ name, args });
const moveTo = (x, z) => act('move_to', { x, z });
const travel = (zone) => act('travel_to', { zone });
const food = (id) => layout.food.sources.find((f) => f.id === id);
const F30 = food('food-30');
const riverB = layout.river.edgeB;
const edge = riverB[riverB.length - 6];
const nearA = nearestOnPolyline(layout.river.edgeA, edge[0], edge[1]);
const len = Math.hypot(edge[0] - nearA.x, edge[1] - nearA.z) || 1;
const BANK = { x: edge[0] + (3 * (edge[0] - nearA.x)) / len, z: edge[1] + (3 * (edge[1] - nearA.z)) / len };
const pool = layout.waterfall.pool.center;

const pos = (p) => { const m = /You are at \(([-\d.]+), ([-\d.]+), ([-\d.]+)\)/.exec(p); return m ? { x: +m[1], y: +m[2], z: +m[3] } : { x: 0, y: 0, z: 0 }; };
const firstPiece = (p) => { const m = /Structures nearby:\n- ([\w-]+): (\w+) \(built/.exec(p); return m ? m[1] : null; };
const firstStash = (p) => { const m = /Stashes you can see:\n- ([\w-]+):/.exec(p); return m ? m[1] : null; };
const firstRec = (p) => { const m = /Your recordings: ([\w-]+)/.exec(p) || /recording[s]? ?\(?id[: ]+([\w-]+)/i.exec(p); return m ? m[1] : null; };

// Each step: [label, fn(promptText) -> action]
const APOLLO = [
  ['baseline wait', () => act('wait', { seconds: 2 })],
  ['look_at Zeus', () => act('look_at', { who: 'Zeus' })],
  ['go_to Zeus (name)', () => act('go_to', { target: 'Zeus' })],
  ['move_to 10 m east', () => moveTo(10, 0)],
  ['move_to 40 m NE (inside road corridor)', () => moveTo(40, -20)],
  ['move_to 150 m east along road', () => moveTo(150, 0)],
  ['move_to 400 m east', () => moveTo(400, 0)],
  ['travel_to meridian', () => travel('meridian')],
  ['travel_to Meridian City (display name)', () => travel('Meridian City')],
  ['travel_to neon', () => travel('neon')],
  ['travel_to meshcity', () => travel('meshcity')],
  ['travel_to fortnite-city', () => travel('fortnite-city')],
  ['travel_to frontline', () => travel('frontline')],
  ['travel_to elderbloom', () => travel('elderbloom')],
  ['travel_to octree', () => travel('octree')],
  ['travel_to unknown zone (bad name)', () => travel('river')],
  ['move_to start (0,0)', () => moveTo(0, 0)],
  ['move_to 480 m north (food region, blind coords)', () => moveTo(F30.x, F30.z + 40)],
  ['move_to food-30', () => moveTo(F30.x, F30.z)],
  ['gather food-30 #1', () => act('gather', { target_id: 'food-30' })],
  ['gather food-30 #2', () => act('gather', { target_id: 'food-30' })],
  ['gather food-30 #3', () => act('gather', { target_id: 'food-30' })],
  ['gather food-30 #4 (should be empty)', () => act('gather', { target_id: 'food-30' })],
  ['gather unknown id', () => act('gather', { target_id: 'food-1' })],
  ['eat', () => act('eat')],
  ['store with no home', () => act('store', { count: 1 })],
  ['drink away from water', () => act('drink')],
  ['move_to river bank', () => moveTo(BANK.x, BANK.z)],
  ['drink at river', () => act('drink')],
  ['move_to waterfall pool', () => moveTo(pool[0] + 20, pool[1])],
  ['drink at waterfall', () => act('drink')],
  ['claim_home here', () => act('claim_home', { target_id: 'here' })],
  ['store 2', () => act('store', { count: 2 })],
  ['rest', () => act('rest')],
  ['record', () => act('record')],
  ['build wall', (p) => { const c = pos(p); return act('build', { piece: 'wall', position: { x: c.x + 2, y: c.y, z: c.z }, rotation: 0 }); }],
  ['build floor', (p) => { const c = pos(p); return act('build', { piece: 'floor', position: { x: c.x, y: c.y, z: c.z + 3 }, rotation: 0 }); }],
  ['build roof', (p) => { const c = pos(p); return act('build', { piece: 'roof', position: { x: c.x, y: c.y + 3, z: c.z + 3 }, rotation: 0 }); }],
  ['build door', (p) => { const c = pos(p); return act('build', { piece: 'door', position: { x: c.x - 2, y: c.y, z: c.z }, rotation: 90 }); }],
  ['build window', (p) => { const c = pos(p); return act('build', { piece: 'window', position: { x: c.x - 2, y: c.y, z: c.z + 2 }, rotation: 90 }); }],
  ['build stairs', (p) => { const c = pos(p); return act('build', { piece: 'stairs', position: { x: c.x, y: c.y, z: c.z - 3 }, rotation: 0 }); }],
  ['build too far away', (p) => { const c = pos(p); return act('build', { piece: 'wall', position: { x: c.x + 30, y: c.y, z: c.z }, rotation: 0 }); }],
  ['build same cell twice', (p) => { const c = pos(p); return act('build', { piece: 'wall', position: { x: c.x + 2, y: c.y, z: c.z }, rotation: 0 }); }],
  ['wait for building', () => act('wait', { seconds: 10 })],
  ['destroy first nearby piece', (p) => act('destroy', { target_id: firstPiece(p) || 'none' })],
  ['go_to piece id', (p) => act('go_to', { target: firstPiece(p) || 'none' })],
  ['take from own stash', (p) => act('take', { stash_id: firstStash(p) || 'stash-home-Apollo', count: 1 })],
  ['show recording to Zeus (far away)', (p) => act('show', { recording_id: firstRec(p) || 'unknown', person: 'Zeus' })],
  ['go_to nonexistent target', () => act('go_to', { target: 'water' })],
  ['move_to unreachable (map-edge)', () => moveTo(0, -2000)],
  ['move_to inside the sea of nothing (west)', () => moveTo(-1500, 0)],
  ['follow Zeus (never ends by itself)', () => act('follow', { who: 'Zeus' })],
  ['final wait', () => act('wait', { seconds: 2 })],
];
const ZEUS = [['wait', () => act('wait', { seconds: 30 })]];
const APOLLO2 = [
  ['wait', () => act('wait', { seconds: 2 })],
  ['move_to food-30 (1.1 km walk)', () => moveTo(F30.x, F30.z)],
  ['gather food-30 #1', () => act('gather', { target_id: 'food-30' })],
  ['gather food-30 #2', () => act('gather', { target_id: 'food-30' })],
  ['gather food-30 #3', () => act('gather', { target_id: 'food-30' })],
  ['gather food-30 #4 (empty?)', () => act('gather', { target_id: 'food-30' })],
  ['eat', () => act('eat')],
  ['claim_home here', () => act('claim_home', { target_id: 'here' })],
  ['store 2', () => act('store', { count: 2 })],
  ['take own stash', (p) => act('take', { stash_id: firstStash(p) || 'stash-home-Apollo', count: 1 })],
  ['show recording (none yet)', () => act('show', { recording_id: 'rec-1', person: 'Zeus' })],
  ['record', () => act('record')],
  ['show recording to Zeus', (p) => act('show', { recording_id: firstRec(p) || 'rec-1', person: 'Zeus' })],
  ['go_to food source id', () => act('go_to', { target: 'food-31' })],
  ['move_to river bank', () => moveTo(BANK.x, BANK.z)],
  ['drink at river', () => act('drink')],
  ['move_to waterfall pool edge', () => moveTo(pool[0] + 20, pool[1])],
  ['drink at waterfall', () => act('drink')],
  ['END wait', () => act('wait', { seconds: 2 })],
];
const ZEUS2 = [['wait', () => act('wait', { seconds: 30 })], ['wait', () => act('wait', { seconds: 30 })], ['move_to beside food-30', () => moveTo(F30.x + 3, F30.z)], ['wait', () => act('wait', { seconds: 30 })]];
const APOLLO3 = [
  ['record', () => act('record')],
  ['show recording to Zeus (close)', (p) => act('show', { recording_id: firstRec(p) || 'rec-1', person: 'Zeus' })],
  ['look_at Zeus', () => act('look_at', { who: 'Zeus' })],
  ['follow Zeus END', () => act('follow', { who: 'Zeus' })],
];
const DEFAULT_WAIT = [['wait', () => act('wait', { seconds: 30 })]];
const APOLLO4 = [
  ['wait', () => act('wait', { seconds: 2 })],
  ['move_to north fields (442,-1000)', () => moveTo(442, -1000)],
  ['travel_to the river', () => act('travel_to', { zone: 'the river' })],
  ['drink', () => act('drink')],
  ['END wait', () => act('wait', { seconds: 2 })],
];
const SET4 = process.env.PROBE_SET === '4';
const SET2 = process.env.PROBE_SET === '2';
const SET3 = process.env.PROBE_SET === '3';
const SCRIPTS = SET4
  ? { Apollo: APOLLO4, Zeus: ZEUS }
  : SET3
  ? { Apollo: APOLLO3, Zeus: ZEUS }
  : SET2
    ? { Apollo: APOLLO2, Zeus: ZEUS2 }
    : {
        Apollo: APOLLO,
        Zeus: ZEUS,
        Circe: DEFAULT_WAIT,
        Janus: DEFAULT_WAIT,
        Eris: DEFAULT_WAIT,
        Demeter: DEFAULT_WAIT,
        Argus: DEFAULT_WAIT,
        Themis: DEFAULT_WAIT,
      };

const RETRY_TEXT = 'Your last reply was not valid JSON';
const BUSY_TEXT = 'continues it rather than restarting';
const index = new Map();
const lastLabel = new Map();
fs.mkdirSync(path.dirname(LOG), { recursive: true });
const write = (o) => fs.appendFileSync(LOG, `${JSON.stringify(o)}\n`);

export function createClient() {
  return {
    model: 'probe', provider: 'probe',
    async complete(messages) {
      const system = String(messages.find((m) => m.role === 'system')?.content ?? '');
      const name = (/^You are (\w+)\./.exec(system) || [])[1] || '';
      const script = SCRIPTS[name] ?? DEFAULT_WAIT;
      const clamp = (n) => Math.min(n, script.length - 1);
      const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
      const last = String(messages[messages.length - 1]?.content ?? '');
      let i = index.get(name) ?? -1;
      const repeat = i >= 0 && (last.includes(RETRY_TEXT) || first.includes(BUSY_TEXT));
      if (!repeat) i = Math.min(i + 1, script.length - 1);
      index.set(name, i);
      const [label, fn] = script[i];
      // What the previous step led to, read from this prompt.
      const tail = first.slice(first.indexOf('You are at'));
      write({
        agent: name, step: i, repeat, prevLabel: lastLabel.get(name) ?? null,
        prevFeedback: (/Your last decision could not be carried out: ([^\n]+)/.exec(first) || [])[1] ?? null,
        prevResult: (/Your last action's result: ([^\n]+)/.exec(first) || [])[1] ?? null,
        view: tail.slice(0, 1400),
      });
      if (name === 'Apollo' && (label.startsWith('follow') || label.startsWith('END')) && !repeat) fs.writeFileSync(STOP, 'done');
      lastLabel.set(name, label);
      const step = fn(first);
      write({ agent: name, step: i, doing: label, action: step });
      return { content: JSON.stringify({ reason: label, action: step, say: null }), reasoning: null, latencyMs: 1, usage: null, costUsd: 0 };
    },
  };
}
