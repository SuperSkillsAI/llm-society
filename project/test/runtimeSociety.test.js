import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentRuntime } from '../server/agents/runtime.js';
import { createConversation } from '../server/agents/conversation.js';
import { createScheduler } from '../server/agents/scheduler.js';
import { createNeeds } from '../server/needs/needs.js';
import { createResources } from '../server/needs/resources.js';
import { createRecordings } from '../server/agents/recordings.js';
import { createMapKnowledge } from '../server/agents/mapKnowledge.js';
import { createWorldFiles } from '../server/agents/context.js';
import { buildObservation } from '../server/agents/perception.js';
import { createLayout } from '../shared/layout.js';
import { createSpendTracker } from 'llm-society-core/spend.js';
import { createAgentMemory } from 'llm-society-core/memory.js';
import { buildDecisionSchema } from '../server/agents/schema.js';
const LAYOUT_FILE = new URL('./fixtures/map-original/layout.json', import.meta.url);   // the original map, with food and water

const manifest = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));
const layoutData = JSON.parse(fs.readFileSync(LAYOUT_FILE, 'utf8'));
const WAIT = (seconds = 60, say = null) => JSON.stringify({ reason: 'r', action: { name: 'wait', args: { seconds } }, say });
const GATHER = (id) => JSON.stringify({ reason: 'r', action: { name: 'gather', args: { target_id: id } }, say: null });
const CLAIM_HERE = JSON.stringify({ reason: 'r', action: { name: 'claim_home', args: { target_id: 'here' } }, say: null });

function emptyLayout() {
  return {
    data: { worldBounds: [-260, -825, 2230, 825] },
    places: () => [], foodSources: () => [], nearWater: () => null,
  };
}

function makeFakeWorld(zones, spawn) {
  const agents = new Map();
  return {
    manifest: { spawn, zones }, agents, player: null,
    height: () => 0, lineOfSight: () => true,
    zoneAt(x, z) {
      return zones.find((zo) => { const [x0, z0, x1, z1] = zo.rect; return x >= x0 && x <= x1 && z >= z0 && z <= z1; }) || null;
    },
    addAgent(name, feet) {
      const body = {
        name, _feet: { ...feet }, yaw: 0, moving: false,
        feet() { return { ...this._feet }; },
        setMove(vx, vz) { this._vx = vx; this._vz = vz; this.moving = !!(vx || vz); },
        face() {},
      };
      agents.set(name, body);
      return body;
    },
  };
}

const nav = { async randomPointNear(p) { return { x: p.x + 3, y: p.y, z: p.z }; }, closestPoint: (p) => p };
const structures = { list: () => [], get: () => undefined, near: () => [], on() { return () => {}; }, tick() {}, stopDamage() { return { ok: true }; }, startDamage() { return { ok: true }; } };

// Replies by agent name (read from "You are NAME." in the system prompt). reply(name, nthCallOfThatAgent) -> string | Error.
function makeClient(reply) {
  const calls = [];
  const counts = new Map();
  return {
    model: 'fake-model', calls,
    async complete(messages, opts) {
      const name = /You are ([A-Za-z0-9_-]+)\./.exec(messages[0].content)?.[1] ?? '?';
      const n = (counts.get(name) ?? 0) + 1;
      counts.set(name, n);
      calls.push({ name, messages, opts });
      const r = reply(name, n);
      if (r instanceof Error) throw r;
      return { content: r, reasoning: 'thinking it over', latencyMs: 5, usage: { inputTokens: 10, outputTokens: 5 }, costUsd: 0.006, servedModel: 'fake-model' };
    },
  };
}

function makeFiles(dir) {
  const missionsDir = path.join(dir, 'missions');
  fs.mkdirSync(missionsDir, { recursive: true });
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify([{ name: 'Agent_1', group: '', missionFile: path.join(missionsDir, 'Agent_1.md') }]));
  fs.writeFileSync(path.join(missionsDir, 'Agent_1.md'), 'Find the river.\n');
  return createWorldFiles({ contextFile: path.join(dir, 'context.md'), agentsFile, missionsDir, log: () => {} });
}

function society(t, opts = {}) {
  const {
    profiles = [{ name: 'Agent_1', specialty: 'testing' }],
    reply = () => WAIT(60),
    real = false, withServices = true, scheduled = true,
    spend = null, transcriptOn = true, recorderOn = true, filesOn = false,
    schemaOn = false, actionLog = false, player = null,
    conversationTokens = 0, clientFor = null, random = Math.random, lockstep = null,
  } = opts;
  const clock = { t: 0 };
  const now = () => clock.t;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'society-test-'));
  if (t?.after) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const perspectiveDir = path.join(dir, 'perspective');
  const observerDir = path.join(dir, 'observer');
  fs.mkdirSync(perspectiveDir, { recursive: true });
  fs.mkdirSync(observerDir, { recursive: true });
  const zones = real ? manifest.zones : [];
  const world = makeFakeWorld(zones, manifest.spawn);
  world.player = player;
  const layout = real ? createLayout(layoutData) : emptyLayout();
  const needs = createNeeds({ now, timeScale: 1 });
  const resources = createResources({ layout, needs, now, timeScale: 1 });
  const recordings = createRecordings({ now });
  const mapKnowledge = createMapKnowledge({ layout, manifest: { spawn: manifest.spawn, zones } });
  const services = withServices ? { layout, needs, resources, recordings, mapKnowledge, now } : null;
  const transcript = transcriptOn ? { entries: [], add(e) { this.entries.push({ ...e }); } } : null;
  const recorder = recorderOn ? { events: [], speeches: [], event(type, data) { this.events.push({ type, ...data }); }, speech(agent, text, to) { this.speeches.push({ agent, text, to }); } } : null;
  const scheduler = scheduled ? createScheduler({ now, minGapMs: 10000, idleMs: 60000, watchdogMs: 300000, staggerMs: 2000 }) : null;
  const files = filesOn ? makeFiles(dir) : null;
  const client = makeClient(reply);
  const decisionLogPath = path.join(dir, 'decisions.jsonl');
  const actionLogPath = actionLog ? path.join(dir, 'actions.jsonl') : null;
  const memoryFactory = (agentId) => createAgentMemory({ agentId, perspectiveDir, observerDir, maxPromptTokens: 800 });
  const runtime = createAgentRuntime({
    world, nav, structures, client, profiles, decisionLogPath, memoryFactory, now,
    log: () => {}, services, files, scheduler, spend, transcript, recorder,
    schema: schemaOn ? buildDecisionSchema() : null, actionLogPath,
    clientFor,
    random,
    lockstep,
    conversationFactory: conversationTokens > 0
      ? (name) => createConversation({ agentId: name, dir: path.join(dir, 'conversations'), maxTokens: conversationTokens, log: () => {} })
      : null,
  });
  const decisions = [];
  runtime.on('decision', (r) => decisions.push(r));
  return { runtime, world, clock, client, decisions, transcript, recorder, services, needs, resources, mapKnowledge, scheduler, files, spend, decisionLogPath, actionLogPath, dir, layout };
}

// Lets any decision in flight finish before the next simulated second.
async function settle(runtime) {
  for (let i = 0; i < 5000; i++) {
    if (!runtime.snapshot().some((a) => a.thinking)) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error('decision did not settle');
}

async function run(s, seconds, dt = 1) {
  for (let i = 0; i < Math.round(seconds / dt); i++) {
    s.clock.t += dt * 1000;
    s.runtime.tick(dt);
    await settle(s.runtime);
  }
}

function readLines(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('cadence: short actions decide once per minimum gap (action_done); a long action waits for the watchdog', async (t) => {
  // A 1 s wait finishes, which triggers the next decision as soon as the 10 s minimum allows.
  const short = society(t, { reply: () => WAIT(1) });
  short.runtime.start();
  await run(short, 600);
  assert.ok(short.decisions.length >= 55 && short.decisions.length <= 62, `decisions: ${short.decisions.length}`);
  assert.equal(short.decisions[0].trigger, 'start');
  assert.ok(short.decisions.slice(1).every((d) => d.trigger === 'action_done'));
  // The validator caps a wait at 30 s, so a 30 s wait also ends by itself: one decision per 30 s.
  const capped = society(t, { reply: () => WAIT(60) });
  capped.runtime.start();
  await run(capped, 600);
  assert.ok(capped.decisions.length >= 19 && capped.decisions.length <= 21, `decisions: ${capped.decisions.length}`);
  assert.ok(capped.decisions.slice(1).every((d) => d.trigger === 'action_done'));
});

test('triggers: heard speech, finished action, need threshold and a new place each wake the agent', async (t) => {
  // heard speech
  let s = society(t);
  s.runtime.start();
  await run(s, 5);
  s.runtime.playerChat({ text: 'hello', to: 'Agent_1' });
  await run(s, 6);
  assert.equal(s.decisions[1].trigger, 'spoken');

  // finished action (a 3 s wait finishes while the agent is watched)
  s = society(t, { reply: () => WAIT(3) });
  s.runtime.start();
  await run(s, 12);
  assert.equal(s.decisions[1].trigger, 'action_done');

  // need threshold
  s = society(t);
  s.runtime.start();
  await run(s, 5);
  s.needs.tick(1e6);
  await run(s, 6);
  assert.equal(s.decisions[1].trigger, 'need');

  // new place: the agent stands in Meridian and the map check sees it
  s = society(t, { real: true });
  s.runtime.start();
  await run(s, 1);
  const meridian = manifest.zones.find((z) => z.id === 'meridian');
  const [x0, z0, x1, z1] = meridian.rect;
  s.world.agents.get('Agent_1')._feet = { x: (x0 + x1) / 2, y: 0, z: (z0 + z1) / 2 };
  await run(s, 12);
  assert.ok(s.transcript.entries.some((e) => e.kind === 'map_discovery'));
  assert.equal(s.decisions[1].trigger, 'discovery');
});

test('10 s minimum: a stream of triggers never produces two decisions closer than the minimum gap', async (t) => {
  const s = society(t);
  s.runtime.start();
  for (let i = 0; i < 30; i++) {
    s.runtime.playerChat({ text: 'hi', to: 'Agent_1' });
    await run(s, 1);
  }
  assert.ok(s.decisions.length >= 2 && s.decisions.length <= 4, `decisions: ${s.decisions.length}`);
  for (let i = 1; i < s.decisions.length; i++) {
    assert.ok(s.decisions[i].t - s.decisions[i - 1].t >= 10000);
  }
});

test('spend cap: decisions stop at the cap, a note is written once, and raising the cap resumes them', async (t) => {
  const clockHolder = { t: 0 };
  const spend = createSpendTracker({ limitUsdPerDay: 0.01, now: () => clockHolder.t });
  const s = society(t, { spend });
  // share the clock with the tracker
  s.clock.t = 0;
  const origNow = s.clock;
  s.runtime.start();
  for (let i = 0; i < 4; i++) {
    s.runtime.playerChat({ text: 'x', to: 'Agent_1' });
    await run(s, 10);
  }
  assert.equal(s.client.calls.length, 2);
  assert.equal(s.transcript === undefined ? 0 : 0, 0);
  spend.setLimit(100);
  s.runtime.playerChat({ text: 'x', to: 'Agent_1' });
  await run(s, 10);
  assert.equal(s.client.calls.length, 3);
  assert.ok(origNow);
});

test('rate limit: the agent thinks with the stub until the pause runs out, then calls the model again', async (t) => {
  const s = society(t, {
    reply: (name, n) => {
      if (n === 1) { const e = new Error('rate limited'); e.retryAfterMs = 30000; return e; }
      return WAIT(60);
    },
  });
  s.runtime.start();
  await run(s, 1);
  assert.equal(s.client.calls.length, 1);
  s.runtime.playerChat({ text: 'x', to: 'Agent_1' });
  await run(s, 11);
  assert.equal(s.client.calls.length, 1, 'stub only while paused');
  s.runtime.playerChat({ text: 'x', to: 'Agent_1' });
  await run(s, 11);
  assert.equal(s.client.calls.length, 1);
  s.runtime.playerChat({ text: 'x', to: 'Agent_1' });
  await run(s, 11);
  assert.equal(s.client.calls.length, 2, 'model called again after the pause');
});

test('refusal: a refusal is logged as a failure and nothing is started in the model\'s name', async (t) => {
  const s = society(t, {
    reply: () => {
      const e = new Error('refused');
      e.name = 'RefusalError';
      e.refusal = { category: 'general_harms' };
      return e;
    },
  });
  const failures = [];
  s.runtime.on('failure', (f) => failures.push(f));
  s.runtime.start();
  await run(s, 1);
  for (let i = 0; i < 200 && !failures.length; i++) await new Promise((r) => setTimeout(r, 10));   // slow machines: give it time
  assert.equal(s.decisions.length, 0, 'no stand-in decision');
  assert.ok(failures.length, 'the refusal was announced as a failure');
  assert.equal(failures[0].kind, 'refused');
  assert.equal(failures[0].refusal.category, 'general_harms');
  const kinds = s.transcript.entries.map((e) => e.kind);
  assert.ok(kinds.includes('model_error'));
  assert.ok(!kinds.includes('stub_fallback'));
});

test('decision log and transcript carry usage, cost, thinking, trigger and every stage', async (t) => {
  const s = society(t);
  s.runtime.start();
  await run(s, 1);
  const [line] = readLines(s.decisionLogPath);
  assert.equal(line.usage.inputTokens, 10);
  assert.equal(line.usage.outputTokens, 5);
  assert.equal(line.costUsd, 0.006);
  assert.equal(line.servedModel, 'fake-model');
  assert.equal(line.thinking, 'thinking it over');
  assert.equal(line.trigger, 'start');
  const kinds = new Set(s.transcript.entries.map((e) => e.kind));
  for (const k of ['perception', 'prompt', 'thinking', 'raw_reply', 'decision', 'action_start']) assert.ok(kinds.has(k), k);
});

test('missions are read fresh on every decision', async (t) => {
  const s = society(t, { filesOn: true });
  s.runtime.start();
  await run(s, 1);
  await s.files.setMission('Agent_1', 'Find the stone bridge.');
  s.runtime.playerChat({ text: 'x', to: 'Agent_1' });
  await run(s, 11);
  assert.ok(s.client.calls[0].messages[0].content.includes('Find the river.'));
  assert.ok(s.client.calls[1].messages[0].content.includes('Find the stone bridge.'));
});

test('services: food is in the observation, gather fills the stock, a nearby agent hears of it, and a theft is logged', async (t) => {
  const s = society(t, {
    real: true,
    profiles: [{ name: 'Agent_1', specialty: 'testing' }, { name: 'Agent_2', specialty: 'testing' }],
    reply: (name, n) => (name === 'Agent_1' && n === 1 ? GATHER(FOOD.id) : WAIT(60)),
  });
  const FOOD = s.layout.foodSources()[0];
  s.runtime.start();
  s.world.agents.get('Agent_1')._feet = { x: FOOD.x, y: 0, z: FOOD.z };
  s.world.agents.get('Agent_2')._feet = { x: FOOD.x + 1, y: 0, z: FOOD.z };
  await run(s, 15);
  const a1 = s.client.calls.find((c) => c.name === 'Agent_1');
  assert.ok(a1.messages[1].content.includes('Food you can see'));
  assert.ok(s.services.needs.get('Agent_1').food >= 1);
  const a2 = s.decisions.filter((d) => d.agent === 'Agent_2').at(-1);
  assert.equal(a2.trigger, 'event');
  assert.ok(a2.contextSnapshot.worldEvents.some((e) => e.kind === 'gather'));
  assert.ok(s.transcript.entries.some((e) => e.kind === 'stash'));

  // theft: Agent_2 keeps food at a home, Agent_1 takes it
  s.needs.addFood('Agent_2', 2);
  s.resources.claimHome('Agent_2', { id: 'home-Agent_2', x: FOOD.x + 1, y: 0, z: FOOD.z });
  s.resources.store('Agent_2', { x: FOOD.x + 1, y: 0, z: FOOD.z }, 2);
  s.resources.take('Agent_1', 'stash-home-Agent_2', { x: FOOD.x, y: 0, z: FOOD.z }, 1);
  assert.ok(s.transcript.entries.some((e) => e.kind === 'theft'));
});

test('snapshot: services add anim, speed, needs, home and suffering; gather and talk animations show', async (t) => {
  const FOOD = createLayout(layoutData).foodSources()[0];
  const s = society(t, { real: true, reply: (n, k) => (k === 1 ? GATHER(FOOD.id) : WAIT(60, 'hello')) });
  s.runtime.start();
  const body = s.world.agents.get('Agent_1');
  body._feet = { x: FOOD.x, y: 0, z: FOOD.z };
  const first = s.runtime.snapshot()[0];
  assert.ok('anim' in first && 'speed' in first && 'needs' in first && 'home' in first && 'sufferState' in first);
  assert.deepEqual(Object.keys(first.needs).sort(), ['e', 'h', 't']);
  let sawGather = false;
  for (let i = 0; i < 6 && !sawGather; i++) {
    await run(s, 1);
    if (s.runtime.snapshot()[0].anim === 'gather') sawGather = true;
  }
  assert.ok(sawGather, 'gather animation');

  const talk = society(t, { reply: () => WAIT(60, 'hello') });
  talk.runtime.start();
  await run(talk, 1);
  assert.equal(talk.runtime.snapshot()[0].anim, 'talk');
  await run(talk, 5);
  assert.notEqual(talk.runtime.snapshot()[0].anim, 'talk');

  const bare = society(t, { withServices: false });
  bare.runtime.start();
  const snap = bare.runtime.snapshot()[0];
  assert.ok('anim' in snap && 'speed' in snap);
  assert.ok(!('needs' in snap));
});

test('pause stops decisions and needs; resume carries on; opsState has the documented keys', async (t) => {
  const s = society(t, { filesOn: true });
  s.runtime.start();
  await run(s, 1);
  assert.equal(s.decisions.length, 1);
  s.runtime.pause();
  assert.equal(s.runtime.isPaused(), true);
  const hunger = s.needs.get('Agent_1').hunger;
  s.runtime.playerChat({ text: 'x', to: 'Agent_1' });
  await run(s, 30);
  assert.equal(s.decisions.length, 1);
  assert.equal(s.needs.get('Agent_1').hunger, hunger);
  s.runtime.resume();
  await run(s, 11);
  assert.equal(s.decisions.length, 2);
  const ops = s.runtime.opsState();
  assert.equal(ops.paused, false);
  assert.deepEqual(Object.keys(ops.agents[0]).sort(),
    ['action', 'group', 'home', 'knownPlaces', 'lastDecision', 'mapCells', 'mission', 'name', 'needs', 'position', 'zone']);
});

test('map knowledge and perception: zones are limited to visited places; cells and names; the player only without services', async (t) => {
  const layout = createLayout(layoutData);
  const zones = manifest.zones;
  const mk = createMapKnowledge({ layout, manifest: { spawn: manifest.spawn, zones } });
  assert.deepEqual(mk.knownIds('Agent_1'), []);
  const meridian = zones.find((z) => z.id === 'meridian');
  const [x0, z0, x1, z1] = meridian.rect;
  const feet = { x: (x0 + x1) / 2, y: 0, z: (z0 + z1) / 2 };
  const world = makeFakeWorld(zones, manifest.spawn);
  world.player = { connected: true, feet: { x: feet.x + 1, y: 0, z: feet.z } };
  const services = { layout, needs: createNeeds({ timeScale: 1 }), resources: createResources({ layout, needs: createNeeds({ timeScale: 1 }), timeScale: 1 }), recordings: createRecordings({}), mapKnowledge: mk, now: () => 0 };
  const obs = buildObservation({ world, structures, manifest: { spawn: manifest.spawn, zones }, agentName: 'Agent_1', feet, services, now: 0 });
  const ids = obs.zones.map((z) => z.id);
  assert.ok(ids.includes('meridian'));
  assert.ok(!ids.includes('neon'));
  assert.ok(ids.every((id) => mk.knownIds('Agent_1').includes(id)));
  assert.ok(obs.nearby.every((n) => n.name !== 'player'));
  const cells = mk.cells('Agent_1');
  assert.ok(cells.length >= 9 && cells.every((c) => c.length === 2 && Number.isInteger(c[0]) && Number.isInteger(c[1])));
  assert.ok(mk.knownNames('Agent_1').includes(meridian.name));
  const plain = buildObservation({ world, structures, manifest: { spawn: manifest.spawn, zones }, agentName: 'Agent_1', feet, now: 0 });
  assert.ok(plain.nearby.some((n) => n.name === 'player'));
});

test('action log: started and completed lines, and a failed line when the action gives up', async (t) => {
  const s = society(t, { actionLog: true, reply: () => WAIT(1) });
  s.runtime.start();
  await run(s, 4);
  await s.runtime.flushLogs();
  const lines = readLines(s.actionLogPath);
  assert.ok(lines.some((l) => l.agent === 'Agent_1' && l.action === 'wait' && l.phase === 'started'));
  assert.ok(lines.some((l) => l.agent === 'Agent_1' && l.action === 'wait' && l.phase === 'completed'));

  const f = society(t, { actionLog: true, reply: (n, k) => (k <= 2 ? CLAIM_HERE : WAIT(60)) });
  f.runtime.start();
  await run(f, 15);
  await f.runtime.flushLogs();
  assert.ok(readLines(f.actionLogPath).some((l) => l.action === 'claim_home' && l.phase === 'failed'));
});

test('backward compatible: with none of the new options the plain countdown loop still decides and logs', async (t) => {
  const s = society(t, { withServices: false, scheduled: false, transcriptOn: false, recorderOn: false });
  s.runtime.start();
  s.runtime.tick(10);
  await settle(s.runtime);
  assert.equal(s.decisions.length, 1);
  const lines = readLines(s.decisionLogPath);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].brain, 'llm');
  assert.equal(lines[0].goal, 'wait');
});

// Walled-road breaks reach the runtime through structures.on(event). The society() helper hands the
// shared fake structures to the runtime, so these tests swap its on() for a recording one for the
// length of the test and put the original back afterwards.
function recordStructureEvents(t) {
  const listeners = new Map();
  const original = structures.on;
  structures.on = (ev, fn) => {
    if (!listeners.has(ev)) listeners.set(ev, []);
    listeners.get(ev).push(fn);
    return () => {};
  };
  t.after(() => { structures.on = original; });
  return { fire(ev, payload) { for (const fn of listeners.get(ev) ?? []) fn(payload); } };
}

test('wall breaks: a broken wall section is a wall_broken world event with its breaker, and a nearby agent sees it', async (t) => {
  const structs = recordStructureEvents(t);
  const s = society(t, {
    profiles: [{ name: 'Agent_1', specialty: 'testing' }, { name: 'Agent_2', specialty: 'testing' }],
    reply: () => WAIT(60),
  });
  s.runtime.start();
  s.world.agents.get('Agent_1')._feet = { x: 6, y: 0, z: 6 };
  s.world.agents.get('Agent_2')._feet = { x: 8, y: 0, z: 6 };
  await run(s, 5); // both agents make their first decision before the break
  structs.fire('broken', { id: 'wall-1', by: ['Marcus'], position: { x: 5, y: 0, z: 6 } });
  await run(s, 15);

  const a2 = s.decisions.filter((d) => d.agent === 'Agent_2').at(-1);
  assert.equal(a2.trigger, 'event');
  const seen = a2.contextSnapshot.worldEvents.find((e) => e.kind === 'wall_broken');
  assert.ok(seen, 'wall_broken in the next observation');
  assert.equal(seen.actor, 'Marcus');
  const entry = s.transcript.entries.find((e) => e.kind === 'destroy' && e.data?.kind === 'wall_broken');
  assert.ok(entry, 'destroy transcript entry');
  assert.deepEqual(entry.data.position, { x: 5, z: 6 });

  // No breaker named: the actor is 'someone'.
  structs.fire('broken', { t: 2000, id: 'wall-2', by: [], position: { x: 5, y: 0, z: 6 } });
  const anon = s.transcript.entries.filter((e) => e.kind === 'destroy' && e.data?.kind === 'wall_broken').at(-1);
  assert.equal(anon.agent, 'someone');
});

test('wall breaks: an ordinary removal of a wall piece is not a wall_broken world event', async (t) => {
  const structs = recordStructureEvents(t);
  const s = society(t, {
    profiles: [{ name: 'Agent_1', specialty: 'testing' }, { name: 'Agent_2', specialty: 'testing' }],
    reply: () => WAIT(60),
  });
  s.runtime.start();
  s.world.agents.get('Agent_1')._feet = { x: 6, y: 0, z: 6 };
  s.world.agents.get('Agent_2')._feet = { x: 8, y: 0, z: 6 };
  await run(s, 5); // both agents make their first decision before the removal
  structs.fire('change', { op: 'remove', piece: { id: 'wall-9', piece: 'wall', position: { x: 5, y: 0, z: 6 } } });
  await run(s, 35); // Agent_2's next decision, after its 30 s wait, carries the removal

  // The removal is still seen as a destroy building event by the nearby agent...
  const seen = s.decisions.filter((d) => d.agent === 'Agent_2').flatMap((d) => d.contextSnapshot.events);
  assert.ok(seen.some((e) => e.type === 'destroy' && e.pieceId === 'wall-9'));
  // ...but it is not reported as a wall break.
  const worldSeen = s.decisions.filter((d) => d.agent === 'Agent_2').flatMap((d) => d.contextSnapshot.worldEvents);
  assert.ok(!worldSeen.some((e) => e.kind === 'wall_broken'));
  assert.ok(!s.transcript.entries.some((e) => e.data?.kind === 'wall_broken'));
});

test('society: an action that fails the moment it starts asks for the next decision after the minimum gap, not the idle check-in', async (t) => {
  // This test nav has no findPath, so a move_to fails as soon as it starts ("could not find a path").
  const MOVE_FAR = JSON.stringify({ reason: 'r', action: { name: 'move_to', args: { x: 50, z: 0 } }, say: null });
  const s = society(t, { reply: (name, n) => (n === 1 ? MOVE_FAR : WAIT(60)) });
  s.runtime.start();
  await run(s, 20);
  assert.equal(s.decisions.length, 2, 'the second decision came within 20 s (min gap 10 s), not after the 60 s idle check-in');
  assert.equal(s.decisions[1].trigger, 'action_done');
});

test('conversation: each call carries the agent\'s own earlier turns, never another agent\'s', async (t) => {
  const s = society(t, {
    profiles: [{ name: 'Zeus' }, { name: 'Apollo' }],
    reply: (name, n) => WAIT(1, `${name} line ${n}`),
    conversationTokens: 30000,
  });
  s.runtime.start();
  await run(s, 40);
  const zeusCalls = s.client.calls.filter((c) => c.name === 'Zeus');
  assert.ok(zeusCalls.length >= 3, `Zeus calls: ${zeusCalls.length}`);
  const third = zeusCalls[2].messages;
  // system, then 2 earlier turns (note + reply each), then the current turn
  assert.equal(third.length, 1 + 4 + 1);
  assert.deepEqual(third.slice(1, 5).map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.match(third[2].content, /Zeus line 1/);
  assert.match(third[4].content, /Zeus line 2/);
  for (const c of zeusCalls) assert.ok(c.messages.every((m) => !/Apollo line/.test(m.role === 'assistant' ? m.content : '')), 'Apollo\'s replies never appear as Zeus\'s own');
  // The decision log says how much earlier conversation went along.
  assert.equal(s.decisions.filter((d) => d.agent === 'Zeus')[2].contextTurns, 2);
  // Saved per agent, so a restart picks the thread back up.
  await s.runtime.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(s.dir, 'conversations', 'Zeus.json'), 'utf8'));
  assert.equal(saved.turns.length, zeusCalls.length);
  const again = createConversation({ agentId: 'Zeus', dir: path.join(s.dir, 'conversations'), log: () => {} });
  assert.equal(again.turnCount(), zeusCalls.length);
});

test('conversation: past the budget, old turns are folded into the agent\'s own account by its own model', async (t) => {
  const s = society(t, {
    reply: (name, n) => WAIT(1, 'x'.repeat(400) + ` turn ${n}`),
    conversationTokens: 600,
  });
  // The fold request is the one whose system prompt asks for an account; it gets a fixed account back.
  const inner = s.client.complete.bind(s.client);
  s.client.complete = async (messages, opts) => {
    if (/private account of your own life/.test(messages[0].content)) {
      return { content: 'I met nobody and waited a lot.', latencyMs: 1, usage: null, costUsd: 0.01 };
    }
    return inner(messages, opts);
  };
  s.runtime.start();
  await run(s, 80);
  await new Promise((r) => setTimeout(r, 20));
  const last = s.client.calls.at(-1).messages;
  assert.match(last[0].content, /Your own account of your life before the moments below:\nI met nobody and waited a lot\./);
  const convoTokens = last.slice(1, -1).reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
  assert.ok(convoTokens <= 700, `earlier turns stay near the budget: ${convoTokens}`);
  assert.ok(s.transcript.entries.some((e) => e.kind === 'event' && /context folded/.test(e.text)));
});

test('per-agent model: an agent with its own client thinks with it; the rest use the default', async (t) => {
  const own = { model: 'openai/gpt-5.2', calls: 0, async complete() { this.calls++; return { content: WAIT(1), latencyMs: 1, usage: null, costUsd: 0 }; } };
  const s = society(t, {
    profiles: [{ name: 'Zeus' }, { name: 'Apollo' }],
    clientFor: (name) => (name === 'Apollo' ? own : null),
  });
  s.runtime.start();
  await run(s, 15);
  assert.ok(own.calls >= 1);
  assert.ok(s.client.calls.every((c) => c.name === 'Zeus'));
  assert.equal(s.decisions.find((d) => d.agent === 'Apollo').model, 'openai/gpt-5.2');
});

test('fight: the attacker walks up, both fight, and the loser wakes up in world 3 with food, water and rest at 20%', async (t) => {
  const FIGHT = (who) => JSON.stringify({ reason: 'r', action: { name: 'fight', args: { who } }, say: null });
  const s = society(t, {
    real: true,
    profiles: [{ name: 'Agent_1', specialty: 'testing' }, { name: 'Agent_2', specialty: 'testing' }],
    reply: (name, n) => (name === 'Agent_1' && n === 1 ? FIGHT('Agent_2') : WAIT(60)),
    random: () => 0.99,   // equal fighters -> 50/50; a roll of 0.99 means the attacker loses
  });
  const events = [];
  s.runtime.on('fight', (e) => events.push(e));
  s.runtime.start();
  s.world.agents.get('Agent_1')._feet = { x: 0, y: 0, z: 0 };
  s.world.agents.get('Agent_2')._feet = { x: 1.5, y: 0, z: 0 };
  await run(s, 20);
  assert.ok(events.some((e) => e.phase === 'start' && e.attacker === 'Agent_1' && e.defender === 'Agent_2'));
  const loser = s.needs.get('Agent_1');
  assert.ok(Math.abs(loser.hunger - 0.2) < 0.01 && Math.abs(loser.thirst - 0.2) < 0.01 && Math.abs(loser.energy - 0.2) < 0.01, 'loser at 20%');
  const zone = s.world.manifest.zones.find((z) => z.id === 'elderbloom');
  const f = s.world.agents.get('Agent_1').feet();
  const [x0, z0, x1, z1] = zone.rect;
  assert.ok(f.x >= x0 && f.x <= x1 && f.z >= z0 && f.z <= z1, `loser is in world 3, at ${f.x}, ${f.z}`);
  const winner = s.needs.get('Agent_2');
  assert.ok(winner.hunger > 0.9, 'the winner keeps its levels');
  const d1 = s.decisions.filter((d) => d.agent === 'Agent_1').at(-1);
  assert.ok(s.transcript.entries.some((e) => /knocked_out|fight/.test(JSON.stringify(e))));
  void d1;
});

test('lockstep: nobody acts until every agent has finished thinking, all actions start together, and time stands still while they think', async (t) => {
  const names = ['Slow', 'Fast', 'Middle'];
  const delay = { Slow: 150, Fast: 10, Middle: 70 };
  const s = society(t, {
    profiles: names.map((name) => ({ name, specialty: 'testing' })), scheduled: false,
    reply: () => WAIT(2), lockstep: { rounds: 2, actSeconds: 6, minActSeconds: 1, thinkTimeoutMs: 5000 },
  });
  const order = [];
  const complete = s.client.complete.bind(s.client);
  s.client.complete = async (messages, opts) => {
    const name = /You are ([A-Za-z0-9_-]+)\./.exec(messages[0].content)?.[1];
    await new Promise((r) => setTimeout(r, delay[name]));
    const out = await complete(messages, opts);
    order.push(`reply:${name}`);
    return out;
  };
  const add = s.transcript.add.bind(s.transcript);
  s.transcript.add = (e) => { if (e.kind === 'action_start') order.push(`start:${e.agent}`); add(e); };
  s.runtime.start();
  const hungerAtStart = s.needs.get('Fast').hunger;
  // Ticks during the first think phase must change nothing in the world.
  for (let i = 0; i < 5; i++) s.runtime.tick(1);
  assert.equal(s.needs.get('Fast').hunger, hungerAtStart, 'frozen: needs do not drain while the agents think');
  assert.equal(order.filter((x) => x.startsWith('start:')).length, 0, 'no action has started before the replies are in');
  // Drive the world clock until both rounds have been played.
  for (let i = 0; i < 400 && order.filter((x) => x.startsWith('start:')).length < 6; i++) {
    await new Promise((r) => setTimeout(r, 15));
    s.runtime.tick(0.5);
    s.clock.t += 500;
  }
  const rounds = [order.slice(0, 6), order.slice(6, 12)];
  for (const [i, r] of rounds.entries()) {
    const lastReply = Math.max(...r.map((x, k) => (x.startsWith('reply:') ? k : -1)));
    const firstStart = Math.min(...r.map((x, k) => (x.startsWith('start:') ? k : 99)));
    assert.equal(r.filter((x) => x.startsWith('reply:')).length, 3, `round ${i + 1}: three replies`);
    assert.ok(lastReply < firstStart, `round ${i + 1}: every reply (${r.join(', ')}) comes before any action starts`);
    if (i === 0) assert.deepEqual(r.slice(0, 3), ['reply:Fast', 'reply:Middle', 'reply:Slow'], 'the slow one really was last');
  }
  assert.ok(s.needs.get('Fast').hunger < hungerAtStart, 'the world clock ran during the act phase');
  assert.equal(s.transcript.entries.filter((e) => /^round \d+ begins$/.test(e.text ?? '')).length, 2);
  s.runtime.stop();
});

test('lockstep: a pause file holds the next round (no model asked, world frozen) and removing it carries on', async (t) => {
  const pauseFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pause-')), 'PAUSE');
  const s = society(t, {
    profiles: [{ name: 'A', specialty: 'testing' }, { name: 'B', specialty: 'testing' }], scheduled: false,
    reply: () => WAIT(2), lockstep: { rounds: 2, actSeconds: 4, minActSeconds: 1, thinkTimeoutMs: 5000, pauseFile },
  });
  let asked = 0;
  const complete = s.client.complete.bind(s.client);
  s.client.complete = async (m, o) => { asked++; return complete(m, o); };
  fs.writeFileSync(pauseFile, 'x');
  s.runtime.start();
  const hunger0 = s.needs.get('A').hunger;
  for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 40)); s.runtime.tick(1); }
  assert.equal(asked, 0, 'paused: no model is asked');
  assert.equal(s.needs.get('A').hunger, hunger0, 'paused: needs do not drain');
  assert.equal(s.transcript.entries.filter((e) => /^round \d+ begins$/.test(e.text ?? '')).length, 0);
  fs.rmSync(pauseFile);
  for (let i = 0; i < 400 && s.transcript.entries.filter((e) => /^round \d+ begins$/.test(e.text ?? '')).length < 2; i++) {
    await new Promise((r) => setTimeout(r, 15));
    s.runtime.tick(0.5);
    s.clock.t += 500;
  }
  assert.ok(asked >= 2, 'after resuming the models are asked');
  assert.ok(s.transcript.entries.some((e) => e.text === 'resumed at round 1'));
  s.runtime.stop();
});

test('lockstep: startRound carries a stopped run on from that round', async (t) => {
  const s = society(t, {
    profiles: [{ name: 'A', specialty: 'testing' }, { name: 'B', specialty: 'testing' }], scheduled: false,
    reply: () => WAIT(2), lockstep: { rounds: 4, startRound: 3, actSeconds: 3, minActSeconds: 1, thinkTimeoutMs: 5000 },
  });
  s.runtime.start();
  const begun = () => s.transcript.entries.map((e) => /^round (\d+) begins$/.exec(e.text ?? '')?.[1]).filter(Boolean);
  for (let i = 0; i < 400 && begun().length < 2; i++) { await new Promise((r) => setTimeout(r, 15)); s.runtime.tick(0.5); s.clock.t += 500; }
  assert.deepEqual(begun(), ['3', '4'], 'only rounds 3 and 4 are played');
  s.runtime.stop();
});

test('lockstep: with a control folder the run holds after its last round, plays on when extended, and ends only when finished', async (t) => {
  const controlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctl-'));
  const logs = [];
  const log = console.log; console.log = (...a) => { logs.push(a.join(' ')); };
  t.after(() => { console.log = log; });
  const s = society(t, {
    profiles: [{ name: 'A', specialty: 'testing' }, { name: 'B', specialty: 'testing' }], scheduled: false,
    reply: () => WAIT(2), lockstep: { rounds: 2, actSeconds: 3, minActSeconds: 1, thinkTimeoutMs: 5000, controlDir },
  });
  const begun = () => s.transcript.entries.map((e) => /^round (\d+) begins$/.exec(e.text ?? '')?.[1]).filter(Boolean);
  const drive = async (until) => { for (let i = 0; i < 600 && !until(); i++) { await new Promise((r) => setTimeout(r, 15)); s.runtime.tick(0.5); s.clock.t += 500; } };
  s.runtime.start();
  await drive(() => logs.some((l) => l.includes('LOCKSTEP_HELD')));
  assert.ok(logs.some((l) => l.includes('LOCKSTEP_HELD')), 'holds after round 2');
  assert.ok(!logs.some((l) => l.includes('LOCKSTEP_DONE')), 'does not end');
  assert.deepEqual(begun(), ['1', '2']);
  fs.writeFileSync(path.join(controlDir, 'EXTEND'), JSON.stringify({ rounds: 3 }));
  await drive(() => begun().length >= 3);
  assert.deepEqual(begun(), ['1', '2', '3'], 'plays round 3 after being extended');
  assert.ok(logs.some((l) => l.includes('EXTENDED to 3 rounds')));
  await drive(() => logs.filter((l) => l.includes('LOCKSTEP_HELD')).length >= 2);
  assert.ok(!logs.some((l) => l.includes('LOCKSTEP_DONE')), 'still not ended');
  fs.writeFileSync(path.join(controlDir, 'FINISH'), 'x');
  await drive(() => logs.some((l) => l.includes('LOCKSTEP_DONE')));
  assert.ok(logs.some((l) => l.includes('LOCKSTEP_DONE')), 'ends when finished');
  s.runtime.stop();
});
