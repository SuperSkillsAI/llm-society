import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../server/agents/scheduler.js';

function clock(start = 0) {
  const c = { t: start, now: () => c.t };
  return c;
}

test('first decision is staggered by the agent index', () => {
  const c = clock();
  const s = createScheduler({ now: c.now, staggerMs: 2000 });
  s.register('A', 0);
  s.register('C', 2);
  assert.equal(s.shouldDecide('A'), 'start');
  assert.equal(s.shouldDecide('C'), null);
  c.t = 3999;
  assert.equal(s.shouldDecide('C'), null);
  c.t = 4000;
  assert.equal(s.shouldDecide('C'), 'start');
});

test('triggers wait for minGapMs, then fire in priority order; noteDecision clears them', () => {
  const c = clock();
  const s = createScheduler({ now: c.now, minGapMs: 10000, idleMs: 60000 });
  s.register('A', 0);
  s.noteDecision('A');
  s.trigger('A', 'spoken');
  s.trigger('A', 'event');
  c.t = 9999;
  assert.equal(s.shouldDecide('A'), null);
  c.t = 10000;
  assert.equal(s.shouldDecide('A'), 'spoken');
  s.noteDecision('A');
  assert.deepEqual(s.info('A').pending, []);
  c.t = 20000;
  s.trigger('A', 'action_done');
  s.trigger('A', 'discovery');
  assert.equal(s.shouldDecide('A'), 'discovery');
  s.trigger('A', 'need');
  assert.equal(s.shouldDecide('A'), 'need');
  s.trigger('A', 'event');
  assert.equal(s.shouldDecide('A'), 'event');
  s.noteDecision('A');
  c.t = 80000;
  assert.equal(s.shouldDecide('A', { hasAction: true }), null);
});

test('idle check-in fires at idleMs only when the agent has no action', () => {
  const c = clock();
  const s = createScheduler({ now: c.now, minGapMs: 10000, idleMs: 60000, watchdogMs: 300000 });
  s.register('A', 0);
  s.noteDecision('A');
  c.t = 59999;
  assert.equal(s.shouldDecide('A', { hasAction: false }), null);
  c.t = 60000;
  assert.equal(s.shouldDecide('A', { hasAction: false }), 'idle');
});

test('with an action running, idle waits for the watchdog', () => {
  const c = clock();
  const s = createScheduler({ now: c.now, minGapMs: 10000, idleMs: 60000, watchdogMs: 300000 });
  s.register('A', 0);
  s.noteDecision('A');
  c.t = 60000;
  assert.equal(s.shouldDecide('A', { hasAction: true }), null);
  c.t = 299999;
  assert.equal(s.shouldDecide('A', { hasAction: true }), null);
  c.t = 300000;
  assert.equal(s.shouldDecide('A', { hasAction: true }), 'watchdog');
});

test('busy and paused always return null', () => {
  const c = clock();
  const s = createScheduler({ now: c.now, minGapMs: 10000, idleMs: 60000 });
  s.register('A', 0);
  s.noteDecision('A');
  s.trigger('A', 'spoken');
  c.t = 900000;
  assert.equal(s.shouldDecide('A', { busy: true }), null);
  assert.equal(s.shouldDecide('A', { paused: true }), null);
  assert.equal(s.shouldDecide('A'), 'spoken');
});

test('presets set the idle interval; unknown names are ignored', () => {
  const s = createScheduler({ now: () => 0, idleMs: 60000 });
  assert.equal(s.setPreset('lively'), 'lively');
  assert.equal(s.getIdleMs(), 30000);
  assert.equal(s.setPreset('economy'), 'economy');
  assert.equal(s.getIdleMs(), 120000);
  assert.equal(s.setPreset('turbo'), 'economy');
  assert.equal(s.getIdleMs(), 120000);
  s.setIdleMs(45000);
  assert.equal(s.getPreset(), 'custom');
  s.setIdleMs(-1);
  assert.equal(s.getIdleMs(), 45000);
});

test('an unknown agent never decides and triggers on it do not throw', () => {
  const s = createScheduler({ now: () => 0 });
  assert.equal(s.shouldDecide('Nobody'), null);
  assert.doesNotThrow(() => s.trigger('Nobody', 'spoken'));
  assert.doesNotThrow(() => s.noteDecision('Nobody'));
});

test('nine agents over two simulated hours decide about once per idle interval', () => {
  const c = clock();
  const s = createScheduler({ now: c.now, minGapMs: 10000, idleMs: 60000, watchdogMs: 300000, staggerMs: 2000 });
  const names = Array.from({ length: 9 }, (_, i) => `Agent${i}`);
  names.forEach((n, i) => s.register(n, i));
  const counts = new Map(names.map((n) => [n, 0]));
  for (let t = 0; t <= 7200; t += 1) {
    c.t = t * 1000;
    for (const n of names) {
      if (s.shouldDecide(n, { hasAction: false })) {
        counts.set(n, counts.get(n) + 1);
        s.noteDecision(n);
      }
    }
  }
  for (const n of names) {
    const count = counts.get(n);
    assert.ok(count >= 118 && count <= 122, `${n} decided ${count} times`);
  }
});

test('minGapMs: 0 allows immediate re-decision upon action_done without waiting', () => {
  const c = clock();
  const s = createScheduler({ now: c.now, minGapMs: 0, idleMs: 60000 });
  s.register('Apollo', 0);
  assert.equal(s.shouldDecide('Apollo'), 'start');
  s.noteDecision('Apollo');
  // At the exact same millisecond or 1ms later, action completes:
  s.trigger('Apollo', 'action_done');
  assert.equal(s.shouldDecide('Apollo'), 'action_done');
  s.noteDecision('Apollo');
  // Another event fires immediately without idle wait:
  s.trigger('Apollo', 'need');
  assert.equal(s.shouldDecide('Apollo'), 'need');
});
