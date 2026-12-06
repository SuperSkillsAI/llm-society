// WebSocket server for the headless world: viewers + the human player connect here. Protocol is
// plain JSON text frames (see CW server contracts, wsServer.js [W1]). Every incoming message is
// shape-checked before it touches world/runtime/structures; anything malformed is just dropped.
import { WebSocketServer } from 'ws';
import {
  GRID,
  LEVEL_SNAP,
  BUILD_SECONDS,
  DESTROY_SECONDS,
  DAMAGE_STAGES,
  PIECE_TYPES,
  PERCEPTION_RADIUS,
  TALK_RADIUS,
  CARRY_LIMIT,
  SNAPSHOT_HZ,
} from '../config.js';

const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

// Deterministic per-agent color so every viewer renders the same agent the same hue, without the
// server having to track a palette anywhere.
function colorFor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}, 65%, 55%)`;
}

const MAX_CHAT_LEN = 500;
const MAX_PAYLOAD = 64 * 1024; // 64 KiB: plenty for a JSON control frame, far short of allocating/parsing something huge
// Only accept connections claiming no Origin (non-browser clients: Node test clients, tools) or
// an http(s) origin on localhost/127.0.0.1. WebSockets ignore CORS, so any web page open in the
// user's browser could otherwise connect to this socket and drive the player/build/destroy/chat.
const ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
// Messages that act on the world on a viewer's behalf. Only the owner's local flow may send them.
const PLAYER_TYPES = new Set(['player', 'chat', 'build', 'damage']);
const RATE_WINDOW_MS = 1000;
const RATE_KILL_FACTOR = 5;   // a socket sending this many times the limit in one window is dropped

// "a.example, b.example" or ['a.example'] -> ['a.example', 'b.example']
function parseOrigins(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  return list.map((s) => String(s).trim()).filter(Boolean);
}

// startWorldServer({ port, world, runtime, structures, server, … }) -> { close() }. Also returns `port`
// (the actual bound port -- useful when `port: 0` asks the OS to pick one, e.g. in tests) and
// `ready`, a promise that resolves once the socket is actually listening. Neither is part of the
// fixed contract, but additive and harmless: main.js only ever calls close().
//
// With `server` (an http.Server) the websocket shares that server's port: the caller listens, and
// close() leaves the http server running. Without it the websocket listens on `port` itself, as before.
export function startWorldServer({
  port,
  world,
  runtime,
  structures,
  server = null,
  host = process.env.WORLD_HOST || '127.0.0.1', // never bind every interface by default (LAN-reachable player/build/chat control otherwise)
  allowedOrigins = process.env.WS_ALLOWED_ORIGINS,
  maxViewers = Number(process.env.MAX_VIEWERS) || 100,
  maxPerIp = Number(process.env.MAX_CONNECTIONS_PER_IP) || 5,
  maxMsgPerSec = 30,
  // Production (attach mode) keeps the owner's player/chat/build/damage off unless ALLOW_PLAYER=1.
  // The port-only form is the older test-facing mode, where those messages stay enabled by default.
  allowPlayer = server ? process.env.ALLOW_PLAYER === '1' : true,
  extraWelcome = () => ({}),
  resources = null,              // { get() } -> { foods, stashes, homes }, broadcast on change
  resourcesIntervalMs = 1000,
} = {}) {
  const origins = parseOrigins(allowedOrigins);
  const allowAnyOrigin = origins.includes('*');
  function originAllowed(origin) {
    if (!origin) return true;           // non-browser clients send no Origin
    if (ORIGIN_RE.test(origin)) return true;
    return allowAnyOrigin || origins.includes(origin);
  }

  const wss = new WebSocketServer(
    server
      ? { server, maxPayload: MAX_PAYLOAD, verifyClient: (info) => originAllowed(info.origin) }
      : { host, port, maxPayload: MAX_PAYLOAD, verifyClient: (info) => originAllowed(info.origin) },
  );
  const clients = new Set();
  const meta = new Map();        // ws -> { ip, role: 'viewer'|'ghost', count, windowStart, helloSeen }
  const ipCounts = new Map();    // ip -> open connections
  let playerSocket = null;
  const damaging = new Map(); // ws -> Set<target_id> of damage targets this socket has active, for cleanup on close
  // Declared here (not `const` further down where it's assigned) so the ready-rejection path
  // below can clear it: without that, a failed listen (e.g. EADDRINUSE) would still leave this
  // interval running forever with nothing ever listening, keeping the process alive with no way
  // for a caller to even reach `.close()` (main.js's `await wsServer.ready` throws before it ever
  // gets a `wsServer` to close).
  let snapshotInterval = null;
  let resourcesTimer = null;

  // Rejects (instead of hanging forever) when the listen itself fails -- e.g. EADDRINUSE because
  // a previous `npm run world` is still bound to the port. Without this, main.js's `await
  // wsServer.ready` would hang forever: no tick loop, no runtime.start(), no exit.
  // In attach mode the caller owns the listen, so there is nothing to wait for here.
  const ready = server
    ? Promise.resolve()
    : new Promise((resolve, reject) => {
      if (wss.address()) {
        resolve();
        return;
      }
      const onError = (err) => {
        wss.off('listening', onListening);
        if (snapshotInterval) clearInterval(snapshotInterval);
        if (resourcesTimer) clearInterval(resourcesTimer);
        reject(err);
      };
      const onListening = () => {
        wss.off('error', onError);
        resolve();
      };
      wss.once('error', onError);
      wss.once('listening', onListening);
    });

  function send(ws, msg) {
    if (ws.readyState === ws.OPEN) {
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        /* dead socket, ignore */
      }
    }
  }

  function broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(text);
        } catch {
          /* dead socket, ignore */
        }
      }
    }
  }

  function buildWelcome() {
    const agents = [...world.agents.keys()].map((name) => ({ name, color: colorFor(name) }));
    const pieces = typeof structures?.list === 'function' ? structures.list() : [];
    // extraWelcome() goes first so the core fields below always win.
    return {
      ...extraWelcome(),
      type: 'welcome',
      agents,
      structures: pieces,
      config: { GRID, LEVEL_SNAP, BUILD_SECONDS, DESTROY_SECONDS, DAMAGE_STAGES, PIECE_TYPES, PERCEPTION_RADIUS, TALK_RADIUS, CARRY_LIMIT },
      brokenSections: typeof structures?.listBroken === 'function' ? structures.listBroken() : [],
    };
  }

  // Ghosts are public watchers: they never act in the world, whatever ALLOW_PLAYER says.
  function mayAct(ws) {
    return allowPlayer && meta.get(ws)?.role !== 'ghost';
  }

  function handle(ws, msg) {
    if (PLAYER_TYPES.has(msg.type) && !mayAct(ws)) return;
    switch (msg.type) {
      case 'hello': {
        const m = meta.get(ws);
        // A ghost stays a ghost: a later hello must not turn it into a viewer that can act.
        if (m && m.role !== 'ghost') m.role = msg.role === 'ghost' ? 'ghost' : 'viewer';
        send(ws, buildWelcome());
        break;
      }
      case 'player': {
        const p = msg.p;
        if (!Array.isArray(p) || p.length !== 3 || !p.every(isFiniteNum) || !isFiniteNum(msg.yaw)) return;
        playerSocket = ws;
        world.setPlayer({ x: p[0], y: p[1], z: p[2] }, msg.yaw);
        break;
      }
      case 'chat': {
        if (typeof msg.text !== 'string' || !msg.text.trim()) return;
        const text = msg.text.trim().slice(0, MAX_CHAT_LEN); // cap before it reaches agent prompts / the paid model API
        const to = typeof msg.to === 'string' ? msg.to : null;
        if (typeof runtime?.playerChat === 'function') runtime.playerChat({ text, to });
        break;
      }
      case 'build': {
        if (typeof msg.piece !== 'string') return;
        const pos = msg.position;
        if (!pos || !isFiniteNum(pos.x) || !isFiniteNum(pos.y) || !isFiniteNum(pos.z)) return;
        if (!isFiniteNum(msg.rotation)) return;
        if (typeof structures?.startBuild === 'function') {
          structures.startBuild({ piece: msg.piece, position: { x: pos.x, y: pos.y, z: pos.z }, rotation: msg.rotation, by: 'player' });
        }
        break;
      }
      case 'damage': {
        if (typeof msg.target_id !== 'string' || typeof msg.active !== 'boolean') return;
        const active = damaging.get(ws);
        if (msg.active) {
          structures?.startDamage?.(msg.target_id, 'player');
          active?.add(msg.target_id);
        } else {
          structures?.stopDamage?.(msg.target_id, 'player');
          active?.delete(msg.target_id);
        }
        break;
      }
      default:
        break; // unknown message type: ignore
    }
  }

  wss.on('connection', (ws, req) => {
    // Caps are checked before the socket joins any bookkeeping, so a refused socket never
    // counts against the limits and its close event is never tracked.
    if (clients.size >= maxViewers) {
      ws.close(1013, 'server full');
      return;
    }
    const ip = String(req?.headers?.['fly-client-ip'] ?? req?.socket?.remoteAddress ?? 'unknown');
    const open = ipCounts.get(ip) ?? 0;
    if (open >= maxPerIp) {
      ws.close(1013, 'too many connections');
      return;
    }
    ipCounts.set(ip, open + 1);
    clients.add(ws);
    meta.set(ws, { ip, role: 'viewer', count: 0, windowStart: Date.now(), helloSeen: false });
    damaging.set(ws, new Set());

    ws.on('message', (raw) => {
      const m = meta.get(ws);
      if (!m) return;
      const t = Date.now();
      if (t - m.windowStart >= RATE_WINDOW_MS) {
        m.windowStart = t;
        m.count = 0;
      }
      m.count += 1;
      if (m.count > maxMsgPerSec * RATE_KILL_FACTOR) {
        ws.terminate();
        return;
      }
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // not JSON: ignore
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      // The first hello always gets through, so a client can always learn the world state.
      const firstHello = msg.type === 'hello' && !m.helloSeen;
      if (firstHello) m.helloSeen = true;
      if (m.count > maxMsgPerSec && !firstHello) return; // over the per-second limit: dropped
      try {
        handle(ws, msg);
      } catch (err) {
        console.error('[wsServer] error handling message', msg.type, err);
      }
    });
    ws.on('close', () => {
      const info = meta.get(ws);
      if (info) {
        const left = (ipCounts.get(info.ip) ?? 1) - 1;
        if (left > 0) ipCounts.set(info.ip, left);
        else ipCounts.delete(info.ip);
        meta.delete(ws);
      }
      clients.delete(ws);
      if (ws === playerSocket) {
        playerSocket = null;
        world.setPlayer(null);
      }
      // Stop any damage this socket left active -- otherwise a closed/reloaded/dropped tab mid-hold
      // leaves the piece draining hp forever (damage drains per active damager, with no other
      // signal that this damager is gone).
      const active = damaging.get(ws);
      if (active) {
        for (const id of active) structures?.stopDamage?.(id, 'player');
        damaging.delete(ws);
      }
    });
    ws.on('error', () => {
      /* let 'close' handle cleanup */
    });
  });
  wss.on('error', (err) => console.error('[wsServer] server error', err));

  if (typeof runtime?.on === 'function') {
    // heardBy (who was within earshot) is only added when the runtime says it; the viewer's speech log shows it.
    runtime.on('say', ({ agent, text, to, heardBy }) =>
      broadcast({ type: 'say', agent, text, to: to ?? null, ...(Array.isArray(heardBy) ? { heardBy } : {}) }));
    runtime.on('decision', (record) =>
      broadcast({
        type: 'decision',
        agent: record.agent,
        goal: record.goal,
        reason: record.reason,
        say: record.say,
        brain: record.brain,
        model: record.model,
        ...(record.action?.args ? { args: record.action.args } : {}),
      }),
    );
  }
  if (typeof structures?.on === 'function') {
    structures.on('change', ({ op, piece }) => broadcast({ type: 'structure', op, piece }));
  }

  snapshotInterval = setInterval(() => {
    if (typeof runtime?.snapshot !== 'function') return;
    // A throw from runtime.snapshot() is otherwise an uncaught exception that kills the whole
    // authoritative server, same hazard as an uncaught throw in main.js's tick loop.
    try {
      broadcast({ type: 'state', t: Date.now(), agents: runtime.snapshot() });
    } catch (err) {
      console.error('[wsServer] snapshot error:', err);
    }
  }, 1000 / SNAPSHOT_HZ);

  // Resource changes (food stock, stashes, homes) are sent when they change, not on a schedule.
  // The value at start-up is the baseline, so an unchanged world sends nothing.
  if (resources && typeof resources.get === 'function') {
    let lastResources = null;
    try {
      lastResources = JSON.stringify(resources.get());
    } catch (err) {
      console.error('[wsServer] resources snapshot error:', err);
    }
    resourcesTimer = setInterval(() => {
      let value;
      try {
        value = resources.get();
      } catch (err) {
        console.error('[wsServer] resources snapshot error:', err);
        return;
      }
      const text = JSON.stringify(value);
      if (text === lastResources) return;
      lastResources = text;
      broadcast({ type: 'resources', ...value });
    }, resourcesIntervalMs);
  }

  return {
    ready,
    get port() {
      const addr = server ? server.address() : wss.address();
      return addr && typeof addr === 'object' ? addr.port : null;
    },
    close() {
      clearInterval(snapshotInterval);
      if (resourcesTimer) clearInterval(resourcesTimer);
      for (const ws of clients) ws.terminate();
      wss.close();
    },
  };
}
