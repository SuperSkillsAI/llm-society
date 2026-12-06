// Pure-logic tests for the transcript viewer (order 05): URL helpers, one-line summaries, entry
// merging and column grouping. No DOM and no fetch; run with `node --test test/transcriptModel.test.js`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  KINDS,
  COLLAPSED_BY_DEFAULT,
  apiBaseFromWs,
  buildQuery,
  watchUrl,
  summarize,
  kindClass,
  mergeEntries,
  columnsFor,
  formatTime,
} from '../src/transcript/model.js';

const CLASSES = ['brain', 'speech', 'action', 'state', 'admin', 'event'];

test('apiBaseFromWs maps ws and wss, defaults when empty, and leaves other values alone', () => {
  assert.equal(apiBaseFromWs('wss://x.fly.dev'), 'https://x.fly.dev');
  assert.equal(apiBaseFromWs('ws://127.0.0.1:5191'), 'http://127.0.0.1:5191');
  assert.equal(apiBaseFromWs(''), 'http://127.0.0.1:5191');
  assert.equal(apiBaseFromWs('https://already.example'), 'https://already.example');
});

test('buildQuery omits empty values, keeps the fixed key order, joins arrays and encodes', () => {
  assert.equal(buildQuery({}), '');
  assert.equal(
    buildQuery({ before: 99, order: 'desc', text: 'a&b c', kinds: ['say', 'decision'], agents: [], limit: 50, from: null, to: undefined, place: '' }),
    'kinds=say%2Cdecision&text=a%26b+c&limit=50&before=99&order=desc',
  );
  assert.equal(buildQuery({ text: '   ', after: null, limit: 10 }), 'limit=10');
});

test('watchUrl includes the agent when present, omits it when null, and honours a base prefix', () => {
  assert.equal(watchUrl({ t: 123, agent: 'Tom' }), '/?replay=123&agent=Tom');
  assert.equal(watchUrl({ t: 123, agent: null }), '/?replay=123');
  assert.equal(watchUrl({ t: 5, agent: 'A B' }, 'http://h'), 'http://h/?replay=5&agent=A%20B');
});

test('summarize gives one short plain line per kind class and cuts long text with an ellipsis', () => {
  assert.equal(summarize({ kind: 'decision', agent: 'Tom', text: '', data: { goal: 'find food', reason: 'hungry' } }), 'Tom: find food — hungry');
  assert.equal(summarize({ kind: 'say', agent: 'Tom', text: 'hi\nthere' }), 'Tom said: "hi there"');
  assert.equal(summarize({ kind: 'action_result', agent: 'Tom', text: 'gathered 2 food', data: {} }), 'Tom: gathered 2 food');
  assert.equal(summarize({ kind: 'need_change', agent: null, text: 'Tom is getting hungry' }), 'Tom is getting hungry');
  assert.equal(summarize({ kind: 'perception', agent: 'Tom', text: 'abcd' }), 'saw (4 characters)');
  assert.equal(summarize({ kind: 'event', agent: null, text: 'rain started' }), 'rain started');
  assert.equal(summarize({ kind: 'decision', agent: 'Tom', text: '', data: {} }), 'Tom: decided');
  const long = summarize({ kind: 'decision', agent: 'Tom', text: '', data: { goal: 'gather', reason: 'x'.repeat(900) } });
  assert.ok(long.endsWith('x'.repeat(900)), 'a long reason is shown whole');
});

test('kindClass maps all 24 kinds into the six classes and unknown kinds to event', () => {
  assert.equal(KINDS.length, 24);
  assert.equal(COLLAPSED_BY_DEFAULT.length, 4);
  for (const kind of KINDS) assert.ok(CLASSES.includes(kindClass(kind)), kind);
  assert.equal(kindClass('perception'), 'brain');
  assert.equal(kindClass('say'), 'speech');
  assert.equal(kindClass('theft'), 'action');
  assert.equal(kindClass('spend'), 'state');
  assert.equal(kindClass('mission_edit'), 'admin');
  assert.equal(kindClass('zzz'), 'event');
});

test('mergeEntries dedupes by id with incoming winning, sorts by t then id, and does not mutate inputs', () => {
  const existing = [{ id: 1, t: 10, text: 'a' }, { id: 2, t: 5, text: 'b' }];
  const incoming = [{ id: 2, t: 5, text: 'B2' }, { id: 3, t: 5, text: 'c' }];
  const merged = mergeEntries(existing, incoming);
  assert.deepEqual(merged.map((e) => e.id), [2, 3, 1]);
  assert.equal(merged[0].text, 'B2');
  assert.equal(existing.length, 2);
  assert.equal(existing[1].text, 'b');
  assert.equal(incoming.length, 2);
});

test('columnsFor groups per agent, gives [] to silent agents, and puts agent-less entries under world', () => {
  const entries = [
    { id: 1, t: 1, agent: 'Tom', kind: 'say', text: 'hi' },
    { id: 2, t: 2, agent: null, kind: 'gate', text: 'gate opened' },
    { id: 3, t: 3, agent: 'Ann', kind: 'build', text: 'built' },
    { id: 4, t: 4, agent: 'Tom', kind: 'say', text: 'bye' },
  ];
  const columns = columnsFor(entries, ['Tom', 'Ann', 'Bo']);
  assert.deepEqual(columns.Tom.map((e) => e.id), [1, 4]);
  assert.deepEqual(columns.Ann.map((e) => e.id), [3]);
  assert.deepEqual(columns.Bo, []);
  assert.deepEqual(columns.world.map((e) => e.id), [2]);
  assert.deepEqual(columnsFor(entries, []), {});
});

test('formatTime prints UTC time of day with milliseconds', () => {
  assert.equal(formatTime(Date.UTC(2026, 9, 13, 12, 34, 56, 789)), '12:34:56.789');
});
