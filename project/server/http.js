// One HTTP listener for the whole world server: the websocket shares its port (see net/wsServer.js).
// The router answers CORS preflights and /healthz itself, then gives the request to each handler in
// order until one of them takes it. Handlers have the shape (req, res, url) => Promise<boolean>.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

function sendJson(res, status, body, extra = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...extra });
  res.end(text);
}

export function createHttpRouter({ handlers = [], healthz = () => ({}), log = console.error } = {}) {
  return async function router(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://x');
    } catch {
      sendJson(res, 400, { error: 'bad request' });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (url.pathname === '/healthz' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, t: Date.now(), ...healthz() }, { 'Cache-Control': 'no-store' });
      return;
    }

    for (const h of handlers) {
      try {
        if (await h(req, res, url)) return;
      } catch (err) {
        // The client gets a generic message; the detail goes to the server log only.
        log(`[http] handler failed for ${req.method} ${url.pathname}: ${err?.message ?? err}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
        else res.end();
        return;
      }
    }

    sendJson(res, 404, { error: 'not found' });
  };
}

// Reads a request body as JSON. Past maxBytes the promise rejects with 'body too large' while the
// rest of the body is still drained, so the client sees the 400 instead of a reset connection.
export function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        chunks.length = 0;
        reject(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new Error('bad json'));
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new Error('body must be a JSON object'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}
