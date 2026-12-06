// Tests for server/transcript/db.js. Most cases use an in-memory database; the persistence and
// timed-flush cases use a temp directory that is removed afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTranscript, KINDS } from '../server/transcript/db.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-db-test-'));
}

function mem(opts = {}) {
  return createTranscript({ file: ':memory:', ...opts });
}

test('add returns increasing ids and query returns entries in time order', () => {
  const tr = mem();
  const a = tr.add({ t: 3000, kind: 'say', agent: 'A', text: 'third' });
  const b = tr.add({ t: 1000, kind: 'say', agent: 'A', text: 'first' });
  const c = tr.add({ t: 2000, kind: 'say', agent: 'B', text: 'second' });
  assert.ok(a < b && b < c);
  const { entries, next } = tr.query();
  assert.deepEqual(entries.map((e) => e.text), ['first', 'second', 'third']);
  assert.equal(next, null);
  tr.close();
});

test('an unknown kind is rejected with the exact message', () => {
  const tr = mem();
  assert.equal(KINDS.length, 24);
  assert.throws(() => tr.add({ kind: 'gossip', text: 'x' }), {
    message: 'unknown transcript kind "gossip"',
  });
  assert.equal(tr.stats().count, 0);
  tr.close();
});

test('filters by agents, kinds, time range and place, alone and combined', () => {
  const tr = mem();
  tr.add({ t: 1000, kind: 'say', agent: 'A', place: 'Meridian City', text: 'one' });
  tr.add({ t: 2000, kind: 'perception', agent: 'B', place: 'Meridian City', text: 'two' });
  tr.add({ t: 3000, kind: 'say', agent: 'B', place: 'Neon', text: 'three' });
  tr.add({ t: 4000, kind: 'decision', agent: 'A', place: null, text: 'four' });
  const texts = (f) => tr.query(f).entries.map((e) => e.text);
  assert.deepEqual(texts({ agents: ['B'] }), ['two', 'three']);
  assert.deepEqual(texts({ agents: 'A,B' }), ['one', 'two', 'three', 'four']);
  assert.deepEqual(texts({ kinds: ['say'] }), ['one', 'three']);
  assert.deepEqual(texts({ kinds: ['say', 'decision', 'bogus'] }), ['one', 'three', 'four']);
  assert.deepEqual(texts({ kinds: ['bogus'] }), []);
  assert.deepEqual(texts({ from: 2000, to: 3000 }), ['two', 'three']);
  assert.deepEqual(texts({ from: 2000, to: 2000 }), ['two']);
  assert.deepEqual(texts({ place: 'Meridian City' }), ['one', 'two']);
  assert.deepEqual(texts({ agents: ['B'], kinds: ['say'], from: 2500 }), ['three']);
  assert.deepEqual(texts({ agents: ['A'], place: 'Meridian City', kinds: ['perception'] }), []);
  tr.close();
});

test('full-text search is case-insensitive, ANDs words, and survives hostile input', () => {
  const tr = mem();
  tr.add({ t: 1, kind: 'say', agent: 'A', text: 'Marcus took two food from the STASH' });
  tr.add({ t: 2, kind: 'say', agent: 'B', text: 'Hannah walked to the river' });
  tr.add({ t: 3, kind: 'event', agent: 'B', text: 'stash is empty now, food gone' });
  const texts = (q) => tr.query({ text: q }).entries.map((e) => e.text);
  const both = ['Marcus took two food from the STASH', 'stash is empty now, food gone'];
  assert.deepEqual(texts('stash'), both);
  assert.deepEqual(texts('STASH'), both);
  assert.deepEqual(texts('food stash'), both);
  assert.deepEqual(texts('food river'), []);
  const before = tr.stats().count;
  for (const q of ['"; DROP TABLE entries; --', 'a* OR b', '(', '*', 'NEAR(', '"']) {
    assert.doesNotThrow(() => tr.query({ text: q }));
  }
  assert.equal(tr.stats().count, before);
  assert.deepEqual(texts('river'), ['Hannah walked to the river']);
  tr.close();
});

test('paging with limit and after returns every entry once; desc puts newest first', () => {
  const tr = mem();
  for (let i = 1; i <= 25; i++) tr.add({ t: i * 10, kind: 'say', agent: 'A', text: `line ${i}` });
  let page = tr.query({ limit: 10 });
  assert.equal(page.entries.length, 10);
  assert.notEqual(page.next, null);
  const seen = page.entries.map((e) => e.id);
  while (page.next !== null) {
    page = tr.query({ limit: 10, after: page.next });
    seen.push(...page.entries.map((e) => e.id));
  }
  assert.equal(page.next, null);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
  assert.deepEqual(seen, [...seen].sort((x, y) => x - y));

  const desc = tr.query({ order: 'desc', limit: 3 });
  assert.deepEqual(desc.entries.map((e) => e.text), ['line 25', 'line 24', 'line 23']);
  const more = tr.query({ order: 'desc', limit: 3, before: desc.next });
  assert.deepEqual(more.entries.map((e) => e.text), ['line 22', 'line 21', 'line 20']);
  tr.close();
});

test('data round-trips as an object; oversized data is replaced by a truncation marker', () => {
  const tr = mem();
  const id = tr.add({
    t: 1,
    kind: 'decision',
    agent: 'A',
    text: 'go',
    data: { goal: 'gather', args: { target_id: 'food-7' }, n: 2 },
  });
  assert.deepEqual(tr.get(id).data, { goal: 'gather', args: { target_id: 'food-7' }, n: 2 });
  const big = tr.add({ t: 2, kind: 'raw_reply', agent: 'A', text: 'x', data: { blob: 'y'.repeat(2_000_001) } });
  assert.deepEqual(tr.get(big).data, { truncated: true });
  tr.close();
});

test('get returns one entry by id, or null when the id is unknown', () => {
  const tr = mem();
  const id = tr.add({ t: 5, kind: 'say', agent: 'A', place: 'Neon', text: 'hi' });
  assert.deepEqual(tr.get(id), { id, t: 5, kind: 'say', agent: 'A', place: 'Neon', text: 'hi', data: {} });
  assert.equal(tr.get(9999), null);
  tr.close();
});

test('stats counts entries per kind and reports the first and last t', () => {
  const tr = mem();
  tr.add({ t: 300, kind: 'say', text: 'a' });
  tr.add({ t: 100, kind: 'say', text: 'b' });
  tr.add({ t: 200, kind: 'event', text: 'c' });
  assert.deepEqual(tr.stats(), { count: 3, firstT: 100, lastT: 300, perKind: { say: 2, event: 1 } });
  tr.close();
});

test('export text is one line per entry; json parses back to the same entries', () => {
  const tr = mem();
  const t = Date.UTC(2026, 9, 13, 12, 0, 0);
  tr.add({ t, kind: 'say', agent: 'A', text: 'hello\nworld' });
  tr.add({ t: t + 1000, kind: 'event', agent: null, text: 'rain' });
  const text = tr.export({}, 'text');
  const lines = text.split('\n');
  assert.equal(lines[0], '2026-10-13T12:00:00.000Z [say] A: hello ⏎ world');
  assert.equal(lines[1], '2026-10-13T12:00:01.000Z [event] -: rain');
  assert.equal(lines[2], '');
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(JSON.parse(tr.export({}, 'json')), tr.query().entries);
  tr.close();
});

test('a file-backed database keeps its rows after close and continues ids after the max', () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'nested', 'transcript.sqlite');
    const first = createTranscript({ file });
    const a = first.add({ t: 1, kind: 'say', agent: 'A', text: 'remember me' });
    const b = first.add({ t: 2, kind: 'say', agent: 'A', text: 'and me' });
    first.close();
    const second = createTranscript({ file });
    assert.deepEqual(second.query().entries.map((e) => e.text), ['remember me', 'and me']);
    const c = second.add({ t: 3, kind: 'say', agent: 'A', text: 'new' });
    assert.equal(c, b + 1);
    assert.ok(c > a);
    second.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a buffered row reaches the file by the timer, without an explicit flush', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'transcript.sqlite');
  const writer = createTranscript({ file, flushMs: 5 });
  const reader = createTranscript({ file });
  try {
    writer.add({ t: 1, kind: 'say', agent: 'A', text: 'timed' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(reader.query().entries.length, 1);
  } finally {
    reader.close();
    writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchTarget returns the time and agent of an entry', () => {
  const tr = mem();
  assert.deepEqual(
    tr.watchTarget({ id: 1, t: 77, kind: 'say', agent: 'Hannah', place: null, text: '', data: {} }),
    { t: 77, agent: 'Hannah' },
  );
  assert.deepEqual(
    tr.watchTarget({ id: 2, t: 78, kind: 'event', agent: null, place: null, text: '', data: {} }),
    { t: 78, agent: null },
  );
  tr.close();
});
