import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorldEvents, fromResources } from '../server/agents/worldEvents.js';

function clock(start = 1000) {
  const c = { t: start, now: () => c.t };
  return c;
}

test('add stamps the time and ignores events without a usable position', () => {
  const c = clock(5000);
  const log = createWorldEvents({ now: c.now });
  const stored = log.add({ kind: 'gather', actor: 'Tom', position: { x: 1, z: 2 } });
  assert.equal(stored.t, 5000);
  assert.equal(stored.owner, null);
  assert.equal(stored.detail, '');
  assert.equal(log.add({ kind: 'gather', actor: 'Tom', position: { x: NaN, z: 2 } }), null);
  assert.equal(log.add({ kind: 'gather', actor: 'Tom' }), null);
  assert.equal(log.since(0).length, 1);
});

test('near filters by ground radius and by sinceT; since filters by time', () => {
  const c = clock(0);
  const log = createWorldEvents({ now: c.now });
  c.t = 100; log.add({ kind: 'take', actor: 'A', position: { x: 3, z: 4 } });   // 5 m away
  c.t = 200; log.add({ kind: 'store', actor: 'B', position: { x: 30, z: 40 } }); // 50 m away
  c.t = 300; log.add({ kind: 'claim', actor: 'C', position: { x: 0, z: 1 } });   // 1 m away
  assert.deepEqual(log.near({ x: 0, z: 0 }, 10).map((e) => e.actor), ['A', 'C']);
  assert.deepEqual(log.near({ x: 0, z: 0 }, 10, 100).map((e) => e.actor), ['C']);
  assert.deepEqual(log.since(150).map((e) => e.actor), ['B', 'C']);
  assert.deepEqual(log.recent({ x: 0, z: 0 }, 60, 150).map((e) => e.actor), ['B', 'C']);
});

test('events expire after keepMs and the log is capped at max (oldest dropped)', () => {
  const c = clock(0);
  const log = createWorldEvents({ now: c.now, keepMs: 1000, max: 3 });
  for (let i = 0; i < 5; i++) {
    c.t = i * 10;
    log.add({ kind: 'gather', actor: `N${i}`, position: { x: 0, z: 0 } });
  }
  assert.deepEqual(log.since(-1).map((e) => e.actor), ['N2', 'N3', 'N4']);
  c.t = 1025;
  assert.deepEqual(log.since(-1).map((e) => e.actor), ['N3', 'N4']);
  c.t = 1045;
  assert.deepEqual(log.since(-1).map((e) => e.actor), []);
});

test('onAdd listeners receive each stored event and can unsubscribe', () => {
  const c = clock(0);
  const log = createWorldEvents({ now: c.now });
  const seen = [];
  const off = log.onAdd((e) => seen.push(e.kind));
  log.add({ kind: 'gather', position: { x: 0, z: 0 } });
  off();
  log.add({ kind: 'store', position: { x: 0, z: 0 } });
  assert.deepEqual(seen, ['gather']);
});

test('fromResources maps gather, take, store and claim to world events', () => {
  const pos = { x: 1, z: 2 };
  assert.deepEqual(fromResources('gather', { agent: 'Ann', x: 5, z: 6 }, pos),
    { kind: 'gather', actor: 'Ann', owner: null, detail: 'food', position: { x: 5, z: 6 } });
  assert.deepEqual(fromResources('take', { agent: 'Ann', owner: 'Tom', count: 2, theft: false }, pos),
    { kind: 'take', actor: 'Ann', owner: 'Tom', detail: '2 food', position: pos });
  assert.deepEqual(fromResources('store', { agent: 'Tom', count: 3 }, pos),
    { kind: 'store', actor: 'Tom', owner: null, detail: '3 food', position: pos });
  assert.deepEqual(fromResources('claim', { agent: 'Bo', displaced: 'Tom' }, pos),
    { kind: 'claim_taken_over', actor: 'Bo', owner: 'Tom', detail: '', position: pos });
  assert.equal(fromResources('claim', { agent: 'Bo' }, pos).kind, 'claim');
});

test('fromResources: an unknown kind gives null', () => {
  assert.equal(fromResources('dance', { agent: 'Ann' }, { x: 0, z: 0 }), null);
});
