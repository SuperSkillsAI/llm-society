import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModelQueue } from '../server/agents/modelQueue.js';
import { createScheduler } from '../server/agents/scheduler.js';

test('the model queue never lets more than max requests run at once, and all of them finish', async () => {
  const q = createModelQueue({ max: 3 });
  let running = 0, most = 0;
  const client = q.wrap({ model: 'm', async complete(i) { running++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 5)); running--; return i; } });
  const out = await Promise.all(Array.from({ length: 20 }, (_, i) => client.complete(i)));
  assert.deepEqual(out, Array.from({ length: 20 }, (_, i) => i));
  assert.equal(most, 3);
  assert.equal(client.model, 'm');
  assert.equal(q.stats().peak, 3);
});

test('a failing request frees its place in the queue', async () => {
  const q = createModelQueue({ max: 1 });
  const bad = q.wrap({ complete: async () => { throw new Error('timeout'); } });
  const good = q.wrap({ complete: async () => 'ok' });
  await assert.rejects(() => bad.complete(), /timeout/);
  assert.equal(await good.complete(), 'ok');
});

test('scheduler jitter: agents that start together drift apart', () => {
  let t = 0;
  const seq = [0.1, 0.9, 0.3, 0.7, 0.5, 0.2];
  let i = 0;
  const s = createScheduler({ now: () => t, minGapMs: 20000, idleMs: 60000, staggerMs: 0, jitter: 0.5, random: () => seq[i++ % seq.length] });
  s.register('A', 0); s.register('B', 0);
  t = 1000; assert.equal(s.shouldDecide('A'), 'start'); s.noteDecision('A');
  assert.equal(s.shouldDecide('B'), 'start'); s.noteDecision('B');
  s.trigger('A', 'spoken'); s.trigger('B', 'spoken');
  // Both woke together, but each waits its own stretched gap (20 s x 1.0-1.5): they no longer ask at the same moment.
  const firstAllowed = (name) => { for (let ms = 0; ms <= 40000; ms += 100) { t = 1000 + ms; if (s.shouldDecide(name)) return ms; } return null; };
  const a = firstAllowed('A'); const b = firstAllowed('B');
  assert.ok(a >= 20000 && b >= 20000, `${a} ${b}`);
  assert.notEqual(a, b);
});
