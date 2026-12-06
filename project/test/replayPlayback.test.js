// Tests for src/replay/playback.js and src/replay/events.js. The frames come from the real recorder,
// driven by fake sources in a temp dir, and are read back through the same parser the browser uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createRecorder } from '../server/replay/recorder.js';
import { decodeAgent, parseChunkText } from '../shared/replayFormat.js';
import { createPlayback } from '../src/replay/playback.js';
import { buildEventIndex, nextEvent, searchEvents } from '../src/replay/events.js';

const START_T = 1_700_000_000_000;
const TICK_MS = 1000 / 30;
const SECONDS = 40;
const END_T = START_T + SECONDS * 1000;

// Three agents on straight lines at 2 m/s. The recorder's sources and the expected positions use the
// same formula, so the test can check what the playback returns against the true positions.
const PEOPLE = [
  { name: 'Tom', x0: 0, z0: 0, vx: 2, vz: 0 },
  { name: 'Hannah', x0: 10, z0: -5, vx: 0, vz: 2 },
  { name: 'Marcus', x0: -8, z0: 4, vx: 1.2, vz: -1.6 },
];

function truePos(person, t) {
  const s = (t - START_T) / 1000;
  return { x: person.x0 + person.vx * s, z: person.z0 + person.vz * s };
}

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// Records 40 s at 30 Hz: a piece appears at 5 s, one speech at 7 s, one event at 8 s.
async function recordFrames(dir) {
  const clock = { T: START_T };
  const sources = {
    agents: () => PEOPLE.map((p) => {
      const pos = truePos(p, clock.T);
      return {
        name: p.name,
        x: pos.x,
        y: 0,
        z: pos.z,
        yaw: 0,
        speed: Math.hypot(p.vx, p.vz),
        action: null,
        anim: 'walk',
        animPhase: 0.25,
        thinking: false,
      };
    }),
    pieces: () => (clock.T >= START_T + 5000
      ? [{ id: 'piece-1', piece: 'wall', position: { x: 3, y: 0, z: 4 }, rotation: 0, state: 'built', progress: 1, hp: 10, maxHp: 10, stage: 1, builtBy: 'Tom' }]
      : []),
  };
  const rec = createRecorder({
    dir,
    sources,
    now: () => clock.T,
    chunkSeconds: 600,
    keyframeSeconds: 10,
    hz: 30,
    log: () => {},
  });
  await rec.start();
  let spoke = false;
  let shouted = false;
  const n = Math.round(SECONDS * 30);
  for (let k = 0; k < n; k++) {
    if (!spoke && clock.T >= START_T + 7000) {
      rec.speech('Tom', 'Hello there, Hannah', null);
      spoke = true;
    }
    if (!shouted && clock.T >= START_T + 8000) {
      rec.event('gather', { agent: 'Hannah', detail: '2 food' });
      shouted = true;
    }
    rec.tick();
    clock.T += TICK_MS;
  }
  await rec.stop();

  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  const text = zlib.gunzipSync(fs.readFileSync(path.join(dir, index.chunks[0].file))).toString('utf8');
  return parseChunkText(text).frames;
}

async function withRecording(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replayPlayback-test-'));
  try {
    const frames = await recordFrames(dir);
    return await fn(frames);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The decoded position of one agent in one frame, or null when the frame does not carry it.
function agentIn(frame, name) {
  const tuple = (frame.a || []).find((t) => t[0] === name);
  return tuple ? decodeAgent(tuple) : null;
}

// Everything except the one-off event and speech lists, which depend on what was delivered before.
function stateOnly(result) {
  const { events, speech, ...rest } = result;
  return rest;
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------

test('sample matches the true source positions at random frame times', async () => {
  await withRecording(async (frames) => {
    const pb = createPlayback();
    pb.load(frames);
    const rnd = lcg(7);
    const picks = [];
    for (let i = 0; i < 20; i++) picks.push(frames[Math.floor(rnd() * (frames.length - 2)) + 1]);
    for (const frame of picks) {
      const result = pb.sample(frame.t);
      for (const person of PEOPLE) {
        const got = result.agents.find((a) => a.name === person.name);
        const want = truePos(person, frame.t);
        assert.ok(Math.abs(got.x - want.x) < 0.011, `${person.name} x at ${frame.t}`);
        assert.ok(Math.abs(got.z - want.z) < 0.011, `${person.name} z at ${frame.t}`);
      }
    }
  });
});

test('halfway between two frames the position is the average of the two neighbours', async () => {
  await withRecording(async (frames) => {
    const pb = createPlayback();
    pb.load(frames);
    const i = 300;
    const a = agentIn(frames[i], 'Tom');
    const b = agentIn(frames[i + 1], 'Tom');
    assert.ok(a && b, 'Tom should be in both frames');
    const mid = (frames[i].t + frames[i + 1].t) / 2;
    const result = pb.sample(mid);
    const tom = result.agents.find((x) => x.name === 'Tom');
    assert.ok(Math.abs(tom.x - (a.x + b.x) / 2) < 1e-9);
    assert.ok(Math.abs(tom.z - (a.z + b.z) / 2) < 1e-9);
  });
});

test('sample is deterministic whatever was sampled before it', async () => {
  await withRecording(async (frames) => {
    const pb = createPlayback();
    pb.load(frames);
    const t1 = START_T + 20_000;
    const first = stateOnly(pb.sample(t1));
    pb.sample(START_T + 5_000);
    pb.sample(START_T + 33_000);
    pb.sample(START_T + 12_000);
    const again = stateOnly(pb.sample(t1));
    assert.deepEqual(again, first);

    const fresh = createPlayback();
    fresh.load(frames);
    assert.deepEqual(stateOnly(fresh.sample(t1)), first);
  });
});

test('going backwards rebuilds the state and stays correct', async () => {
  await withRecording(async (frames) => {
    const pb = createPlayback();
    pb.load(frames);
    pb.sample(START_T + 30_000);
    const before = pb.stats().rebuilds;
    const back = stateOnly(pb.sample(START_T + 9_000));
    assert.ok(pb.stats().rebuilds > before);

    const fresh = createPlayback();
    fresh.load(frames);
    assert.deepEqual(back, stateOnly(fresh.sample(START_T + 9_000)));
  });
});

test('the piece is absent at 4.9 s and present at 5.1 s', async () => {
  await withRecording(async (frames) => {
    const pb = createPlayback();
    pb.load(frames);
    assert.equal(pb.sample(START_T + 4_900).pieces.length, 0);
    const later = pb.sample(START_T + 5_100);
    assert.equal(later.pieces.length, 1);
    assert.equal(later.pieces[0].id, 'piece-1');
  });
});

test('events and speech are delivered once on a forward pass, and again after a backwards seek', async () => {
  await withRecording(async (frames) => {
    const pb = createPlayback();
    pb.load(frames);
    const events = [];
    const speech = [];
    for (let t = START_T; t <= END_T; t += 100) {
      const r = pb.sample(t);
      events.push(...r.events);
      speech.push(...r.speech);
    }
    assert.equal(events.length, 1);
    assert.equal(speech.length, 1);
    assert.equal(speech[0].text, 'Hello there, Hannah');
    assert.equal(events[0].type, 'gather');

    // A backwards seek delivers nothing, then playing forward again delivers each item once.
    const back = pb.sample(START_T + 6_000);
    assert.equal(back.events.length, 0);
    assert.equal(back.speech.length, 0);
    const replayEvents = [];
    const replaySpeech = [];
    for (let t = START_T + 6_100; t <= START_T + 9_000; t += 100) {
      const r = pb.sample(t);
      replayEvents.push(...r.events);
      replaySpeech.push(...r.speech);
    }
    assert.equal(replayEvents.length, 1);
    assert.equal(replaySpeech.length, 1);
  });
});

test('yaw interpolation takes the short way across the pi boundary', () => {
  const kf = {
    k: 'S', t: 0,
    a: [['Tom', 0, 0, 0, 3100, 0, 0, 'idle', 0, 0]],
    p: [], f: [], s: [], h: [], w: [], n: [],
  };
  const d = { k: 'D', t: 100, a: [['Tom', 0, 0, 0, -3100, 0, 0, 'idle', 0, 0]] };
  const pb = createPlayback();
  pb.load([kf, d]);
  const mid = pb.sample(50).agents[0].yaw;
  assert.ok(Math.abs(Math.abs(mid) - Math.PI) < 1e-3, `midpoint yaw ${mid}`);
});

test('before the first frame the first sample is returned, after the last the last one', async () => {
  await withRecording(async (frames) => {
    const pb = createPlayback();
    pb.load(frames);

    const first = pb.sample(frames[0].t - 5_000);
    for (const tuple of frames[0].a) {
      const want = decodeAgent(tuple);
      const got = first.agents.find((a) => a.name === want.name);
      assert.equal(got.x, want.x);
      assert.equal(got.z, want.z);
    }

    const lastByName = new Map();
    for (const f of frames) {
      for (const tuple of f.a || []) lastByName.set(tuple[0], decodeAgent(tuple));
    }
    const late = pb.sample(frames[frames.length - 1].t + 5_000);
    for (const [name, want] of lastByName) {
      const got = late.agents.find((a) => a.name === name);
      assert.equal(got.x, want.x);
      assert.equal(got.z, want.z);
    }
  });
});

// ---------------------------------------------------------------------------
// Event index
// ---------------------------------------------------------------------------

test('buildEventIndex lists the speech and the event with the right fields, in time order', async () => {
  await withRecording(async (frames) => {
    const idx = buildEventIndex(frames);
    assert.equal(idx.length, 2);
    assert.equal(idx[0].kind, 'speech');
    assert.equal(idx[0].type, 'say');
    assert.equal(idx[0].agent, 'Tom');
    assert.equal(idx[0].text, 'Hello there, Hannah');
    assert.equal(idx[0].to, null);
    assert.equal(idx[1].kind, 'event');
    assert.equal(idx[1].type, 'gather');
    assert.equal(idx[1].agent, 'Hannah');
    assert.equal(idx[1].text, '2 food');
    assert.ok(idx[0].t <= idx[1].t);
  });
});

test('searchEvents filters by agent, text (case-insensitive), type and time window', async () => {
  await withRecording(async (frames) => {
    const idx = buildEventIndex(frames);
    assert.equal(searchEvents(idx, { agent: 'Hannah' }).length, 1);
    assert.equal(searchEvents(idx, { agent: 'Nobody' }).length, 0);
    assert.equal(searchEvents(idx, { text: 'HELLO' })[0].kind, 'speech');
    assert.equal(searchEvents(idx, { text: 'food' })[0].type, 'gather');
    assert.equal(searchEvents(idx, { type: 'say' }).length, 1);
    assert.equal(searchEvents(idx, { type: 'gather' })[0].agent, 'Hannah');
    const window = searchEvents(idx, { fromT: START_T + 7_500, toT: START_T + 9_000 });
    assert.equal(window.length, 1);
    assert.equal(window[0].type, 'gather');
  });
});

test('nextEvent finds the next or previous match and returns null at the ends', async () => {
  await withRecording(async (frames) => {
    const idx = buildEventIndex(frames);
    assert.equal(nextEvent(idx, START_T + 6_000, 1).kind, 'speech');
    assert.equal(nextEvent(idx, START_T + 7_500, 1).type, 'gather');
    assert.equal(nextEvent(idx, START_T + 7_500, -1).kind, 'speech');
    assert.equal(nextEvent(idx, START_T + 9_000, 1), null);
    assert.equal(nextEvent(idx, START_T + 6_000, -1), null);
    assert.equal(nextEvent(idx, START_T + 6_000, 1, { type: 'gather' }).type, 'gather');
  });
});
