// Replay client store: loads the chunk index, the gzipped chunk files and the open live file over
// HTTP, with a small LRU cache for chunks. No DOM and no THREE, so it runs in Node 22 and the browser.
import { parseChunkText } from '../../shared/replayFormat.js';

export async function gunzipText(arrayBuffer) {
  try {
    const stream = new Blob([arrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  } catch {
    return new TextDecoder().decode(arrayBuffer);
  }
}

// The live file is appended while it is read, so its last line may be cut short. Only that last
// line is dropped; a bad line anywhere else is a real error and is thrown by parseChunkText.
function parseLiveText(text) {
  const lines = String(text).split('\n').filter((l) => l.trim());
  if (lines.length === 0) return null;
  try {
    JSON.parse(lines[lines.length - 1]);
  } catch {
    lines.pop();
  }
  // Without a complete header line there is nothing to play yet.
  if (lines.length === 0) return null;
  return parseChunkText(lines.join('\n'));
}

export function createReplayStore({ base = '', fetchImpl = (...a) => fetch(...a), maxChunks = 6 } = {}) {
  const origin = String(base).replace(/\/+$/, '');
  const limit = Math.max(1, maxChunks);
  let index = null;
  let liveData = null;
  // Most recently used last: a Map keeps insertion order, so a hit is deleted and set again.
  const cache = new Map();
  const inflight = new Map();

  const chunks = () => (Array.isArray(index?.chunks) ? index.chunks : []);

  async function loadIndex() {
    const res = await fetchImpl(`${origin}/replay/index.json`, { cache: 'no-store' });
    if (!res.ok) throw new Error('replay index unavailable (' + res.status + ')');
    index = await res.json();
    return index;
  }

  function chunkSeconds() {
    return index?.chunkSeconds ?? 300;
  }

  // Two entries can overlap at a boundary; the later one wins.
  // Inter-chunk boundary gaps (<= 100 ms) are tolerated, resolving to the nearest chunk.
  function chunkEntryFor(t) {
    let found = null;
    const cs = chunks();
    for (const c of cs) {
      if (c.startT <= t && t <= c.endT && (found === null || c.startT >= found.startT)) found = c;
    }
    if (found !== null) return found;

    let gapFound = null;
    let minGap = Infinity;
    for (const c of cs) {
      if (t > c.endT && t - c.endT <= 100) {
        const gap = t - c.endT;
        if (gap < minGap) { minGap = gap; gapFound = c; }
      } else if (t < c.startT && c.startT - t <= 100) {
        const gap = c.startT - t;
        if (gap < minGap) { minGap = gap; gapFound = c; }
      }
    }
    return gapFound;
  }

  function chunkFileFor(t) {
    const entry = chunkEntryFor(t);
    return entry ? entry.file : null;
  }

  async function fetchChunk(file) {
    const res = await fetchImpl(`${origin}/replay/chunk/${file}`);
    if (res.status === 404) throw new Error('missing replay chunk ' + file);
    if (!res.ok) throw new Error('replay chunk ' + file + ' unavailable (' + res.status + ')');
    const text = await gunzipText(await res.arrayBuffer());
    return parseChunkText(text);
  }

  async function loadChunk(file) {
    if (cache.has(file)) {
      const hit = cache.get(file);
      cache.delete(file);
      cache.set(file, hit);
      return hit;
    }
    // Two callers asking for the same chunk at once share one fetch.
    if (inflight.has(file)) return inflight.get(file);
    const job = fetchChunk(file)
      .then((data) => {
        cache.set(file, data);
        while (cache.size > limit) cache.delete(cache.keys().next().value);
        return data;
      })
      .finally(() => inflight.delete(file));
    inflight.set(file, job);
    return job;
  }

  async function loadLive() {
    const res = await fetchImpl(`${origin}/replay/live`, { cache: 'no-store' });
    if (res.status === 404) {
      liveData = null;
      return null;
    }
    if (!res.ok) throw new Error('replay live unavailable (' + res.status + ')');
    liveData = parseLiveText(await res.text());
    return liveData;
  }

  // The frames that contain t. Each chunk starts with a keyframe, so the result plays on its own.
  async function framesAround(t) {
    if (!index) await loadIndex();
    const live = index?.live;
    if (live && typeof live.startT === 'number' && t >= live.startT) {
      const data = await loadLive();
      if (data) return { frames: data.frames, chunkIndex: data.header.chunk };
      // The live chunk may have been closed since the index was read; fall through to the chunk list.
    }
    const entry = chunkEntryFor(t);
    if (!entry) return null;
    const data = await loadChunk(entry.file);
    return { frames: data.frames, chunkIndex: entry.i };
  }

  function rangeStartT() {
    const cs = chunks();
    if (cs.length) return Math.min(...cs.map((c) => c.startT));
    if (index?.live && typeof index.live.startT === 'number') return index.live.startT;
    return null;
  }

  function rangeEndT() {
    if (liveData && liveData.frames.length) return liveData.frames[liveData.frames.length - 1].t;
    const cs = chunks();
    if (cs.length) return Math.max(...cs.map((c) => c.endT));
    if (index?.live && typeof index.live.startT === 'number') return index.live.startT;
    return null;
  }

  return {
    gunzipText,
    loadIndex,
    index: () => index,
    chunkSeconds,
    chunkEntryFor,
    chunkFileFor,
    loadChunk,
    loadLive,
    framesAround,
    rangeStartT,
    rangeEndT,
  };
}
