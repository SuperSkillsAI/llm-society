// Tests for server/structures/combined.js, with two fakes that record their calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCombinedStructures } from '../server/structures/combined.js';

// a fake with the methods of server/structures/structures.js that combined.js uses
function fakeStructures({ pieces = [], nearList = [], damageResult = { ok: true } } = {}) {
  const calls = [];
  const listeners = new Map();
  return {
    calls,
    list() { calls.push(['list']); return pieces.map((p) => ({ ...p })); },
    get(id) { calls.push(['get', id]); return pieces.find((p) => p.id === id); },
    near(feet, r) { calls.push(['near', r]); return nearList.map((n) => ({ ...n })); },
    startBuild(args) { calls.push(['startBuild']); return { ok: true, id: 'new' }; },
    startDamage(id, by) { calls.push(['startDamage', id, by]); return damageResult; },
    stopDamage(id, by) { calls.push(['stopDamage', id, by]); return { ok: true }; },
    async tick(dt) { calls.push(['tick', dt]); },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    emit(event, payload) { for (const fn of listeners.get(event) ?? []) fn(payload); },
    listenerCount(event) { return listeners.get(event)?.size ?? 0; },
    async save() { calls.push(['save']); },
    ready() { calls.push(['ready']); return Promise.resolve(); },
  };
}

function fakeSections({ nearList = [] } = {}) {
  const calls = [];
  const listeners = new Map();
  const known = new Map([['tw-3', { id: 'tw-3', piece: 'track-wall' }]]);
  return {
    calls,
    listBroken() { calls.push(['listBroken']); return ['tw-5']; },
    get(id) { calls.push(['get', id]); return known.get(id); },
    near(feet, r) { calls.push(['near', r]); return nearList.map((n) => ({ ...n })); },
    startDamage(id, by) { calls.push(['startDamage', id, by]); return { ok: true }; },
    stopDamage(id, by) { calls.push(['stopDamage', id, by]); return { ok: true }; },
    async tick(dt) { calls.push(['tick', dt]); },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    emit(event, payload) { for (const fn of listeners.get(event) ?? []) fn(payload); },
    listenerCount(event) { return listeners.get(event)?.size ?? 0; },
    async save() { calls.push(['save']); },
    ready() { calls.push(['ready']); return Promise.resolve(); },
  };
}

test('get finds a structures piece first, then a section, and returns undefined for unknown ids', () => {
  const structures = fakeStructures({ pieces: [{ id: 'abc', piece: 'wall' }] });
  const sections = fakeSections();
  const c = createCombinedStructures(structures, sections);
  assert.equal(c.get('abc').piece, 'wall');
  assert.equal(c.get('tw-3').piece, 'track-wall');
  assert.equal(c.get('nope'), undefined);
});

test('near merges both lists and sorts them by distance', () => {
  const structures = fakeStructures({ nearList: [{ id: 'a', distance: 5 }, { id: 'b', distance: 1 }] });
  const sections = fakeSections({ nearList: [{ id: 'tw-1', distance: 3 }, { id: 'tw-2', distance: 0.5 }] });
  const c = createCombinedStructures(structures, sections);
  assert.deepEqual(c.near({ x: 0, y: 0, z: 0 }, 10).map((x) => x.id), ['tw-2', 'b', 'tw-1', 'a']);
});

test('startDamage sends tw- ids to sections only and other ids to structures only', () => {
  const structures = fakeStructures();
  const sections = fakeSections();
  const c = createCombinedStructures(structures, sections);
  c.startDamage('tw-3', 'A');
  assert.deepEqual(sections.calls, [['startDamage', 'tw-3', 'A']]);
  assert.deepEqual(structures.calls, []);

  c.startDamage('abc', 'A');
  assert.deepEqual(structures.calls, [['startDamage', 'abc', 'A']]);
  assert.equal(sections.calls.length, 1);
});

test('startDamage on the red wall returns the structures error and never reaches sections', () => {
  const structures = fakeStructures({ damageResult: { ok: false, error: 'unknown piece "red-wall"' } });
  const sections = fakeSections();
  const c = createCombinedStructures(structures, sections);
  assert.deepEqual(c.startDamage('red-wall', 'A'), { ok: false, error: 'unknown piece "red-wall"' });
  assert.deepEqual(sections.calls, []);
});

test('tick calls both sides', async () => {
  const structures = fakeStructures();
  const sections = fakeSections();
  const c = createCombinedStructures(structures, sections);
  await c.tick(1 / 30);
  assert.deepEqual(structures.calls, [['tick', 1 / 30]]);
  assert.deepEqual(sections.calls, [['tick', 1 / 30]]);
});

test('on receives events from both emitters, and the returned function unsubscribes both', () => {
  const structures = fakeStructures();
  const sections = fakeSections();
  const c = createCombinedStructures(structures, sections);
  const got = [];
  const off = c.on('change', (e) => got.push(e.from));
  structures.emit('change', { from: 'structures' });
  sections.emit('change', { from: 'sections' });
  assert.deepEqual(got, ['structures', 'sections']);
  off();
  assert.equal(structures.listenerCount('change'), 0);
  assert.equal(sections.listenerCount('change'), 0);
  structures.emit('change', { from: 'structures' });
  sections.emit('change', { from: 'sections' });
  assert.deepEqual(got, ['structures', 'sections']);
});

test('list leaves sections out, and listBroken passes through to sections', () => {
  const structures = fakeStructures({ pieces: [{ id: 'abc' }] });
  const sections = fakeSections();
  const c = createCombinedStructures(structures, sections);
  assert.deepEqual(c.list().map((p) => p.id), ['abc']);
  assert.deepEqual(c.listBroken(), ['tw-5']);
});
