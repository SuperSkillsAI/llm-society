// Strict rounds (the study's second version): no round is ever played empty, nothing of a reply is kept unless its round is
// carried out, a stopped run picks up exactly where it was, and every record says which round it belongs to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentRuntime } from '../server/agents/runtime.js';
import { createConversation } from '../server/agents/conversation.js';
import { createNeeds } from '../server/needs/needs.js';
import { createResources } from '../server/needs/resources.js';
import { createRecordings } from '../server/agents/recordings.js';
import { createMapKnowledge } from '../server/agents/mapKnowledge.js';
import { createAgentMemory } from 'llm-society-core/memory.js';

const WAIT = (seconds = 2, say = null) => JSON.stringify({ reason: 'r', action: { name: 'wait', args: { seconds } }, say });
const fail = (kind, message = `trouble: ${kind}`) => Object.assign(new Error(message), { kind });
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function makeWorld(zones = []) {
  const agents = new Map();
  return {
    manifest: { spawn: { x: 0, z: 0 }, zones }, agents, player: null, height: () => 0, lineOfSight: () => true,
    zoneAt: () => null,
    addAgent(name, feet) {
      const body = { name, _feet: { ...feet }, yaw: 0, moving: false, feet() { return { ...this._feet }; }, setMove(vx, vz) { this.moving = !!(vx || vz); }, face() {} };
      agents.set(name, body);
      return body;
    },
  };
}
const nav = { async randomPointNear(p) { return { x: p.x + 3, y: p.y, z: p.z }; }, closestPoint: (p) => p };
const structures = { list: () => [], get: () => undefined, near: () => [], on() { return () => {}; }, tick() {}, stopDamage() { return { ok: true }; }, startDamage() { return { ok: true }; } };
const emptyLayout = () => ({ data: { worldBounds: [-260, -825, 2230, 825] }, places: () => [], foodSources: () => [], nearWater: () => null });

// reply(name, nthCallOfThatAgent) -> string | Error
function arena(t, { names = ['A', 'B'], reply = () => WAIT(2), lockstep = {}, journal = null, zones = [], random = Math.random } = {}) {
  const clock = { t: 1000 };
  const now = () => clock.t;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const world = makeWorld(zones);
  const layout = emptyLayout();
  const needs = createNeeds({ now, timeScale: 1 });
  const services = { layout, needs, resources: createResources({ layout, needs, now, timeScale: 1 }), recordings: createRecordings({ now }), mapKnowledge: createMapKnowledge({ layout, manifest: { spawn: { x: 0, z: 0 }, zones } }), now };
  const transcript = { entries: [], add(e) { this.entries.push({ ...e }); } };
  const calls = [];
  const counts = new Map();
  const client = {
    model: 'fake-model',
    async complete(messages) {
      const name = /You are ([A-Za-z0-9_-]+)\./.exec(messages[0].content)?.[1] ?? '?';
      const n = (counts.get(name) ?? 0) + 1;
      counts.set(name, n);
      calls.push({ name, n, messages });
      const r = await reply(name, n);
      if (r instanceof Error) throw r;
      return { content: r, reasoning: 'thinking', latencyMs: 5, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 3 }, costUsd: 0.01, servedModel: 'fake-model', generationId: `gen-${name}-${n}`, servedBy: 'Fake', stopReason: 'stop' };
    },
  };
  const hooks = { starts: [], ends: [], halts: [], holds: [] };
  const decisionLogPath = path.join(dir, 'decisions.jsonl');
  const runtime = createAgentRuntime({
    world, nav, structures, client, profiles: names.map((name) => ({ name, specialty: 'testing' })), decisionLogPath, now, log: () => {}, random,
    memoryFactory: (agentId) => createAgentMemory({ agentId, perspectiveDir: path.join(dir, 'memory'), observerDir: path.join(dir, 'observer'), maxPromptTokens: 800 }),
    services, transcript, recorder: { event() {}, speech() {} }, actionLogPath: path.join(dir, 'actions.jsonl'), observerLog: false,
    conversationFactory: (name) => createConversation({ agentId: name, dir: path.join(dir, 'conversations'), maxTokens: 100000, log: () => {} }),
    lockstep: {
      strict: true, launch: 1, rounds: 2, actSeconds: 4, minActSeconds: 1, thinkTimeoutMs: 4000,
      infraRetry: { baseMs: 10, maxMs: 20 }, journal,
      onRoundStart: (round) => { hooks.starts.push(round); },
      onRoundEnd: (round, facts) => { hooks.ends.push({ round, facts, frozen: runtime.isFrozen() }); },
      onHalt: (h) => { hooks.halts.push(h); },
      onHold: (h) => { hooks.holds.push(h); },
      ...lockstep,
    },
  });
  const quiet = console.log;
  console.log = () => {};
  t.after(() => { console.log = quiet; });
  // drives the world clock until `until()` is true
  const drive = async (until, steps = 500) => {
    for (let i = 0; i < steps && !until(); i++) { await new Promise((r) => setTimeout(r, 10)); runtime.tick(0.5); clock.t += 500; }
    return until();
  };
  const convoTurns = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'conversations', `${name}.json`), 'utf8')).turns; } catch { return []; } };
  return { runtime, world, clock, calls, hooks, transcript, needs, dir, decisionLogPath, drive, convoTurns, decisions: () => lines(decisionLogPath), failures: () => lines(path.join(dir, 'decisions.failures.jsonl')), discarded: () => lines(path.join(dir, 'decisions.discarded.jsonl')), actions: () => lines(path.join(dir, 'actions.jsonl')) };
}

test('strict rounds: a request that fails on the way never costs the agent its turn; the world waits and the round is played in full', async (t) => {
  // B's first two requests fail (network down), the third gets through
  const s = arena(t, { reply: (name, n) => (name === 'B' && n <= 2 ? fail('network', 'fetch failed') : WAIT(2)) });
  s.runtime.start();
  const hunger0 = s.needs.get('A').hunger;
  // while B is being asked again nothing in the world moves, however many ticks pass
  for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 5)); s.runtime.tick(1); }
  assert.ok(await s.drive(() => s.hooks.ends.length >= 2), 'both rounds are played');
  await s.runtime.stop();
  const d = s.decisions();
  assert.deepEqual(d.map((x) => `${x.round}:${x.agent}`).sort(), ['1:A', '1:B', '2:A', '2:B'], 'every agent decided in every round');
  assert.ok(d.every((x) => x.launch === 1 && Number.isFinite(x.wallT) && x.reused === false), 'every decision carries its launch');
  assert.equal(d.find((x) => x.agent === 'B' && x.round === 1).attempt, 3, "B's decision came on the third try");
  const f = s.failures();
  assert.equal(f.length, 2);
  assert.ok(f.every((x) => x.errorKind === 'network' && x.round === 1 && x.agent === 'B' && x.kind === 'request_failed'));
  assert.equal(s.hooks.holds.length, 2, 'the hold was announced twice');
  assert.equal(s.hooks.ends[0].facts.attempts, 3);
  assert.equal(s.hooks.ends[0].facts.outcomes.B, 'decided');
  assert.ok(s.hooks.ends.every((e) => e.frozen), 'the world is frozen when a round end is handed over (for the checkpoint)');
  assert.ok(s.needs.get('A').hunger < hunger0, 'the world did run during the act phases');
  assert.equal(s.calls.filter((c) => c.name === 'A').length, 2, 'A was asked once per round, not again while B was retried');
  assert.equal(s.convoTurns('A').length, 2);
  assert.equal(s.convoTurns('B').length, 2);
});

test('strict rounds: when asking again does not help, the run halts with nothing of the round played and nothing kept', async (t) => {
  const journal = new Map();
  const s = arena(t, {
    reply: (name) => (name === 'B' ? fail('network', 'fetch failed') : WAIT(2)),
    journal: { get: (round, agent) => journal.get(`${round}|${agent}`) ?? null, put: (round, agent, result) => journal.set(`${round}|${agent}`, result) },
    lockstep: { infraRetry: { baseMs: 5, maxMs: 5, policy: { network: { tries: 2, then: 'halt' } } } },
  });
  s.runtime.start();
  const hunger0 = s.needs.get('A').hunger;
  assert.ok(await s.drive(() => s.hooks.halts.length > 0), 'the run halts');
  for (let i = 0; i < 5; i++) s.runtime.tick(1);
  await s.runtime.stop();
  assert.match(s.runtime.halted(), /B: network/);
  assert.equal(s.hooks.halts[0].round, 1);
  assert.equal(s.hooks.ends.length, 0, 'no round was completed');
  assert.equal(s.decisions().length, 0, 'no decision was logged: the round never happened');
  assert.equal(s.convoTurns('A').length, 0, "A's reply did not enter its conversation");
  assert.equal(s.actions().length, 0, 'no action started');
  assert.equal(s.needs.get('A').hunger, hunger0, 'the world never ran');
  assert.equal(s.failures().length, 3, 'every failed request is on record (first try and two more)');
  assert.ok(journal.has('1|A'), "A's reply, already paid for, is kept for when the run is carried on");
  assert.equal(journal.has('1|B'), false);
});

test('strict rounds: a reply kept from before a stop is used again instead of asking (and paying) twice', async (t) => {
  const kept = { decision: { reason: 'kept', say: 'I said this before the stop', action: { name: 'wait', args: { seconds: 2 } } }, brain: 'llm', model: 'fake-model', error: null, raw: WAIT(2, 'I said this before the stop'), rawRetry: null, attempts: 1, latencyMs: 9, reasoning: null, usage: { inputTokens: 7, outputTokens: 2 }, costUsd: 0.5, servedModel: 'fake-model' };
  const s = arena(t, { journal: { get: (round, agent) => (round === 1 && agent === 'A' ? kept : null), put() {} }, lockstep: { rounds: 1 } });
  s.runtime.start();
  assert.ok(await s.drive(() => s.hooks.ends.length >= 1));
  await s.runtime.stop();
  assert.equal(s.calls.filter((c) => c.name === 'A').length, 0, 'A was not asked again');
  assert.equal(s.calls.filter((c) => c.name === 'B').length, 1);
  const a = s.decisions().find((x) => x.agent === 'A');
  assert.equal(a.reused, true);
  assert.equal(a.reason, 'kept');
  assert.equal(a.costUsd, 0.5, 'its cost stays on its record (it was paid once)');
  assert.equal(s.convoTurns('A').length, 1, 'and it is in the conversation exactly once');
  assert.match(s.hooks.ends[0].facts.outcomes.A, /kept from before the stop/);
});

test('strict rounds: replies the model itself got wrong cost it the round, and the round goes on without it', async (t) => {
  const s = arena(t, { reply: (name) => (name === 'B' ? 'this is not json' : WAIT(2)), lockstep: { rounds: 1 } });
  s.runtime.start();
  assert.ok(await s.drive(() => s.hooks.ends.length >= 1));
  await s.runtime.stop();
  assert.equal(s.hooks.ends[0].facts.outcomes.B, 'invalid_reply');
  assert.equal(s.hooks.ends[0].facts.attempts, 1, 'it is not asked again: that was its turn');
  assert.deepEqual(s.decisions().map((x) => x.agent), ['A']);
  assert.equal(s.failures()[0].kind, 'invalid_reply');
  assert.equal(s.hooks.halts.length, 0);
});

test('strict rounds: a model that does not answer in time twice running is too slow and sits the round out', async (t) => {
  const s = arena(t, { reply: (name) => (name === 'B' ? fail('timeout', 'Model request timeout') : WAIT(2)), lockstep: { rounds: 1 } });
  s.runtime.start();
  assert.ok(await s.drive(() => s.hooks.ends.length >= 1));
  await s.runtime.stop();
  assert.equal(s.hooks.ends[0].facts.outcomes.B, 'too_slow');
  assert.equal(s.calls.filter((c) => c.name === 'B').length, 2, 'asked twice');
  assert.equal(s.hooks.halts.length, 0, 'slowness never halts the run');
});

test('strict rounds: no credit halts at once, with the reason', async (t) => {
  const s = arena(t, { reply: () => fail('credit', 'HTTP 402: requires more credits'), lockstep: { infraRetry: { baseMs: 5, maxMs: 5 } } });
  s.runtime.start();
  assert.ok(await s.drive(() => s.hooks.halts.length > 0));
  await s.runtime.stop();
  assert.match(s.hooks.halts[0].reason, /credit/);
  assert.equal(s.calls.filter((c) => c.name === 'A').length, 2, 'one more try (credit can free up when calls settle), then stop');
});

test('strict rounds: what an agent heard, its last result and its running action survive a save and a restore', async (t) => {
  let said = false;
  const s = arena(t, { reply: (name) => { if (name === 'A' && !said) { said = true; return WAIT(30, 'B, bring me food'); } return WAIT(30); }, lockstep: { rounds: 1, actSeconds: 2 } });
  s.runtime.start();
  assert.ok(await s.drive(() => s.hooks.ends.length >= 1));
  const saved = JSON.parse(JSON.stringify(s.runtime.exportState()));
  await s.runtime.stop();
  assert.equal(saved.round, 1);
  assert.equal(saved.agents.B.heardBuffer.length, 1, 'B has heard A but has not been told yet');
  assert.equal(saved.agents.B.heardBuffer[0].text, 'B, bring me food');
  assert.equal(saved.agents.A.action.name, 'wait', 'A is still waiting when the round closes');
  assert.ok(saved.agents.A.waitRemaining > 0 && saved.agents.A.waitRemaining < 30);

  // a new process: fresh runtime, same files; the saved state is put back before round 2
  const prompts = [];
  const s2 = arena(t, { reply: (name) => WAIT(2), lockstep: { rounds: 2, startRound: 2, launch: 2 } });
  const complete = s2.runtime;   // (kept for symmetry)
  void complete;
  s2.runtime.start();
  assert.equal(s2.runtime.importState(saved), true);
  assert.ok(await s2.drive(() => s2.hooks.ends.length >= 1));
  await s2.runtime.stop();
  for (const c of s2.calls) prompts.push({ name: c.name, text: c.messages.at(-1).content });
  assert.match(prompts.find((p) => p.name === 'B').text, /A said: "B, bring me food"/, 'B is told what it heard before the stop');
  const d = s2.decisions();
  assert.ok(d.every((x) => x.round === 2 && x.launch === 2));
  const ids = s2.actions().filter((a) => a.phase === 'started').map((a) => a.id);
  assert.ok(ids.every((id) => id > saved.actionSeq), 'action ids carry on after the restart instead of starting again at 1');
});

test('strict rounds: a fight on a map without the far-away place still knocks the loser out, and says so', async (t) => {
  const s = arena(t, {
    reply: (name, n) => (name === 'A' && n === 1 ? JSON.stringify({ reason: 'r', action: { name: 'fight', args: { who: 'B' } }, say: null }) : WAIT(2)),
    lockstep: { rounds: 1, actSeconds: 12 }, random: () => 0,   // the attacker wins
  });
  s.runtime.start();
  assert.ok(await s.drive(() => s.hooks.ends.length >= 1));
  await s.runtime.stop();
  const kinds = s.transcript.entries.map((e) => e.data?.kind).filter(Boolean);
  assert.ok(kinds.includes('fight'), 'the fight happened');
  assert.ok(kinds.includes('knocked_out'), 'the knock-out is an event even with no Elderbloom on the map');
  assert.ok(s.transcript.entries.filter((e) => e.data?.kind === 'knocked_out').every((e) => e.data.round === 1), 'and it carries its round');
});
