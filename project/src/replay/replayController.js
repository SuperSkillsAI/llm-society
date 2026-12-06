// The pure brain of the replay player: which time we are at, whether we follow the live server, which
// camera rig is in use, and which events match the search. No DOM and no THREE, so the whole player
// logic runs under node --test. The DOM controls (replayUI.js) and the scene (replayScene.js) both talk
// to this object and never to the clock or playback directly.
import { createClock } from './clock.js';
import { createPlayback } from './playback.js';
import { buildEventIndex, searchEvents, nextEvent as findNextEvent } from './events.js';
import { defaultRigFor, cameraFor } from './cameras.js';

const LIVE_REFRESH_MS = 2000; // how often the open live file is re-read while following the server
const PRELOAD_MS = 2000; // the window is rebuilt this long before its last frame, to pick up the next chunk
const JUMP_LEAD_MS = 1500; // an event jump lands this far before the event, so the viewer sees it coming
const OPEN_LEAD_MS = 30000; // open() without a time starts this far before the end of the recording
// Rigs that look at one agent. Without a followed agent they cannot be chosen.
const AGENT_RIGS = ['follow', 'shoulder', 'orbit', 'tripod', 'pov', 'drone'];

export function createReplayController({
  store,
  clock = createClock(),
  playback = createPlayback(),
  fps = 24,
  now = Date.now,
} = {}) {
  if (!store) throw new Error('createReplayController needs a store');

  let rig = defaultRigFor('free', null);
  let rigSetAt = 0; // clock time when the rig was chosen; a free rig made from a moving rig starts here
  let followAgent = null;
  // The playback holds a window: the chunk that holds the playhead plus the next chunk. Two chunks
  // overlap at the boundary in time (the next keyframe comes after the last frame of this one), so
  // the window keeps both and the samples never fall into the one-frame gap between them.
  let windowKey = null;
  let windowFirstT = null;
  let windowLastT = null;
  let eventIndex = [];
  let filter = {};
  let error = null;
  let lastLiveAt = null;
  let lastAgents = new Map();
  let lastNames = [];
  // After an event jump the next/previous search starts from the event, not from the 1.5 s lead.
  let jumpFrom = null;

  // Loads and seeks run one at a time: a second request waits for the first, so the playback is
  // never loaded with two windows at once. `pending` counts the queued and running jobs.
  let queue = Promise.resolve();
  let pending = 0;
  function serial(job) {
    pending++;
    const run = queue.then(job).finally(() => {
      pending--;
    });
    queue = run.catch(() => {});
    return run;
  }

  // True when t is outside the window, or close enough to its end that the next window is needed.
  function needsWindow(t) {
    return windowKey === null || t < windowFirstT || t > windowLastT - PRELOAD_MS;
  }

  function nextChunkEntry(chunkIndex) {
    const chunks = store.index()?.chunks;
    if (!Array.isArray(chunks) || !chunks.length) return null;
    const sorted = [...chunks].sort((a, b) => a.startT - b.startT);
    const idx = sorted.findIndex((c) => c.i === chunkIndex);
    if (idx >= 0 && idx + 1 < sorted.length) return sorted[idx + 1];
    return chunks.find((c) => c.i === chunkIndex + 1) ?? null;
  }

  // Loads the chunk that holds t, plus the chunk after it, into the playback. A failure is stored in
  // `error` and never thrown, so the UI keeps running.
  async function loadWindowAt(t) {
    try {
      const primary = await store.framesAround(t);
      if (!primary) {
        error = 'no recording at that time';
        return false;
      }
      const nextEntry = nextChunkEntry(primary.chunkIndex);
      const next = nextEntry ? await store.framesAround(nextEntry.startT) : null;
      const frames = next ? primary.frames.concat(next.frames) : primary.frames;
      // A live chunk keeps its index while it grows, so the frame count is part of the key.
      const key = `${primary.chunkIndex}/${next ? next.chunkIndex : '-'}/${frames.length}`;
      if (key !== windowKey) {
        playback.load(frames);
        windowKey = key;
        windowFirstT = frames.length ? frames[0].t : null;
        windowLastT = frames.length ? frames[frames.length - 1].t : null;
        eventIndex = buildEventIndex(frames);
      }
    } catch (err) {
      error = err.message;
      return false;
    }
    error = null;
    return true;
  }

  // Loads the window for the clock time when it is not already loaded.
  function loadForClock() {
    return serial(() => {
      const t = clock.t;
      return needsWindow(t) ? loadWindowAt(t) : true;
    });
  }

  // The sample at the clock time. It also remembers the agents, for the agent list and free camera.
  function sampleNow() {
    const sample = playback.sample(clock.t);
    lastAgents = new Map(sample.agents.map((a) => [a.name, a]));
    lastNames = sample.agents.map((a) => a.name).sort();
    return sample;
  }

  function setRigValue(next) {
    rig = next;
    rigSetAt = clock.t;
  }

  // A free camera that starts where the current rig is looking, so switching to free does not jump.
  function freeFromCurrentPose() {
    if (rig.type === 'free') return defaultRigFor('free', null, rig);
    let pose = null;
    try {
      pose = cameraFor(rig, { t: clock.t, agents: lastAgents, clipT0: rigSetAt });
    } catch {
      pose = null;
    }
    return defaultRigFor('free', null, pose ?? undefined);
  }

  function snapshot() {
    return {
      t: clock.t,
      speed: clock.speed,
      playing: clock.playing,
      live: clock.live,
      rangeStartT: store.rangeStartT(),
      rangeEndT: store.rangeEndT(),
      followAgent,
      rigType: rig.type,
      error,
    };
  }

  // Start point of the next/previous search: the event we jumped to while nothing has moved since.
  function eventBase() {
    if (jumpFrom && clock.t === jumpFrom.landT) return jumpFrom.eventT;
    return clock.t;
  }

  function nextEvent(direction = 1) {
    return findNextEvent(eventIndex, eventBase(), direction, filter);
  }

  async function open({ t = null, agent = null, speed = null } = {}) {
    error = null;
    jumpFrom = null;
    try {
      await store.loadIndex();
    } catch (err) {
      error = err.message;
      return snapshot();
    }
    const start = store.rangeStartT();
    const end = store.rangeEndT();
    if (start === null || end === null) {
      error = 'no recording yet';
      return snapshot();
    }
    clock.setRange(start, end);
    clock.seek(t ?? end - OPEN_LEAD_MS); // seek clamps the time into the range
    if (speed != null) clock.setSpeed(speed);
    if (agent != null && agent !== '') {
      followAgent = String(agent);
      setRigValue(defaultRigFor('follow', followAgent));
    }
    await loadForClock();
    sampleNow();
    clock.play();
    return snapshot();
  }

  // Moves the clock by realDtMs and returns the sample at the new time. The next chunk is loaded
  // before the playhead reaches the end of the current one, and the live file is re-read while the
  // clock follows the server.
  async function update(realDtMs) {
    clock.tick(realDtMs);
    if (clock.live) {
      if (pending === 0 && (lastLiveAt === null || now() - lastLiveAt >= LIVE_REFRESH_MS)) {
        await serial(refreshLiveJob);
      }
    } else {
      await loadForClock();
    }
    return { t: clock.t, sample: sampleNow() };
  }

  async function refreshLiveJob() {
    lastLiveAt = now();
    try {
      await store.loadIndex();
    } catch (err) {
      error = err.message;
      return false;
    }
    const end = store.rangeEndT();
    if (end === null) return false;
    clock.setRange(store.rangeStartT(), end);
    clock.setLiveT(end);
    return loadWindowAt(end);
  }

  async function goLive() {
    jumpFrom = null;
    error = null;
    try {
      await store.loadIndex();
    } catch (err) {
      error = err.message;
      return snapshot();
    }
    const end = store.rangeEndT();
    if (end === null) {
      error = 'no recording yet';
      return snapshot();
    }
    clock.setRange(store.rangeStartT(), end);
    clock.goLive(end);
    lastLiveAt = now();
    await serial(() => loadWindowAt(end));
    sampleNow();
    return snapshot();
  }

  async function seek(t) {
    jumpFrom = null;
    clock.seek(t);
    await loadForClock();
    return { t: clock.t, sample: sampleNow() };
  }

  async function stepFrame(direction = 1) {
    jumpFrom = null;
    clock.stepFrame(fps, direction); // stepping always pauses, like the clock does
    await loadForClock();
    return { t: clock.t, sample: sampleNow() };
  }

  function follow(agentName) {
    error = null;
    if (!agentName) {
      followAgent = null;
      setRigValue(freeFromCurrentPose());
      return rig;
    }
    followAgent = String(agentName);
    setRigValue(defaultRigFor('follow', followAgent));
    return rig;
  }

  // Picks a rig kind for the followed agent. Free keeps the followed agent, so Follow works again later.
  function setRigKind(kind) {
    if (kind === 'free') {
      error = null;
      setRigValue(freeFromCurrentPose());
      return true;
    }
    if (AGENT_RIGS.includes(kind) && !followAgent) {
      error = 'pick an agent first';
      return false;
    }
    error = null;
    setRigValue(defaultRigFor(kind, followAgent));
    return true;
  }

  function search(nextFilter) {
    filter = nextFilter && typeof nextFilter === 'object' ? { ...nextFilter } : {};
    return searchEvents(eventIndex, filter);
  }

  async function jumpToEvent(direction = 1) {
    const entry = nextEvent(direction);
    if (!entry) return null;
    const landT = clock.seek(entry.t - JUMP_LEAD_MS); // seek clamps, so keep the time it really landed on
    jumpFrom = { landT, eventT: entry.t };
    await loadForClock();
    sampleNow();
    return entry;
  }

  return {
    playback,
    clock,
    store,
    get rig() {
      return rig;
    },
    get loading() {
      return pending > 0;
    },
    open,
    ensureLoaded: (t) => serial(() => (needsWindow(t) ? loadWindowAt(t) : true)),
    update,
    play() {
      jumpFrom = null;
      clock.play();
    },
    pause() {
      clock.pause();
    },
    toggle() {
      jumpFrom = null;
      return clock.toggle();
    },
    setSpeed(s) {
      return clock.setSpeed(s);
    },
    stepFrame,
    seek,
    goLive,
    setRig(next) {
      error = null;
      setRigValue(next);
      return rig;
    },
    follow,
    setRigKind,
    search,
    nextEvent,
    jumpToEvent,
    snapshot,
    agentNames() {
      return [...lastNames];
    },
  };
}
