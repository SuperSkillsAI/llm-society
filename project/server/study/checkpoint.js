// Round checkpoints for a study run. After every round, with the world frozen, everything the run would need to carry on
// from exactly that point is written to one file:
//   - the small state files as they are (needs, food and stashes, recordings, maps, built pieces, broken walls, positions),
//   - how long every growing log is (decisions, actions, events, each agent's memory), how many turns each conversation
//     holds, and the last transcript row,
//   - what the runtime keeps only in memory (see runtime.exportState), the world clock and the dice.
// Carrying on puts the state files back and cuts every log back to its recorded length, so whatever a stopped, half-played
// round wrote is gone and the run folder is exactly as it was when the last full round ended. Nothing is ever reset.
//
// The journal sits beside it: the replies of the round being played, kept as they arrive. They were paid for, so when that
// round is played again after a stop they are used as they are, and the model is not asked twice.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const VERSION = 1;

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
const readIf = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

// stateFiles: { name: path } small files saved whole. logs: paths of files that only grow. logDirs: folders whose *.jsonl
// files only grow (each agent's memory). conversationsDir: <agent>.json files with a "turns" list. transcriptFile: the SQLite
// transcript (rows only ever get added).
export function createCheckpointer({ file, stateFiles = {}, logs = [], logDirs = [], conversationsDir = null, transcriptFile = null, log = console.log }) {
  const prevFile = file.replace(/\.json$/, '') + '.prev.json';
  const allLogs = () => {
    const out = [...logs];
    for (const dir of logDirs) {
      try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) out.push(path.join(dir, f)); } catch { /* no such folder yet */ }
    }
    return [...new Set(out)];
  };
  const conversationFiles = () => {
    try { return fs.readdirSync(conversationsDir).filter((f) => f.endsWith('.json')).map((f) => path.join(conversationsDir, f)); } catch { return []; }
  };
  const transcriptMaxId = () => {
    if (!transcriptFile || !fs.existsSync(transcriptFile)) return 0;
    const db = new DatabaseSync(transcriptFile, { readOnly: true });
    try { return Number(db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM entries').get().n); } catch { return 0; } finally { db.close(); }
  };

  // facts: { round, launch, simMs, dice, runtime } from the caller. The caller has already flushed every log and saved
  // every state file; this only reads what is on disk.
  function save(facts) {
    const data = {
      v: VERSION, savedAt: Date.now(), ...facts,
      files: Object.fromEntries(Object.entries(stateFiles).map(([name, p]) => [name, readIf(p)])),
      sizes: Object.fromEntries(allLogs().map((p) => [p, sizeOf(p)])),
      conversations: Object.fromEntries(conversationFiles().map((p) => {
        let turns = 0;
        try { turns = JSON.parse(fs.readFileSync(p, 'utf8')).turns?.length ?? 0; } catch { /* unreadable: treated as empty */ }
        return [path.basename(p), turns];
      })),
      transcriptMaxId: transcriptMaxId(),
    };
    try { if (fs.existsSync(file)) fs.copyFileSync(file, prevFile); } catch { /* the older copy is only a spare */ }
    writeAtomic(file, JSON.stringify(data));
    return data;
  }

  function load() {
    for (const f of [file, prevFile]) {
      try {
        const data = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (data && data.v === VERSION && Number.isInteger(data.round)) { if (f === prevFile) log(`[checkpoint] ${path.basename(file)} is unreadable; using the one before it (round ${data.round})`); return data; }
      } catch { /* try the spare */ }
    }
    return null;
  }

  // Puts the run folder back to how it was when `data` was saved. Returns what it had to undo (for the log).
  function restore(data) {
    const undone = { filesRestored: 0, logsCut: 0, bytesCut: 0, turnsCut: 0, transcriptRowsCut: 0 };
    for (const [name, p] of Object.entries(stateFiles)) {
      const text = data.files?.[name];
      if (typeof text === 'string') { fs.mkdirSync(path.dirname(p), { recursive: true }); writeAtomic(p, text); undone.filesRestored++; } else if (fs.existsSync(p)) fs.rmSync(p, { force: true });   // it did not exist then
    }
    for (const p of allLogs()) {
      const then = data.sizes?.[p] ?? 0, cur = sizeOf(p);
      if (cur > then) { fs.truncateSync(p, then); undone.logsCut++; undone.bytesCut += cur - then; }
    }
    for (const p of conversationFiles()) {
      const then = data.conversations?.[path.basename(p)] ?? 0;
      try {
        const c = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (Array.isArray(c.turns) && c.turns.length > then) { undone.turnsCut += c.turns.length - then; c.turns = c.turns.slice(0, then); writeAtomic(p, JSON.stringify(c)); }
      } catch { /* unreadable: left alone */ }
    }
    if (transcriptFile && fs.existsSync(transcriptFile)) {
      const db = new DatabaseSync(transcriptFile);
      try {
        const n = Number(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE id > ?').get(data.transcriptMaxId ?? 0).n);
        if (n > 0) {
          db.prepare('DELETE FROM entries WHERE id > ?').run(data.transcriptMaxId ?? 0);
          db.exec("INSERT INTO entries_fts(entries_fts) VALUES('rebuild')");   // the search index follows the rows
          undone.transcriptRowsCut = n;
        }
      } catch (e) { log(`[checkpoint] transcript not trimmed: ${e.message}`); } finally { db.close(); }
    }
    return undone;
  }

  return { save, load, restore, file };
}

// The replies of the round now being played, by agent. One round at a time: starting a later round empties it.
export function createJournal({ file }) {
  let state = { round: 0, entries: {} };
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j && Number.isInteger(j.round) && j.entries) state = j; } catch { /* none yet */ }
  return {
    get: (round, agent) => (state.round === round ? state.entries[agent] ?? null : null),
    put(round, agent, result) {
      if (state.round !== round) state = { round, entries: {} };
      state.entries[agent] = result;
      writeAtomic(file, JSON.stringify(state));
    },
    round: () => state.round,
    agents: () => Object.keys(state.entries),
  };
}
