// Tests for server/agents/recordings.js: frozen snapshots, sharing, the per-agent cap and persistence.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createRecordings } from '../server/agents/recordings.js';
import { RECORDINGS_PER_AGENT } from '../server/config.js';

const snap = (zone = 'Test Zone') => ({
  place: { zone, x: 1, y: 0, z: 2 },
  present: [{ name: 'Tom', doing: 'walking', distance: 4 }],
  heard: [],
  events: [],
});

function clock(start = 0) {
  const c = { t: start };
  c.now = () => c.t;
  return c;
}

test('record returns a frozen recording with increasing ids, and stored records cannot be edited', () => {
  const r = createRecordings({ now: () => 5000 });
  const a = r.record('A', snap());
  const b = r.record('A', snap());
  assert.equal(a.id, 'rec-1');
  assert.equal(b.id, 'rec-2');
  assert.equal(Object.isFrozen(a), true);
  assert.throws(() => { a.place.x = 99; }, TypeError);
  assert.equal(r.get('rec-1').place.x, 1);
});

test('an invalid snapshot throws the exact message', () => {
  const r = createRecordings({ now: () => 0 });
  assert.throws(() => r.record('A', { place: { zone: 'Z' } }), { message: 'recording needs a place with x and z' });
  assert.throws(() => r.record('A', {}), { message: 'recording needs a place with x and z' });
});

test('show delivers to the other agent once, with seconds since it was recorded', () => {
  const c = clock(10000);
  const r = createRecordings({ now: c.now });
  const rec = r.record('A', snap());
  c.t = 15000;
  assert.deepEqual(r.show('A', rec.id, 'B'), { ok: true });
  c.t = 70000;
  const shown = r.drainShown('B');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].from, 'A');
  assert.equal(shown[0].recording_id, rec.id);
  assert.equal(shown[0].recorded_seconds_ago, 60);
  assert.equal(shown[0].recording.id, rec.id);
  assert.deepEqual(r.drainShown('B'), []);
});

test('only the owner can show, not to yourself, and unknown ids are refused with exact messages', () => {
  const r = createRecordings({ now: () => 0 });
  const rec = r.record('A', snap());
  assert.deepEqual(r.show('B', rec.id, 'C'), { ok: false, error: 'that is not your recording' });
  assert.deepEqual(r.show('A', rec.id, 'A'), { ok: false, error: 'you need someone else to show it to' });
  assert.deepEqual(r.show('A', rec.id, ''), { ok: false, error: 'you need someone else to show it to' });
  assert.deepEqual(r.show('A', 'rec-999', 'B'), { ok: false, error: 'there is no such recording' });
});

test('the per-agent list is capped, but the oldest recording still works by id', () => {
  const r = createRecordings({ now: () => 0 });
  for (let i = 0; i < RECORDINGS_PER_AGENT + 3; i++) r.record('A', snap());
  assert.ok(r.listFor('A', 100).length <= RECORDINGS_PER_AGENT);
  assert.ok(r.listFor('A').length <= 5);
  assert.equal(r.get('rec-1').id, 'rec-1', 'oldest recording is still retrievable');
});

test('listFor returns the newest first with minutes_ago and the zone name', () => {
  const c = clock(0);
  const r = createRecordings({ now: c.now });
  r.record('A', snap(null));
  c.t = 5 * 60000;
  r.record('A', snap('Meridian City'));
  c.t = 10 * 60000;
  assert.deepEqual(r.listFor('A'), [
    { id: 'rec-2', minutes_ago: 5, place: 'Meridian City' },
    { id: 'rec-1', minutes_ago: 10, place: null },
  ]);
});

test('toJSON and load keep ids, the counter and the inbox; load(null) is safe', () => {
  const c = clock(1000);
  const r = createRecordings({ now: c.now });
  const rec = r.record('A', snap());
  r.show('A', rec.id, 'B');
  const json = JSON.parse(JSON.stringify(r.toJSON()));

  const other = createRecordings({ now: c.now });
  other.load(json);
  assert.equal(other.get(rec.id).by, 'A');
  assert.equal(other.record('A', snap()).id, 'rec-2', 'counter continues after the loaded ids');
  assert.equal(other.drainShown('B')[0].recording_id, rec.id);
  assert.doesNotThrow(() => other.load(null));
});
