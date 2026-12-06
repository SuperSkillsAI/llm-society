// Browser client for the transcript HTTP API (server order 04). It reads the page URL, storage
// and the Vite env, so each of those reads is wrapped in try/catch and the module can still be
// imported in Node for the checks.
import { apiBaseFromWs, buildQuery } from './model.js';

const DEFAULT_WORLD_WS = 'ws://127.0.0.1:5191';
const TOKEN_KEY = 'opsToken';

function pageSearch() {
  try {
    return globalThis.location?.search ?? '';
  } catch {
    return '';
  }
}

function storageGet(key) {
  try {
    return globalThis.localStorage?.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function storageSet(key, value) {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Private windows and blocked storage: the token then lasts for this page load only.
  }
}

function worldWsUrl(params) {
  let fromEnv = '';
  try {
    fromEnv = import.meta.env?.VITE_WORLD_URL ?? '';
  } catch {
    fromEnv = '';
  }
  return fromEnv || params.get('world') || DEFAULT_WORLD_WS;
}

// Where the API lives and which operator token to send. A ?token= value is remembered in
// localStorage so the next visit does not need it again.
export function getConfig() {
  const params = new URLSearchParams(pageSearch());
  const base = (params.get('api') || apiBaseFromWs(worldWsUrl(params))).replace(/\/+$/, '');
  const queryToken = params.get('token');
  let token;
  if (queryToken) {
    token = queryToken;
    storageSet(TOKEN_KEY, queryToken);
  } else {
    token = storageGet(TOKEN_KEY);
  }
  return { base, token };
}

async function getJson(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new Error('unauthorized: open this page with ?token=<operator token>');
  if (!res.ok) throw new Error(`server said ${res.status}`);
  return res.json();
}

// One page of entries. Returns { entries, next }; next is the id to pass as `before` or `after`
// for the following page, or null when there are no more.
export async function fetchEntries(filters = {}) {
  const { base, token } = getConfig();
  const body = await getJson(`${base}/api/transcript?${buildQuery(filters)}`, token);
  return {
    entries: Array.isArray(body?.entries) ? body.entries : [],
    next: body?.next ?? null,
  };
}

export async function fetchStats() {
  const { base, token } = getConfig();
  return getJson(`${base}/api/transcript/stats`, token);
}

// Plain link for downloading the export. Browsers cannot send the Authorization header on a
// navigation, so the token travels in the query string here.
export function exportUrl(filters = {}, format = 'text') {
  const { base, token } = getConfig();
  const query = buildQuery({ ...filters, limit: null, after: null, before: null });
  return `${base}/api/transcript/export?${query}&format=${format}&token=${encodeURIComponent(token)}`;
}
