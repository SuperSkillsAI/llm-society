// Operator API under /api/ops/: the controls the operator page (/ops.html) uses. Everything here
// is behind the operator token, checked before any request body is read.
import crypto from 'node:crypto';
import { DECISION_PRESETS } from '../config.js';
import { readJsonBody } from '../http.js';

const PREFIX = '/api/ops/';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const PRESET_NAMES = ['lively', 'normal', 'economy'];
const SPEED_KEYS = ['hungerEmptyS', 'thirstEmptyS', 'energyEmptyS'];
const SPEED_MIN_S = 60;
const SAMPLE_GAP_MS = 60 * 1000;     // one spend sample at most this often
const SAMPLE_WINDOW_MS = 60 * 60 * 1000; // rate is measured over the last hour of samples

function sendJson(res, status, body) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// Constant-time comparison. Different lengths are rejected up front, because timingSafeEqual
// throws on unequal buffers.
function tokenMatches(given, expected) {
  if (!given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The Authorization header wins; ?token= is the fallback for links opened in a browser.
function presentedToken(req, url) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers?.authorization ?? '');
  if (m) return m[1].trim();
  return url.searchParams.get('token');
}

const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function createOpsHandler({ runtime, files, services, spend, scheduler, transcript = null, token, now = Date.now, log = console.error }) {
  // Spend samples for the hourly rate: at most one per minute, kept for the last hour.
  const samples = [];

  function recordSample(total) {
    const t = now();
    const last = samples[samples.length - 1];
    if (!last || t - last.t >= SAMPLE_GAP_MS) samples.push({ t, total });
    while (samples.length && samples[0].t < t - SAMPLE_WINDOW_MS) samples.shift();
  }

  function ratePerHourUsd() {
    if (samples.length < 2) return 0;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const spanMs = last.t - first.t;
    if (spanMs <= 0) return 0;
    // Clamped at zero: the daily total resets at 00:00 UTC, which would otherwise show a negative rate.
    return Math.max(0, (last.total - first.total) / (spanMs / 3600000));
  }

  function note(kind, text, data, agent = null) {
    if (!transcript) return;
    try {
      transcript.add({ kind, agent, text, data });
    } catch (err) {
      log(`[ops] transcript write failed: ${err.message}`);
    }
  }

  function getState() {
    const snap = spend.snapshot();
    recordSample(snap.totalUsd);
    const ops = runtime.opsState();
    return {
      t: now(),
      paused: runtime.isPaused(),
      preset: runtime.getPreset(),
      presets: DECISION_PRESETS,
      spend: { ...snap, ratePerHourUsd: ratePerHourUsd() },
      needSpeeds: services.needs.toJSON().speeds,
      context: files.readWorldContext(),
      agents: ops.agents,
    };
  }

  // Each POST route reads its JSON body, validates it and returns { status, body }.
  async function postPause(req) {
    const body = await readJsonBody(req);
    if (typeof body.paused !== 'boolean') return { status: 400, body: { ok: false, error: 'paused must be true or false' } };
    if (body.paused) runtime.pause();
    else runtime.resume();
    note('setting_edit', 'paused set', { paused: body.paused });
    return { status: 200, body: { ok: true } };
  }

  async function postPreset(req) {
    const body = await readJsonBody(req);
    if (!PRESET_NAMES.includes(body.preset)) {
      return { status: 400, body: { ok: false, error: 'preset must be lively, normal or economy' } };
    }
    runtime.setPreset(body.preset);
    note('setting_edit', 'preset set', { preset: body.preset });
    return { status: 200, body: { ok: true } };
  }

  async function postMission(req) {
    const body = await readJsonBody(req);
    const result = await files.setMission(body.name, body.text);
    if (!result?.ok) return { status: 400, body: { ok: false, error: result?.error ?? 'could not save the mission' } };
    // The transcript keeps the length only: the mission text is secret.
    note('mission_edit', `${body.name} edited`, { name: body.name, length: body.text.length }, body.name);
    return { status: 200, body: { ok: true } };
  }

  async function postContext(req) {
    const body = await readJsonBody(req);
    const result = await files.setContext(body.text);
    if (!result?.ok) return { status: 400, body: { ok: false, error: result?.error ?? 'could not save the world context' } };
    note('mission_edit', 'world context edited', { name: null, length: body.text.length });
    return { status: 200, body: { ok: true } };
  }

  async function postSpeeds(req) {
    const body = await readJsonBody(req);
    const obj = {};
    for (const key of SPEED_KEYS) {
      if (body[key] === undefined) continue;
      if (!isFiniteNum(body[key]) || body[key] < SPEED_MIN_S) {
        return { status: 400, body: { ok: false, error: 'speeds out of range' } };
      }
      obj[key] = body[key];
    }
    if (body.foodRestore !== undefined) {
      if (!isFiniteNum(body.foodRestore) || body.foodRestore <= 0 || body.foodRestore > 1) {
        return { status: 400, body: { ok: false, error: 'speeds out of range' } };
      }
      obj.foodRestore = body.foodRestore;
    }
    services.needs.setSpeeds(obj);
    note('setting_edit', 'speeds set', obj);
    return { status: 200, body: { ok: true } };
  }

  async function postSpendLimit(req) {
    const body = await readJsonBody(req);
    if (!isFiniteNum(body.usd) || body.usd <= 0) {
      return { status: 400, body: { ok: false, error: 'usd must be a positive number' } };
    }
    spend.setLimit(body.usd);
    note('setting_edit', 'spend limit set', { usd: body.usd });
    return { status: 200, body: { ok: true } };
  }

  const ROUTES = {
    '/api/ops/state': { GET: null },
    '/api/ops/pause': { POST: postPause },
    '/api/ops/preset': { POST: postPreset },
    '/api/ops/mission': { POST: postMission },
    '/api/ops/context': { POST: postContext },
    '/api/ops/speeds': { POST: postSpeeds },
    '/api/ops/spend-limit': { POST: postSpendLimit },
  };

  return async function handle(req, res, url) {
    if (!url.pathname.startsWith(PREFIX)) return false;

    // Preflight requests carry no credentials, so they are answered before the auth check.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return true;
    }
    if (!token) {
      sendJson(res, 503, { error: 'operator api disabled: no operator token set' });
      return true;
    }
    if (!tokenMatches(presentedToken(req, url), token)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }

    const route = ROUTES[url.pathname];
    if (!route) {
      sendJson(res, 404, { error: 'not found' });
      return true;
    }
    const handler = route[req.method];
    if (handler === undefined) {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }

    try {
      if (url.pathname === '/api/ops/state') {
        sendJson(res, 200, getState());
        return true;
      }
      const out = await handler(req);
      sendJson(res, out.status, out.body);
    } catch (err) {
      if (err.message === 'body too large' || err.message === 'bad json' || err.message === 'body must be a JSON object') {
        sendJson(res, 400, { ok: false, error: err.message });
      } else {
        log(`[ops] ${url.pathname} failed: ${err.message}`);
        sendJson(res, 500, { error: 'internal error' });
      }
    }
    return true;
  };
}
