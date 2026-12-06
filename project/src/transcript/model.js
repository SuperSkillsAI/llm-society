// Pure helpers for the transcript viewer: URLs, one-line summaries, merging and grouping.
// No DOM and no fetch, so test/transcriptModel.test.js can run them in Node. The API client
// (api.js) and the page (view.js) build on these.

export const KINDS = [
  'perception', 'prompt', 'thinking', 'raw_reply', 'decision', 'say', 'action_start', 'action_result',
  'need_change', 'map_discovery', 'recording_made', 'recording_shown', 'build', 'destroy', 'gate', 'claim',
  'stash', 'theft', 'model_error', 'stub_fallback', 'setting_edit', 'mission_edit', 'spend', 'event',
];

// These are long and noisy, so their <details> start closed.
export const COLLAPSED_BY_DEFAULT = ['perception', 'prompt', 'thinking', 'raw_reply'];

const DEFAULT_HTTP_BASE = 'http://127.0.0.1:5191';
const QUERY_KEYS = ['agents', 'kinds', 'place', 'from', 'to', 'text', 'limit', 'after', 'before', 'order'];

const CLASS_OF = {
  perception: 'brain', prompt: 'brain', thinking: 'brain', raw_reply: 'brain', decision: 'brain',
  model_error: 'brain', stub_fallback: 'brain',
  say: 'speech',
  action_start: 'action', action_result: 'action', build: 'action', destroy: 'action', gate: 'action',
  claim: 'action', stash: 'action', theft: 'action',
  need_change: 'state', map_discovery: 'state', recording_made: 'state', recording_shown: 'state', spend: 'state',
  setting_edit: 'admin', mission_edit: 'admin',
  event: 'event',
};

const KIND_LABEL = {
  perception: 'saw',
  prompt: 'was given the prompt',
  thinking: 'thought',
  raw_reply: 'raw reply',
};

// 'wss://x.fly.dev' -> 'https://x.fly.dev'; 'ws://127.0.0.1:5191' -> 'http://127.0.0.1:5191'.
export function apiBaseFromWs(wsUrl) {
  if (!wsUrl) return DEFAULT_HTTP_BASE;
  if (wsUrl.startsWith('wss://')) return 'https://' + wsUrl.slice('wss://'.length);
  if (wsUrl.startsWith('ws://')) return 'http://' + wsUrl.slice('ws://'.length);
  return wsUrl;
}

// Empty values are left out, arrays are joined with commas, and the keys always come out in
// the same order so the URLs are stable (handy for tests and for caching).
export function buildQuery(filters = {}) {
  const params = new URLSearchParams();
  for (const key of QUERY_KEYS) {
    let value = filters[key];
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      params.set(key, value.join(','));
      continue;
    }
    if (typeof value === 'string') {
      value = value.trim();
      if (value === '') continue;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    params.set(key, String(value));
  }
  return params.toString();
}

// Link that opens the replay (the world viewer) at the moment of an entry, camera on its agent.
export function watchUrl(entry, base = '') {
  const agent = entry.agent == null || entry.agent === '' ? '' : `&agent=${encodeURIComponent(entry.agent)}`;
  return `${base}/?replay=${entry.t}${agent}`;
}

// Collapse whitespace into one paragraph. Never cut: a decision's reason and a robot's words show in full
// (the page wraps long lines). Long context entries (prompt, perception…) are summarised by length instead.
function fitOneLine(line) {
  return String(line).replace(/\s+/g, ' ').trim();
}

// One plain-text line describing an entry. Missing data keys fall back to plain wording.
export function summarize(entry) {
  const data = entry.data ?? {};
  const text = String(entry.text ?? '');
  const who = entry.agent ?? '-';
  let line;
  switch (entry.kind) {
    case 'decision':
      line = `${who}: ${data.goal ?? data.action?.name ?? 'decided'}${data.reason ? ' — ' + data.reason : ''}`;
      break;
    case 'say':
      line = `${who} said: "${text}"`;
      break;
    case 'action_result':
      line = `${who}: ${text}`;
      break;
    case 'need_change':
      line = text;
      break;
    case 'perception':
    case 'prompt':
    case 'thinking':
    case 'raw_reply':
      line = `${KIND_LABEL[entry.kind]} (${text.length} characters)`;
      break;
    default:
      line = text || String(entry.kind);
  }
  return fitOneLine(line);
}

// Colour family for a kind. Unknown kinds fall into 'event' so new server kinds still show up.
export function kindClass(kind) {
  return Object.hasOwn(CLASS_OF, kind) ? CLASS_OF[kind] : 'event';
}

// Union of two entry lists keyed by id (incoming wins), ordered by time then id. Inputs are not
// changed, so the caller can keep using the old array.
export function mergeEntries(existing = [], incoming = []) {
  const byId = new Map();
  for (const entry of existing ?? []) if (entry) byId.set(entry.id, entry);
  for (const entry of incoming ?? []) if (entry) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => a.t - b.t || a.id - b.id);
}

// Split entries into one list per selected agent, plus a 'world' list for agent-less entries.
// No agents selected means no columns at all.
export function columnsFor(entries = [], agents = []) {
  const columns = {};
  if (!agents || agents.length === 0) return columns;
  for (const name of agents) columns[name] = [];
  columns.world = [];
  for (const entry of entries ?? []) {
    if (entry.agent == null) columns.world.push(entry);
    else if (Object.hasOwn(columns, entry.agent)) columns[entry.agent].push(entry);
  }
  return columns;
}

// Time of day in UTC, e.g. 12:34:56.789.
export function formatTime(t) {
  return new Date(t).toISOString().slice(11, 23);
}
