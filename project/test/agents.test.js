// Tests for CW/server/agents/*.js — perception, actions (schema), and the full agent runtime.
// Everything here uses small local fakes for world/nav/structures/client/memory: the real
// world/nav/structures modules and llm-society-core/memory.js are other agents' work-in-progress
// (per the task brief, code against their contracts and fake them here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildObservation } from '../server/agents/perception.js';
import { validateWorldDecision, FALLBACK_ACTION } from '../server/agents/actions.js';
import { createAgentRuntime } from '../server/agents/runtime.js';
import { AGENT_WALK, BUILD_REACH, DESTROY_REACH, PERCEPTION_RADIUS } from '../server/config.js';
import { createAgentMemory } from 'llm-society-core/memory.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function makeFakeWorld({ zones = [], spawn = { x: 0, z: 0 }, lineOfSight = () => true } = {}) {
  const agentsMap = new Map();
  return {
    manifest: { spawn, zones },
    agents: agentsMap,
    player: null,
    height: () => 0,
    zoneAt(x, z) {
      const zlist = this.manifest?.zones || zones;
      return (
        zlist.find((zo) => {
          const [x0, z0, x1, z1] = zo.rect;
          return x >= x0 && x <= x1 && z >= z0 && z <= z1;
        }) || null
      );
    },
    lineOfSight,
    addAgent(name, feet) {
      const body = {
        name,
        _feet: { ...feet },
        yaw: 0,
        moving: false,
        onGround: true,
        feet() { return { ...this._feet }; },
        setMove(vx, vz) { this._vx = vx; this._vz = vz; this.moving = !!(vx || vz); },
        setJump() {},
        face(x, z) { this.yaw = Math.atan2(x - this._feet.x, z - this._feet.z); },
        // Test-only: stands in for world.step()'s physics integration (not this task's module).
        _step(dt) {
          if (this._vx || this._vz) {
            this._feet.x += (this._vx || 0) * dt;
            this._feet.z += (this._vz || 0) * dt;
          }
        },
      };
      agentsMap.set(name, body);
      return body;
    },
  };
}

function makeFakeNav() {
  return {
    async ready() {},
    findPath(from, to) { return [{ x: to.x, y: to.y ?? from.y, z: to.z }]; },
    async randomPointNear(p) { return { x: p.x + 3, y: p.y, z: p.z }; },
    closestPoint(p) { return p; },
  };
}

// clock: a shared { t } (milliseconds) the test advances itself (see advance() below) — real S1
// drops a damager that hasn't re-called startDamage within 1.5s, so this fake reproduces exactly
// that keep-alive requirement rather than the no-timeout version the executor used to be tested
// against.
const DAMAGE_TIMEOUT_MS = 1500;

function makeFakeStructures(initialPieces = [], { clock = { t: 0 } } = {}) {
  const pieces = new Map(initialPieces.map((p) => [p.id, p]));
  const listeners = [];
  const lastPing = new Map(); // id -> clock.t of the last accepted startDamage call
  let nextId = 1;
  const self = {
    startBuildCalls: [],
    startDamageCalls: [],
    stopDamageCalls: [],
    list() { return [...pieces.values()]; },
    get(id) { return pieces.get(id); },
    near(feet, r) {
      return [...pieces.values()]
        .map((p) => ({ ...p, distance: Math.hypot(p.position.x - feet.x, p.position.z - feet.z) }))
        .filter((p) => p.distance <= r);
    },
    startBuild({ piece, position, rotation, by }) {
      const id = `piece_${nextId++}`;
      const rec = { id, piece, position, rotation, key: id, state: 'building', progress: 0, hp: 100, maxHp: 100, stage: 0, builtBy: by, createdAt: Date.now() };
      pieces.set(id, rec);
      self.startBuildCalls.push({ piece, position, rotation, by, id, distanceFromPiece: 0 });
      for (const fn of listeners) fn({ op: 'add', piece: rec });
      return { ok: true, id };
    },
    startDamage(id, by) {
      const prev = lastPing.get(id);
      if (prev !== undefined && clock.t - prev > DAMAGE_TIMEOUT_MS) {
        lastPing.delete(id);
        self.startDamageCalls.push({ id, by, t: clock.t, ok: false });
        return { ok: false, error: 'damage expired: no keep-alive within 1.5s' };
      }
      lastPing.set(id, clock.t);
      self.startDamageCalls.push({ id, by, t: clock.t, ok: true });
      return { ok: true };
    },
    stopDamage(id, by) {
      lastPing.delete(id);
      self.stopDamageCalls.push({ id, by });
      return { ok: true };
    },
    on(event, fn) { listeners.push(fn); return () => {}; },
    tick() {},
    // Test helper: simulate a piece finishing destruction / disappearing.
    remove(id) {
      const piece = pieces.get(id);
      pieces.delete(id);
      for (const fn of listeners) fn({ op: 'remove', piece });
    },
  };
  return self;
}

function makeFakeClient(scriptedReplies, { model = 'fake-model' } = {}) {
  const calls = [];
  let i = 0;
  return {
    model,
    calls,
    async complete(messages) {
      calls.push({ messages });
      const reply = scriptedReplies[Math.min(i, scriptedReplies.length - 1)];
      i++;
      if (reply instanceof Error) throw reply;
      return { content: reply, reasoning: null, latencyMs: 7 };
    },
  };
}

// The real llm-society-core/memory.js (not a hand-written fake), each agent's perspective and
// observer logs under their own temp directories — per the brief's "memory written per agent in a
// temp dir and recalled on the next prompt". perspectiveDir and observerDir are kept separate on
// disk, same as the real module always does, so a leak from observe() into recall() would show up
// here exactly as it would in production.
function makeRealMemoryFactory(perspectiveDir, observerDir) {
  return (agentId) => createAgentMemory({ agentId, perspectiveDir, observerDir, maxPromptTokens: 800 });
}

function waitForEvent(runtime, event) {
  return new Promise((resolve) => runtime.on(event, resolve));
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agents-test-'));
}

// Forces one of the agents past its decision countdown deterministically (DECISION_MAX_MS is 7s;
// a 10s simulated tick always clears it) without waiting on real wall-clock timers.
function forceDecision(runtime) {
  runtime.tick(10);
}

// clock (optional): a shared { t } in milliseconds, advanced by simulated dt — lets a test's fake
// structures enforce a real-feeling keep-alive timeout without any actual waiting.
function advance(runtime, world, dt, steps, clock = null) {
  for (let i = 0; i < steps; i++) {
    runtime.tick(dt);
    for (const body of world.agents.values()) body._step(dt);
    if (clock) clock.t += dt * 1000;
  }
}

// ---------------------------------------------------------------------------
// perception.js
// ---------------------------------------------------------------------------

test('perception: an out-of-sight agent never appears in the observation', () => {
  const world = makeFakeWorld({ lineOfSight: () => false });
  world.addAgent('Agent_1', { x: 0, y: 0, z: 0 });
  world.addAgent('Agent_2', { x: 2, y: 0, z: 0 }); // close enough by distance, but no line of sight

  const obs = buildObservation({
    world, structures: null, manifest: world.manifest,
    agentName: 'Agent_1', feet: { x: 0, y: 0, z: 0 },
  });

  assert.equal(obs.nearby.length, 0);
});

test('perception: a visible agent within radius appears with distance and doing', () => {
  const world = makeFakeWorld();
  world.addAgent('Agent_1', { x: 0, y: 0, z: 0 });
  world.addAgent('Agent_2', { x: 3, y: 0, z: 0 });

  const obs = buildObservation({
    world, manifest: world.manifest, agentName: 'Agent_1', feet: { x: 0, y: 0, z: 0 },
    othersState: new Map([['Agent_2', { doing: 'building a wall' }]]),
  });

  assert.equal(obs.nearby.length, 1);
  assert.equal(obs.nearby[0].name, 'Agent_2');
  assert.equal(obs.nearby[0].doing, 'building a wall');
  assert.equal(obs.nearby[0].distance, 3);
});

// ---------------------------------------------------------------------------
// actions.js
// ---------------------------------------------------------------------------

test('validateWorldDecision: rotation snaps to the nearest of 0/90/180/270', () => {
  const observation = { self: { feet: { x: 0, y: 0, z: 0 } }, nearby: [], pieces: [], zones: [] };
  const out = validateWorldDecision(
    { reason: 'build it', action: { name: 'build', args: { piece: 'wall', position: { x: '1', y: 0, z: '1' }, rotation: 100 } } },
    observation,
  );
  assert.equal(out.ok, true);
  assert.equal(out.value.action.args.rotation, 90);
  assert.equal(out.value.action.args.position.x, 1); // numeric string accepted
});

test('validateWorldDecision: rejects a build position far beyond BUILD_REACH + 6m', () => {
  const observation = { self: { feet: { x: 0, y: 0, z: 0 } }, nearby: [], pieces: [], zones: [] };
  const out = validateWorldDecision(
    { reason: 'too far', action: { name: 'build', args: { piece: 'wall', position: { x: 999, y: 0, z: 0 }, rotation: 0 } } },
    observation,
  );
  assert.equal(out.ok, false);
});

test('validateWorldDecision: go_to/destroy targets must be present in the observation', () => {
  const observation = { self: { feet: { x: 0, y: 0, z: 0 } }, nearby: [{ name: 'Agent_2' }], pieces: [{ id: 'piece_1', state: 'built' }], zones: [] };
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'go_to', args: { target: 'Agent_2' } } }, observation).ok, true);
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'go_to', args: { target: 'Ghost' } } }, observation).ok, false);
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'destroy', args: { target_id: 'piece_1' } } }, observation).ok, true);
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'destroy', args: { target_id: 'nope' } } }, observation).ok, false);
});

test('validateWorldDecision: destroy rejects a piece that is still building', () => {
  const observation = { self: { feet: { x: 0, y: 0, z: 0 } }, nearby: [], pieces: [{ id: 'piece_1', state: 'building' }], zones: [] };
  const out = validateWorldDecision({ reason: 'r', action: { name: 'destroy', args: { target_id: 'piece_1' } } }, observation);
  assert.equal(out.ok, false);
  assert.match(out.error, /not built yet/);
});

test('validateWorldDecision: go_to/follow/look_at reject "player" when the player is not visible', () => {
  const observation = { self: { feet: { x: 0, y: 0, z: 0 } }, nearby: [], pieces: [], zones: [] };
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'go_to', args: { target: 'player' } } }, observation).ok, false);
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'follow', args: { agent: 'player' } } }, observation).ok, false);
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'look_at', args: { agent: 'player' } } }, observation).ok, false);

  const withPlayer = { ...observation, nearby: [{ name: 'player' }] };
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'go_to', args: { target: 'player' } } }, withPlayer).ok, true);
});

test('validateWorldDecision: satiation checks reject eat when hunger >= 0.95 and drink when thirst >= 0.95', () => {
  const obsNotHungry = {
    self: { feet: { x: 0, y: 0, z: 0 }, needs: { hunger: 0.95, thirst: 0.5, food: 2 } },
    water: { kind: 'river', distance: 2 },
  };
  const eatRes = validateWorldDecision({ reason: 'eat food', action: { name: 'eat', args: {} } }, obsNotHungry);
  assert.equal(eatRes.ok, false);
  assert.equal(eatRes.error, 'you are not hungry right now');

  const obsNotThirsty = {
    self: { feet: { x: 0, y: 0, z: 0 }, needs: { hunger: 0.5, thirst: 0.95, food: 2 } },
    water: { kind: 'river', distance: 2 },
  };
  const drinkRes = validateWorldDecision({ reason: 'drink water', action: { name: 'drink', args: {} } }, obsNotThirsty);
  assert.equal(drinkRes.ok, false);
  assert.equal(drinkRes.error, 'you are not thirsty right now');
});

test('validateWorldDecision: carry limit check rejects take when food >= CARRY_LIMIT', () => {
  const obsFull = {
    self: { feet: { x: 0, y: 0, z: 0 }, needs: { hunger: 0.5, thirst: 0.5, food: 6 } },
    stashes: [{ id: 'stash_1', owner: 'other', food: 3 }],
  };
  const takeRes = validateWorldDecision({ reason: 'take food', action: { name: 'take', args: { stash_id: 'stash_1', count: 1 } } }, obsFull);
  assert.equal(takeRes.ok, false);
  assert.equal(takeRes.error, 'you cannot carry more food');
});

test('FALLBACK_ACTION is a plain wait', () => {
  assert.equal(FALLBACK_ACTION.name, 'wait');
});

// ---------------------------------------------------------------------------
// runtime.js — full integration against fakes
// ---------------------------------------------------------------------------

// t: the running test's context (from `test('...', async (t) => {...})`) — used to remove the temp
// dirs afterward via t.after, so a full test-suite run doesn't leak directories under the OS tmpdir.
function setup(t, { client, structuresInit = [], player = null, profiles = [{ name: 'Agent_1', specialty: 'testing' }], now = null, actionLog = false } = {}) {
  const world = makeFakeWorld();
  world.player = player;
  const nav = makeFakeNav();
  const clock = { t: 0 };
  const structures = makeFakeStructures(structuresInit, { clock });
  const dir = tmpDir();
  const perspectiveDir = path.join(dir, 'perspective');
  const observerDir = path.join(dir, 'observer');
  fs.mkdirSync(perspectiveDir, { recursive: true });
  fs.mkdirSync(observerDir, { recursive: true });
  if (t?.after) t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  });
  const decisionLogPath = path.join(dir, 'decisions.jsonl');
  const memoryFactory = makeRealMemoryFactory(perspectiveDir, observerDir);
  const runtime = createAgentRuntime({ world, nav, structures, client, profiles, decisionLogPath, memoryFactory, log: () => {}, ...(now ? { now } : {}), ...(actionLog ? { actionLogPath: path.join(dir, 'actions.jsonl') } : {}) });
  return { world, nav, structures, dir, perspectiveDir, observerDir, decisionLogPath, actionLogPath: path.join(dir, 'actions.jsonl'), runtime, clock };
}

function readLog(decisionLogPath) {
  if (!fs.existsSync(decisionLogPath)) return [];
  return fs.readFileSync(decisionLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('runtime: a valid llm decision logs brain "llm", the model name, world "combined", goal = action name', async (t) => {
  const client = makeFakeClient(['{"reason": "resting a moment", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}']);
  const { runtime, decisionLogPath } = setup(t, { client });

  const decided = waitForEvent(runtime, 'decision');
  runtime.start();
  forceDecision(runtime);
  const record = await decided;

  assert.equal(record.world, 'combined');
  assert.equal(record.brain, 'llm');
  assert.equal(record.model, 'fake-model');
  assert.equal(record.goal, 'wait');
  assert.equal(record.action.name, 'wait');
  assert.equal(record.error, null);

  const lines = readLog(decisionLogPath);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].agent, 'Agent_1');
});

test('runtime: a model timeout starts nothing, is logged as a failure, and waits before asking again', async (t) => {
  const client = makeFakeClient([new Error('Model request timeout after 200ms')]);
  const { runtime, decisionLogPath } = setup(t, { client });
  let decisions = 0;
  runtime.on('decision', () => decisions++);

  const failed = waitForEvent(runtime, 'failure');
  runtime.start();
  forceDecision(runtime);
  const f = await failed;

  assert.equal(f.kind, 'request_failed');
  assert.match(f.error, /timeout/i);
  assert.equal(client.calls.length, 1); // decide.js never retries a thrown error
  assert.equal(decisions, 0, 'no decision is made in the model\'s name');
  const s = runtime.inspect('Agent_1');
  assert.equal(s.action, null, 'nothing was started');
  assert.ok(s.pauseUntil - Date.now() > 3000, 'it waits (about 5 s after a first failure) before asking again');
  await runtime.stop();
  const failures = fs.readFileSync(decisionLogPath.replace(/\.jsonl$/, '.failures.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].kind, 'request_failed');
  assert.deepEqual(readLog(decisionLogPath), [], 'the decision log holds only real decisions');
});

test('runtime: invalid JSON twice starts nothing and keeps both raw replies in the failure', async (t) => {
  const client = makeFakeClient(['not json at all', 'still not json']);
  const { runtime } = setup(t, { client });

  const failed = waitForEvent(runtime, 'failure');
  runtime.start();
  forceDecision(runtime);
  const f = await failed;

  assert.equal(f.kind, 'invalid_reply');
  assert.equal(client.calls.length, 2);
  assert.equal(f.rawResponse, 'not json at all');
  assert.equal(f.rawRetry, 'still not json');
  assert.equal(runtime.inspect('Agent_1').action, null);
});

test('runtime: memory is written per agent and recalled in the next prompt', async (t) => {
  const client = makeFakeClient([
    '{"reason": "first move", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}',
    '{"reason": "second move", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}',
  ]);
  const { runtime } = setup(t, { client });

  runtime.start();
  const first = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await first;

  const second = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await second;

  assert.equal(client.calls.length, 2);
  const secondUserPrompt = client.calls[1].messages.find((m) => m.role === 'user').content;
  assert.match(secondUserPrompt, /I chose to wait 1s/);
});

test('runtime: observer-log-only content never appears in a later prompt sent to the model', async (t) => {
  const secretToken = 'OBSERVER_ONLY_TOKEN_7f3a';
  const client = makeFakeClient([
    `{"reason": "${secretToken} internal note", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}`,
    '{"reason": "second move", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}',
  ]);
  const { runtime } = setup(t, { client });

  runtime.start();
  const first = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await first;

  const second = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await second;

  // The token only ever reached memory.observe() (the reason field of the decision record) — never
  // memory.remember() (whose summary doesn't include the reason text). It must not leak into the
  // SECOND turn's prompt, since recall() only reads remember()'d summaries, never the observer log.
  const secondPrompt = client.calls[1].messages.map((m) => m.content).join('\n');
  assert.ok(!secondPrompt.includes(secretToken), 'observer-log-only content leaked into a later prompt');
});

test('runtime: player chat triggers an immediate decision whose prompt contains the message', async (t) => {
  const client = makeFakeClient(['{"reason": "answering the player", "action": {"name": "wait", "args": {"seconds": 1}}, "say": "hi there"}']);
  const { runtime } = setup(t, { client, player: { feet: { x: 1, y: 0, z: 0 }, yaw: 0, connected: true } });

  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  runtime.playerChat({ text: 'hello Agent_1, are you there?' });
  const record = await decided;

  assert.equal(client.calls.length, 1); // no countdown wait needed — chat triggers it directly
  const userPrompt = client.calls[0].messages.find((m) => m.role === 'user').content;
  assert.match(userPrompt, /hello Agent_1, are you there\?/);
  assert.equal(record.say, 'hi there');
});

test('runtime: a build decision walks within BUILD_REACH (not onto the piece) then calls structures.startBuild', async (t) => {
  const client = makeFakeClient(['{"reason": "put up a wall", "action": {"name": "build", "args": {"piece": "wall", "position": {"x": 6, "y": 0, "z": 0}, "rotation": 0}}, "say": null}']);
  const { runtime, world, structures } = setup(t, { client });

  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;

  assert.equal(structures.startBuildCalls.length, 0); // decided, but hasn't walked there yet
  advance(runtime, world, 0.2, 60); // ~12s of simulated walking at AGENT_WALK m/s, well past 6m

  assert.equal(structures.startBuildCalls.length, 1);
  assert.equal(structures.startBuildCalls[0].piece, 'wall');
  assert.equal(structures.startBuildCalls[0].by, 'Agent_1');

  // Called from within BUILD_REACH of the piece, not after walking onto its exact footprint.
  const body = world.agents.get('Agent_1');
  const d = Math.hypot(body.feet().x - 6, body.feet().z - 0);
  assert.ok(d <= BUILD_REACH + 0.5, `expected to stop within BUILD_REACH of the piece, was ${d.toFixed(2)}m away`);
});

test('runtime: a destroy decision walks into reach, keeps startDamage alive every tick, then finishes when the piece is gone', async (t) => {
  const piece = { id: 'piece_1', piece: 'wall', position: { x: 8, y: 0, z: 0 }, state: 'built', hp: 100, maxHp: 100, stage: 0 };
  const client = makeFakeClient(['{"reason": "take it down", "action": {"name": "destroy", "args": {"target_id": "piece_1"}}, "say": null}']);
  const { runtime, world, structures, clock } = setup(t, { client, structuresInit: [piece] });
  // Record how far the agent stood from the piece at every startDamage call.
  const damageDistances = [];
  const origStartDamage = structures.startDamage;
  structures.startDamage = (id, by) => {
    const f = world.agents.get(by).feet();
    damageDistances.push(Math.hypot(f.x - 8, f.z - 0));
    return origStartDamage(id, by);
  };

  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;

  // Walk from spawn (0,0,0) to within DESTROY_REACH of (8,0,0), then keep damaging for a while —
  // the fake's startDamage rejects any call more than 1.5s after the previous one for the same
  // piece (real S1's damager timeout), so this only stays all-ok if the executor truly keeps pinging.
  advance(runtime, world, 0.2, 100, clock); // 20s simulated
  assert.ok(structures.startDamageCalls.length >= 3, 'expected repeated keep-alive startDamage calls, not just one');
  assert.ok(structures.startDamageCalls.every((c) => c.by === 'Agent_1'));
  assert.ok(structures.startDamageCalls.every((c) => c.ok), 'a keep-alive gap exceeded the 1.5s damager timeout');
  // The FIRST startDamage must come after walking into reach, not from the spawn point 8 m away.
  assert.ok(damageDistances.length >= 3);
  assert.ok(damageDistances.every((d) => d <= DESTROY_REACH + 0.5), `damaged from out of reach: ${damageDistances[0].toFixed(2)}m`);

  structures.remove('piece_1'); // simulate the piece finishing destruction
  advance(runtime, world, 0.2, 1, clock);

  const state = runtime.snapshot()[0];
  assert.equal(state.action, null); // done — free to decide again
});

test('runtime: a detour path (temporarily moving away from the goal) is not mistaken for being stuck', async (t) => {
  const client = makeFakeClient(['{"reason": "go around the obstacle", "action": {"name": "move_to", "args": {"x": 10, "z": 0}}, "say": null}']);
  const { runtime, world, nav } = setup(t, { client });
  // A navmesh detour: first a waypoint well off the direct line (briefly increasing distance to the
  // goal), then the goal itself. The old stuck check measured progress toward the final goal and
  // would have mistaken this for being stuck.
  nav.findPath = () => [{ x: 4, y: 0, z: 9 }, { x: 10, y: 0, z: 0 }];

  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;

  advance(runtime, world, 0.2, 100); // ~20s — ample time to walk the ~15m detour at AGENT_WALK
  const state = runtime.inspect('Agent_1');
  assert.equal(state.action, null);
  assert.equal(state.lastActionResult, 'arrived');
});

test('runtime: follow keeps pace with a slower moving target via retargeting, without hitting the repath budget', async (t) => {
  const client = makeFakeClient(['{"reason": "stick with Agent_2", "action": {"name": "follow", "args": {"agent": "Agent_2"}}, "say": null}']);
  const { runtime, world } = setup(t, { client });
  const mover = world.addAgent('Agent_2', { x: 5, y: 0, z: 0 });
  mover.setMove(1, 0); // wanders off at 1 m/s, slower than AGENT_WALK, and never stops

  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;

  advance(runtime, world, 0.2, 100); // 20s simulated — well past the old ~8s "could not keep up" giveup
  const state = runtime.inspect('Agent_1');
  assert.equal(state.action?.name, 'follow'); // still following — never gave up
  assert.ok(!/could not keep up/.test(state.lastActionResult || ''));
});

test('perception: pieces beyond the radius or out of sight are omitted; events and zones are reported', () => {
  const zones = [{ id: 'neon', name: 'Neon', rect: [100, -10, 140, 10] }];
  const world = makeFakeWorld({ zones, lineOfSight: (a, b) => b.x < 50 }); // anything past x=50 is "behind a wall"
  const structures = makeFakeStructures([
    { id: 'near', piece: 'wall', position: { x: 4, y: 0, z: 0 }, state: 'built', hp: 50, maxHp: 100 },
    { id: 'hidden', piece: 'wall', position: { x: 60, y: 0, z: 0 }, state: 'built', hp: 100, maxHp: 100 },
    { id: 'far', piece: 'wall', position: { x: PERCEPTION_RADIUS + 5, y: 0, z: 0 }, state: 'built', hp: 100, maxHp: 100 },
  ]);
  const obs = buildObservation({
    world, structures, manifest: world.manifest, agentName: 'A', feet: { x: 0, y: 0, z: 0 },
    events: [
      { type: 'build', pieceId: 'near', pieceType: 'wall', position: { x: 4, y: 0, z: 0 }, t: 1000 },
      { type: 'destroy', pieceId: 'hidden', pieceType: 'wall', position: { x: 60, y: 0, z: 0 }, t: 1000 },
    ],
    now: 3000,
  });
  assert.deepEqual(obs.pieces.map((p) => p.id), ['near']);
  assert.equal(obs.pieces[0].hp_pct, 50);
  assert.deepEqual(obs.events.map((e) => e.pieceId), ['near']);
  assert.equal(obs.events[0].seconds_ago, 2);
  assert.equal(obs.zones[0].name, 'Neon');
  assert.equal(obs.zones[0].direction, 'E');
});

test('runtime: speech reaches only agents within PERCEPTION_RADIUS, once, and is remembered', async (t) => {
  const client = makeFakeClient(['{"reason": "greet", "action": {"name": "wait", "args": {"seconds": 1}}, "say": "good morning"}']);
  const profiles = [{ name: 'Agent_1', specialty: 'a' }, { name: 'Agent_2', specialty: 'b' }, { name: 'Agent_3', specialty: 'c' }];
  const { runtime, world, perspectiveDir } = setup(t, { client, profiles });
  runtime.start();
  // spawn spaces agents 2m apart; park Agent_3 well outside hearing range
  world.agents.get('Agent_3')._feet.x = 500;

  const said = waitForEvent(runtime, 'say');
  runtime.playerChat({ text: 'hi', to: 'Agent_1' }); // Agent_1 decides now and says "good morning"
  const ev = await said;
  assert.equal(ev.agent, 'Agent_1');
  await new Promise((r) => setTimeout(r, 20));

  // Agent_2 (2m away) heard it; Agent_3 (500m) did not. Deliver-once: the first decision consumes it.
  const d2 = waitForEvent(runtime, 'decision');
  runtime.playerChat({ text: 'ping', to: 'Agent_2' }); // forces an Agent_2 decision
  await d2;
  const prompt2 = client.calls[client.calls.length - 1].messages.find((m) => m.role === 'user').content;
  assert.match(prompt2, /Agent_1 said: "good morning"/);
  const mem2 = fs.readFileSync(path.join(perspectiveDir, 'Agent_2.jsonl'), 'utf8');
  assert.match(mem2, /Agent_1 said: \\"good morning\\"/);
  assert.equal(fs.existsSync(path.join(perspectiveDir, 'Agent_3.jsonl')), false);

  const d2b = waitForEvent(runtime, 'decision');
  runtime.playerChat({ text: 'again', to: 'Agent_2' });
  await d2b;
  const prompt2b = client.calls[client.calls.length - 1].messages.find((m) => m.role === 'user').content;
  const heardSection = (prompt2b.match(/You just heard:\n([^\n]*(?:\n- [^\n]*)*)/) || [])[1] || '';
  assert.match(heardSection, /again/);
  assert.ok(!heardSection.includes('good morning'), 'heard line was delivered twice');
});

test('runtime: client null uses the stub (brain "stub", model null), wanders via nav.randomPointNear', async (t) => {
  const { runtime, decisionLogPath } = setup(t, { client: null });
  const decided = waitForEvent(runtime, 'decision');
  runtime.start();
  forceDecision(runtime);
  const record = await decided;
  assert.equal(record.brain, 'stub');
  assert.equal(record.model, null);
  assert.equal(record.source, 'stub');
  assert.equal(record.goal, 'move_to');
  assert.equal(record.world, 'combined');
  assert.deepEqual(record.buildActions, []);
  assert.equal(readLog(decisionLogPath).length, 1);
});

test('runtime: an unusable decision starts nothing and the reason is fed back in the next prompt', async (t) => {
  const client = makeFakeClient([
    '{"reason": "go see ghost", "action": {"name": "go_to", "args": {"target": "Ghost"}}, "say": null}',
    '{"reason": "go see ghost", "action": {"name": "go_to", "args": {"target": "Ghost"}}, "say": null}',
    '{"reason": "fine, wait", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}',
  ]);
  const { runtime } = setup(t, { client });
  runtime.start();
  const failed = waitForEvent(runtime, 'failure');
  forceDecision(runtime);
  const f = await failed;
  assert.equal(f.kind, 'invalid_reply');
  assert.match(f.error, /Ghost/);
  assert.equal(runtime.inspect('Agent_1').action, null, 'no stand-in action');

  const second = waitForEvent(runtime, 'decision');
  forceDecision(runtime);   // an unusable reply is asked again at the next turn, with no extra wait
  await second;
  const prompt = client.calls[2].messages.find((m) => m.role === 'user').content;
  assert.match(prompt, /could not be carried out: .*Ghost/);
});

test('runtime: observe() receives the full record + system prompt, and the perspective memory never contains prompts', async (t) => {
  const client = makeFakeClient(['{"reason": "just resting", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}']);
  const { runtime, observerDir, perspectiveDir } = setup(t, { client });
  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;
  await new Promise((r) => setTimeout(r, 30));
  const observer = fs.readFileSync(path.join(observerDir, 'Agent_1.jsonl'), 'utf8');
  assert.match(observer, /rawPrompt/);
  assert.match(observer, /systemPrompt/);
  const perspective = fs.readFileSync(path.join(perspectiveDir, 'Agent_1.jsonl'), 'utf8');
  assert.ok(!/rawPrompt|systemPrompt|contextSnapshot/.test(perspective));
});

test('runtime: re-choosing the running action continues it instead of restarting it', async (t) => {
  const piece = { id: 'piece_1', piece: 'wall', position: { x: 4, y: 0, z: 0 }, state: 'built', hp: 100, maxHp: 100, stage: 0 };
  const client = makeFakeClient(['{"reason": "keep breaking it", "action": {"name": "destroy", "args": {"target_id": "piece_1"}}, "say": null}']);
  const { runtime, world, structures, clock } = setup(t, { client, structuresInit: [piece] });
  runtime.start();
  let decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;
  advance(runtime, world, 0.2, 30, clock); // walked in, damaging
  assert.equal(structures.stopDamageCalls.length, 0);

  decided = waitForEvent(runtime, 'decision');
  runtime.tick(10); // second, identical decision
  await decided;
  assert.equal(structures.stopDamageCalls.length, 0, 'identical decision restarted the action');
  assert.equal(runtime.inspect('Agent_1').action.name, 'destroy');
});

test('runtime: stop() returns the log queue and a stopped runtime ignores tick()', async (t) => {
  const client = makeFakeClient(['{"reason": "r", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}']);
  const { runtime, decisionLogPath } = setup(t, { client });
  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;
  await runtime.stop();
  assert.equal(readLog(decisionLogPath).length, 1);
  runtime.tick(10);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.calls.length, 1);
});

test('config sanity: reach constants used by the executor are the ones in config.js', () => {
  assert.equal(typeof AGENT_WALK, 'number');
  assert.equal(typeof BUILD_REACH, 'number');
  assert.equal(typeof DESTROY_REACH, 'number');
  assert.equal(typeof PERCEPTION_RADIUS, 'number');
});

// ---------------------------------------------------------------------------
// Review fixes
// ---------------------------------------------------------------------------

// Segment-vs-AABB (slab method): does the segment a->b touch the box? Models a piece collider that
// blocks sight like the real BVH raycast (hit within maxDist = dist - 0.05 of the ray start).
function segmentHitsBox(a, b, min, max) {
  let t0 = 0, t1 = 1;
  for (const k of ['x', 'y', 'z']) {
    const d = b[k] - a[k];
    if (Math.abs(d) < 1e-9) {
      if (a[k] < min[k] || a[k] > max[k]) return false;
    } else {
      let ta = (min[k] - a[k]) / d, tb = (max[k] - a[k]) / d;
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
      if (t0 > t1) return false;
    }
  }
  return true;
}

// A world whose lineOfSight is blocked by 0.2 m thick wall slabs centred ON each piece's position
// (3 m wide along x, 3 m tall) — exactly the geometry that made a wall hide itself. honourIgnore
// mirrors the real world.js's { ignorePieceId } option; false models a strict two-argument contract.
function makeSlabWorld(slabs, { honourIgnore }) {
  const world = makeFakeWorld();
  world.lineOfSight = (from, to, opts) => {
    const a = { x: from.x, y: from.y + 1.6, z: from.z };
    const b = { x: to.x, y: to.y + 1.6, z: to.z };
    const len = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    if (len < 0.1) return true;
    const shortened = { x: a.x + ((b.x - a.x) / len) * (len - 0.05), y: a.y + ((b.y - a.y) / len) * (len - 0.05), z: a.z + ((b.z - a.z) / len) * (len - 0.05) };
    for (const sl of slabs) {
      if (honourIgnore && opts?.ignorePieceId === sl.id) continue;
      const c = sl.position;
      if (segmentHitsBox(a, shortened, { x: c.x - 1.5, y: c.y, z: c.z - 0.1 }, { x: c.x + 1.5, y: c.y + 3, z: c.z + 0.1 })) return false;
    }
    return true;
  };
  return world;
}

for (const honourIgnore of [true, false]) {
  test(`perception: a solid wall is visible from in front (own slab must not hide it; world ${honourIgnore ? 'honours' : 'ignores'} ignorePieceId)`, () => {
    const wall = { id: 'wall_1', piece: 'wall', position: { x: 10, y: 0, z: 0 }, state: 'built', hp: 100, maxHp: 100 };
    const world = makeSlabWorld([wall], { honourIgnore });
    const structures = makeFakeStructures([wall]);
    const feet = { x: 10, y: 0, z: -6 };
    assert.equal(world.lineOfSight(feet, wall.position), false, 'precondition: the naive ray ends inside the slab and is blocked');

    const obs = buildObservation({
      world, structures, manifest: world.manifest, agentName: 'Agent_1', feet,
      events: [{ type: 'build', pieceId: 'wall_1', pieceType: 'wall', position: wall.position, t: 1000 }], now: 2000,
    });
    assert.deepEqual(obs.pieces.map((p) => p.id), ['wall_1']);
    assert.deepEqual(obs.events.map((e) => e.pieceId), ['wall_1']);
    // and the validator now accepts destroying it
    const out = validateWorldDecision({ reason: 'r', action: { name: 'destroy', args: { target_id: 'wall_1' } } }, obs);
    assert.equal(out.ok, true);
  });

  test(`perception: a wall hidden behind ANOTHER wall stays hidden (world ${honourIgnore ? 'honours' : 'ignores'} ignorePieceId)`, () => {
    const near = { id: 'near', piece: 'wall', position: { x: 10, y: 0, z: -3 }, state: 'built', hp: 100, maxHp: 100 };
    const far = { id: 'far', piece: 'wall', position: { x: 10, y: 0, z: 3 }, state: 'built', hp: 100, maxHp: 100 };
    const world = makeSlabWorld([near, far], { honourIgnore });
    const structures = makeFakeStructures([near, far]);
    const obs = buildObservation({ world, structures, manifest: world.manifest, agentName: 'Agent_1', feet: { x: 10, y: 0, z: -8 } });
    assert.deepEqual(obs.pieces.map((p) => p.id), ['near']);
  });
}

test('validateWorldDecision: build distance is 3D (y counts)', () => {
  const observation = { self: { feet: { x: 0, y: 13, z: 0 } }, nearby: [], pieces: [], zones: [] };
  const low = validateWorldDecision({ reason: 'r', action: { name: 'build', args: { piece: 'wall', position: { x: 1, y: 0, z: 1 }, rotation: 0 } } }, observation);
  assert.equal(low.ok, false);
  assert.match(low.error, /too far/);
  const near = validateWorldDecision({ reason: 'r', action: { name: 'build', args: { piece: 'wall', position: { x: 1, y: 13, z: 1 }, rotation: 0 } } }, observation);
  assert.equal(near.ok, true);
});

test('validateWorldDecision: travel_to matches zone name or id case-insensitively and returns the canonical id', () => {
  const observation = { self: { feet: { x: 0, y: 0, z: 0 } }, nearby: [], pieces: [], zones: [{ name: 'Meridian City', id: 'meridian' }] };
  const byName = validateWorldDecision({ reason: 'r', action: { name: 'travel_to', args: { zone: 'meridian city' } } }, observation);
  assert.equal(byName.ok, true);
  assert.equal(byName.value.action.args.zone, 'meridian');
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'travel_to', args: { zone: 'MERIDIAN' } } }, observation).ok, true);
  assert.equal(validateWorldDecision({ reason: 'r', action: { name: 'travel_to', args: { zone: 'atlantis' } } }, observation).ok, false);
});

test('runtime: travel_to with a differently-cased zone name still walks there', async (t) => {
  const zones = [{ id: 'neon', name: 'Neon', rect: [8, -2, 12, 2] }];
  const client = makeFakeClient(['{"reason": "go see it", "action": {"name": "travel_to", "args": {"zone": "NEON"}}, "say": null}']);
  const { runtime, world } = setup(t, { client });
  world.manifest.zones = zones;
  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  const rec = await decided;
  assert.equal(rec.brain, 'llm');
  assert.equal(rec.action.args.zone, 'neon');
  advance(runtime, world, 0.2, 60);
  assert.match(runtime.inspect('Agent_1').lastActionResult, /arrived at neon/);
});

test('runtime: travel_to walks to another point in the zone when the zone centre has no route', async (t) => {
  const zones = [{ id: 'neon', name: 'Neon', rect: [8, -2, 12, 2] }];
  const client = makeFakeClient(['{"reason": "go see it", "action": {"name": "travel_to", "args": {"zone": "neon"}}, "say": null}']);
  const { runtime, world, nav } = setup(t, { client });
  world.manifest.zones = zones;
  // The centre (10, 0) is unreachable, like Meridian City's centre in the real world.
  nav.findPath = (from, to) => (Math.abs(to.x - 10) < 0.01 && Math.abs(to.z) < 0.01 ? null : [{ x: to.x, y: to.y ?? from.y, z: to.z }]);
  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;
  advance(runtime, world, 0.2, 60);
  assert.match(runtime.inspect('Agent_1').lastActionResult, /arrived at neon/);
});

test('runtime: the live snapshot and the recorder source report the real walking speed, not the unused velocity', (t) => {
  const { runtime, world } = setup(t, { client: makeFakeClient([]) });
  runtime.start();
  const body = world.agents.get('Agent_1');
  body.groundSpeed = 2.5;
  assert.equal(runtime.snapshot()[0].speed, 2.5);
  assert.equal(runtime.sources().agents()[0].speed, 2.5);
  // a body without a measured speed (a test fake) falls back to the horizontal velocity
  delete body.groundSpeed;
  body._velocity = { x: 3, z: 4 };
  assert.equal(runtime.snapshot()[0].speed, 5);
});

test('runtime: a bad first reply followed by a network failure on the retry is not blamed on the model', async (t) => {
  const client = makeFakeClient(['this is not json', new Error('Model request timeout after 200ms')]);
  const { runtime } = setup(t, { client });
  runtime.start();
  const failed = waitForEvent(runtime, 'failure');
  forceDecision(runtime);
  const f = await failed;
  assert.equal(f.kind, 'request_failed');
  assert.match(f.error, /timeout/i);
  assert.equal(f.rawRetry, null);
  assert.equal(runtime.inspect('Agent_1').feedback, null, 'a network failure is not fed back as the model\'s mistake');
  assert.equal(runtime.inspect('Agent_1').action, null);
});

test('runtime: what an agent heard during a failed turn is still there for its next turn', async (t) => {
  const client = makeFakeClient([
    new Error('Model request timeout after 200ms'),
    '{"reason": "answer", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}',
  ]);
  let offset = 0;
  const { runtime } = setup(t, { client, player: { feet: { x: 0, y: 0, z: 0 }, yaw: 0, connected: true }, now: () => Date.now() + offset });
  runtime.start();
  runtime.playerChat({ text: 'meet me at the river', to: 'Agent_1' });
  const failed = waitForEvent(runtime, 'failure');
  forceDecision(runtime);
  await failed;
  assert.match(client.calls[0].messages.at(-1).content, /meet me at the river/);
  // The wait after the failure is over: the next turn still contains what was heard.
  offset = 10 * 60 * 1000;
  const decided = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided;
  assert.match(client.calls[1].messages.at(-1).content, /meet me at the river/);
});

function lastUserPromptFor(client, agent) {
  const calls = client.calls.filter((c) => c.messages[0].content.includes(agent));
  const call = calls[calls.length - 1];
  return call ? call.messages.find((m) => m.role === 'user').content : null;
}

test('runtime: player chat is dropped when the addressed agent is beyond hearing range', async (t) => {
  const client = makeFakeClient(['{"reason": "r", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}']);
  const { runtime, world } = setup(t, { client, player: { feet: { x: 0, y: 0, z: 0 }, yaw: 0, connected: true } });
  runtime.start();
  world.agents.get('Agent_1')._feet.x = 500;
  runtime.playerChat({ text: 'can you hear me?', to: 'Agent_1' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(client.calls.length, 0, 'an agent 500 m away was interrupted by player speech');
  forceDecision(runtime);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!client.calls.some((c) => c.messages.some((m) => m.content.includes('can you hear me?'))), 'out-of-range speech reached the prompt later');
});

test('runtime: player chat to one agent is overheard by others in range (no interrupt), not by those out of range', async (t) => {
  const client = makeFakeClient(['{"reason": "r", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}']);
  const profiles = [{ name: 'Agent_1', specialty: 'a' }, { name: 'Agent_2', specialty: 'b' }, { name: 'Agent_3', specialty: 'c' }];
  const { runtime, world } = setup(t, { client, profiles, player: { feet: { x: 1, y: 0, z: 0 }, yaw: 0, connected: true } });
  runtime.start();
  world.agents.get('Agent_3')._feet.x = 500;

  const addressed = waitForEvent(runtime, 'decision');
  runtime.playerChat({ text: 'anyone seen the architect?', to: 'Agent_1' });
  await addressed;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(client.calls.length, 1, 'only the addressed agent is interrupted');
  assert.match(lastUserPromptFor(client, 'Agent_1'), /anyone seen the architect\?/);

  const agent2Decision = new Promise((resolve) => {
    runtime.on('decision', (rec) => {
      if (rec.agent === 'Agent_2') resolve(rec);
    });
  });
  forceDecision(runtime); // everyone's countdown elapses
  await Promise.race([agent2Decision, new Promise((r) => setTimeout(r, 500))]);
  const p2 = lastUserPromptFor(client, 'Agent_2');
  assert.match(p2, /player said: "anyone seen the architect\?" \(to Agent_1\)/);
  assert.ok(!/anyone seen the architect/.test(lastUserPromptFor(client, 'Agent_3')), 'an agent 500 m away overheard the player');
});

test('runtime: a stub agent only answers player speech addressed to it, not speech it overheard', async (t) => {
  const profiles = [{ name: 'Agent_1', specialty: 'a' }, { name: 'Agent_2', specialty: 'b' }];
  const { runtime, decisionLogPath } = setup(t, { client: null, profiles, player: { feet: { x: 1, y: 0, z: 0 }, yaw: 0, connected: true } });
  runtime.start();
  const decided = waitForEvent(runtime, 'decision');
  runtime.playerChat({ text: 'psst', to: 'Agent_1' });
  await decided;
  const decided2 = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await decided2;
  const a2 = readLog(decisionLogPath).filter((r) => r.agent === 'Agent_2');
  assert.ok(a2.length >= 1);
  assert.ok(a2.every((r) => !r.say), 'Agent_2 answered a line addressed to Agent_1');
});

test('runtime: speech is heard from where the speaker stands when it speaks, not where it started thinking', async (t) => {
  // The speaker keeps walking while its model thinks: here it ends up 300 m away, next to Far.
  let world = null;
  const client = {
    model: 'fake-model',
    async complete(messages) {
      const forSpeaker = String(messages[0]?.content ?? '').includes('Speaker');
      if (forSpeaker) {
        world.agents.get('Speaker')._feet.x = 300;
        world.agents.get('Far')._feet.x = 305;
        return { content: '{"reason": "talk", "action": {"name": "wait", "args": {"seconds": 1}}, "say": "can you hear me?"}', reasoning: null, latencyMs: 7 };
      }
      return { content: '{"reason": "rest", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}', reasoning: null, latencyMs: 7 };
    },
  };
  const profiles = [{ name: 'Speaker', specialty: 'a' }, { name: 'Near', specialty: 'b' }, { name: 'Far', specialty: 'c' }];
  const ctx = setup(t, { client, profiles });
  world = ctx.world;
  const said = new Promise((resolve) => ctx.runtime.on('say', (e) => { if (e.agent === 'Speaker') resolve(e); }));
  ctx.runtime.start();
  forceDecision(ctx.runtime);
  const e = await said;
  assert.deepEqual(e.heardBy, ['Far'], 'Near (now ~300 m away) must not hear it; Far, beside the speaker, must');
});


test('runtime: a replaced action is logged as interrupted under its own name, and each result stays with its own action', async (t) => {
  const client = makeFakeClient([
    '{"reason": "walk far", "action": {"name": "move_to", "args": {"x": 300, "z": 0}}, "say": null}',
    '{"reason": "change of plan", "action": {"name": "wait", "args": {"seconds": 1}}, "say": null}',
  ]);
  const { runtime, world, actionLogPath } = setup(t, { client, actionLog: true });
  runtime.start();
  let d = waitForEvent(runtime, 'decision');
  forceDecision(runtime);
  await d;
  d = waitForEvent(runtime, 'decision');
  forceDecision(runtime);   // the long walk is still going when the second decision replaces it
  await d;
  advance(runtime, world, 0.5, 6);
  await runtime.stop();
  const lines = fs.readFileSync(actionLogPath, 'utf8').trim().split('\n').map(JSON.parse);
  const walk = lines.filter((l) => l.action === "move_to");
  const wait = lines.filter((l) => l.action === 'wait');
  assert.deepEqual(walk.map((l) => l.phase), ['started', 'interrupted']);
  assert.match(walk[1].result, /stopped to do wait/);
  assert.equal(walk[0].id, walk[1].id);
  assert.deepEqual(wait.map((l) => l.phase), ['started', 'completed']);
  assert.notEqual(wait[0].id, walk[0].id);
  // In order: the walk's end is written before the wait's start.
  assert.ok(lines.indexOf(walk[1]) < lines.indexOf(wait[0]));
  for (const l of lines) assert.ok(!(l.phase !== 'started' && l.result == null), `an end with no result: ${JSON.stringify(l)}`);
});
