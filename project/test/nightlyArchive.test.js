import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNightlyArchive } from '../server/archive/nightly.js';

const DAY = 24 * 60 * 60 * 1000;
const FULL_ENV = {
  AWS_ACCESS_KEY_ID: 'AKIDTEST',
  AWS_SECRET_ACCESS_KEY: 'SECRET123',
  AWS_ENDPOINT_URL_S3: 'https://storage.example.test',
  BUCKET_NAME: 'test-bucket',
};
const ON_THE_HOUR = (day, hour, minute = 0, second = 0, ms = 0) => Date.UTC(2026, 9, day, hour, minute, second, ms);

// Fake network: no test may reach a real endpoint (runSyncImpl is always injected below).
const noNetwork = async () => {
  throw new Error('network must not be used in tests');
};

test('enabled() is true only when all four Tigris variables are non-empty', () => {
  const make = (env) => createNightlyArchive({ env, dirs: [], log: () => {} });
  assert.equal(make(FULL_ENV).enabled(), true);
  for (const name of Object.keys(FULL_ENV)) {
    assert.equal(make({ ...FULL_ENV, [name]: undefined }).enabled(), false, `${name} missing`);
    assert.equal(make({ ...FULL_ENV, [name]: '' }).enabled(), false, `${name} empty`);
  }
  assert.equal(make({}).enabled(), false);
});

test('msUntilNextRun counts to the next 03:00 UTC and is always positive', () => {
  const archive = createNightlyArchive({ env: {}, dirs: [], log: () => {} });
  assert.equal(archive.msUntilNextRun(ON_THE_HOUR(13, 2)), 60 * 60 * 1000); // 02:00 -> 1 h
  assert.equal(archive.msUntilNextRun(ON_THE_HOUR(13, 3)), DAY); // exactly 03:00:00 -> a full day
  assert.equal(archive.msUntilNextRun(ON_THE_HOUR(13, 23, 30)), 3.5 * 60 * 60 * 1000); // 23:30 -> 3.5 h
  assert.equal(archive.msUntilNextRun(ON_THE_HOUR(13, 3, 0, 0, 1)), DAY - 1); // 1 ms past 03:00
  for (let t = ON_THE_HOUR(13, 0); t < ON_THE_HOUR(14, 0); t += 7 * 60 * 1000 + 13) {
    const wait = archive.msUntilNextRun(t);
    assert.ok(wait > 0 && wait <= DAY, `wait ${wait} at ${new Date(t).toISOString()}`);
  }
});

test('runOnce calls runSync once per folder and keeps going when one folder fails', async () => {
  const calls = [];
  const runSyncImpl = async (opts) => {
    calls.push(opts);
    if (opts.prefix === 'replay/') throw new Error('list failed with HTTP 403');
    return { uploaded: 2 };
  };
  const dirs = [
    { dir: '/data/replay', prefix: 'replay/' },
    { dir: '/data/transcript-backup', prefix: 'transcript/' },
  ];
  const logs = [];
  const archive = createNightlyArchive({
    env: FULL_ENV,
    dirs,
    runSyncImpl,
    fetchImpl: noNetwork,
    log: (line) => logs.push(String(line)),
  });
  const result = await archive.runOnce();

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { env: FULL_ENV, fetchImpl: noNetwork, dir: '/data/replay', prefix: 'replay/', dryRun: false });
  assert.deepEqual(calls[1], { env: FULL_ENV, fetchImpl: noNetwork, dir: '/data/transcript-backup', prefix: 'transcript/', dryRun: false });
  assert.equal(result.ok, false);
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[1].ok, true);
  assert.ok(logs.includes('[archive] replay/ failed: list failed with HTTP 403'));
  assert.ok(logs.includes('[archive] transcript/ uploaded 2 files'));
});

test('runOnce returns ok:true when every folder uploads', async () => {
  const archive = createNightlyArchive({
    env: FULL_ENV,
    dirs: [{ dir: '/data/replay', prefix: 'replay/' }],
    runSyncImpl: async () => ({ uploaded: 0 }),
    fetchImpl: noNetwork,
    log: () => {},
  });
  assert.deepEqual(await archive.runOnce(), { ok: true, results: [{ prefix: 'replay/', ok: true, uploaded: 0 }] });
});

test('a failing beforeRun is logged and the upload still runs', async () => {
  const logs = [];
  let uploads = 0;
  const archive = createNightlyArchive({
    env: FULL_ENV,
    dirs: [{ dir: '/data/replay', prefix: 'replay/' }],
    runSyncImpl: async () => {
      uploads += 1;
      return { uploaded: 1 };
    },
    fetchImpl: noNetwork,
    log: (line) => logs.push(String(line)),
    beforeRun: async () => {
      throw new Error('disk full');
    },
  });
  const result = await archive.runOnce();
  assert.equal(uploads, 1);
  assert.equal(result.ok, true);
  assert.ok(logs.includes('[archive] backup before upload failed: disk full'));
});

test('no log line contains a credential value', async () => {
  const logs = [];
  const env = { ...FULL_ENV, AWS_SECRET_ACCESS_KEY: 'SECRET123' };
  const archive = createNightlyArchive({
    env,
    dirs: [
      { dir: '/data/replay', prefix: 'replay/' },
      { dir: '/data/transcript-backup', prefix: 'transcript/' },
    ],
    runSyncImpl: async ({ prefix }) => {
      if (prefix === 'replay/') throw new Error('upload of replay/chunk-0001.jsonl.gz failed with HTTP 500');
      return { uploaded: 1 };
    },
    fetchImpl: noNetwork,
    log: (line) => logs.push(String(line)),
    beforeRun: async () => {
      throw new Error('backup failed');
    },
  });
  await archive.runOnce();
  archive.start();
  archive.stop();
  assert.ok(logs.length >= 3);
  for (const line of logs) assert.equal(line.includes('SECRET123'), false, `secret leaked into: ${line}`);
});

test('start() with the variables unset logs the off line once and sets no timer', () => {
  const logs = [];
  let timers = 0;
  const archive = createNightlyArchive({
    env: {},
    dirs: [{ dir: '/data/replay', prefix: 'replay/' }],
    log: (line) => logs.push(String(line)),
    setTimeoutImpl: () => {
      timers += 1;
      return {};
    },
  });
  archive.start();
  assert.deepEqual(logs, ['[archive] Tigris variables not set: nightly archive is off']);
  assert.equal(timers, 0);
  archive.stop();
});

test('start() with the variables set schedules exactly one timer and stop() clears it', () => {
  const scheduled = [];
  const cleared = [];
  const handle = { id: 'nightly' };
  const archive = createNightlyArchive({
    env: FULL_ENV,
    dirs: [],
    log: () => {},
    now: () => ON_THE_HOUR(13, 2),
    setTimeoutImpl: (fn, ms) => {
      scheduled.push(ms);
      return handle;
    },
    clearTimeoutImpl: (h) => cleared.push(h),
  });
  archive.start();
  assert.deepEqual(scheduled, [60 * 60 * 1000]);
  archive.stop();
  assert.deepEqual(cleared, [handle]);
});

test('when the timer fires the pass runs and the next timer is set for the following 03:00', async () => {
  const scheduled = [];
  let fire = null;
  let clock = ON_THE_HOUR(13, 2);
  let uploads = 0;
  const archive = createNightlyArchive({
    env: FULL_ENV,
    dirs: [{ dir: '/data/replay', prefix: 'replay/' }],
    runSyncImpl: async () => {
      uploads += 1;
      return { uploaded: 0 };
    },
    fetchImpl: noNetwork,
    log: () => {},
    now: () => clock,
    setTimeoutImpl: (fn, ms) => {
      scheduled.push(ms);
      fire = fn;
      return {};
    },
    clearTimeoutImpl: () => {},
  });
  archive.start();
  clock = ON_THE_HOUR(13, 3); // the timer fires at 03:00:00 UTC
  await fire();
  assert.equal(uploads, 1);
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1], DAY);
  archive.stop();
});
