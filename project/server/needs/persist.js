// Saves the needs, resources, recordings and personal-map state to one JSON file. Writes go to a temp
// file and are renamed over the old one, so a crash mid-write never leaves a half-written file.
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from '../fsRetry.js';

const VERSION = 1;

export function createStatePersistence({ file, parts, now = Date.now }) {
  let counter = 0;
  let chain = Promise.resolve(); // saves run one at a time, in the order they were asked for
  let timer = null;

  async function doSave() {
    const data = {
      v: VERSION,
      savedAt: now(),
      needs: parts.needs.toJSON(),
      resources: parts.resources.toJSON(),
      recordings: parts.recordings.toJSON(),
      maps: parts.mapKnowledge.toJSON(),
    };
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${now()}-${counter++}`;
    await fs.promises.writeFile(tmp, JSON.stringify(data), 'utf8');
    await renameWithRetry(tmp, file);
  }

  function save() {
    const p = chain.then(doSave);
    chain = p.catch(() => {}); // a failed save must not block the next one
    return p;
  }

  // false when the file is missing, unreadable, or from another version; never throws.
  async function load() {
    let data;
    try {
      data = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    } catch {
      return false;
    }
    if (!data || typeof data !== 'object' || data.v !== VERSION) return false;
    parts.needs.load(data.needs);
    parts.resources.load(data.resources);
    parts.recordings.load(data.recordings);
    parts.mapKnowledge.load(data.maps);
    return true;
  }

  function start(intervalMs = 30000) {
    if (timer) return;
    timer = setInterval(() => {
      save().catch(() => { /* try again on the next tick */ });
    }, intervalMs);
    timer.unref();
  }

  async function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    await save();
  }

  return { save, load, start, stop };
}
