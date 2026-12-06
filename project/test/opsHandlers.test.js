// Tests for server/ops/handlers.js: the operator API, served by a real http listener on port 0 with
// fake runtime, files, services and scheduler. The spend tracker is the real one from core.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSpendTracker } from 'llm-society-core/spend.js';
import { createOpsHandler } from '../server/ops/handlers.js';

const TOKEN = 'test-operator-token';
const START_MS = 1760000000000;

// Builds the fakes and a server around the real handler. Each test gets its own copy.
async function start({ token = TOKEN } = {}) {
  const clock = { t: START_MS };
  const now = () => clock.t;
  const runtimeCalls = [];
  let paused = false;
  let preset = 'normal';
  const runtime = {
    pause() { paused = true; runtimeCalls.push('pause'); },
    resume() { paused = false; runtimeCalls.push('resume'); },
    setPreset(p) { preset = p; runtimeCalls.push(['setPreset', p]); return p; },
    isPaused: () => paused,
    getPreset: () => preset,
    opsState: () => ({
      paused,
      preset,
      agents: [
        { name: 'Marcus', group: 'power', position: { x: 1, y: 0, z: 2 }, zone: 'Meridian City', action: null, needs: null, home: null, lastDecision: null, mission: '', mapCells: [], knownPlaces: [] },
        { name: 'Hannah', group: 'peace', position: { x: -4, y: 0, z: 9 }, zone: null, action: 'walking to food-3', needs: null, home: null, lastDecision: null, mission: '', mapCells: [], knownPlaces: [] },
      ],
    }),
  };
  const files = {
    savedMissions: [],
    savedContext: null,
    readWorldContext: () => 'the world context',
    async setMission(name, text) {
      if (name !== 'Marcus' && name !== 'Hannah') return { ok: false, error: 'unknown agent' };
      this.savedMissions.push({ name, text });
      return { ok: true };
    },
    async setContext(text) {
      this.savedContext = text;
      return { ok: true };
    },
  };
  const speedCalls = [];
  const services = {
    needs: {
      toJSON: () => ({ speeds: { hungerEmptyS: 36000, thirstEmptyS: 28800, energyEmptyS: 72000, foodRestore: 0.35 } }),
      setSpeeds(o) { speedCalls.push(o); return o; },
    },
  };
  const spend = createSpendTracker({ limitUsdPerDay: 40, now });
  const scheduler = {};
  const transcriptEntries = [];
  const transcript = { add(entry) { transcriptEntries.push(entry); } };

  const handle = createOpsHandler({ runtime, files, services, spend, scheduler, transcript, token, now, log: () => {} });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const took = await handle(req, res, url);
    if (!took) { res.statusCode = 404; res.end('not taken'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((resolve) => server.close(resolve));
  return { base, close, clock, handle, runtimeCalls, files, speedCalls, spend, transcriptEntries };
}

// One request. `body` is JSON-encoded unless `raw` is given; `token` goes in the Authorization header.
async function call(base, method, path, { token = TOKEN, body, raw, query = '' } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) {
    payload = raw;
    headers['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${base}${path}${query}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

test('no token configured answers 503; a wrong token answers 401 without touching anything; header and ?token= both work', async () => {
  const off = await start({ token: '' });
  try {
    const r = await call(off.base, 'GET', '/api/ops/state');
    assert.equal(r.status, 503);
  } finally {
    await off.close();
  }

  const s = await start();
  try {
    const bad = await call(s.base, 'POST', '/api/ops/pause', { token: 'wrong', body: { paused: true } });
    assert.equal(bad.status, 401);
    assert.deepEqual(bad.json, { error: 'unauthorized' });
    assert.deepEqual(s.runtimeCalls, [], 'a request with the wrong token must not reach the runtime');

    const byHeader = await call(s.base, 'GET', '/api/ops/state');
    assert.equal(byHeader.status, 200);
    const byQuery = await call(s.base, 'GET', '/api/ops/state', { token: null, query: `?token=${TOKEN}` });
    assert.equal(byQuery.status, 200);
  } finally {
    await s.close();
  }
});

test('GET state has the documented keys, and the hourly rate equals the spend per hour', async () => {
  const s = await start();
  try {
    const first = await call(s.base, 'GET', '/api/ops/state');
    assert.equal(first.status, 200);
    const st = first.json;
    for (const key of ['t', 'paused', 'preset', 'presets', 'spend', 'needSpeeds', 'context', 'agents']) {
      assert.ok(key in st, `missing key ${key}`);
    }
    assert.equal(st.paused, false);
    assert.equal(st.preset, 'normal');
    assert.deepEqual(st.presets, { lively: 30, normal: 60, economy: 120 });
    assert.equal(st.context, 'the world context');
    assert.equal(st.needSpeeds.hungerEmptyS, 36000);
    assert.equal(st.agents.length, 2);
    assert.equal(st.spend.limitUsd, 40);
    assert.equal(st.spend.ratePerHourUsd, 0, 'the first call has nothing to measure against');

    s.clock.t += 60 * 60 * 1000;
    s.spend.add('Marcus', 2.5);
    const second = await call(s.base, 'GET', '/api/ops/state');
    assert.ok(Math.abs(second.json.spend.ratePerHourUsd - 2.5) < 1e-9, `rate was ${second.json.spend.ratePerHourUsd}`);
  } finally {
    await s.close();
  }
});

test('pause true and false call the matching runtime methods', async () => {
  const s = await start();
  try {
    assert.equal((await call(s.base, 'POST', '/api/ops/pause', { body: { paused: true } })).status, 200);
    assert.equal((await call(s.base, 'POST', '/api/ops/pause', { body: { paused: false } })).status, 200);
    assert.deepEqual(s.runtimeCalls, ['pause', 'resume']);
  } finally {
    await s.close();
  }
});

test('preset accepts the three names and rejects others with the exact message', async () => {
  const s = await start();
  try {
    for (const name of ['lively', 'normal', 'economy']) {
      const r = await call(s.base, 'POST', '/api/ops/preset', { body: { preset: name } });
      assert.deepEqual(r.json, { ok: true });
    }
    assert.deepEqual(s.runtimeCalls, [['setPreset', 'lively'], ['setPreset', 'normal'], ['setPreset', 'economy']]);

    const bad = await call(s.base, 'POST', '/api/ops/preset', { body: { preset: 'warp' } });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, error: 'preset must be lively, normal or economy' });
  } finally {
    await s.close();
  }
});

test('mission success is saved and logged by length only; an unknown agent answers 400', async () => {
  const s = await start();
  try {
    const ok = await call(s.base, 'POST', '/api/ops/mission', { body: { name: 'Marcus', text: 'secret text' } });
    assert.deepEqual(ok.json, { ok: true });
    assert.deepEqual(s.files.savedMissions, [{ name: 'Marcus', text: 'secret text' }]);

    const entry = s.transcriptEntries.find((e) => e.kind === 'mission_edit');
    assert.ok(entry, 'a mission_edit transcript entry must exist');
    assert.equal(entry.data.length, 'secret text'.length);
    assert.equal(entry.data.name, 'Marcus');
    assert.ok(!JSON.stringify(entry).includes('secret text'), 'the mission text must not appear in the transcript');

    const unknown = await call(s.base, 'POST', '/api/ops/mission', { body: { name: 'Nobody', text: 'x' } });
    assert.equal(unknown.status, 400);
    assert.deepEqual(unknown.json, { ok: false, error: 'unknown agent' });
  } finally {
    await s.close();
  }
});

test('context success saves the text', async () => {
  const s = await start();
  try {
    const r = await call(s.base, 'POST', '/api/ops/context', { body: { text: 'a new world' } });
    assert.deepEqual(r.json, { ok: true });
    assert.equal(s.files.savedContext, 'a new world');
  } finally {
    await s.close();
  }
});

test('speeds accepts a valid subset and rejects out-of-range values', async () => {
  const s = await start();
  try {
    const ok = await call(s.base, 'POST', '/api/ops/speeds', { body: { hungerEmptyS: 7200, foodRestore: 0.5 } });
    assert.deepEqual(ok.json, { ok: true });
    assert.deepEqual(s.speedCalls, [{ hungerEmptyS: 7200, foodRestore: 0.5 }]);

    for (const body of [{ hungerEmptyS: 10 }, { foodRestore: 0 }, { foodRestore: 2 }]) {
      const r = await call(s.base, 'POST', '/api/ops/speeds', { body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.deepEqual(r.json, { ok: false, error: 'speeds out of range' });
    }
    assert.equal(s.speedCalls.length, 1, 'rejected speeds must not reach the needs model');
  } finally {
    await s.close();
  }
});

test('spend-limit accepts a positive number and rejects the rest', async () => {
  const s = await start();
  try {
    const ok = await call(s.base, 'POST', '/api/ops/spend-limit', { body: { usd: 25 } });
    assert.deepEqual(ok.json, { ok: true });
    assert.equal(s.spend.limit(), 25);

    for (const usd of [0, -3, 'abc']) {
      const r = await call(s.base, 'POST', '/api/ops/spend-limit', { body: { usd } });
      assert.equal(r.status, 400, String(usd));
      assert.deepEqual(r.json, { ok: false, error: 'usd must be a positive number' });
    }
    assert.equal(s.spend.limit(), 25);
  } finally {
    await s.close();
  }
});

test('bad JSON and an oversized body answer 400 with the reason', async () => {
  const s = await start();
  try {
    const bad = await call(s.base, 'POST', '/api/ops/pause', { raw: '{bad' });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, error: 'bad json' });

    const big = await call(s.base, 'POST', '/api/ops/pause', { body: { paused: true, pad: 'x'.repeat(70000) } });
    assert.equal(big.status, 400);
    assert.deepEqual(big.json, { ok: false, error: 'body too large' });
    assert.deepEqual(s.runtimeCalls, [], 'a rejected body must not change anything');
  } finally {
    await s.close();
  }
});

test('OPTIONS needs no token; unknown paths answer 404; wrong methods answer 405; other prefixes are not taken', async () => {
  const s = await start();
  try {
    const opt = await call(s.base, 'OPTIONS', '/api/ops/pause', { token: null });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-origin'), '*');

    const unknown = await call(s.base, 'POST', '/api/ops/zzz', { body: {} });
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.json, { error: 'not found' });

    const wrongMethod = await call(s.base, 'GET', '/api/ops/pause');
    assert.equal(wrongMethod.status, 405);

    const fakeRes = { headersSent: false, writeHead() { this.touched = true; }, end() { this.touched = true; } };
    const taken = await s.handle({ method: 'GET', headers: {} }, fakeRes, new URL('http://x/api/transcript'));
    assert.equal(taken, false);
    assert.equal(fakeRes.touched, undefined, 'a path outside the prefix must not be answered');
  } finally {
    await s.close();
  }
});
