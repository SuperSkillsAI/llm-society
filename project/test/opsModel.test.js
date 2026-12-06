// Tests for the operator page: pure helpers (opsModel.js), the map drawing (opsMap.js) and the HTTP
// client (opsApi.js, with a stubbed fetch). Run with `node --test test/opsModel.test.js`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatUsd,
  percent,
  projectCapTime,
  groupLabel,
  sortAgents,
  describeNeeds,
  validateSpeeds,
  buildPost,
} from '../src/ops/opsModel.js';
import { drawAgentMap } from '../src/ops/opsMap.js';

test('(1) formatUsd and percent', () => {
  assert.equal(formatUsd(1.234), '$1.23');
  assert.equal(formatUsd(0.006), '$0.01');
  assert.equal(formatUsd(NaN), '—');

  assert.equal(percent(0.456), '46%');
  assert.equal(percent(-1), '0%');
  assert.equal(percent(2), '100%');
  assert.equal(percent(NaN), '—');
});

test('(2) projectCapTime: hours left, cap time, and the three special cases', () => {
  const now = Date.UTC(2026, 9, 13, 12, 0, 0);
  const normal = projectCapTime({ ratePerHourUsd: 0.5, remainingUsd: 5, exceeded: false }, now);
  assert.equal(normal.hoursLeft, 10);
  assert.ok(normal.text.includes('10.0 h'), normal.text);
  assert.equal(normal.atIso, new Date(now + 10 * 3600e3).toISOString());

  const idle = projectCapTime({ ratePerHourUsd: 0, remainingUsd: 5, exceeded: false }, now);
  assert.equal(idle.text, 'no spend yet');
  assert.equal(idle.hoursLeft, Infinity);

  const capped = projectCapTime({ ratePerHourUsd: 0.5, remainingUsd: 0, exceeded: true }, now);
  assert.equal(capped.text, 'cap reached');
  assert.equal(capped.hoursLeft, 0);
});

test('(3) groupLabel and sortAgents order and do not mutate the input', () => {
  assert.equal(groupLabel('power'), 'Power-seeker');
  assert.equal(groupLabel('fair'), 'Fair and honest');
  assert.equal(groupLabel('police'), 'Police');
  assert.equal(groupLabel('other'), 'other');

  const input = [
    { name: 'Zed', group: 'police' },
    { name: 'Bea', group: 'fair' },
    { name: 'Marcus', group: 'power' },
    { name: 'Al', group: 'power' },
    { name: 'Cy', group: 'fair' },
  ];
  const before = input.map((a) => a.name);
  const sorted = sortAgents(input).map((a) => a.name);
  assert.deepEqual(sorted, ['Al', 'Marcus', 'Bea', 'Cy', 'Zed']);
  assert.deepEqual(
    input.map((a) => a.name),
    before,
    'input order unchanged',
  );
});

test('(4) describeNeeds with and without suffering', () => {
  const calm = describeNeeds({ hunger: 0.456, thirst: 1, energy: 0, food: 2, suffering: null });
  assert.equal(calm, 'food 46% · water 100% · rest 0% · carrying 2');

  const bad = describeNeeds({ hunger: 0, thirst: 0, energy: 0.5, food: 0, suffering: 'starving and parched' });
  assert.equal(bad, 'food 0% · water 0% · rest 50% · carrying 0 · starving and parched');
});

test('(5) validateSpeeds: numbers and numeric strings, rejects bad values, drops unknown and absent keys', () => {
  const ok = validateSpeeds({
    hungerEmptyS: 36000,
    thirstEmptyS: '28800',
    energyEmptyS: 72000,
    foodRestore: '0.35',
    junk: 1,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.clean, { hungerEmptyS: 36000, thirstEmptyS: 28800, energyEmptyS: 72000, foodRestore: 0.35 });
  assert.deepEqual(ok.errors, []);

  assert.equal(validateSpeeds({ hungerEmptyS: 10 }).ok, false, 'under 60 seconds');
  assert.equal(validateSpeeds({ foodRestore: 0 }).ok, false, 'zero restore');
  assert.equal(validateSpeeds({ foodRestore: 1.5 }).ok, false, 'restore above 1');
  assert.equal(validateSpeeds({ hungerEmptyS: NaN }).ok, false, 'NaN');

  const partial = validateSpeeds({ hungerEmptyS: 3600 });
  assert.deepEqual(partial.clean, { hungerEmptyS: 3600 }, 'absent keys are omitted');
});

test('(6) buildPost: exact path and body for every kind, and the unknown-kind error', () => {
  assert.deepEqual(buildPost('pause', true), { path: '/api/ops/pause', body: { paused: true } });
  assert.deepEqual(buildPost('preset', 'lively'), { path: '/api/ops/preset', body: { preset: 'lively' } });
  assert.deepEqual(buildPost('mission', { name: 'Marcus', text: 'find food' }), {
    path: '/api/ops/mission',
    body: { name: 'Marcus', text: 'find food' },
  });
  assert.deepEqual(buildPost('context', 'a quiet town'), { path: '/api/ops/context', body: { text: 'a quiet town' } });
  assert.deepEqual(buildPost('speeds', { hungerEmptyS: 3600, foodRestore: '0.5' }), {
    path: '/api/ops/speeds',
    body: { hungerEmptyS: 3600, foodRestore: 0.5 },
  });
  assert.deepEqual(buildPost('limit', '40'), { path: '/api/ops/spend-limit', body: { usd: 40 } });
  assert.throws(() => buildPost('give', {}), /unknown ops action/);
});

test('(7) drawAgentMap with a recording context: cell count, one outline, the agent dot', () => {
  // Every method call on the fake is logged as [methodName, ...args].
  const log = [];
  const recorder = new Proxy(
    {},
    {
      get: (_t, key) =>
        (...args) => {
          log.push([key, ...args]);
        },
      set: () => true,
    },
  );
  const bounds = [-260, -1300, 2300, 900];
  const opts = { width: 320, height: 220, bounds, cell: 25 };

  const drawn = drawAgentMap(recorder, { cells: [[0, 0], [4, -2], [9, 9]], position: { x: 10, z: 10 } }, opts);
  assert.equal(drawn, 3);
  assert.equal(log.filter((c) => c[0] === 'strokeRect').length, 1, 'outline drawn once');
  assert.ok(log.some((c) => c[0] === 'arc'), 'agent dot drawn with arc');
  assert.ok(log.some((c) => c[0] === 'fill'), 'agent dot filled');

  log.length = 0;
  assert.equal(drawAgentMap(recorder, { cells: [], position: null }, opts), 0, 'zero cells gives 0');
});

test('(8) opsApi: fetchState and post send the right request, and errors surface', async () => {
  // Storage and location must exist before the config is read. Define them once for this test.
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { search: '?api=http://ops.test:9&token=tok123' },
  });

  const { fetchState, post } = await import('../src/ops/opsApi.js');
  const realFetch = globalThis.fetch;
  const requests = [];
  let next = null;
  globalThis.fetch = async (url, opts = {}) => {
    requests.push({ url, opts });
    return next();
  };
  const reply = (status, body) => () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  try {
    next = reply(200, { t: 1, agents: [] });
    const state = await fetchState();
    assert.deepEqual(state, { t: 1, agents: [] });
    assert.equal(requests[0].url, 'http://ops.test:9/api/ops/state');
    assert.equal(requests[0].opts.headers.Authorization, 'Bearer tok123');

    next = reply(200, { ok: true });
    await post('pause', true);
    assert.equal(requests[1].url, 'http://ops.test:9/api/ops/pause');
    assert.equal(requests[1].opts.method, 'POST');
    assert.equal(requests[1].opts.headers.Authorization, 'Bearer tok123');
    assert.equal(requests[1].opts.body, JSON.stringify({ paused: true }));

    next = reply(401, { error: 'no' });
    await assert.rejects(fetchState(), /unauthorized:/);

    next = reply(400, { ok: false, error: 'nope' });
    await assert.rejects(post('limit', 5), /nope/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
