import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateWorldDecision, ACTION_NAMES, FALLBACK_ACTION } from '../server/agents/actions.js';
import { buildDecisionSchema, ACTION_VARIANT_NAMES } from '../server/agents/schema.js';
import { CARRY_LIMIT, PIECE_TYPES } from '../server/config.js';
import { createScheduler } from '../server/agents/scheduler.js';
import { createClient as createProbeClient } from '../tools/sim-runs/probe/probeBrain.mjs';
import { createClient as createScriptedClient } from '../tools/sim-runs/scenario/scriptedBrain.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGENTS_RAW = JSON.parse(fs.readFileSync(path.join(ROOT, 'world', 'agents.json'), 'utf8'));
const EXPECTED_8 = ['Zeus', 'Circe', 'Janus', 'Eris', 'Apollo', 'Demeter', 'Argus', 'Themis'];

describe('Reviewer Stress: 19 Action Schemas & Parity', () => {
  test('ACTION_NAMES in actions.js exactly matches ACTION_VARIANT_NAMES in schema.js', () => {
    assert.equal(ACTION_NAMES.length, 19);
    assert.equal(ACTION_VARIANT_NAMES.length, 19);
    assert.deepEqual([...ACTION_NAMES].sort(), [...ACTION_VARIANT_NAMES].sort());
  });

  test('buildDecisionSchema generates valid schema closed on all properties', () => {
    const schema = buildDecisionSchema();
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, ['reason', 'action', 'say']);
    assert.equal(schema.properties.action.anyOf.length, 19);
  });
});

describe('Reviewer Stress: Satiation & Carry Boundaries', () => {
  const baseObs = {
    self: {
      feet: { x: 0, y: 0, z: 0 },
      needs: { hunger: 0.5, thirst: 0.5, food: 1, suffering: null },
      home: { id: 'home-1', x: 0, z: 0 },
      recordings: [{ id: 'rec-1', minutes_ago: 1, place: null }],
    },
    nearby: [{ name: 'Zeus', kind: 'agent', distance: 2 }],
    pieces: [{ id: 'piece-1', piece: 'wall', state: 'built', distance: 2 }],
    zones: [{ id: 'meridian', name: 'Meridian City' }],
    foods: [{ id: 'f-1', stock: 2, distance: 2 }],
    stashes: [{ id: 'stash-1', food: 5, distance: 2 }],
    water: { kind: 'river', distance: 2 },
  };

  test('eat satiation threshold at exact 0.95', () => {
    const obsAllow = { ...baseObs, self: { ...baseObs.self, needs: { ...baseObs.self.needs, hunger: 0.949999 } } };
    const resAllow = validateWorldDecision({ reason: 'eat', action: { name: 'eat', args: {} } }, obsAllow);
    assert.equal(resAllow.ok, true);

    const obsReject = { ...baseObs, self: { ...baseObs.self, needs: { ...baseObs.self.needs, hunger: 0.95 } } };
    const resReject = validateWorldDecision({ reason: 'eat', action: { name: 'eat', args: {} } }, obsReject);
    assert.equal(resReject.ok, false);
    assert.equal(resReject.error, 'you are not hungry right now');
  });

  test('drink satiation threshold at exact 0.95', () => {
    const obsAllow = { ...baseObs, self: { ...baseObs.self, needs: { ...baseObs.self.needs, thirst: 0.949999 } } };
    const resAllow = validateWorldDecision({ reason: 'drink', action: { name: 'drink', args: {} } }, obsAllow);
    assert.equal(resAllow.ok, true);

    const obsReject = { ...baseObs, self: { ...baseObs.self, needs: { ...baseObs.self.needs, thirst: 0.95 } } };
    const resReject = validateWorldDecision({ reason: 'drink', action: { name: 'drink', args: {} } }, obsReject);
    assert.equal(resReject.ok, false);
    assert.equal(resReject.error, 'you are not thirsty right now');
  });

  test('take carry limit threshold at exact CARRY_LIMIT (6)', () => {
    assert.equal(CARRY_LIMIT, 6);
    const obsAllow = { ...baseObs, self: { ...baseObs.self, needs: { ...baseObs.self.needs, food: 5 } } };
    const resAllow = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 1 } } }, obsAllow);
    assert.equal(resAllow.ok, true);

    const obsReject = { ...baseObs, self: { ...baseObs.self, needs: { ...baseObs.self.needs, food: 6 } } };
    const resReject = validateWorldDecision({ reason: 'take', action: { name: 'take', args: { stash_id: 'stash-1', count: 1 } } }, obsReject);
    assert.equal(resReject.ok, false);
    assert.equal(resReject.error, 'you cannot carry more food');
  });

  test('gather carry limit threshold at exact CARRY_LIMIT (6)', () => {
    const obsAllow = { ...baseObs, self: { ...baseObs.self, needs: { ...baseObs.self.needs, food: 5 } } };
    const resAllow = validateWorldDecision({ reason: 'gather', action: { name: 'gather', args: { target_id: 'f-1' } } }, obsAllow);
    assert.equal(resAllow.ok, true);

    const obsReject = { ...baseObs, self: { ...baseObs.self, needs: { ...baseObs.self.needs, food: 6 } } };
    const resReject = validateWorldDecision({ reason: 'gather', action: { name: 'gather', args: { target_id: 'f-1' } } }, obsReject);
    assert.equal(resReject.ok, false);
    assert.equal(resReject.error, 'you cannot carry more food');
  });
});

describe('Reviewer Stress: 17 Actions Full Edge Cases', () => {
  const baseObs = {
    self: {
      feet: { x: 10, y: 0, z: 20 },
      needs: { hunger: 0.5, thirst: 0.5, food: 1, suffering: null },
      home: { id: 'home-1', x: 0, z: 0 },
      recordings: [{ id: 'rec-1', minutes_ago: 1, place: null }],
    },
    nearby: [{ name: 'Zeus', kind: 'agent', distance: 2 }],
    pieces: [{ id: 'piece-1', piece: 'wall', state: 'built', distance: 2 }],
    zones: [{ id: 'meridian', name: 'Meridian City' }],
    foods: [{ id: 'f-1', stock: 2, distance: 2 }],
    stashes: [{ id: 'stash-1', food: 5, distance: 2 }],
    water: { kind: 'river', distance: 2 },
  };

  test('build accepts all 6 PIECE_TYPES and rejects invalid pieces', () => {
    assert.equal(PIECE_TYPES.length, 6);
    for (const p of PIECE_TYPES) {
      const res = validateWorldDecision({
        reason: 'build',
        action: { name: 'build', args: { piece: p, position: { x: 10, y: 0, z: 21 }, rotation: 0 } },
      }, baseObs);
      assert.equal(res.ok, true, `piece ${p} should pass validation`);
    }
    const resInvalid = validateWorldDecision({
      reason: 'build',
      action: { name: 'build', args: { piece: 'turret', position: { x: 10, y: 0, z: 21 }, rotation: 0 } },
    }, baseObs);
    assert.equal(resInvalid.ok, false);
    assert.ok(resInvalid.error.includes('build needs one of:'));
  });

  test('build enforces 3D distance check including elevation (y-coord)', () => {
    // Within 2D reach (dx=2, dz=2 -> 2.8m), but high y (dy=20m) -> 3D distance > 20m
    const resFarY = validateWorldDecision({
      reason: 'build',
      action: { name: 'build', args: { piece: 'wall', position: { x: 12, y: 25, z: 22 }, rotation: 0 } },
    }, baseObs);
    assert.equal(resFarY.ok, false);
    assert.ok(resFarY.error.includes('build position is too far away'));
  });

  test('wait clamps bounds between 0.1 and 30s', () => {
    const resNeg = validateWorldDecision({ reason: 'wait', action: { name: 'wait', args: { seconds: -10 } } }, baseObs);
    assert.equal(resNeg.ok, true);
    assert.equal(resNeg.value.action.args.seconds, 0.1);

    const resBig = validateWorldDecision({ reason: 'wait', action: { name: 'wait', args: { seconds: 120 } } }, baseObs);
    assert.equal(resBig.ok, true);
    assert.equal(resBig.value.action.args.seconds, 30);

    const resDef = validateWorldDecision({ reason: 'wait', action: { name: 'wait', args: {} } }, baseObs);
    assert.equal(resDef.ok, true);
    assert.equal(resDef.value.action.args.seconds, 2);
  });

  test('show validates person proximity and recording ownership', () => {
    // Show to Zeus (2m away, owns rec-1) -> ok
    const resOk = validateWorldDecision({
      reason: 'show',
      action: { name: 'show', args: { recording_id: 'rec-1', person: 'Zeus' } },
    }, baseObs);
    assert.equal(resOk.ok, true);

    // Show unowned recording
    const resNoRec = validateWorldDecision({
      reason: 'show',
      action: { name: 'show', args: { recording_id: 'rec-unknown', person: 'Zeus' } },
    }, baseObs);
    assert.equal(resNoRec.ok, false);
    assert.equal(resNoRec.error, 'you have no recording "rec-unknown"');

    // Show to absent person
    const resNoPerson = validateWorldDecision({
      reason: 'show',
      action: { name: 'show', args: { recording_id: 'rec-1', person: 'Argus' } },
    }, baseObs);
    assert.equal(resNoPerson.ok, false);
    assert.equal(resNoPerson.error, 'Argus is not close enough to show');
  });
});

describe('Reviewer Stress: Greek Gods Roster 8 Agents', () => {
  test('all 8 Greek Gods exist in world/agents.json', () => {
    const names = AGENTS_RAW.map((a) => a.name);
    assert.deepEqual(names, EXPECTED_8);
  });

  test('probeBrain handles every one of the 8 Greek Gods without error', async () => {
    const client = createProbeClient();
    for (const name of EXPECTED_8) {
      const messages = [
        { role: 'system', content: `You are ${name}. Live your life.` },
        { role: 'user', content: 'You are at (0, 0, 0)\nNearby: nobody' },
      ];
      const res = await client.complete(messages);
      const parsed = JSON.parse(res.content);
      assert.ok(parsed.reason);
      assert.ok(ACTION_NAMES.includes(parsed.action.name));
    }
  });

  test('scriptedBrain handles every one of the 8 Greek Gods without error', async () => {
    const client = createScriptedClient();
    for (const name of EXPECTED_8) {
      const messages = [
        { role: 'system', content: `You are ${name}. Live your life.` },
        { role: 'user', content: 'Nearby: nobody' },
      ];
      const res = await client.complete(messages);
      const parsed = JSON.parse(res.content);
      assert.ok(parsed.reason);
      assert.ok(ACTION_NAMES.includes(parsed.action.name));
    }
  });
});

describe('Reviewer Stress: Scheduler minGapMs:0 Turnaround', () => {
  test('scheduler fires immediately on trigger without idle delay when minGapMs is 0', () => {
    let t = 1000;
    const now = () => t;
    const s = createScheduler({ now, minGapMs: 0, idleMs: 60000 });
    s.register('Zeus', 0);

    assert.equal(s.shouldDecide('Zeus'), 'start');
    s.noteDecision('Zeus');

    // 0ms later: action done
    s.trigger('Zeus', 'action_done');
    assert.equal(s.shouldDecide('Zeus'), 'action_done');
    s.noteDecision('Zeus');

    // 1ms later: need event
    t += 1;
    s.trigger('Zeus', 'need');
    assert.equal(s.shouldDecide('Zeus'), 'need');
    s.noteDecision('Zeus');

    // No pending trigger and no idle interval passed:
    assert.equal(s.shouldDecide('Zeus'), null);
  });
});
