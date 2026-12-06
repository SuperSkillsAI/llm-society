// Per-agent private memory + observer log, built on top of the
// agent_infrastructure stubs. Minecraft-free: no mineflayer/prismarine
// imports allowed here — this is shared by the Minecraft bot and the
// combined-world server.
//
// Two strictly separate stores per agent:
//   - perspective memory (perspectiveDir/<agentId>.jsonl): first-person,
//     subjective. This is the ONLY thing recall()/any prompt builder reads.
//   - observer log (observerDir/<agentId>.jsonl): omniscient telemetry for
//     human/forensic use. Write-only from the bot's point of view — never
//     read by recall() or anything that builds a prompt.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  recordPerspectiveMemory,
  appendObserverLog,
} from "../agent_infrastructure/stubs/index.js";

const DEFAULT_PERSPECTIVE_DIR = () =>
  process.env.AGENT_MEMORY_DIR ||
  fileURLToPath(new URL("../agent_infrastructure/perspective_memories", import.meta.url));

const DEFAULT_OBSERVER_DIR = () =>
  process.env.OBSERVER_LOG_DIR ||
  fileURLToPath(new URL("../agent_infrastructure/observer_logs", import.meta.url));

// estimateTokens: cheap, deterministic proxy for token count. No tokenizer
// dependency — ceil(chars/4) is good enough for budgeting a prompt block.
export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

// The most-recent memories are always candidates (ahead of older, merely
// keyword-relevant ones) before the token budget decides what actually fits.
const RECENT_POOL_SIZE = 10;
// One runaway summary must not eat the whole prompt budget.
const MAX_SUMMARY_CHARS = 400;
// The perspective file only grows, and recall() runs every few seconds per
// agent, so recall only ever reads the last TAIL_BYTES of it (the full file
// stays on disk). Cost per recall is therefore constant, not O(history).
const TAIL_BYTES = 1024 * 1024;
// Newest memories that get budget before any keyword-relevant older ones, so
// repeated old decisions can't crowd out what just happened. Capped at half
// the token budget so a few long lines can't starve the relevant ones.
const RECENT_RESERVE = 5;

// Reads the trailing window of a JSONL file as parsed records, in file order.
// Drops the (possibly cut-off) first line when the window doesn't start at 0,
// and skips unparseable lines (e.g. a write still in flight).
async function readTailRecords(filePath, maxBytes) {
  let fh;
  try {
    fh = await fs.open(filePath, "r");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  try {
    const { size } = await fh.stat();
    if (size === 0) return [];
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, start + off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    let lines = buf.subarray(0, off).toString("utf8").split("\n");
    if (start > 0) lines = lines.slice(1);
    const out = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t));
      } catch {
        // corrupted or partial line
      }
    }
    return out;
  } finally {
    await fh.close();
  }
}

const STOPWORDS = new Set([
  "the", "and", "for", "you", "your", "that", "this", "with", "have", "are",
  "was", "were", "not", "but", "can", "has", "had", "from", "its", "our",
  "his", "her", "she", "him", "they", "them", "what", "when", "where",
  "who", "how", "why", "null", "undefined",
]);

// Underscore stays inside a token so "Agent_2" is one word and does not
// match "Agent_20" (we compare whole tokens, not substrings).
function tokens(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

function relevanceScore(record, queryWords) {
  if (queryWords.length === 0) return 0;
  const hay = new Set([
    ...tokens(record.summary),
    ...(Array.isArray(record.tags) ? record.tags.flatMap((t) => tokens(t)) : []),
  ]);
  let score = 0;
  for (const w of queryWords) if (hay.has(w)) score++;
  return score;
}

function formatLine(record) {
  const iso = record.timestamp || new Date(0).toISOString();
  let summary = String(record.summary ?? "").replace(/\s+/g, " ").trim();
  if (summary.length > MAX_SUMMARY_CHARS) summary = summary.slice(0, MAX_SUMMARY_CHARS - 1) + "…";
  return `- [${iso}] ${summary}`;
}

// One write chain per file path, shared by every memory instance in this
// process, so two instances for the same agent still never interleave lines.
const queues = new Map();
function enqueue(key, fn) {
  const prev = queues.get(key) || Promise.resolve();
  const result = prev.then(fn);
  // The stored tail never rejects, so one failed write can't poison later ones.
  const tail = result.then(() => undefined, () => undefined);
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}

// createAgentMemory: one of these per agent. All I/O errors are logged and
// swallowed: memory must never crash the bot.
export function createAgentMemory({
  agentId,
  perspectiveDir = DEFAULT_PERSPECTIVE_DIR(),
  observerDir = DEFAULT_OBSERVER_DIR(),
  maxPromptTokens = 800,
} = {}) {
  if (!agentId || typeof agentId !== "string") {
    throw new TypeError("createAgentMemory requires a string agentId");
  }

  async function remember(entry) {
    try {
      const record = {};
      for (const [k, v] of Object.entries(entry || {})) if (v !== undefined) record[k] = v;
      record.summary = String(record.summary ?? "");
      record.timestamp = record.timestamp || new Date().toISOString();
      await enqueue(path.join(perspectiveDir, `${agentId}.jsonl`), async () => {
        await fs.mkdir(perspectiveDir, { recursive: true });
        await recordPerspectiveMemory(agentId, record, { baseDir: perspectiveDir });
      });
    } catch (e) {
      console.error(`[memory] ${agentId} remember() failed:`, e.message);
    }
  }

  async function recall({ query = "", maxTokens = maxPromptTokens } = {}) {
    try {
      if (!(maxTokens > 0)) return "";
      // File order = write order; the stub's "recency" sort mixes tick and
      // wall-clock values, which misorders entries when only some have ticks.
      const rows = await readTailRecords(
        path.join(perspectiveDir, `${agentId}.jsonl`),
        TAIL_BYTES
      );
      if (!rows.length) return "";

      const entries = rows.map((rec, idx) => ({
        rec,
        idx,
        t: Date.parse(rec.timestamp) || 0,
      }));
      const byAge = (a, b) => a.t - b.t || a.idx - b.idx; // oldest first
      const chrono = [...entries].sort(byAge);

      const queryWords = [...new Set(tokens(query))];
      const recent = chrono.slice(-RECENT_POOL_SIZE).reverse(); // newest first
      const recentSet = new Set(recent);
      const relevant = chrono
        .filter((e) => !recentSet.has(e))
        .map((e) => ({ e, score: relevanceScore(e.rec, queryWords) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || b.e.t - a.e.t || b.e.idx - a.e.idx)
        .map((x) => x.e);

      // Budget priority: (1) the newest few memories, (2) query-relevant older
      // ones by score, (3) the rest of the recent pool, newest first. Output
      // is re-sorted oldest first below.
      const seen = new Set();
      const picked = [];
      let chars = 0;
      const tryAdd = (e, capTokens) => {
        const key = e.rec.memory_id || `idx_${e.idx}`;
        if (seen.has(key)) return;
        const line = formatLine(e.rec);
        const next = chars + (picked.length ? 1 : 0) + line.length; // +1 for "\n"
        if (Math.ceil(next / 4) > capTokens) return;
        seen.add(key);
        chars = next;
        picked.push({ e, line });
      };
      for (const e of recent.slice(0, RECENT_RESERVE)) tryAdd(e, maxTokens / 2);
      for (const e of relevant) tryAdd(e, maxTokens);
      for (const e of recent) tryAdd(e, maxTokens);
      picked.sort((a, b) => byAge(a.e, b.e));
      return picked.map((p) => p.line).join("\n");
    } catch (e) {
      console.error(`[memory] ${agentId} recall() failed:`, e.message);
      return "";
    }
  }

  // Write-only: nothing in this module (or any prompt builder) reads the
  // observer log back.
  async function observe(record) {
    try {
      await enqueue(path.join(observerDir, `${agentId}.jsonl`), async () => {
        await fs.mkdir(observerDir, { recursive: true });
        await appendObserverLog(agentId, record, { baseDir: observerDir });
      });
    } catch (e) {
      console.error(`[memory] ${agentId} observe() failed:`, e.message);
    }
  }

  return { agentId, remember, recall, observe };
}
