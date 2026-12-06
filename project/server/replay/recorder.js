// 30 Hz world-state recorder. Frames (shared/replayFormat.js) go into 5-minute chunk files:
// a chunk is gzipped once it is complete and kept as plain current.jsonl while it is open,
// so a crash loses at most KEYFRAME_S seconds of recording.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

import { REPLAY_DIR, CHUNK_S, KEYFRAME_S, RECORD_HZ } from '../config.js';
import { emptyState, keyframeFromState, diffStates } from '../../shared/replayFormat.js';
import { renameWithRetry } from '../fsRetry.js';

const INDEX_FILE = 'index.json';
const LIVE_FILE = 'current.jsonl';

export function createRecorder({
  dir = REPLAY_DIR,
  sources = {},
  now = Date.now,
  chunkSeconds = CHUNK_S,
  keyframeSeconds = KEYFRAME_S,
  hz = RECORD_HZ,
  log = console.error,
} = {}) {
  const chunkMs = chunkSeconds * 1000;
  const keyframeMs = keyframeSeconds * 1000;
  const frameGapMs = 1000 / hz;
  const indexPath = path.join(dir, INDEX_FILE);
  const livePath = path.join(dir, LIVE_FILE);

  let index = { v: 1, chunkSeconds, chunks: [] };
  // The open chunk: { i, startT, lines (all lines, for gzip), pending (not yet appended), frames, lastT }.
  let current = null;
  let prevState = null;
  let lastFrameT = null;
  let lastKeyframeT = null;
  let lastNeedsT = null;
  let needKeyframe = false;
  let queuedEvents = [];
  let queuedSpeech = [];
  // Every disk write goes through this one chain, so writes never interleave and run in call order.
  let writeQueue = Promise.resolve();
  let saveCounter = 0;

  function enqueue(job) {
    writeQueue = writeQueue.then(job).catch((err) => log(`[replay] write failed: ${err.message}`));
  }

  function appendLines(lines) {
    if (lines.length === 0) return;
    const text = lines.join('\n') + '\n';
    enqueue(() => fsp.appendFile(livePath, text));
  }

  function flush() {
    if (!current || current.pending.length === 0) return;
    const batch = current.pending;
    current.pending = [];
    appendLines(batch);
  }

  // Temp file then rename, so a reader never sees a half-written file.
  async function writeAtomic(file, data) {
    const tmp = `${file}.tmp-${process.pid}-${saveCounter++}`;
    await fsp.writeFile(tmp, data);
    await renameWithRetry(tmp, file);
  }

  // A name never overwrites an existing chunk: chunk-<i>.jsonl.gz, then chunk-<i>-r1, -r2, ...
  function chunkFileFor(i) {
    const base = `chunk-${i}`;
    let name = `${base}.jsonl.gz`;
    for (let n = 1; index.chunks.some((c) => c.file === name) || fs.existsSync(path.join(dir, name)); n++) {
      name = `${base}-r${n}.jsonl.gz`;
    }
    return name;
  }

  function indexOnDisk() {
    return { ...index, live: current ? { file: LIVE_FILE, startT: current.startT } : null };
  }

  // Closes a chunk. The synchronous part takes the pending lines and the chunk snapshot now,
  // so the file work that runs later on writeQueue cannot mix with the next chunk.
  function finalizeChunk(chunk) {
    if (chunk.pending.length) {
      const batch = chunk.pending;
      chunk.pending = [];
      appendLines(batch);
    }
    const lines = chunk.lines;
    enqueue(async () => {
      const file = chunkFileFor(chunk.i);
      const gz = zlib.gzipSync(lines.join('\n') + '\n');
      await writeAtomic(path.join(dir, file), gz);
      index.chunks.push({
        i: chunk.i,
        file,
        startT: chunk.startT,
        endT: chunk.lastT ?? chunk.startT,
        frames: chunk.frames,
        bytes: gz.length,
      });
      await writeAtomic(indexPath, JSON.stringify(indexOnDisk()));
      // Safe: every append for the old chunk ran before this job, and the next chunk's appends are queued later.
      await fsp.rm(livePath, { force: true });
    });
  }

  function writeFrame(frame) {
    const line = JSON.stringify(frame);
    current.lines.push(line);
    current.pending.push(line);
    current.frames++;
    current.lastT = frame.t;
  }

  function openChunk(i, t) {
    current = { i, startT: t, lines: [], pending: [], frames: 0, lastT: null };
    const header = JSON.stringify({ v: 1, type: 'header', chunk: i, startT: t, hz, keyframeSeconds });
    current.lines.push(header);
    current.pending.push(header);
    needKeyframe = true;
  }

  // A throwing source must not stop the recording; it just contributes nothing this tick.
  function readSource(name) {
    if (typeof sources[name] !== 'function') return [];
    try {
      const out = sources[name]();
      return Array.isArray(out) ? out : [];
    } catch (err) {
      log(`[replay] source ${name} failed: ${err.message}`);
      return [];
    }
  }

  function buildState(t, includeNeeds) {
    const s = emptyState();
    s.t = t;
    for (const a of readSource('agents')) {
      s.agents.set(a.name, {
        name: a.name,
        x: a.x ?? 0,
        y: a.y ?? 0,
        z: a.z ?? 0,
        yaw: a.yaw ?? 0,
        speed: a.speed ?? 0,
        action: a.action ?? null,
        anim: a.anim ?? 'idle',
        animPhase: a.animPhase ?? 0,
        thinking: !!a.thinking,
      });
    }
    // Pieces arrive in the public shape from structures.list(), with position as an object.
    for (const p of readSource('pieces')) {
      const pos = p.position || {};
      s.pieces.set(p.id, {
        id: p.id,
        piece: p.piece,
        x: pos.x ?? 0,
        y: pos.y ?? 0,
        z: pos.z ?? 0,
        rotation: p.rotation ?? 0,
        state: p.state,
        progress: p.progress ?? 0,
        hp: p.hp ?? 0,
        maxHp: p.maxHp ?? 0,
        stage: p.stage ?? 0,
        builtBy: p.builtBy ?? null,
      });
    }
    for (const f of readSource('foods')) {
      s.foods.set(f.id, { id: f.id, stock: f.stock ?? 0 });
    }
    for (const st of readSource('stashes')) {
      s.stashes.set(st.id, { id: st.id, owner: st.owner ?? null, food: st.food ?? 0 });
    }
    for (const h of readSource('homes')) {
      s.homes.set(h.id, { owner: h.owner, id: h.id, x: h.x ?? 0, y: h.y ?? 0, z: h.z ?? 0 });
    }
    for (const sec of readSource('sections')) {
      s.sections.set(sec.id, { id: sec.id, hp: sec.hp ?? 0, broken: !!sec.broken });
    }
    if (includeNeeds) {
      for (const n of readSource('needs')) {
        s.needs.set(n.name, {
          name: n.name,
          hunger: n.hunger ?? 0,
          thirst: n.thirst ?? 0,
          energy: n.energy ?? 0,
          food: n.food ?? 0,
          suffering: n.suffering ?? null,
        });
      }
    } else if (prevState) {
      for (const [name, n] of prevState.needs) s.needs.set(name, n);
    }
    return s;
  }

  let simTime = null;

  // Called at the caller's rate; frames are limited to hz here.
  function tick(dt) {
    if (typeof dt === 'number' && dt > 0) {
      if (simTime === null) simTime = now();
      else simTime += dt * 1000;
    } else {
      simTime = now();
    }
    const t = Math.round(now !== Date.now ? Math.max(simTime, now()) : simTime);
    if (lastFrameT !== null && t - lastFrameT < frameGapMs - 1) return;
    lastFrameT = t;

    const includeNeeds = lastNeedsT === null || t - lastNeedsT >= 1000;
    if (includeNeeds) lastNeedsT = t;
    const next = buildState(t, includeNeeds);

    const chunkIndex = Math.floor(t / chunkMs);
    if (current && current.i !== chunkIndex) {
      const old = current;
      current = null;
      finalizeChunk(old);
    }
    if (!current) openChunk(chunkIndex, t);

    const events = queuedEvents;
    const speech = queuedSpeech;
    queuedEvents = [];
    queuedSpeech = [];

    const due = needKeyframe || lastKeyframeT === null || t - lastKeyframeT >= keyframeMs;
    if (due) {
      writeFrame(keyframeFromState(next));
      lastKeyframeT = t;
      needKeyframe = false;
      // A keyframe has no event or speech keys, so anything queued goes in a delta at the same time.
      if (events.length || speech.length) {
        writeFrame(diffStates(next, next, { events, speech, includeNeeds: false }));
      }
      flush();
    } else {
      const d = diffStates(prevState, next, { events, speech, includeNeeds });
      if (d) writeFrame(d);
    }
    prevState = next;
  }

  function event(type, data = {}) {
    const ev = { type, ...data };
    if (ev.t === undefined) ev.t = Math.round(simTime !== null ? (now !== Date.now ? Math.max(simTime, now()) : simTime) : now());
    queuedEvents.push(ev);
  }

  function speech(agent, text, to = null) {
    queuedSpeech.push({ agent, text, to });
  }

  async function loadIndex() {
    try {
      const parsed = JSON.parse(await fsp.readFile(indexPath, 'utf8'));
      if (parsed && Array.isArray(parsed.chunks)) {
        return { v: 1, chunkSeconds, chunks: parsed.chunks.filter((c) => c && typeof c.file === 'string') };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') log(`[replay] index.json unreadable, starting a fresh index: ${err.message}`);
    }
    return { v: 1, chunkSeconds, chunks: [] };
  }

  // Turns a leftover current.jsonl from a crash into a finished chunk.
  async function recover() {
    let text;
    try {
      text = await fsp.readFile(livePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    let header = null;
    const kept = [];
    let frames = 0;
    let lastT = null;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        break; // a partial last line from the crash
      }
      if (header === null) {
        if (!obj || obj.type !== 'header') break;
        header = obj;
      } else {
        frames++;
        lastT = obj.t;
      }
      kept.push(line);
    }
    if (header === null) {
      log('[replay] current.jsonl has no valid header; discarding it');
      await fsp.rm(livePath, { force: true });
      return;
    }
    const file = chunkFileFor(header.chunk);
    const gz = zlib.gzipSync(kept.join('\n') + '\n');
    await writeAtomic(path.join(dir, file), gz);
    index.chunks.push({
      i: header.chunk,
      file,
      startT: header.startT,
      endT: lastT ?? header.startT,
      frames,
      bytes: gz.length,
    });
    await fsp.rm(livePath, { force: true });
  }

  async function start() {
    await fsp.mkdir(dir, { recursive: true });
    index = await loadIndex();
    await recover();
    await writeAtomic(indexPath, JSON.stringify(indexOnDisk()));
  }

  async function stop() {
    if (current) {
      const old = current;
      current = null;
      finalizeChunk(old);
    }
    await writeQueue;
  }

  // Appends the pending lines now (tests and shutdown).
  async function flushNow() {
    flush();
    await writeQueue;
  }

  // Waits for queued writes without flushing pending lines (tests check what reached disk).
  async function drain() {
    await writeQueue;
  }

  function getIndex() {
    const copy = JSON.parse(JSON.stringify(index));
    copy.live = current ? { file: LIVE_FILE, startT: current.startT } : null;
    return copy;
  }

  return { tick, event, speech, start, stop, flushNow, drain, getIndex };
}
