// SQLite transcript store for the society simulation. Every perception, decision, say, action
// result and world event lands here so the operator can search, filter and export it later.
// Uses Node's built-in node:sqlite (no dependency). Writes are batched in memory and flushed in
// one transaction, because the simulation adds many small rows per tick.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TRANSCRIPT_DB } from '../config.js';

export const KINDS = [
  'perception', 'prompt', 'thinking', 'raw_reply', 'decision', 'say', 'action_start', 'action_result',
  'need_change', 'map_discovery', 'recording_made', 'recording_shown', 'build', 'destroy', 'gate',
  'claim', 'stash', 'theft', 'model_error', 'stub_fallback', 'setting_edit', 'mission_edit', 'spend', 'event',
];

const KIND_SET = new Set(KINDS);
// Flush after this many buffered rows even if the timer has not fired yet, so memory stays bounded.
const BATCH_SIZE = 200;
// Oversized payloads (huge prompts, big raw replies) are replaced rather than bloating the file.
const MAX_DATA_CHARS = 2_000_000;
const TRUNCATED_JSON = '{"truncated":true}';
const EXPORT_PAGE = 1000;
const EXPORT_CAP = 100_000;

const SCHEMA = `
PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, kind TEXT NOT NULL, agent TEXT, place TEXT, text TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS idx_entries_t ON entries(t, id);
CREATE INDEX IF NOT EXISTS idx_entries_agent ON entries(agent, t);
CREATE INDEX IF NOT EXISTS idx_entries_kind ON entries(kind, t);
CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(text, agent, kind, content='entries', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN INSERT INTO entries_fts(rowid, text, agent, kind) VALUES (new.id, new.text, new.agent, new.kind); END;
`;

const SELECT_COLS = 'id, t, kind, agent, place, text, data';

// Accepts an array, a comma-separated string, or nothing.
function asList(v) {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

// Finite number or null. Empty strings are "absent", not zero.
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Turns free text into a safe FTS5 query: each word keeps only letters, digits and underscore,
// is quoted, and the words are joined with a space (FTS5 treats that as AND). Nothing user-typed
// reaches the query syntax, so hostile input cannot break the MATCH.
function ftsQuery(text) {
  if (text === null || text === undefined) return null;
  const words = String(text)
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}_]/gu, ''))
    .filter(Boolean);
  return words.length ? words.map((w) => `"${w}"`).join(' ') : null;
}

function parseData(s) {
  try {
    return JSON.parse(s) ?? {};
  } catch {
    return {};
  }
}

function toEntry(row) {
  return {
    id: row.id,
    t: row.t,
    kind: row.kind,
    agent: row.agent ?? null,
    place: row.place ?? null,
    text: row.text,
    data: parseData(row.data),
  };
}

export function createTranscript({ file = TRANSCRIPT_DB, now = Date.now, flushMs = 100 } = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  const insertStmt = db.prepare('INSERT INTO entries (id,t,kind,agent,place,text,data) VALUES (?,?,?,?,?,?,?)');
  let nextId = Number(db.prepare('SELECT COALESCE(MAX(id),0)+1 AS n FROM entries').get().n);

  let buffer = [];
  let timer = null;
  let closed = false;

  // Writes every buffered row in one transaction. A failed batch is dropped on purpose: the
  // transcript is a record of the run, and blocking the simulation loop on a disk error is worse.
  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (buffer.length === 0) return;
    const rows = buffer;
    buffer = [];
    try {
      db.exec('BEGIN');
      for (const r of rows) insertStmt.run(r.id, r.t, r.kind, r.agent, r.place, r.text, r.json);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // no transaction was open; nothing to undo
      }
      console.error('[transcript] flush failed:', err.message);
    }
  }

  function add({ t = now(), kind, agent = null, place = null, text = '', data = {} } = {}) {
    if (closed) throw new Error('transcript is closed');
    if (!KIND_SET.has(kind)) throw new Error(`unknown transcript kind "${kind}"`);
    let json = JSON.stringify(data ?? {}) ?? '{}';
    if (json.length > MAX_DATA_CHARS) json = TRUNCATED_JSON;
    const id = nextId++;
    buffer.push({
      id,
      t,
      kind,
      agent: agent === null || agent === undefined ? null : String(agent),
      place: place === null || place === undefined ? null : String(place),
      text: String(text ?? ''),
      json,
    });
    if (buffer.length >= BATCH_SIZE) {
      flush();
    } else if (!timer) {
      timer = setTimeout(flush, flushMs);
      timer.unref();
    }
    return id;
  }

  function query({
    agents,
    kinds,
    from,
    to,
    text,
    place,
    limit = 200,
    after = null,
    before = null,
    order = 'asc',
  } = {}) {
    flush();
    const where = [];
    const params = [];

    const agentList = asList(agents);
    if (agentList.length) {
      where.push(`agent IN (${agentList.map(() => '?').join(',')})`);
      params.push(...agentList);
    }

    // Unknown kinds are ignored. If the caller asked only for unknown kinds, nothing can match.
    const kindList = asList(kinds);
    if (kindList.length) {
      const valid = kindList.filter((k) => KIND_SET.has(k));
      if (valid.length) {
        where.push(`kind IN (${valid.map(() => '?').join(',')})`);
        params.push(...valid);
      } else {
        where.push('1 = 0');
      }
    }

    const f = num(from);
    if (f !== null) {
      where.push('t >= ?');
      params.push(f);
    }
    const tt = num(to);
    if (tt !== null) {
      where.push('t <= ?');
      params.push(tt);
    }
    if (place !== null && place !== undefined && place !== '') {
      where.push('place = ?');
      params.push(String(place));
    }
    const a = num(after);
    if (a !== null) {
      where.push('id > ?');
      params.push(a);
    }
    const b = num(before);
    if (b !== null) {
      where.push('id < ?');
      params.push(b);
    }

    const match = ftsQuery(text);
    if (match !== null) {
      where.push('id IN (SELECT rowid FROM entries_fts WHERE entries_fts MATCH ?)');
      params.push(match);
    }

    const requested = num(limit);
    const lim = Math.min(1000, Math.max(1, Math.floor(requested ?? 200)));
    const dir = order === 'desc' ? 'DESC' : 'ASC';
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `SELECT ${SELECT_COLS} FROM entries ${whereSql} ORDER BY t ${dir}, id ${dir} LIMIT ?`;
    params.push(lim + 1);

    const rows = db.prepare(sql).all(...params);
    let next = null;
    if (rows.length > lim) {
      rows.length = lim;
      next = rows[rows.length - 1].id;
    }
    return { entries: rows.map(toEntry), next };
  }

  function get(id) {
    flush();
    const n = num(id);
    if (n === null) return null;
    const row = db.prepare(`SELECT ${SELECT_COLS} FROM entries WHERE id = ?`).get(n);
    return row ? toEntry(row) : null;
  }

  function stats() {
    flush();
    const tot = db.prepare('SELECT COUNT(*) AS count, MIN(t) AS firstT, MAX(t) AS lastT FROM entries').get();
    const perKind = {};
    for (const r of db.prepare('SELECT kind, COUNT(*) AS n FROM entries GROUP BY kind').all()) {
      perKind[r.kind] = Number(r.n);
    }
    return {
      count: Number(tot.count),
      firstT: tot.firstT ?? null,
      lastT: tot.lastT ?? null,
      perKind,
    };
  }

  // Pages through query() with the cursor that matches the sort direction, up to EXPORT_CAP rows.
  function exportEntries(filter = {}, format = 'text') {
    const entries = [];
    const cursorKey = filter.order === 'desc' ? 'before' : 'after';
    let opts = { ...filter, limit: EXPORT_PAGE };
    for (;;) {
      const page = query(opts);
      for (const e of page.entries) {
        if (entries.length >= EXPORT_CAP) break;
        entries.push(e);
      }
      if (page.next === null || entries.length >= EXPORT_CAP) break;
      opts = { ...filter, limit: EXPORT_PAGE, [cursorKey]: page.next };
    }
    if (format === 'json') return JSON.stringify(entries, null, 2);
    const lines = entries.map(
      (e) =>
        `${new Date(e.t).toISOString()} [${e.kind}] ${e.agent ?? '-'}: ${e.text.replace(/\s*\n\s*/g, ' ⏎ ')}`,
    );
    return lines.length ? `${lines.join('\n')}\n` : '';
  }

  function watchTarget(entry) {
    return { t: entry.t, agent: entry.agent ?? null };
  }

  function close() {
    if (closed) return;
    flush();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    closed = true;
    db.close();
  }

  return { add, flush, query, get, stats, export: exportEntries, watchTarget, close };
}
