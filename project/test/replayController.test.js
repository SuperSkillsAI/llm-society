// Tests for src/replay/replayController.js (the player brain) and the scene and frame renderer that
// sit on top of it. The recordings come from the real recorder, written to a temp dir and served back
// through a fetch fake, so the whole path from chunk file to pixels-ready state is exercised.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { createRecorder } from '../server/replay/recorder.js';
import { createReplayHandler } from '../server/replay/serve.js';
import { createReplayStore } from '../src/replay/store.js';
import { createReplayController } from '../src/replay/replayController.js';
import { createReplayScene } from '../src/replay/replayScene.js';
import { createFrameRenderer } from '../src/replay/frameRenderer.js';
import { createPlayback } from '../src/replay/playback.js';
import { ZoneManager } from '../src/zones.js';
import { fovFromFocal } from '../src/replay/cameras.js';

const START_T = 1_700_000_000_000;
const TICK_MS = 1000 / 30;
const CHUNK_S = 60;
const SECONDS = 130;
const POS_TOL_M = 0.011; // 1.1 cm: the recorder writes centimetres

// Three agents on straight lines, so the true position at any recorded time is a known formula.
const PEOPLE = [
  { name: 'A', x0: 0, z0: 0, vx: 2, vz: 0 },
  { name: 'B', x0: 10, z0: -5, vx: 0, vz: 2 },
  { name: 'C', x0: -8, z0: 4, vx: 1.2, vz: -1.6 },
];

function truePos(person, t) {
  const s = (t - START_T) / 1000;
  return { x: person.x0 + person.vx * s, z: person.z0 + person.vz * s };
}

// Records 130 s at 30 Hz in 60 s chunks. A speech line at 7 s and a gather event at 8 s.
async function record(dir) {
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
  };
  const rec = createRecorder({
    dir,
    sources,
    now: () => clock.T,
    chunkSeconds: CHUNK_S,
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
      rec.speech('A', 'Hello there, Hannah', null);
      spoke = true;
    }
    if (!shouted && clock.T >= START_T + 8000) {
      rec.event('gather', { agent: 'B', detail: '2 food' });
      shouted = true;
    }
    rec.tick();
    clock.T += TICK_MS;
  }
  await rec.stop();
}

// Serves /replay/* from the recording folder. `calls` records every chunk URL requested.
function diskFetch(dir, calls) {
  return async (url) => {
    const { pathname } = new URL(url, 'http://replay.test');
    if (pathname === '/replay/index.json') {
      return new Response(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'), { status: 200 });
    }
    if (pathname.startsWith('/replay/chunk/')) {
      calls.push(pathname);
      const file = pathname.slice('/replay/chunk/'.length);
      const p = path.join(dir, file);
      if (!fs.existsSync(p)) return new Response('no such chunk', { status: 404 });
      return new Response(fs.readFileSync(p), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

async function withRecording(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replayController-test-'));
  try {
    await record(dir);
    const calls = [];
    const store = createReplayStore({ fetchImpl: diskFetch(dir, calls) });
    const index = await store.loadIndex();
    return await fn({ store, index, calls });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertAgentsAt(sample, t) {
  for (const p of PEOPLE) {
    const a = sample.agents.find((x) => x.name === p.name);
    assert.ok(a, `agent ${p.name} missing at ${t}`);
    const truth = truePos(p, t);
    const off = Math.hypot(a.x - truth.x, a.z - truth.z);
    assert.ok(off < POS_TOL_M, `${p.name} is ${off.toFixed(4)} m off at ${t}`);
  }
}

test('open seeks to the time, follows the named agent and starts playing', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    const t = START_T + 20_000;
    const snap = await ctl.open({ t, agent: 'A' });
    assert.equal(snap.t, t);
    assert.equal(snap.playing, true);
    assert.equal(snap.live, false);
    assert.equal(snap.followAgent, 'A');
    assert.equal(snap.rigType, 'follow');
    assert.equal(snap.error, null);
    assert.equal(ctl.rig.type, 'follow');
    assert.equal(ctl.rig.agent, 'A');
    assert.equal(snap.rangeStartT, store.rangeStartT());
    assert.equal(snap.rangeEndT, store.rangeEndT());
    assert.deepEqual(ctl.agentNames(), ['A', 'B', 'C']);
  }));

test('update(1000) at speed 1 advances the clock by 1000 ms and returns the agents at that time', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    const t0 = START_T + 20_000;
    await ctl.open({ t: t0, agent: 'A' });
    const { t, sample } = await ctl.update(1000);
    assert.equal(t, t0 + 1000);
    assertAgentsAt(sample, t);
  }));

test('crossing a chunk boundary keeps the samples continuous and fetches the next chunk', () =>
  withRecording(async ({ store, index, calls }) => {
    const boundary = index.chunks[1].startT;
    const ctl = createReplayController({ store });
    await ctl.open({ t: boundary - 300, agent: 'B' });
    // The next chunk is in the window before the playhead reaches the boundary.
    assert.ok(calls.some((u) => u.endsWith(index.chunks[1].file)), 'next chunk not requested');

    let t = boundary - 300;
    let steps = 0;
    while (t < boundary + 300) {
      const step = await ctl.update(100);
      t = step.t;
      assertAgentsAt(step.sample, t);
      assert.equal(ctl.snapshot().error, null);
      steps++;
    }
    assert.ok(steps >= 6, `only ${steps} steps`);
  }));

test('seek into a later chunk and back gives the same sample as before (deterministic)', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    const early = START_T + 5000;
    await ctl.open({ t: START_T + 2000 });
    const first = (await ctl.seek(early)).sample;
    // Chunk 2 is the last one: this forces a window change to it, then a change back.
    await ctl.seek(START_T + 125_000);
    assert.equal(ctl.snapshot().error, null);
    const again = (await ctl.seek(early)).sample;
    assert.deepEqual(again, first);
    assertAgentsAt(again, early);
  }));

test('stepFrame moves by one frame at the frame rate and pauses', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    await ctl.open({ t: START_T + 10_000 });
    const t0 = ctl.clock.t;
    const r1 = await ctl.stepFrame(1);
    assert.equal(r1.t, t0 + 1000 / 24);
    assert.equal(ctl.snapshot().playing, false);
    const r2 = await ctl.stepFrame(-1);
    assert.ok(Math.abs(r2.t - t0) < 1e-6, `back to ${r2.t}, expected ${t0}`);
    assert.ok(r1.sample.agents.length === 3 && r2.sample.agents.length === 3);
  }));

test('setSpeed snaps to the listed speeds and clamps the ends', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    await ctl.open({ t: START_T + 10_000 });
    assert.equal(ctl.setSpeed(0.1), 0.25);
    assert.equal(ctl.setSpeed(100), 60);
    assert.equal(ctl.snapshot().speed, 60);
  }));

test('a rig kind that needs an agent is refused until an agent is followed', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    await ctl.open({ t: START_T + 10_000 });
    const before = ctl.rig;
    assert.equal(ctl.setRigKind('orbit'), false);
    assert.equal(ctl.snapshot().error, 'pick an agent first');
    assert.equal(ctl.rig, before);
    assert.equal(ctl.rig.type, 'free');

    ctl.follow('A');
    assert.equal(ctl.setRigKind('orbit'), true);
    assert.equal(ctl.rig.type, 'orbit');
    assert.equal(ctl.rig.agent, 'A');
    assert.equal(ctl.snapshot().error, null);

    ctl.follow(null);
    assert.equal(ctl.rig.type, 'free');
    assert.equal(ctl.snapshot().followAgent, null);
  }));

test('event search finds a speech line and an event, and jumps land 1.5 s before them', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    await ctl.open({ t: START_T });

    const speech = ctl.search({ text: 'Hello' });
    assert.equal(speech.length, 1);
    assert.equal(speech[0].kind, 'speech');
    assert.ok(speech[0].t >= START_T + 7000 && speech[0].t < START_T + 7100);

    const gather = ctl.search({ text: '2 food' });
    assert.equal(gather.length, 1);
    assert.equal(gather[0].type, 'gather');

    // With no filter, the two entries are next and after that the search runs out.
    ctl.search({});
    const first = await ctl.jumpToEvent(1);
    assert.equal(first.kind, 'speech');
    assert.equal(ctl.clock.t, first.t - 1500);

    const second = await ctl.jumpToEvent(1);
    assert.equal(second.type, 'gather');
    assert.equal(ctl.clock.t, second.t - 1500);

    assert.equal(await ctl.jumpToEvent(1), null);
  }));

test('a time before the recording clamps to the start; a time with no chunk sets an error', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    const snap = await ctl.open({ t: START_T - 100_000 });
    assert.equal(snap.t, snap.rangeStartT);
    assert.equal(snap.error, null);

    const ok = await ctl.ensureLoaded(START_T + 10_000_000);
    assert.equal(ok, false);
    assert.equal(ctl.snapshot().error, 'no recording at that time');
  }));

test('goLive sets live, resets the speed to 1 and loads the end of the recording', () =>
  withRecording(async ({ store }) => {
    const ctl = createReplayController({ store });
    await ctl.open({ t: START_T + 10_000 });
    ctl.setSpeed(4);
    const snap = await ctl.goLive();
    assert.equal(snap.live, true);
    assert.equal(snap.speed, 1);
    assert.equal(snap.playing, true);
    assert.equal(snap.t, store.rangeEndT());
    assert.equal(snap.error, null);
  }));

// ---------------------------------------------------------------------------
// Scene: world state to THREE objects (replayScene.js)
// ---------------------------------------------------------------------------

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAYOUT = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'map-original', 'layout.json'), 'utf8'));

// A fake body records every setPose call and keeps its group, so the test can read the placement.
function fakeBodies() {
  const made = new Map();
  const calls = [];
  const createBodyFn = ({ name }) => {
    const group = new THREE.Group();
    group.name = `body-${name}`;
    const body = {
      group,
      setPose(args) {
        calls.push({ name, ...args });
      },
      update() {},
      dispose() {},
    };
    made.set(name, body);
    return body;
  };
  return { made, calls, createBodyFn };
}

function agent(name, x, z, extra = {}) {
  return { name, x, y: 0, z, yaw: 0.5, speed: 1.2, anim: 'walk', animPhase: 0.25, thinking: false, ...extra };
}

function sampleOf(agents, extra = {}) {
  return { t: 0, agents, pieces: [], foods: [], stashes: [], homes: [], sections: [], needs: [], events: [], speech: [], ...extra };
}

test('apply creates one body per agent, places it, and sets its pose from the recording', () => {
  const scene = new THREE.Scene();
  const { made, calls, createBodyFn } = fakeBodies();
  const rs = createReplayScene({ scene, layout: LAYOUT, height: () => 0, createBodyFn });
  const tMs = START_T + 1000;
  rs.apply(sampleOf([agent('A', 1, 2), agent('B', -3, 4, { anim: 'idle', animPhase: 0.5, speed: 0 })]), tMs);

  assert.equal(made.size, 2);
  const a = made.get('A');
  assert.equal(a.group.position.x, 1);
  assert.equal(a.group.position.z, 2);
  assert.equal(a.group.rotation.y, 0.5);
  const callA = calls.find((c) => c.name === 'A');
  assert.deepEqual(callA, { name: 'A', anim: 'walk', speed: 1.2, t: tMs / 1000, phase: 0.25 });
  assert.equal(calls.find((c) => c.name === 'B').anim, 'idle');

  // Applying the same sample again must send the same arguments: nothing depends on the wall clock.
  const firstCalls = calls.slice(-2);
  rs.apply(sampleOf([agent('A', 1, 2), agent('B', -3, 4, { anim: 'idle', animPhase: 0.5, speed: 0 })]), tMs);
  assert.deepEqual(calls.slice(-2), firstCalls);

  rs.dispose();
});

test('a piece becomes a mesh at its position and rotation, and is removed when it leaves the sample', () => {
  const scene = new THREE.Scene();
  const { createBodyFn } = fakeBodies();
  const rs = createReplayScene({ scene, layout: LAYOUT, height: () => 0, createBodyFn });
  const piece = { id: 'p1', piece: 'wall', x: 3, y: 0, z: 4, rotation: 90, state: 'built', progress: 1, hp: 10, maxHp: 10, stage: 0, builtBy: 'A' };
  rs.apply(sampleOf([], { pieces: [piece] }), START_T);

  const mesh = scene.getObjectByName('piece-p1');
  assert.ok(mesh, 'piece mesh missing');
  assert.equal(mesh.position.x, 3);
  assert.equal(mesh.position.z, 4);
  assert.ok(Math.abs(mesh.position.y - 1.5) < 1e-9, 'a 3 m wall sits 1.5 m above its centre');
  assert.ok(Math.abs(mesh.rotation.y - Math.PI / 2) < 1e-9);

  rs.apply(sampleOf([], { pieces: [] }), START_T + 1000);
  assert.equal(scene.getObjectByName('piece-p1'), undefined);
  rs.dispose();
});

test('an agent that is absent from a later sample is hidden, not destroyed', () => {
  const scene = new THREE.Scene();
  const { made, createBodyFn } = fakeBodies();
  const rs = createReplayScene({ scene, layout: LAYOUT, height: () => 0, createBodyFn });
  rs.apply(sampleOf([agent('A', 0, 0), agent('B', 1, 1)]), START_T);
  assert.equal(made.get('B').group.visible, true);

  const out = rs.apply(sampleOf([agent('A', 0.5, 0)]), START_T + 1000);
  assert.equal(made.get('B').group.visible, false);
  assert.equal(made.get('A').group.visible, true);
  assert.deepEqual(out.agents.map((a) => a.name), ['A']);
  rs.dispose();
});

test('a broken track section is marked once, and restored when a later state shows it whole', () => {
  const scene = new THREE.Scene();
  const { createBodyFn } = fakeBodies();
  const marks = [];
  const restores = [];
  const fakeFeatures = () => ({
    group: new THREE.Group(),
    setTime() {},
    setFoodStock() {},
    markSectionBroken(id) {
      marks.push(id);
    },
    restoreBroken(ids) {
      restores.push(...ids);
    },
    dispose() {},
  });
  const rs = createReplayScene({ scene, layout: LAYOUT, height: () => 0, createBodyFn, featuresFactory: fakeFeatures });
  const broken = sampleOf([], { sections: [{ id: 'track-3', hp: 0, broken: true }] });
  rs.apply(broken, START_T);
  rs.apply(broken, START_T + 1000);
  assert.deepEqual(marks, ['track-3']);

  rs.apply(sampleOf([], { sections: [{ id: 'track-3', hp: 5, broken: false }] }), START_T + 2000);
  assert.deepEqual(restores, ['track-3']);
  rs.dispose();
});

// ---------------------------------------------------------------------------
// Frame renderer: prepare, render and project (frameRenderer.js)
// ---------------------------------------------------------------------------

// A renderer stand-in that keeps its size and counts renders; the camera and projection are real THREE.
function fakeRenderer(counter) {
  let w = 0;
  let h = 0;
  const domElement = { width: 0, height: 0 };
  return {
    domElement,
    setSize(nw, nh) {
      w = nw;
      h = nh;
      domElement.width = nw;
      domElement.height = nh;
    },
    getSize(v) {
      v.set(w, h);
      return v;
    },
    render() {
      counter.renders++;
    },
  };
}

// One agent 'A' standing at the origin, facing -z (yaw 0), so its back is toward +z.
function frameFixture() {
  const counter = { renders: 0 };
  const renderer = fakeRenderer(counter);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  const replayScene = { apply: () => ({ agents: [{ name: 'A', x: 0, y: 0, z: 0, yaw: 0, anim: 'idle' }] }) };
  const playback = { sample: (t) => ({ t }) };
  const fr = createFrameRenderer({ renderer, scene, camera, replayScene, playback });
  return { fr, renderer, camera, counter };
}

const followShot = (agent, lens = null) => ({
  rig: { type: 'follow', agent, distance: 5, height: 2.2, fov: 60 },
  lens,
  speed: 1,
  startT: 0,
  endT: 1000,
});

test('a follow rig puts the camera 5 m behind the agent and aims it at the head; repeats are identical', () => {
  const { fr, camera } = frameFixture();
  fr.prepare({ t: START_T, shot: followShot('A') });
  assert.ok(Math.abs(camera.position.z - 5) < 1e-9, 'camera is 5 m behind (+z at yaw 0)');
  assert.ok(Math.abs(camera.position.x) < 1e-9);
  // The view direction points from the camera at the head (1.45 m up).
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  const want = new THREE.Vector3(0, 1.45 - camera.position.y, -5).normalize();
  assert.ok(dir.dot(want) > 0.999999, 'camera aims at the head');

  camera.updateMatrixWorld();
  const first = camera.matrixWorld.elements.slice();
  const projFirst = camera.projectionMatrix.elements.slice();
  fr.prepare({ t: START_T, shot: followShot('A') });
  camera.updateMatrixWorld();
  assert.deepEqual(camera.matrixWorld.elements.slice(), first);
  assert.deepEqual(camera.projectionMatrix.elements.slice(), projFirst);
});

test('a rig for an agent that is not in the sample keeps a valid pose and does not throw', () => {
  const { fr, camera } = frameFixture();
  const out = fr.prepare({ t: START_T, shot: followShot('Nobody') });
  for (const v of [...camera.position.toArray(), camera.fov]) assert.ok(Number.isFinite(v), 'pose has a NaN');
  assert.ok(out.pose && out.pose.position.every(Number.isFinite));
  // Once a pose exists it is kept when the agent goes missing again.
  fr.prepare({ t: START_T, shot: followShot('A') });
  const kept = fr.prepare({ t: START_T, shot: followShot('Nobody') }).pose;
  assert.deepEqual(kept.position, [0, 2.2, 5]);
});

test('project maps the view centre to the canvas middle, flags points behind the camera, and a lens sets the field of view', () => {
  const { fr, renderer, camera } = frameFixture();
  renderer.setSize(640, 360);
  fr.prepare({ t: START_T, shot: followShot('A') });
  const centre = fr.project(0, 1.45, 0); // the follow target is exactly the view centre
  assert.equal(centre.visible, true);
  assert.ok(Math.abs(centre.x - 320) < 1 && Math.abs(centre.y - 180) < 1, `centre at ${centre.x}, ${centre.y}`);
  const behind = fr.project(0, 2.2, 10); // ten metres behind a camera that stands at z = 5
  assert.equal(behind.visible, false);

  fr.prepare({ t: START_T, shot: followShot('A', { focalMm: 35, dof: { enabled: false, focusAgent: null, aperture: 2.8 } }) });
  assert.ok(Math.abs(camera.fov - fovFromFocal(35)) < 1e-9, `fov ${camera.fov}`);
});

test('chunkEntryFor tolerates inter-chunk boundary gaps up to 100ms', async () => {
  const chunks = [
    { i: 0, file: 'c0.gz', startT: 1000, endT: 2000 },
    { i: 1, file: 'c1.gz', startT: 2033, endT: 3000 }, // 33ms gap
  ];
  const fakeStore = createReplayStore({
    fetchImpl: async () => new Response(JSON.stringify({ chunks }), { status: 200 }),
  });
  await fakeStore.loadIndex();
  assert.equal(fakeStore.chunkEntryFor(1500)?.i, 0);
  const inGap = fakeStore.chunkEntryFor(2015);
  assert.ok(inGap !== null, 'found chunk in gap');
  assert.ok(inGap.i === 0 || inGap.i === 1, 'resolves to neighbouring chunk');
  assert.equal(fakeStore.chunkEntryFor(4000), null, 'out of range returns null');
});

test('ensureLoaded preloads chunks across window boundaries and skips reloads when already loaded', () =>
  withRecording(async ({ store, calls }) => {
    const ctl = createReplayController({ store });
    await ctl.open({ t: START_T });
    const callsAfterOpen = calls.length;

    // Inside current window: skips reloading
    const ok1 = await ctl.ensureLoaded(START_T + 5000);
    assert.equal(ok1, true);
    assert.equal(calls.length, callsAfterOpen, 'no extra fetches when window already covers t');

    // Later chunk outside loaded window: loads chunk (recording has 60s chunks, window covers 0-120s)
    const laterT = START_T + 125_000;
    const ok2 = await ctl.ensureLoaded(laterT);
    assert.equal(ok2, true);
    assert.ok(calls.length > callsAfterOpen, 'loaded chunk for later time');
  }));

test('playback covers, firstT, lastT and underflow flag are reported correctly', () => {
  const pb = createPlayback();
  const kf = {
    k: 'S', t: 1000,
    a: [['Tom', 0, 0, 0, 0, 0, 0, 'idle', 0, 0]],
    p: [], f: [], s: [], h: [], w: [], n: [],
  };
  const d = { k: 'D', t: 2000, a: [['Tom', 2, 0, 0, 0, 2, 0, 'walk', 0, 0]] };
  pb.load([kf, d]);
  assert.equal(pb.covers(1500), true);
  assert.equal(pb.covers(500), false);
  assert.equal(pb.firstT(), 1000);
  assert.equal(pb.lastT(), 2000);

  const sampleBefore = pb.sample(500);
  assert.equal(sampleBefore.underflow, true);
  const sampleInside = pb.sample(1500);
  assert.equal(sampleInside.underflow, false);
});

test('ZoneManager ensureLoaded preloads nearby zone models', async () => {
  assert.equal(typeof ZoneManager.prototype.ensureLoaded, 'function', 'ensureLoaded method exists');

  let loadedZone = null;
  const mockMgr = {
    zones: [
      { id: 'z1', rect: [-10, -10, 10, 10], dist: 0, state: 'idle' },
      { id: 'z2', rect: [200, 200, 250, 250], dist: 0, state: 'idle' },
    ],
    load: async (z) => {
      loadedZone = z.id;
      z.state = 'ready';
    },
  };
  await ZoneManager.prototype.ensureLoaded.call(mockMgr, { x: 0, z: 0 }, 50);
  assert.equal(loadedZone, 'z1', 'loaded zone within maxDist');
  assert.equal(mockMgr.zones[0].state, 'ready');
  assert.equal(mockMgr.zones[1].state, 'idle', 'distant zone remains idle');
});

test('createReplayHandler with recorder=null (RECORD_DISABLED) serves static index and disables live streaming', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-serve-test-'));
  let server;
  try {
    const replayDir = path.join(tmp, 'replay');
    fs.mkdirSync(replayDir, { recursive: true });
    const initialIndex = { v: 1, chunkSeconds: 300, chunks: [{ i: 0, file: 'c0.jsonl.gz', startT: 1000, endT: 2000 }], live: null };
    fs.writeFileSync(path.join(replayDir, 'index.json'), JSON.stringify(initialIndex));

    const handler = createReplayHandler({ dir: replayDir, recorder: null });
    server = http.createServer((req, res) => {
      handler(req, res, new URL(req.url, 'http://127.0.0.1'))
        .then((handled) => {
          if (!handled) {
            res.statusCode = 404;
            res.end('not handled');
          }
        })
        .catch((err) => {
          res.statusCode = 500;
          res.end(err.message);
        });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const indexRes = await fetch(`http://127.0.0.1:${port}/replay/index.json`);
    assert.equal(indexRes.status, 200);
    const servedIndex = await indexRes.json();
    assert.equal(servedIndex.chunks.length, 1);
    assert.equal(servedIndex.live, null);

    const liveRes = await fetch(`http://127.0.0.1:${port}/replay/live`);
    assert.equal(liveRes.status, 404);

    const diskIndex = JSON.parse(fs.readFileSync(path.join(replayDir, 'index.json'), 'utf8'));
    assert.deepEqual(diskIndex, initialIndex);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
