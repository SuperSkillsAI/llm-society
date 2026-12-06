// HTTP handler for /replay/*: the chunk index, the chunk files and the open live file.
// Returns false for paths outside /replay/ so the caller can try its other handlers.
import fsp from 'node:fs/promises';
import path from 'node:path';

import { REPLAY_DIR } from '../config.js';

const CHUNK_PREFIX = '/replay/chunk/';
const CHUNK_NAME = /^chunk-\d+(-r\d+)?\.jsonl\.gz$/;
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' };
const TEXT = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' };

export function createReplayHandler({ dir = REPLAY_DIR, recorder = null, fallback = null, log = console.error } = {}) {
  // Missing file → null. Any other error is logged and treated as missing.
  async function readOptional(file) {
    try {
      return await fsp.readFile(file);
    } catch (err) {
      if (err.code !== 'ENOENT') log(`[replay] read failed for ${file}: ${err.message}`);
      return null;
    }
  }

  async function indexBody() {
    if (recorder) return JSON.stringify(recorder.getIndex());
    const raw = await readOptional(path.join(dir, 'index.json'));
    if (raw) {
      try {
        JSON.parse(raw.toString('utf8'));
        return raw.toString('utf8');
      } catch {
        // fall through to the empty index
      }
    }
    return JSON.stringify({ v: 1, chunks: [], live: null });
  }

  return async function handle(req, res, url) {
    // Classify by the raw request path. The URL parser folds ".." segments, which would hide
    // a bad chunk name such as chunk-1.jsonl.gz/../../x.
    const rawPath = (typeof req?.url === 'string' ? req.url : url.pathname).split('?')[0];
    if (!rawPath.startsWith('/replay/') && !url.pathname.startsWith('/replay/')) return false;

    const method = req?.method || 'GET';
    const head = method === 'HEAD';

    const send = (status, headers, body) => {
      res.statusCode = status;
      for (const [k, v] of Object.entries({ ...CORS, ...headers })) res.setHeader(k, v);
      if (body === undefined) {
        res.end();
        return;
      }
      res.setHeader('Content-Length', Buffer.byteLength(body));
      res.end(head ? undefined : body);
    };

    if (method === 'OPTIONS') {
      send(204, {});
      return true;
    }
    if (method !== 'GET' && !head) {
      send(405, { ...TEXT, Allow: 'GET, HEAD, OPTIONS' }, 'method not allowed');
      return true;
    }

    if (rawPath === '/replay/index.json') {
      send(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' }, await indexBody());
      return true;
    }

    if (rawPath.startsWith(CHUNK_PREFIX)) {
      const file = rawPath.slice(CHUNK_PREFIX.length);
      if (!CHUNK_NAME.test(file)) {
        send(400, TEXT, 'bad file name');
        return true;
      }
      let data = await readOptional(path.join(dir, file));
      if (data === null && typeof fallback === 'function') {
        try {
          const got = await fallback(file);
          if (Buffer.isBuffer(got)) data = got;
        } catch (err) {
          log(`[replay] fallback failed for ${file}: ${err.message}`);
        }
      }
      if (data === null) {
        send(404, TEXT, 'no such chunk');
      } else {
        // Chunk names never change once written, so browsers may cache them forever.
        send(200, {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'public, max-age=31536000, immutable',
        }, data);
      }
      return true;
    }

    if (rawPath === '/replay/live') {
      const data = await readOptional(path.join(dir, 'current.jsonl'));
      if (data === null) send(404, TEXT, 'not found');
      else send(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, data);
      return true;
    }

    send(404, TEXT, 'not found');
    return true;
  };
}
