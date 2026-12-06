// HTTP routes for the transcript database. Every route needs the operator token, because the
// transcript holds secret missions and the full prompts the models were shown.
import crypto from 'node:crypto';

const PREFIX = '/api/transcript';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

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

function listParam(v) {
  if (!v) return undefined;
  const items = v.split(',').map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

// Non-numeric values are ignored rather than turned into errors.
function numParam(v) {
  if (v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function filterFrom(sp) {
  return {
    agents: listParam(sp.get('agents')),
    kinds: listParam(sp.get('kinds')),
    from: numParam(sp.get('from')),
    to: numParam(sp.get('to')),
    after: numParam(sp.get('after')),
    before: numParam(sp.get('before')),
    limit: numParam(sp.get('limit')),
    text: sp.get('text') ?? sp.get('q') ?? undefined,
    place: sp.get('place') ?? undefined,
    order: sp.get('order') ?? undefined,
  };
}

export function createTranscriptHandler({ transcript, token }) {
  return async function handle(req, res, url) {
    if (!url.pathname.startsWith(PREFIX)) return false;

    // Preflight requests carry no credentials, so they are answered before the auth check.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return true;
    }
    if (!token) {
      sendJson(res, 503, { error: 'transcript disabled: no operator token set' });
      return true;
    }
    if (!tokenMatches(presentedToken(req, url), token)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }

    const sub = url.pathname.slice(PREFIX.length);
    try {
      if (sub === '') {
        const { entries, next } = transcript.query(filterFrom(url.searchParams));
        sendJson(res, 200, { entries, next });
        return true;
      }
      if (sub === '/stats') {
        sendJson(res, 200, transcript.stats());
        return true;
      }
      const entryMatch = /^\/entry\/(\d+)$/.exec(sub);
      if (entryMatch) {
        const entry = transcript.get(Number(entryMatch[1]));
        if (entry) sendJson(res, 200, entry);
        else sendJson(res, 404, { error: 'no such entry' });
        return true;
      }
      if (sub === '/export') {
        const format = url.searchParams.get('format') || 'text';
        if (format !== 'text' && format !== 'json') {
          sendJson(res, 400, { error: 'format must be text or json' });
          return true;
        }
        const body = transcript.export(filterFrom(url.searchParams), format);
        const isJson = format === 'json';
        res.writeHead(200, {
          ...CORS,
          'Content-Type': isJson ? 'application/json' : 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="transcript.${isJson ? 'json' : 'txt'}"`,
        });
        res.end(body);
        return true;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      console.error('[transcript] request failed:', err.message);
      sendJson(res, 500, { error: 'internal error' });
    }
    return true;
  };
}
