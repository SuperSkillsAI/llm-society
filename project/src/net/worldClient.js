// Browser WebSocket client for the combined-world server (CW server contracts, worldClient.js
// [W4]). Auto-reconnects with capped exponential backoff; never queues outbound messages while
// disconnected (send() is a no-op until the socket is OPEN again); guards every incoming frame
// against bad JSON or an unexpected shape before it reaches a listener.
//
// DOM/browser-only (uses `WebSocket` and, for the `?world=` override, `location`) -- there is no
// pure part to export here, so viewer.test.js does not import this module directly. It covers the
// server's message shapes instead via worldView.js's routeWorldMessages() with a fake client.

const DEFAULT_URL = 'ws://127.0.0.1:5191';
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8000;

// Order: ?world= query, then the build-time VITE_WORLD_URL, then the caller's url, then the default.
// import.meta.env only exists under Vite, so it is read with optional chaining (Node has no env).
function resolveUrl(url) {
  let target = null;
  try {
    target = new URLSearchParams(location.search).get('world');
  } catch {
    /* no `location` (e.g. imported outside a browser) */
  }
  target = target || import.meta.env?.VITE_WORLD_URL || url || DEFAULT_URL;
  // An https page cannot open a plain ws:// socket to a remote host, so upgrade it to wss://.
  try {
    const local = /^ws:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(target);
    if (location.protocol === 'https:' && target.startsWith('ws://') && !local) {
      target = 'wss://' + target.slice('ws://'.length);
    }
  } catch {
    /* no `location`: keep the URL as it is */
  }
  return target;
}

// connectWorld({ url, role }) -> { on(type, fn) -> unsubscribe, send(msg), get connected, close() }.
// role 'viewer' (default) is a normal spectator; 'ghost' is the public watch-only camera, which the
// server never gives a presence to.
export function connectWorld({ url, role = 'viewer' } = {}) {
  const host = typeof location !== 'undefined' ? location.hostname : '127.0.0.1';
  const queryWorld = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('world') : null;
  const candidateUrls = queryWorld
    ? [resolveUrl(queryWorld)]
    : [
        `ws://${host}:5193`,
        resolveUrl(import.meta.env?.VITE_WORLD_URL || url || DEFAULT_URL),
      ];
  let urlIndex = 0;
  const listeners = new Map(); // type -> Set<fn>
  let ws = null;
  let closed = false;
  let connected = false;
  let backoff = MIN_BACKOFF_MS;
  let reconnectTimer = null;

  function emit(type, msg) {
    const set = listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(msg);
      } catch (err) {
        console.error('[worldClient] listener threw for', type, err);
      }
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, backoff);
    backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
  }

  function open() {
    if (closed) return;
    const target = candidateUrls[urlIndex % candidateUrls.length];
    try {
      ws = new WebSocket(target);
    } catch {
      urlIndex++;
      scheduleReconnect();
      return;
    }
    ws.addEventListener('open', () => {
      connected = true;
      backoff = MIN_BACKOFF_MS;
      send({ type: 'hello', role });
      emit('open', { target });
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return; // not JSON: drop it
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      emit(msg.type, msg);
    });
    ws.addEventListener('close', () => {
      const wasConnected = connected;
      connected = false;
      ws = null;
      if (!wasConnected) urlIndex++;
      if (wasConnected) emit('close', {});
      scheduleReconnect();
    });
    ws.addEventListener('error', () => {
      /* 'close' always follows a failed/dropped connection; nothing extra to do here */
    });
  }

  function send(msg) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return; // queue nothing while disconnected
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* dead socket; the pending 'close' event will trigger a reconnect */
    }
  }

  open();

  return {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type)?.delete(fn);
    },
    send,
    get connected() {
      return connected;
    },
    get target() {
      return candidateUrls[urlIndex % candidateUrls.length];
    },
    close() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      ws?.close();
    },
  };
}
