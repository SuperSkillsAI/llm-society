// Browser client for the operator API (/api/ops/*). It reuses the transcript client's config
// (base URL and operator token), so the token is entered once for both pages.
import { getConfig } from '../transcript/api.js';
import { buildPost } from './opsModel.js';

const UNAUTHORIZED = 'unauthorized: open this page with ?token=<operator token> once';

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null; // not JSON (for example a proxy error page)
  }
}

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

// GET /api/ops/state -> the state object described in 00-INTERFACES.md section L.
export async function fetchState() {
  const { base, token } = getConfig();
  const res = await fetch(`${base}/api/ops/state`, { headers: authHeaders(token) });
  if (res.status === 401) throw new Error(UNAUTHORIZED);
  const json = await readJson(res);
  if (!res.ok) throw new Error(json?.error || `server said ${res.status}`);
  return json;
}

// One control's POST. kind and value go through buildPost() in opsModel.js.
export async function post(kind, value) {
  const { path, body } = buildPost(kind, value);
  const { base, token } = getConfig();
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 401) throw new Error(UNAUTHORIZED);
  const json = await readJson(res);
  if (!res.ok || json?.ok === false) throw new Error(json?.error || `server said ${res.status}`);
  return json;
}
