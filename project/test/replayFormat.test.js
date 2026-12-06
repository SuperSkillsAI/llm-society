// Tests for shared/replayFormat.js: the wire format shared by the recorder and the browser player.
// Pure functions only, so no temp dirs, clocks or fakes are needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  emptyState,
  encodeAgent,
  decodeAgent,
  encodePiece,
  decodePiece,
  keyframeFromState,
  diffStates,
  applyFrame,
  parseChunkText,
  stateAtTime,
} from '../shared/replayFormat.js';

// Seeded LCG so the random walk is the same on every run.
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// A state whose values already sit on the wire grid (cm, milli), so decode(encode(x)) equals x.
function sampleState(t = 5000) {
  const s = emptyState();
  s.t = t;
  s.agents.set('Tom', { name: 'Tom', x: 1.23, y: 0, z: -2.5, yaw: 0.5, speed: 1.25, action: 'gather', anim: 'gather', animPhase: 0.25, thinking: true });
  s.agents.set('Hannah', { name: 'Hannah', x: -10, y: 0.01, z: 4.75, yaw: -1.571, speed: 0, action: null, anim: 'idle', animPhase: 0, thinking: false });
  s.pieces.set('p-1', { id: 'p-1', piece: 'wall', x: 3, y: 0, z: 7.5, rotation: 1.5708, state: 'built', progress: 1, hp: 80, maxHp: 100, stage: 0, builtBy: 'Tom' });
  s.pieces.set('p-2', { id: 'p-2', piece: 'roof', x: -4.25, y: 2.5, z: 0, rotation: 0, state: 'building', progress: 0.5, hp: 20, maxHp: 40, stage: 1, builtBy: null });
  s.foods.set('food-1', { id: 'food-1', stock: 2 });
  s.foods.set('food-2', { id: 'food-2', stock: 0 });
  s.stashes.set('stash-home-Tom', { id: 'stash-home-Tom', owner: 'Tom', food: 3 });
  s.homes.set('home-Tom', { owner: 'Tom', id: 'home-Tom', x: 12.3, y: 0, z: -40.1 });
  s.sections.set('gate-1', { id: 'gate-1', hp: 7, broken: false });
  s.sections.set('gate-2', { id: 'gate-2', hp: 0, broken: true });
  s.needs.set('Tom', { name: 'Tom', hunger: 0.625, thirst: 0.8, energy: 0.91, food: 2, suffering: null });
  s.needs.set('Hannah', { name: 'Hannah', hunger: 0.125, thirst: 0.25, energy: 0.5, food: 0, suffering: 'starving' });
  return s;
}

function cloneState(s) {
  const copy = (m) => new Map([...m].map(([k, v]) => [k, { ...v }]));
  return {
    t: s.t,
    agents: copy(s.agents),
    pieces: copy(s.pieces),
    foods: copy(s.foods),
    stashes: copy(s.stashes),
    homes: copy(s.homes),
    sections: copy(s.sections),
    needs: copy(s.needs),
  };
}

test('agent and piece tuples round-trip within the wire precision', () => {
  const a = { name: 'Tom', x: 1.2345, y: 0.5, z: -77.777, yaw: -2.3456, speed: 1.234, action: 'walk', anim: 'walk', animPhase: 0.4567, thinking: true };
  const back = decodeAgent(encodeAgent(a));
  assert.ok(Math.abs(back.x - a.x) <= 0.005);
  assert.ok(Math.abs(back.y - a.y) <= 0.005);
  assert.ok(Math.abs(back.z - a.z) <= 0.005);
  assert.ok(Math.abs(back.yaw - a.yaw) <= 0.0005);
  assert.equal(back.action, 'walk');
  assert.equal(back.thinking, true);

  const idle = decodeAgent(encodeAgent({ ...a, action: null, thinking: false }));
  assert.equal(idle.action, null);
  assert.equal(idle.thinking, false);

  const p = { id: 'p-9', piece: 'door', x: 2.345, y: 1.5, z: -0.5, rotation: 0.25, state: 'built', progress: 0.5, hp: 33.4, maxHp: 50, stage: 2, builtBy: null };
  const pBack = decodePiece(encodePiece(p));
  assert.ok(Math.abs(pBack.x - p.x) <= 0.005);
  assert.equal(pBack.hp, 33);
  assert.equal(pBack.builtBy, null);
  assert.equal(pBack.progress, 0.5);
});

test('keyframe applied to an empty state reproduces every map', () => {
  const s = sampleState(9000);
  const k = keyframeFromState(s);
  assert.equal(k.k, 'S');
  assert.equal(k.t, 9000);
  const r = applyFrame(emptyState(), k);
  assert.equal(r.t, 9000);
  assert.deepEqual(r.agents, s.agents);
  assert.deepEqual(r.pieces, s.pieces);
  assert.deepEqual(r.foods, s.foods);
  assert.deepEqual(r.stashes, s.stashes);
  assert.deepEqual(r.homes, s.homes);
  assert.deepEqual(r.sections, s.sections);
  assert.deepEqual(r.needs, s.needs);
});

test('diffStates covers null, moves, piece add/upd/rem, home and stash removal, events and speech', () => {
  const prev = sampleState(1000);
  assert.equal(diffStates(prev, cloneState(prev)), null);

  // One moved agent: only that agent is listed, and no other key is present.
  const moved = cloneState(prev);
  moved.t = 1033;
  moved.agents.get('Tom').x = 2.5;
  const d1 = diffStates(prev, moved);
  assert.equal(d1.k, 'D');
  assert.equal(d1.t, 1033);
  assert.equal(d1.a.length, 1);
  assert.equal(d1.a[0][0], 'Tom');
  for (const key of ['p', 'f', 's', 'h', 'hr', 'w', 'n', 'e', 'c']) assert.equal(key in d1, false, key);

  // Piece changes: p-1 updated, p-2 removed, p-3 added.
  const pieces = cloneState(prev);
  pieces.t = 1066;
  pieces.pieces.get('p-1').hp = 50;
  pieces.pieces.delete('p-2');
  pieces.pieces.set('p-3', { id: 'p-3', piece: 'wall', x: 0, y: 0, z: 0, rotation: 0, state: 'building', progress: 0, hp: 1, maxHp: 10, stage: 0, builtBy: 'Hannah' });
  const d2 = diffStates(prev, pieces);
  assert.equal(d2.p.add.length, 1);
  assert.equal(d2.p.add[0][0], 'p-3');
  assert.equal(d2.p.upd.length, 1);
  assert.equal(d2.p.upd[0][0], 'p-1');
  assert.deepEqual(d2.p.rem, ['p-2']);

  // Home removed and stash removed (reported with food 0).
  const gone = cloneState(prev);
  gone.t = 1100;
  gone.homes.delete('home-Tom');
  gone.stashes.delete('stash-home-Tom');
  const d3 = diffStates(prev, gone);
  assert.deepEqual(d3.hr, ['home-Tom']);
  assert.deepEqual(d3.s, [['stash-home-Tom', 'Tom', 0]]);

  // Events and speech are carried as-is in e and c.
  const ev = [{ type: 'gather', agent: 'Tom', food: 'food-1', t: 1100 }];
  const sp = [{ agent: 'Hannah', text: 'hello', to: 'Tom' }];
  const d4 = diffStates(prev, prev, { events: ev, speech: sp });
  assert.deepEqual(d4.e, ev);
  assert.deepEqual(d4.c, sp);
  assert.equal('a' in d4, false);
});

test('keyframe plus a seeded random walk of deltas matches the final state', () => {
  const rnd = lcg(42);
  let next = sampleState(0);
  const k0 = keyframeFromState(next);
  const applied = applyFrame(emptyState(), k0);
  let prev = next;

  for (let step = 1; step <= 200; step++) {
    next = cloneState(prev);
    next.t = step * 33;
    for (const ag of next.agents.values()) {
      ag.x += (rnd() - 0.5) * 0.4;
      ag.z += (rnd() - 0.5) * 0.4;
      ag.yaw = (ag.yaw + (rnd() - 0.5) * 0.2) % 3;
      ag.speed = rnd() < 0.5 ? 0 : 1.2;
    }
    if (step % 7 === 0) {
      next.needs.get('Tom').hunger = Math.round(rnd() * 1000) / 1000;
    }
    if (step % 11 === 0) {
      next.pieces.get('p-2').progress = Math.round(rnd() * 1000) / 1000;
    }
    if (step === 120) next.stashes.get('stash-home-Tom').food = 0;
    const delta = diffStates(prev, next);
    if (delta) applyFrame(applied, delta);
    applied.t = next.t;
    assert.deepEqual(keyframeFromState(applied), keyframeFromState(next), `step ${step}`);
    prev = next;
  }
});

test('parseChunkText rejects text without a header and skips blank lines', () => {
  assert.throws(() => parseChunkText('{"k":"S","t":1,"a":[]}\n'), /bad replay chunk/);
  assert.throws(() => parseChunkText('not json at all\n'), /bad replay chunk/);
  assert.throws(() => parseChunkText(''), /bad replay chunk/);

  const header = JSON.stringify({ v: 1, type: 'header', chunk: 0, startT: 0, hz: 30, keyframeSeconds: 10 });
  const frame = JSON.stringify(keyframeFromState(sampleState(0)));
  const { header: h, frames } = parseChunkText(`\n${header}\n\n${frame}\n\n`);
  assert.equal(h.chunk, 0);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].k, 'S');
});

test('stateAtTime uses the last keyframe at or before t and returns null before the first one', () => {
  const s0 = sampleState(0);
  const s1 = cloneState(s0);
  s1.t = 100;
  s1.agents.get('Tom').x = 2;
  const sK = cloneState(s1);
  sK.t = 10000;
  sK.agents.get('Tom').x = 5;
  const s2 = cloneState(sK);
  s2.t = 10100;
  s2.agents.get('Tom').x = 6;

  const frames = [
    keyframeFromState(s0),
    diffStates(s0, s1),
    keyframeFromState(sK),
    diffStates(sK, s2),
  ];
  assert.equal(stateAtTime(frames, 50).agents.get('Tom').x, 1.23);
  assert.equal(stateAtTime(frames, 5000).agents.get('Tom').x, 2);
  assert.equal(stateAtTime(frames, 10050).agents.get('Tom').x, 5);
  assert.equal(stateAtTime(frames, 10100).agents.get('Tom').x, 6);
  assert.equal(stateAtTime(frames, -1), null);

  // A delta before the first keyframe has nothing to rebuild from.
  const early = [diffStates(s0, s1), keyframeFromState(sK)];
  assert.equal(stateAtTime(early, 60), null);
});

test('empty delta keys are omitted', () => {
  const prev = sampleState(0);
  const next = cloneState(prev);
  next.t = 33;
  next.agents.get('Hannah').x += 0.5;
  const d = diffStates(prev, next);
  assert.equal(d.a.length, 1);
  assert.equal('p' in d, false);
  assert.equal('f' in d, false);
  assert.equal('s' in d, false);
  assert.equal('h' in d, false);
  assert.equal('hr' in d, false);
  assert.equal('w' in d, false);
  assert.equal('n' in d, false);
  assert.equal('e' in d, false);
  assert.equal('c' in d, false);
});
