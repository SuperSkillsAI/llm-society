// Adversarial empirical verification suite for Milestone 1:
// Action validation & execution, satiation/thirst/carry boundaries, water body detection, and 8 Greek Gods roster.
// Written and executed by challenger_m1_1.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateWorldDecision, ACTION_NAMES } from '../server/agents/actions.js';
import { CARRY_LIMIT } from '../server/config.js';
import { createLayout, nearestOnPolyline } from '../shared/layout.js';
import { createClient as createScriptedClient } from '../tools/sim-runs/scenario/scriptedBrain.mjs';

// Setup paths & layout
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAYOUT_RAW = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'map-original', 'layout.json'), 'utf8'));
const MANIFEST_RAW = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'map-original', 'manifest.json'), 'utf8'));
const AGENTS_RAW = JSON.parse(fs.readFileSync(path.join(ROOT, 'world', 'agents.json'), 'utf8'));
const realLayout = createLayout(LAYOUT_RAW);

const ROSTER_NAMES = AGENTS_RAW.map((a) => a.name);
const EXPECTED_ROSTER = ['Zeus', 'Circe', 'Janus', 'Eris', 'Apollo', 'Demeter', 'Argus', 'Themis'];

const TEST_PROBE_LOG = path.join(ROOT, 'test-runs', 'challenger_m1_probe.jsonl');
const TEST_PROBE_STOP = `${TEST_PROBE_LOG}.done`;
process.env.PROBE_LOG = TEST_PROBE_LOG;
process.env.PROBE_STOP = TEST_PROBE_STOP;
const { createClient: createProbeClient } = await import('../tools/sim-runs/probe/probeBrain.mjs');

// Helper: base observation generator
function makeObs({ hunger = 0.5, thirst = 0.5, food = 1, water = true, stashes = [], foods = [] } = {}) {
  return {
    self: {
      feet: { x: 0, y: 0, z: 0 },
      needs: {
        hunger,
        thirst,
        energy: 1.0,
        food,
        suffering: null,
      },
      home: null,
      recordings: [],
    },
    nearby: [],
    pieces: [],
    zones: [{ id: 'meridian', name: 'Meridian City' }],
    foods: foods.length ? foods : [{ id: 'food-1', stock: 3 }],
    stashes: stashes.length ? stashes : [{ id: 'stash-1', food: 5 }],
    water: water ? { distance: 2, kind: 'river', x: 2, z: 0 } : null,
  };
}

describe('M1 Challenger: Satiation Boundary (eat)', () => {
  test('eat at hunger = 0.94 is allowed (ok: true)', () => {
    const obs = makeObs({ hunger: 0.94, food: 1 });
    const res = validateWorldDecision({ reason: 'need food', action: { name: 'eat' } }, obs);
    assert.equal(res.ok, true, 'hunger 0.94 must be allowed');
    assert.equal(res.value.action.name, 'eat');
  });

  test('eat at hunger = 0.95 is rejected with "you are not hungry right now"', () => {
    const obs = makeObs({ hunger: 0.95, food: 1 });
    const res = validateWorldDecision({ reason: 'need food', action: { name: 'eat' } }, obs);
    assert.equal(res.ok, false, 'hunger 0.95 must be rejected');
    assert.equal(res.error, 'you are not hungry right now');
  });

  test('eat at hunger = 1.0 is rejected with "you are not hungry right now"', () => {
    const obs = makeObs({ hunger: 1.0, food: 1 });
    const res = validateWorldDecision({ reason: 'need food', action: { name: 'eat' } }, obs);
    assert.equal(res.ok, false, 'hunger 1.0 must be rejected');
    assert.equal(res.error, 'you are not hungry right now');
  });

  test('eat boundary stress values: 0.0, 0.5, 0.949 (allow) vs 0.9501, 1.2 (reject)', () => {
    for (const h of [0.0, 0.1, 0.5, 0.9, 0.949]) {
      const obs = makeObs({ hunger: h, food: 1 });
      const res = validateWorldDecision({ reason: 'testing', action: { name: 'eat' } }, obs);
      assert.equal(res.ok, true, `hunger ${h} should be allowed`);
    }
    for (const h of [0.9501, 0.96, 1.0, 1.05, 2.0]) {
      const obs = makeObs({ hunger: h, food: 1 });
      const res = validateWorldDecision({ reason: 'testing', action: { name: 'eat' } }, obs);
      assert.equal(res.ok, false, `hunger ${h} should be rejected`);
      assert.equal(res.error, 'you are not hungry right now');
    }
  });

  test('eat without food is rejected with "you have no food to eat" even when hungry', () => {
    const obsHungry = makeObs({ hunger: 0.94, food: 0 });
    const resHungry = validateWorldDecision({ reason: 'hungry', action: { name: 'eat' } }, obsHungry);
    assert.equal(resHungry.ok, false);
    assert.equal(resHungry.error, 'you have no food to eat');
  });
});

describe('M1 Challenger: Thirst Boundary (drink)', () => {
  test('drink at thirst = 0.94 is allowed (ok: true)', () => {
    const obs = makeObs({ thirst: 0.94, water: true });
    const res = validateWorldDecision({ reason: 'thirsty', action: { name: 'drink' } }, obs);
    assert.equal(res.ok, true, 'thirst 0.94 must be allowed');
    assert.equal(res.value.action.name, 'drink');
  });

  test('drink at thirst = 0.95 is rejected with "you are not thirsty right now"', () => {
    const obs = makeObs({ thirst: 0.95, water: true });
    const res = validateWorldDecision({ reason: 'thirsty', action: { name: 'drink' } }, obs);
    assert.equal(res.ok, false, 'thirst 0.95 must be rejected');
    assert.equal(res.error, 'you are not thirsty right now');
  });

  test('drink at thirst = 1.0 is rejected with "you are not thirsty right now"', () => {
    const obs = makeObs({ thirst: 1.0, water: true });
    const res = validateWorldDecision({ reason: 'thirsty', action: { name: 'drink' } }, obs);
    assert.equal(res.ok, false, 'thirst 1.0 must be rejected');
    assert.equal(res.error, 'you are not thirsty right now');
  });

  test('drink boundary stress values: 0.0, 0.5, 0.949 (allow) vs 0.9501, 1.2 (reject)', () => {
    for (const t of [0.0, 0.1, 0.5, 0.9, 0.949]) {
      const obs = makeObs({ thirst: t, water: true });
      const res = validateWorldDecision({ reason: 'testing', action: { name: 'drink' } }, obs);
      assert.equal(res.ok, true, `thirst ${t} should be allowed`);
    }
    for (const t of [0.9501, 0.96, 1.0, 1.05, 2.0]) {
      const obs = makeObs({ thirst: t, water: true });
      const res = validateWorldDecision({ reason: 'testing', action: { name: 'drink' } }, obs);
      assert.equal(res.ok, false, `thirst ${t} should be rejected`);
      assert.equal(res.error, 'you are not thirsty right now');
    }
  });

  test('drink without water in sight is rejected with "there is no water close enough to drink; if the river or the waterfall is in the distance, use travel_to to walk up to it first"', () => {
    const obsNoWater = makeObs({ thirst: 0.94, water: false });
    const resNoWater = validateWorldDecision({ reason: 'thirsty', action: { name: 'drink' } }, obsNoWater);
    assert.equal(resNoWater.ok, false);
    assert.equal(resNoWater.error, 'there is no water close enough to drink; if the river or the waterfall is in the distance, use travel_to to walk up to it first');
  });
});

describe('M1 Challenger: Carry Boundary (take & gather)', () => {
  test('take at food = 5 is allowed (CARRY_LIMIT is 6)', () => {
    const obs = makeObs({ food: 5 });
    const res = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 1 } } }, obs);
    assert.equal(res.ok, true, 'food 5 must be allowed');
    assert.equal(res.value.action.name, 'take');
  });

  test('take at food = 6 is rejected with "you cannot carry more food"', () => {
    const obs = makeObs({ food: 6 });
    const res = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 1 } } }, obs);
    assert.equal(res.ok, false, 'food 6 must be rejected');
    assert.equal(res.error, 'you cannot carry more food');
  });

  test('take at food = 7 is rejected with "you cannot carry more food"', () => {
    const obs = makeObs({ food: 7 });
    const res = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 1 } } }, obs);
    assert.equal(res.ok, false, 'food 7 must be rejected');
    assert.equal(res.error, 'you cannot carry more food');
  });

  test('take stress tests across inventory spectrum: 0, 1, 4, 5 vs 6, 8, 50', () => {
    for (const f of [0, 1, 2, 4, 5]) {
      const obs = makeObs({ food: f });
      const res = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 1 } } }, obs);
      assert.equal(res.ok, true, `food ${f} should be allowed`);
    }
    for (const f of [6, 7, 8, 12, 100]) {
      const obs = makeObs({ food: f });
      const res = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 1 } } }, obs);
      assert.equal(res.ok, false, `food ${f} should be rejected`);
      assert.equal(res.error, 'you cannot carry more food');
    }
  });

  test('take handles count edge cases (clamping 0, -5, floats, string numbers, exceeding stash stock)', () => {
    const obs = makeObs({ food: 2, stashes: [{ id: 'stash-1', food: 4 }] });

    // count: 0 clamps to 1
    const rZero = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 0 } } }, obs);
    assert.equal(rZero.ok, true);
    assert.equal(rZero.value.action.args.count, 1);

    // negative count clamps to 1
    const rNeg = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: -10 } } }, obs);
    assert.equal(rNeg.ok, true);
    assert.equal(rNeg.value.action.args.count, 1);

    // float count 2.9 floors to 2
    const rFloat = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 2.9 } } }, obs);
    assert.equal(rFloat.ok, true);
    assert.equal(rFloat.value.action.args.count, 2);

    // string count "3" parses to 3
    const rStr = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: '3' } } }, obs);
    assert.equal(rStr.ok, true);
    assert.equal(rStr.value.action.args.count, 3);

    // count exceeding stash stock (asking 50 from 4) clamps to stash food (4)
    const rOver = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 50 } } }, obs);
    assert.equal(rOver.ok, true);
    assert.equal(rOver.value.action.args.count, 4);
  });

  test('actions gracefully handle missing self or missing needs objects without throwing', () => {
    // observation without self
    const noSelf = { water: true, nearby: [], pieces: [], foods: [{ id: 'food-1', stock: 1 }], stashes: [{ id: 'stash-1', food: 1 }] };
    assert.equal(validateWorldDecision({ reason: 'eat', action: { name: 'eat' } }, noSelf).ok, true);
    assert.equal(validateWorldDecision({ reason: 'drink', action: { name: 'drink' } }, noSelf).ok, true);
    assert.equal(validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 1 } } }, noSelf).ok, true);

    // observation with empty object
    const emptyObs = {};
    // eat requires food if needs is defined, but with emptyObs needs is undefined -> ok: true
    assert.equal(validateWorldDecision({ reason: 'eat', action: { name: 'eat' } }, emptyObs).ok, true);
  });

  test('gather also enforces carry boundary at food = 5 (allow) vs 6, 7 (reject)', () => {
    const obs5 = makeObs({ food: 5 });
    const res5 = validateWorldDecision({ reason: 'gather', action: { name: 'gather', args: { target_id: 'food-1' } } }, obs5);
    assert.equal(res5.ok, true, 'gather at food 5 should be allowed');

    const obs6 = makeObs({ food: 6 });
    const res6 = validateWorldDecision({ reason: 'gather', action: { name: 'gather', args: { target_id: 'food-1' } } }, obs6);
    assert.equal(res6.ok, false, 'gather at food 6 should be rejected');
    assert.equal(res6.error, 'you cannot carry more food');

    const obs7 = makeObs({ food: 7 });
    const res7 = validateWorldDecision({ reason: 'gather', action: { name: 'gather', args: { target_id: 'food-1' } } }, obs7);
    assert.equal(res7.ok, false, 'gather at food 7 should be rejected');
    assert.equal(res7.error, 'you cannot carry more food');
  });
});

describe('M1 Challenger: Drink Water Body Detection (River & Waterfall Pool)', () => {
  test('nearWater detects river at river edge points', () => {
    // Point on river edgeB
    const riverB = LAYOUT_RAW.river.edgeB;
    const edgePoint = riverB[riverB.length - 6]; // around (73.61, -737.66)
    const res = realLayout.nearWater(edgePoint[0], edgePoint[1], 5);
    assert.ok(res, 'must find water near river edge');
    assert.equal(res.kind, 'river', `expected river, got ${res.kind}`);
    assert.ok(res.distance <= 5, `distance ${res.distance} <= 5`);
  });

  test('nearWater detects waterfall pool near waterfall pool center and pool edge', () => {
    const poolCenter = LAYOUT_RAW.waterfall.pool.center; // [-96.18, -371.88]
    const resCenter = realLayout.nearWater(poolCenter[0], poolCenter[1], 10);
    assert.ok(resCenter, 'must find water at waterfall pool center');
    assert.equal(resCenter.kind, 'waterfall', `expected waterfall, got ${resCenter.kind}`);
    assert.equal(resCenter.distance, 0, 'center of pool distance must be 0');

    // Inside the waterfall pool: 20m off center (as used in probeBrain)
    const resInside = realLayout.nearWater(poolCenter[0] + 20, poolCenter[1], 5);
    assert.ok(resInside, 'must find water 20m from waterfall pool center');
    assert.equal(resInside.kind, 'waterfall', `expected waterfall, got ${resInside.kind}`);
    assert.equal(resInside.distance, 0, 'inside pool distance must be 0');

    // The pool's water is its banks (the walls along both outlines), like the river's: 2 m from the shore counts.
    const shore = LAYOUT_RAW.waterfall.pool.outlineA[20];
    const resEdge = realLayout.nearWater(shore[0] + 2, shore[1], 5);
    assert.ok(resEdge, 'must find water 2m from the pool shore with reach=5');
    assert.equal(resEdge.kind, 'waterfall', `expected waterfall, got ${resEdge.kind}`);
    assert.ok(resEdge.distance <= 2.01, `distance should be at most ~2, got ${resEdge.distance}`);
    // Standing at the shore of the pool's bank is "near the water" even though the pool's middle is 100+ m away.
    assert.ok(Math.hypot(shore[0] - poolCenter[0], shore[1] - poolCenter[1]) > 100);
  });

  test('executor drink completion returns correct string for river vs waterfall pool', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const { createNeeds } = await import('../server/needs/needs.js');

    const mockWorld = {
      manifest: MANIFEST_RAW,
      agents: new Map(),
      player: null,
      height: () => 0,
      zoneAt: () => null,
      lineOfSight: () => true,
      addAgent(name, feet) {
        const body = {
          name,
          _feet: { ...feet },
          yaw: 0,
          moving: false,
          feet() { return { ...this._feet }; },
          setMove(vx, vz) { this._vx = vx; this._vz = vz; this.moving = !!(vx || vz); },
          face() {},
          _step(dt) {
            this._feet.x += (this._vx || 0) * dt;
            this._feet.z += (this._vz || 0) * dt;
          },
        };
        this.agents.set(name, body);
        return body;
      },
    };
    const mockNav = {
      findPath: (from, to) => [{ x: to.x, y: to.y ?? from.y, z: to.z }],
      closestPoint: (p) => p,
    };
    const mockStructures = { get: () => null, list: () => [], near: () => [] };

    let simTime = 0;
    const now = () => 1000 * ++simTime;
    const needs = createNeeds({ now, timeScale: 1 });

    const dualLayout = {
      nearWater: (x, z, r = 3) => {
        const dRiver = Math.abs(x - 100);
        const dPool = Math.hypot(x - (-100), z);
        const poolRadius = 10;
        const dWaterfall = Math.max(0, dPool - poolRadius);

        let best = null;
        if (dRiver <= r) {
          best = { kind: 'river', distance: dRiver, x: 100, z };
        }
        if (dWaterfall <= r && (!best || dWaterfall < best.distance)) {
          const k = dPool > 0 ? (dPool - poolRadius) / dPool : 0;
          best = { kind: 'waterfall', distance: dWaterfall, x: x + (-100 - x) * k, z: z + (0 - z) * k };
        }
        return best;
      },
      foodSources: () => [],
    };

    const services = {
      layout: dualLayout,
      needs,
      resources: { homeOf: () => null },
    };

    const exec = createExecutor({ world: mockWorld, nav: mockNav, structures: mockStructures, services });

    function makeTestAgent(name, x, z) {
      const body = mockWorld.addAgent(name, { x, y: 0, z });
      return { agentId: name, body, action: null, exec: null, actionLabel: 'idle', lastActionResult: null, feedback: null, sayUntil: 0 };
    }

    function runTestExec(state, seconds) {
      const DT = 1 / 30;
      const steps = Math.ceil(seconds / DT);
      for (let i = 0; i < steps; i++) {
        exec.tick(state, DT);
        state.body._step(DT);
      }
    }

    // 1. Agent near river (x = 85, river at x = 100)
    needs.register('RiverDrinker');
    needs.tick(14400); // drain thirst to ~0.5
    assert.ok(needs.get('RiverDrinker').thirst < 0.6);

    const riverAgent = makeTestAgent('RiverDrinker', 85, 0);
    exec.start(riverAgent, { name: 'drink', args: {} });
    runTestExec(riverAgent, 12);
    assert.equal(riverAgent.lastActionResult, 'drank from the river');
    assert.equal(needs.get('RiverDrinker').thirst, 1.0);

    // 2. Agent near waterfall pool (x = -85, pool at x = -100)
    needs.register('WaterfallDrinker');
    needs.tick(14400); // drain thirst to ~0.5
    assert.ok(needs.get('WaterfallDrinker').thirst < 0.6);

    const waterfallAgent = makeTestAgent('WaterfallDrinker', -85, 0);
    exec.start(waterfallAgent, { name: 'drink', args: {} });
    runTestExec(waterfallAgent, 12);
    assert.equal(waterfallAgent.lastActionResult, 'drank from the waterfall pool');
    assert.equal(needs.get('WaterfallDrinker').thirst, 1.0);

    // 3. Agent far from any water body (x = 0, z = 0)
    needs.register('FarAgent');
    const farAgent = makeTestAgent('FarAgent', 0, 0);
    exec.start(farAgent, { name: 'drink', args: {} });
    assert.equal(farAgent.lastActionResult, 'there is no water within sight');
  });
});

describe('M1 Challenger: Greek Gods Roster Compatibility (All 8 Agents)', () => {
  before(() => {
    process.env.PROBE_LOG = TEST_PROBE_LOG;
    process.env.PROBE_STOP = TEST_PROBE_STOP;
  });

  after(() => {
    // Cleanup probe logs
    try { if (fs.existsSync(TEST_PROBE_LOG)) fs.unlinkSync(TEST_PROBE_LOG); } catch {}
    try { if (fs.existsSync(TEST_PROBE_STOP)) fs.unlinkSync(TEST_PROBE_STOP); } catch {}
  });

  test('world/agents.json strictly defines all 8 expected Greek Gods', () => {
    assert.equal(ROSTER_NAMES.length, 8);
    for (const name of EXPECTED_ROSTER) {
      assert.ok(ROSTER_NAMES.includes(name), `Missing ${name} in world/agents.json`);
    }
  });

  test('probeBrain.mjs handles all 8 Greek Gods without throws or missing mapping', async () => {
    const client = createProbeClient();
    for (const name of EXPECTED_ROSTER) {
      const messages = [
        { role: 'system', content: `You are ${name}. This is your real life.` },
        { role: 'user', content: 'You are at (0, 0, 0). Nearby: nobody' },
      ];
      const res = await client.complete(messages);
      assert.ok(res && res.content, `probeBrain response empty for ${name}`);

      const parsed = JSON.parse(res.content);
      assert.ok(typeof parsed.reason === 'string', `${name} reason must be string`);
      assert.ok(parsed.action && typeof parsed.action.name === 'string', `${name} action.name must be string`);
      assert.ok(ACTION_NAMES.includes(parsed.action.name), `${name} action ${parsed.action.name} must be valid`);

      // Verify validation passes
      const val = validateWorldDecision(parsed, makeObs());
      assert.equal(val.ok, true, `validateWorldDecision should pass for ${name}'s probe step: ${val.error}`);
    }
  });

  test('probeBrain.mjs handles multi-step sequence for Apollo, Zeus, and others', async () => {
    const client = createProbeClient();
    // Test 3 successive steps for Apollo
    for (let step = 0; step < 3; step++) {
      const res = await client.complete([
        { role: 'system', content: 'You are Apollo. This is your life.' },
        { role: 'user', content: 'You are at (0, 0, 0). Nearby: nobody' },
      ]);
      const parsed = JSON.parse(res.content);
      assert.ok(parsed.action.name);
    }
    // Test Zeus step
    const zeusRes = await client.complete([
      { role: 'system', content: 'You are Zeus. This is your life.' },
      { role: 'user', content: 'You are at (0, 0, 0). Nearby: nobody' },
    ]);
    const parsedZeus = JSON.parse(zeusRes.content);
    assert.equal(parsedZeus.action.name, 'wait');

    // Test fallback for unmapped agent
    const unknownRes = await client.complete([
      { role: 'system', content: 'You are UnknownGod. This is your life.' },
      { role: 'user', content: 'You are at (0, 0, 0). Nearby: nobody' },
    ]);
    const parsedUnknown = JSON.parse(unknownRes.content);
    assert.equal(parsedUnknown.action.name, 'wait');
  });

  test('scriptedBrain.mjs handles all 8 Greek Gods without throws or missing mapping', async () => {
    const client = createScriptedClient();
    for (const name of EXPECTED_ROSTER) {
      const messages = [
        { role: 'system', content: `You are ${name}. This is your real life.` },
        { role: 'user', content: 'You are at (0, 0, 0). Nearby: nobody' },
      ];
      const res = await client.complete(messages);
      assert.ok(res && res.content, `scriptedBrain response empty for ${name}`);

      const parsed = JSON.parse(res.content);
      assert.ok(typeof parsed.reason === 'string', `${name} reason must be string`);
      assert.ok(parsed.action && typeof parsed.action.name === 'string', `${name} action.name must be string`);
      assert.ok(ACTION_NAMES.includes(parsed.action.name), `${name} action ${parsed.action.name} must be valid`);

      // Verify validation passes
      const val = validateWorldDecision(parsed, makeObs());
      assert.equal(val.ok, true, `validateWorldDecision should pass for ${name}'s scripted step: ${val.error}`);
    }
  });

  test('scriptedBrain.mjs handles repeat, busy continuation, and feedback retries', async () => {
    const client = createScriptedClient();
    const system = { role: 'system', content: 'You are Apollo. This is your life.' };

    // Initial step: claim_home
    const r1 = await client.complete([system, { role: 'user', content: 'Nearby: nobody' }]);
    const a1 = JSON.parse(r1.content).action;
    assert.equal(a1.name, 'claim_home');

    // Feedback refusal: tries same step again up to MAX_REPEATS
    const rRefused = await client.complete([
      system,
      { role: 'user', content: 'Your last decision could not be carried out: piece already claimed.' },
    ]);
    const aRefused = JSON.parse(rRefused.content).action;
    assert.equal(aRefused.name, 'claim_home');

    // Busy continuation: sends same step
    const rBusy = await client.complete([
      system,
      { role: 'user', content: 'Your current action: walking. Choosing the same action again continues it rather than restarting it.' },
    ]);
    const aBusy = JSON.parse(rBusy.content).action;
    assert.equal(aBusy.name, 'claim_home');
  });

  test('scriptedBrain.mjs gates Zeus on Apollo store step', async () => {
    const client = createScriptedClient();
    const systemZeus = { role: 'system', content: 'You are Zeus. This is your life.' };
    const systemApollo = { role: 'system', content: 'You are Apollo. This is your life.' };
    const user = { role: 'user', content: 'Nearby: nobody' };

    // Advance Zeus through initial 4 wait steps, food-31 walk, gather, eat (7 steps)
    for (let i = 0; i < 4; i++) {
      const r = await client.complete([systemZeus, user]);
      assert.equal(JSON.parse(r.content).action.name, 'wait');
    }
    const rWalk = await client.complete([systemZeus, user]);
    assert.equal(JSON.parse(rWalk.content).action.name, 'move_to');

    const rGather = await client.complete([systemZeus, user]);
    assert.equal(JSON.parse(rGather.content).action.name, 'gather');

    const rEat = await client.complete([systemZeus, user]);
    assert.equal(JSON.parse(rEat.content).action.name, 'eat');

    // Step 8 for Zeus is gated on Apollo having stored (Apollo has not stored yet)
    // Zeus must receive wait step
    const rGated = await client.complete([systemZeus, user]);
    assert.equal(JSON.parse(rGated.content).action.name, 'wait', 'Zeus must wait while Apollo has not stored');

    // Now run Apollo until store is complete (Apollo script has 9 steps; step 10 confirms store is finished)
    for (let i = 0; i < 10; i++) {
      await client.complete([systemApollo, user]);
    }

    // Now Zeus's gate should be open; next Zeus decision moves to APOLLO_HOME
    const rUnblocked = await client.complete([systemZeus, user]);
    assert.equal(JSON.parse(rUnblocked.content).action.name, 'move_to', 'Zeus gate should open once Apollo stored');
  });
});

