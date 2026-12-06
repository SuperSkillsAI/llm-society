// The world context, the roster and each agent's private mission, read from disk and edited live.
// Files are re-read only when their mtime or size changes, so an operator edit reaches the next
// decision without a restart. Writes go to a temp file first and are renamed into place, so a
// decision never reads half a file.
import fs from 'node:fs';
import path from 'node:path';
import { WORLD_CONTEXT_FILE, AGENTS_FILE, MISSIONS_DIR } from '../config.js';
import { renameWithRetry } from '../fsRetry.js';

const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const MISSION_MAX = 4000;
const CONTEXT_MAX = 8000;

let tmpCounter = 0;

function statOf(file) {
  try {
    const st = fs.statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

async function writeAtomic(file, text) {
  // pid + counter keeps two concurrent writes from sharing one temp name.
  const tmp = `${file}.tmp-${process.pid}-${++tmpCounter}`;
  try {
    await fs.promises.writeFile(tmp, text, 'utf8');
    await renameWithRetry(tmp, file);
  } catch (err) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function createWorldFiles({
  contextFile = WORLD_CONTEXT_FILE,
  agentsFile = AGENTS_FILE,
  missionsDir = MISSIONS_DIR,
  log = console.error,
} = {}) {
  const textCache = new Map();   // file -> { mtimeMs, size, text }
  const listeners = new Set();
  let agentsCache = null;        // { mtimeMs, size, list }
  let agentsLastGood = [];

  function isValidName(name) {
    return typeof name === 'string' && NAME_RE.test(name);
  }

  // Trimmed text of a file, '' when missing. Cached until the mtime or size changes.
  function readText(file) {
    const st = statOf(file);
    if (!st) {
      textCache.delete(file);
      return '';
    }
    const hit = textCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8').trim();
    } catch (err) {
      log(`world file ${file} could not be read: ${err.message}`);
      return '';
    }
    textCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
    return text;
  }

  // Roster from agents.json. A broken file keeps the last good roster instead of blanking every agent.
  function readAgents() {
    const st = statOf(agentsFile) || { mtimeMs: null, size: null };
    if (agentsCache && agentsCache.mtimeMs === st.mtimeMs && agentsCache.size === st.size) {
      return agentsCache.list.slice();
    }
    let list;
    try {
      const parsed = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
      if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
      list = parsed
        .filter((e) => e && typeof e.name === 'string')
        .map((e) => ({
          name: e.name,
          // Unknown group stays unknown: it is for the operator page only and never guessed.
          group: typeof e.group === 'string' ? e.group : '',
          // Optional: this agent's own model (an OpenRouter name such as "openai/gpt-5.2"); none = the default.
          model: typeof e.model === 'string' && e.model.trim() ? e.model.trim() : null,
          // Optional: this agent's own reasoning effort (low|medium|high|xhigh|max); none = the default.
          effort: typeof e.effort === 'string' && e.effort.trim() ? e.effort.trim().toLowerCase() : null,
          // Optional: "zai" = this agent talks to Z.ai directly (GLM) instead of the default service.
          provider: typeof e.provider === 'string' && e.provider.trim() ? e.provider.trim().toLowerCase() : null,
          // Optional: "zai" = when this agent's own model fails, it asks GLM-4.7-Flash on Z.ai instead.
          backup: typeof e.backup === 'string' && e.backup.trim() ? e.backup.trim().toLowerCase() : null,
          missionFile: typeof e.mission === 'string'
            ? path.resolve(path.dirname(agentsFile), e.mission)
            : path.join(missionsDir, `${e.name}.md`),
        }));
      agentsLastGood = list;
    } catch (err) {
      log(`world roster ${agentsFile} could not be read (${err.message}); keeping the last good roster`);
      list = agentsLastGood;
    }
    agentsCache = { mtimeMs: st.mtimeMs, size: st.size, list };
    return list.slice();
  }

  function notify(event) {
    for (const fn of [...listeners]) {
      try {
        fn(event);
      } catch (err) {
        log(`world file listener failed: ${err.message}`);
      }
    }
  }

  return {
    readWorldContext() {
      return readText(contextFile);
    },

    readAgents,

    readMission(name) {
      if (typeof name !== 'string') return '';
      const entry = readAgents().find((a) => a.name === name);
      if (entry) return readText(entry.missionFile);
      // Not on the roster: only a plain name may map to a file inside the missions folder.
      if (!isValidName(name)) return '';
      return readText(path.join(missionsDir, `${name}.md`));
    },

    isValidName,

    async setMission(name, text) {
      if (!isValidName(name)) return { ok: false, error: 'invalid name' };
      const entry = readAgents().find((a) => a.name === name);
      if (!entry) return { ok: false, error: 'unknown agent' };
      if (typeof text !== 'string' || text.trim().length > MISSION_MAX) {
        return { ok: false, error: `text must be a string up to ${MISSION_MAX} characters` };
      }
      const clean = text.trim();
      try {
        await writeAtomic(entry.missionFile, clean ? `${clean}\n` : '');
      } catch (err) {
        return { ok: false, error: `could not write the mission: ${err.message}` };
      }
      textCache.delete(entry.missionFile);
      notify({ kind: 'mission', name, text: clean });
      return { ok: true };
    },

    async setContext(text) {
      if (typeof text !== 'string' || text.trim().length > CONTEXT_MAX) {
        return { ok: false, error: `text must be a string up to ${CONTEXT_MAX} characters` };
      }
      const clean = text.trim();
      try {
        await writeAtomic(contextFile, clean ? `${clean}\n` : '');
      } catch (err) {
        return { ok: false, error: `could not write the world context: ${err.message}` };
      }
      textCache.delete(contextFile);
      notify({ kind: 'context', text: clean });
      return { ok: true };
    },

    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
