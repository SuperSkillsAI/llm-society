// Tests for server/replay/serve.js. A real http server on port 0 (test-only, closed after each
// test) drives the handler. Raw http.request is used where fetch would fold ".." segments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createRecorder } from '../server/replay/recorder.js';
import { createReplayHandler } from '../server/replay/serve.js';

const START_T = 1_700_000_000_000;

function makeClock() {
  const c = { T: START_T };
  c.now = () => c.T;
  return c;
}

// One agent moving along x, so every tick produces a delta.
function movingSources(clock) {
  return {
    agents: () => [{ name: 'Walker', x: (clock.T - START_T) / 1000, y: 0, z: 0, yaw: 0, speed: 1, action: null, anim: 'walk', animPhase: 0, thinking: false }],
  };
}

function runRecorder(dir, clock, seconds) {
  const rec = createRecorder({
    dir,
    sources: movingSources(clock),
    now: clock.now,
    chunkSeconds: 60,
    keyframeSeconds: 10,
    hz: 30,
    log: () => {},
  });
  return rec;
}

function tickFor(rec, clock, seconds) {
  const n = Math.round(seconds * 30);
  for (let k = 0; k < n; k++) {
    rec.tick();
    clock.T += 1000 / 30;
  }
}

function withTempDir(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-serve-test-'));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

// Starts a server that uses the handler exactly as the app will, with the 404 fallback.
async function startServer(handler) {
  const server = http.createServer((req, res) => {
    handler(req, res, new URL(req.url, 'http://x'))
      .then((handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end();
        }
      })
      .catch((err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function stopServer(server) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

// Raw request: sends the path exactly as written, with no URL normalisation on the client.
function rawGet(base, requestPath, method = 'GET') {
  const { port, hostname } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: hostname, port, path: requestPath, method, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('index.json lists the chunks of a recorder that ran 70 seconds', withTempDir(async (dir) => {
  const clock = makeClock();
  const rec = runRecorder(dir, clock);
  await rec.start();
  tickFor(rec, clock, 70);
  await rec.drain();

  const handler = createReplayHandler({ dir, recorder: rec });
  const { server, base } = await startServer(handler);
  try {
    const res = await fetch(`${base}/replay/index.json`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    const body = await res.json();
    assert.ok(body.chunks.length >= 1);
    assert.equal(body.v, 1);
    assert.ok(body.live, 'a chunk is open, so live is set');
    assert.equal(body.live.file, 'current.jsonl');
    for (const c of body.chunks) {
      assert.ok(fs.existsSync(path.join(dir, c.file)), c.file);
    }
  } finally {
    await stopServer(server);
    await rec.stop();
  }
}));

test('a chunk downloads byte-identical to the file on disk, with the immutable cache header', withTempDir(async (dir) => {
  const clock = makeClock();
  const rec = runRecorder(dir, clock);
  await rec.start();
  tickFor(rec, clock, 70);
  await rec.stop();

  const handler = createReplayHandler({ dir, recorder: rec });
  const { server, base } = await startServer(handler);
  try {
    const file = rec.getIndex().chunks[0].file;
    const res = await fetch(`${base}/replay/chunk/${file}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const got = Buffer.from(await res.arrayBuffer());
    assert.ok(got.equals(fs.readFileSync(path.join(dir, file))));
  } finally {
    await stopServer(server);
  }
}));

test('bad chunk names are rejected with 400', withTempDir(async (dir) => {
  const handler = createReplayHandler({ dir });
  const { server, base } = await startServer(handler);
  try {
    // Percent-encoded slash: fetch sends it as-is, so this is a real request for the bad name.
    const encoded = await fetch(`${base}/replay/chunk/..%2Findex.json`);
    assert.equal(encoded.status, 400);
    assert.equal(await encoded.text(), 'bad file name');

    const plain = await fetch(`${base}/replay/chunk/x.txt`);
    assert.equal(plain.status, 400);

    // fetch would fold the "..", so send the raw path. The handler reads the raw path, so it still sees the bad name.
    const traversal = await rawGet(base, '/replay/chunk/chunk-1.jsonl.gz/../../x');
    assert.equal(traversal.status, 400);
  } finally {
    await stopServer(server);
  }
}));

test('an unknown chunk is 404, and a fallback that returns a Buffer serves it', withTempDir(async (dir) => {
  const plain = createReplayHandler({ dir });
  const first = await startServer(plain);
  try {
    const res = await fetch(`${first.base}/replay/chunk/chunk-9.jsonl.gz`);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), 'no such chunk');
  } finally {
    await stopServer(first.server);
  }

  const body = Buffer.from('fallback-bytes');
  const seen = [];
  const withFallback = createReplayHandler({
    dir,
    fallback: async (file) => {
      seen.push(file);
      return file === 'chunk-9.jsonl.gz' ? body : null;
    },
  });
  const second = await startServer(withFallback);
  try {
    const res = await fetch(`${second.base}/replay/chunk/chunk-9.jsonl.gz`);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), body);
    assert.deepEqual(seen, ['chunk-9.jsonl.gz']);

    const miss = await fetch(`${second.base}/replay/chunk/chunk-10.jsonl.gz`);
    assert.equal(miss.status, 404);
  } finally {
    await stopServer(second.server);
  }
}));

test('/replay/live returns the open file while a chunk is open, and 404 otherwise', withTempDir(async (dir) => {
  const clock = makeClock();
  const rec = runRecorder(dir, clock);
  await rec.start();
  tickFor(rec, clock, 5);
  await rec.drain();

  const handler = createReplayHandler({ dir, recorder: rec });
  const { server, base } = await startServer(handler);
  try {
    const live = await fetch(`${base}/replay/live`);
    assert.equal(live.status, 200);
    assert.match(live.headers.get('content-type'), /text\/plain/);
    assert.equal(await live.text(), fs.readFileSync(path.join(dir, 'current.jsonl'), 'utf8'));

    await rec.stop();
    const closed = await fetch(`${base}/replay/live`);
    assert.equal(closed.status, 404);
  } finally {
    await stopServer(server);
  }
}));

test('OPTIONS returns 204 with the CORS header', withTempDir(async (dir) => {
  const handler = createReplayHandler({ dir });
  const { server, base } = await startServer(handler);
  try {
    const res = await fetch(`${base}/replay/index.json`, { method: 'OPTIONS' });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-methods'), /GET/);

    const other = await fetch(`${base}/replay/nothing-here`);
    assert.equal(other.status, 404);
    assert.equal(other.headers.get('access-control-allow-origin'), '*');
  } finally {
    await stopServer(server);
  }
}));

test('a path outside /replay/ returns false and leaves the response alone', async () => {
  const handler = createReplayHandler({ dir: os.tmpdir() });
  const writes = [];
  const fakeRes = {
    statusCode: 200,
    setHeader(k, v) { writes.push(['header', k, v]); },
    end(body) { writes.push(['end', body]); },
  };
  const req = { method: 'GET', url: '/api/status' };
  const handled = await handler(req, fakeRes, new URL('/api/status', 'http://x'));
  assert.equal(handled, false);
  assert.deepEqual(writes, []);
  assert.equal(fakeRes.statusCode, 200);
});
