// Tests for the attach mode of server/net/wsServer.js (websocket on a shared http server), the
// ghost rules, the connection caps, the message rate limit, origins and the resources broadcast.
// Fakes follow test/net.test.js; every server listens on port 0 and is closed afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import { startWorldServer } from '../server/net/wsServer.js';

function makeFakeWorld() {
  return {
    agents: new Map([
      ['Agent_1', {}],
      ['Agent_2', {}],
    ]),
    lastPlayer: null,
    setPlayer(feet, yaw) {
      this.lastPlayer = feet ? { feet, yaw } : null;
    },
  };
}

function makeFakeRuntime() {
  const handlers = {};
  return {
    playerChatCalls: [],
    playerChat(msg) {
      this.playerChatCalls.push(msg);
    },
    snapshot() {
      return [{ name: 'Agent_1', p: [1, 2, 3], yaw: 0, moving: false, thinking: false, action: null }];
    },
    on(event, fn) {
      (handlers[event] ||= []).push(fn);
    },
  };
}

function makeFakeStructures() {
  return {
    buildCalls: [],
    damageCalls: [],
    list() {
      return [{ id: 'p0', piece: 'wall' }];
    },
    startBuild(args) {
      this.buildCalls.push(args);
      return { ok: true, id: 'p1' };
    },
    startDamage(id, by) {
      this.damageCalls.push({ op: 'start', id, by });
      return { ok: true };
    },
    stopDamage(id, by) {
      this.damageCalls.push({ op: 'stop', id, by });
      return { ok: true };
    },
    on() {},
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An http server on port 0 that the websocket shares. Answers plain HTTP with 404.
async function startAttached(opts = {}) {
  const httpServer = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const world = makeFakeWorld();
  const runtime = makeFakeRuntime();
  const structures = makeFakeStructures();
  const ws = startWorldServer({ server: httpServer, world, runtime, structures, ...opts });
  await ws.ready;
  const clients = [];
  return {
    port,
    httpServer,
    ws,
    world,
    runtime,
    structures,
    // Opens a client; resolves once open. `headers` may carry an Origin.
    async open(options = {}) {
      const client = new WebSocket(`ws://127.0.0.1:${port}`, options);
      clients.push(client);
      await new Promise((resolve, reject) => {
        client.once('open', resolve);
        client.once('error', reject);
      });
      return client;
    },
    async close() {
      ws.close();
      for (const c of clients) c.terminate();
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

// Resolves with the close code of a socket, or 'error' when the handshake was refused.
function outcome(url, options = {}) {
  return new Promise((resolve) => {
    const client = new WebSocket(url, options);
    client.once('open', () => {
      resolve('open');
      client.terminate();
    });
    client.once('unexpected-response', () => resolve('error'));
    client.once('error', () => resolve('error'));
    client.once('close', (code) => resolve(code));
  });
}

// Resolves with the next parsed message of the given type, or rejects after timeoutMs.
function nextMessage(client, type, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off('message', onMessage);
      reject(new Error(`timed out waiting for message type "${type}"`));
    }, timeoutMs);
    function onMessage(raw) {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === type) {
        clearTimeout(timer);
        client.off('message', onMessage);
        resolve(msg);
      }
    }
    client.on('message', onMessage);
  });
}

const PLAYER_MESSAGES = [
  { type: 'player', p: [5, 0, 5], yaw: 1 },
  { type: 'chat', text: 'hi there', to: null },
  { type: 'build', piece: 'wall', position: { x: 1, y: 0, z: 2 }, rotation: 90 },
  { type: 'damage', target_id: 'p1', active: true },
];

test('attach mode: a ghost connects to the shared http port and gets a welcome with brokenSections and extras', async () => {
  const s = await startAttached({ extraWelcome: () => ({ resources: { foods: [{ id: 'food-1', stock: 3 }], stashes: [], homes: [] } }) });
  try {
    const client = await s.open();
    const welcomeP = nextMessage(client, 'welcome');
    client.send(JSON.stringify({ type: 'hello', role: 'ghost' }));
    const welcome = await welcomeP;
    assert.deepEqual(welcome.brokenSections, []);
    assert.deepEqual(welcome.resources, { foods: [{ id: 'food-1', stock: 3 }], stashes: [], homes: [] });
    assert.deepEqual(welcome.agents.map((a) => a.name).sort(), ['Agent_1', 'Agent_2']);
    client.close();
  } finally {
    await s.close();
  }
});

test('ghosts and viewers without ALLOW_PLAYER cannot move, chat, build or damage', async () => {
  const saved = process.env.ALLOW_PLAYER;
  delete process.env.ALLOW_PLAYER; // the default, not whatever the shell exports
  const s = await startAttached();
  try {
    const ghost = await s.open();
    ghost.send(JSON.stringify({ type: 'hello', role: 'ghost' }));
    await nextMessage(ghost, 'welcome');
    const viewer = await s.open();
    for (const msg of PLAYER_MESSAGES) {
      ghost.send(JSON.stringify(msg));
      viewer.send(JSON.stringify(msg));
    }
    await sleep(60);
    assert.equal(s.world.lastPlayer, null);
    assert.deepEqual(s.runtime.playerChatCalls, []);
    assert.deepEqual(s.structures.buildCalls, []);
    assert.deepEqual(s.structures.damageCalls, []);
  } finally {
    if (saved === undefined) delete process.env.ALLOW_PLAYER;
    else process.env.ALLOW_PLAYER = saved;
    await s.close();
  }
});

test('allowPlayer: a viewer-role socket can act, but a ghost-role socket still cannot', async () => {
  const s = await startAttached({ allowPlayer: true });
  try {
    const viewer = await s.open();
    viewer.send(JSON.stringify({ type: 'player', p: [1, 2, 3], yaw: 0.5 }));
    viewer.send(JSON.stringify({ type: 'chat', text: 'hello', to: 'Agent_1' }));
    await sleep(50);
    assert.deepEqual(s.world.lastPlayer, { feet: { x: 1, y: 2, z: 3 }, yaw: 0.5 });
    assert.deepEqual(s.runtime.playerChatCalls, [{ text: 'hello', to: 'Agent_1' }]);

    const ghost = await s.open();
    ghost.send(JSON.stringify({ type: 'hello', role: 'ghost' }));
    await nextMessage(ghost, 'welcome');
    ghost.send(JSON.stringify({ type: 'player', p: [9, 9, 9], yaw: 0 }));
    ghost.send(JSON.stringify({ type: 'chat', text: 'from a ghost', to: null }));
    // A later hello must not lift the ghost rule.
    ghost.send(JSON.stringify({ type: 'hello', role: 'viewer' }));
    ghost.send(JSON.stringify({ type: 'chat', text: 'still a ghost', to: null }));
    await sleep(60);
    assert.deepEqual(s.world.lastPlayer, { feet: { x: 1, y: 2, z: 3 }, yaw: 0.5 }, 'the ghost must not move the player');
    assert.equal(s.runtime.playerChatCalls.length, 1, 'the ghost must not talk');
  } finally {
    await s.close();
  }
});

test('viewer cap: the third connection with maxViewers 2 is closed with 1013, and a slot frees up on close', async () => {
  const s = await startAttached({ maxViewers: 2 });
  try {
    const c1 = await s.open();
    const c2 = await s.open();
    const c3 = new WebSocket(`ws://127.0.0.1:${s.port}`);
    const code = await new Promise((resolve) => {
      c3.once('close', (c) => resolve(c));
      c3.once('error', () => {});
    });
    assert.equal(code, 1013);

    c1.close();
    await sleep(60);
    const c4 = await s.open();
    assert.equal(c4.readyState, WebSocket.OPEN);
    c2.close();
    c4.close();
  } finally {
    await s.close();
  }
});

test('per-IP cap: with maxPerIp 1 the second connection from 127.0.0.1 is closed with 1013', async () => {
  const s = await startAttached({ maxPerIp: 1 });
  try {
    const first = await s.open();
    const second = new WebSocket(`ws://127.0.0.1:${s.port}`);
    const code = await new Promise((resolve) => {
      second.once('close', (c) => resolve(c));
      second.once('error', () => {});
    });
    assert.equal(code, 1013);
    first.close();
  } finally {
    await s.close();
  }
});

test('rate limit: a 200-message burst reaches runtime.playerChat at most maxMsgPerSec times and then terminates the socket', async () => {
  const s = await startAttached({ allowPlayer: true });
  try {
    const client = await s.open();
    const closed = new Promise((resolve) => client.once('close', resolve));
    for (let i = 0; i < 200; i++) client.send(JSON.stringify({ type: 'chat', text: `line ${i}`, to: null }));
    await closed;
    assert.ok(s.runtime.playerChatCalls.length <= 30, `got ${s.runtime.playerChatCalls.length} chat calls`);
    assert.ok(s.runtime.playerChatCalls.length > 0);
  } finally {
    await s.close();
  }
});

test('origins: a listed origin, no origin and localhost are accepted; an unlisted origin is refused; "*" accepts any', async () => {
  const s = await startAttached({ allowedOrigins: 'https://viewer.example' });
  try {
    assert.equal(await outcome(`ws://127.0.0.1:${s.port}`, { origin: 'https://viewer.example' }), 'open');
    assert.equal(await outcome(`ws://127.0.0.1:${s.port}`, { origin: 'https://evil.example' }), 'error');
    assert.equal(await outcome(`ws://127.0.0.1:${s.port}`), 'open');
    assert.equal(await outcome(`ws://127.0.0.1:${s.port}`, { origin: 'http://localhost:5190' }), 'open');
  } finally {
    await s.close();
  }

  const any = await startAttached({ allowedOrigins: '*' });
  try {
    assert.equal(await outcome(`ws://127.0.0.1:${any.port}`, { origin: 'https://anything.example' }), 'open');
  } finally {
    await any.close();
  }
});

test('resources broadcast: one message per change, none while unchanged', async () => {
  let value = { foods: [{ id: 'food-1', stock: 3 }], stashes: [], homes: [] };
  const resources = { get: () => value };
  const s = await startAttached({ resources, resourcesIntervalMs: 50 });
  try {
    const client = await s.open();
    const seen = [];
    client.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'resources') seen.push(msg);
    });
    await sleep(200);
    assert.equal(seen.length, 0, 'an unchanged value sends nothing');

    value = { foods: [{ id: 'food-1', stock: 2 }], stashes: [], homes: [] };
    await sleep(200);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].foods, [{ id: 'food-1', stock: 2 }]);

    await sleep(200);
    assert.equal(seen.length, 1, 'no repeat while the value stays the same');

    value = { foods: [{ id: 'food-1', stock: 1 }], stashes: [], homes: [] };
    await sleep(200);
    assert.equal(seen.length, 2);
    client.close();
  } finally {
    await s.close();
  }
});

test('existing behaviour: state reaches every client, and close() ends the sockets but leaves the http server up', async () => {
  const s = await startAttached();
  try {
    const a = await s.open();
    const b = await s.open();
    const [stateA, stateB] = await Promise.all([nextMessage(a, 'state', 3000), nextMessage(b, 'state', 3000)]);
    assert.equal(typeof stateA.t, 'number');
    assert.deepEqual(stateB.agents, [{ name: 'Agent_1', p: [1, 2, 3], yaw: 0, moving: false, thinking: false, action: null }]);

    const aClosed = new Promise((resolve) => a.once('close', resolve));
    s.ws.close();
    await aClosed;
    assert.equal(s.httpServer.listening, true, 'the http server must keep listening after the websocket closes');
  } finally {
    await s.close();
  }
});
