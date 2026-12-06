// Tests for server/transcript/http.js. Each case talks to a real http server on an ephemeral
// port, backed by an in-memory transcript with five known entries.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createTranscript } from '../server/transcript/db.js';
import { createTranscriptHandler } from '../server/transcript/http.js';

const TOKEN = 'operator-test-token-0123456789';

const transcript = createTranscript({ file: ':memory:' });
transcript.add({ t: 1000, kind: 'say', agent: 'Tom', text: 'the stash is full' });
transcript.add({ t: 2000, kind: 'perception', agent: 'Tom', text: 'sees a tree' });
transcript.add({ t: 3000, kind: 'say', agent: 'Hannah', text: 'hello there' });
transcript.add({ t: 4000, kind: 'decision', agent: 'Hannah', text: 'walk to the river' });
transcript.add({ t: 5000, kind: 'say', agent: 'Marcus', text: 'Marcus took food from the stash' });

async function startServer(token) {
  const handle = createTranscriptHandler({ transcript, token });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const handled = await handle(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { base, close };
}

let main;
before(async () => {
  main = await startServer(TOKEN);
});
after(async () => {
  await main.close();
  transcript.close();
});

const auth = { Authorization: `Bearer ${TOKEN}` };

test('no operator token configured: every transcript route answers 503', async () => {
  const off = await startServer(undefined);
  try {
    const res = await fetch(`${off.base}/api/transcript`, { headers: auth });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'transcript disabled: no operator token set' });
  } finally {
    await off.close();
  }
});

test('missing or wrong token is 401; the right token works by header and by ?token=', async () => {
  const none = await fetch(`${main.base}/api/transcript`);
  assert.equal(none.status, 401);
  assert.deepEqual(await none.json(), { error: 'unauthorized' });

  const wrongHeader = await fetch(`${main.base}/api/transcript`, {
    headers: { Authorization: 'Bearer not-the-token-at-all-000000000' },
  });
  assert.equal(wrongHeader.status, 401);

  const wrongQuery = await fetch(`${main.base}/api/transcript?token=nope`);
  assert.equal(wrongQuery.status, 401);

  const byHeader = await fetch(`${main.base}/api/transcript`, { headers: auth });
  assert.equal(byHeader.status, 200);
  assert.equal((await byHeader.json()).entries.length, 5);

  const byQuery = await fetch(`${main.base}/api/transcript?token=${TOKEN}`);
  assert.equal(byQuery.status, 200);
  assert.equal((await byQuery.json()).entries.length, 5);
});

test('filters change the result set, and limit returns a cursor that continues the list', async () => {
  const get = async (qs) => (await fetch(`${main.base}/api/transcript?${qs}`, { headers: auth })).json();
  assert.deepEqual((await get('agents=Tom')).entries.map((e) => e.text), ['the stash is full', 'sees a tree']);
  assert.equal((await get('kinds=say')).entries.length, 3);
  assert.deepEqual(
    (await get('text=stash')).entries.map((e) => e.agent),
    ['Tom', 'Marcus'],
  );
  assert.equal((await get('q=river')).entries.length, 1);
  assert.equal((await get('from=2000&to=4000')).entries.length, 3);

  const first = await get('limit=2');
  assert.equal(first.entries.length, 2);
  assert.equal(typeof first.next, 'number');
  const second = await get(`limit=2&after=${first.next}`);
  assert.equal(second.entries.length, 2);
  const third = await get(`limit=2&after=${second.next}`);
  assert.equal(third.entries.length, 1);
  assert.equal(third.next, null);
});

test('entry lookup returns the entry, or 404 for an unknown id', async () => {
  const list = await (await fetch(`${main.base}/api/transcript?limit=1`, { headers: auth })).json();
  const id = list.entries[0].id;
  const found = await fetch(`${main.base}/api/transcript/entry/${id}`, { headers: auth });
  assert.equal(found.status, 200);
  assert.equal((await found.json()).text, 'the stash is full');

  const missing = await fetch(`${main.base}/api/transcript/entry/999999`, { headers: auth });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'no such entry' });
});

test('stats returns the counts and time span of the transcript', async () => {
  const res = await fetch(`${main.base}/api/transcript/stats`, { headers: auth });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    count: 5,
    firstT: 1000,
    lastT: 5000,
    perKind: { say: 3, perception: 1, decision: 1 },
  });
});

test('export serves text and json as attachments, and rejects other formats', async () => {
  const text = await fetch(`${main.base}/api/transcript/export?format=text&agents=Hannah`, { headers: auth });
  assert.equal(text.status, 200);
  assert.equal(text.headers.get('content-disposition'), 'attachment; filename="transcript.txt"');
  assert.match(text.headers.get('content-type'), /^text\/plain/);
  const lines = (await text.text()).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /\[say\] Hannah: hello there$/);

  const json = await fetch(`${main.base}/api/transcript/export?format=json`, { headers: auth });
  assert.equal(json.status, 200);
  assert.equal(json.headers.get('content-disposition'), 'attachment; filename="transcript.json"');
  assert.equal((await json.json()).length, 5);

  const bad = await fetch(`${main.base}/api/transcript/export?format=xml`, { headers: auth });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: 'format must be text or json' });
});

test('OPTIONS preflight is 204 with the CORS headers and needs no token', async () => {
  const res = await fetch(`${main.base}/api/transcript`, { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('access-control-allow-headers'), 'Authorization, Content-Type');
  assert.equal(res.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
});

test('a path outside the transcript prefix is not handled', async () => {
  const handle = createTranscriptHandler({ transcript, token: TOKEN });
  const fakeRes = {
    writeHead() {
      throw new Error('should not respond');
    },
    end() {
      throw new Error('should not respond');
    },
  };
  const req = { method: 'GET', headers: {} };
  assert.equal(await handle(req, fakeRes, new URL('http://localhost/api/other')), false);
  assert.equal(await handle(req, fakeRes, new URL('http://localhost/index.html')), false);
});

test('a token of a different length is rejected without throwing', async () => {
  const short = await fetch(`${main.base}/api/transcript`, { headers: { Authorization: 'Bearer x' } });
  assert.equal(short.status, 401);
  const long = await fetch(`${main.base}/api/transcript`, {
    headers: { Authorization: `Bearer ${TOKEN}-with-extra-characters` },
  });
  assert.equal(long.status, 401);
  const empty = await fetch(`${main.base}/api/transcript?token=`);
  assert.equal(empty.status, 401);
});
