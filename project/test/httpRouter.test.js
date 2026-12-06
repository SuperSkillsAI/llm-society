// Tests for server/http.js: the shared HTTP router and the JSON body reader. A real listener on
// port 0 (closed in `after`), so the router is exercised exactly as the world server uses it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHttpRouter, readJsonBody } from '../server/http.js';

const calls = [];
const logged = [];

// Two ordering handlers, a throwing handler and a body echo. Each records what it was asked.
const handlers = [
  async (req, res, url) => {
    if (url.pathname !== '/ordered') return false;
    calls.push('A');
    res.end('A');
    return true;
  },
  async (req, res, url) => {
    if (url.pathname !== '/second') return false;
    calls.push('B');
    res.end('B');
    return true;
  },
  async (req, res, url) => {
    if (url.pathname !== '/boom') return false;
    throw new Error('secret detail 42');
  },
  async (req, res, url) => {
    if (url.pathname !== '/echo') return false;
    try {
      const body = await readJsonBody(req, 65536);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return true;
  },
];

const router = createHttpRouter({
  handlers,
  healthz: () => ({ agents: 3 }),
  log: (msg) => logged.push(String(msg)),
});
const server = http.createServer((req, res) => {
  router(req, res);
});

let base = '';
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('/healthz returns ok, a numeric t and the healthz() keys', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.t, 'number');
  assert.equal(body.agents, 3);
});

test('OPTIONS on any path answers 204 with the three CORS headers', async () => {
  const res = await fetch(`${base}/anything/at/all`, { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
  assert.equal(res.headers.get('access-control-allow-headers'), 'Authorization, Content-Type');
});

test('handlers run in order and the first one that returns true wins', async () => {
  calls.length = 0;
  let res = await fetch(`${base}/ordered`);
  assert.equal(await res.text(), 'A');
  assert.deepEqual(calls, ['A'], 'the second handler must not run once the first has taken the request');

  calls.length = 0;
  res = await fetch(`${base}/second`);
  assert.equal(await res.text(), 'B');
  assert.deepEqual(calls, ['B'], 'a request the first handler declines reaches the next one');
});

test('an unhandled path answers 404 with { error: "not found" }', async () => {
  const res = await fetch(`${base}/no/such/route`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not found' });
});

test('a throwing handler answers 500 generically, and the log keeps the detail', async () => {
  logged.length = 0;
  const res = await fetch(`${base}/boom`);
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: 'internal error' });
  assert.ok(!text.includes('secret detail 42'), 'the response body must not carry the thrown message');
  assert.ok(logged.some((line) => line.includes('secret detail 42')), 'the log must carry the thrown message');
});

test('readJsonBody: valid JSON, an empty body, an oversized body and bad JSON', async () => {
  const ok = await fetch(`${base}/echo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paused: true }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { paused: true });

  const empty = await fetch(`${base}/echo`, { method: 'POST' });
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), {});

  const big = await fetch(`${base}/echo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ x: 'a'.repeat(70000) }),
  });
  assert.equal(big.status, 400);
  assert.deepEqual(await big.json(), { error: 'body too large' });

  const bad = await fetch(`${base}/echo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad',
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: 'bad json' });
});
