// Tests for server/net/wsServer.js, using fake world/runtime/structures objects that only
// implement the slice of the contract wsServer.js actually touches. Starts on port 0 so no real
// port is ever bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
    emit(event, payload) {
      for (const fn of handlers[event] || []) fn(payload);
    },
  };
}

function makeFakeStructures() {
  const handlers = {};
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
    on(event, fn) {
      (handlers[event] ||= []).push(fn);
    },
    emit(event, payload) {
      for (const fn of handlers[event] || []) fn(payload);
    },
  };
}

// Connects a client ws and resolves once it is open.
async function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

// Resolves with the next parsed message whose .type matches, or rejects after timeoutMs.
function nextMessage(ws, type, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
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
        ws.off('message', onMessage);
        resolve(msg);
      }
    }
    ws.on('message', onMessage);
  });
}

async function startServer() {
  const world = makeFakeWorld();
  const runtime = makeFakeRuntime();
  const structures = makeFakeStructures();
  const server = startWorldServer({ port: 0, world, runtime, structures });
  await server.ready;
  return { server, world, runtime, structures };
}

test('hello -> welcome, with agents and config', async () => {
  const { server, structures } = await startServer();
  try {
    const ws = await connect(server.port);
    ws.send(JSON.stringify({ type: 'hello', role: 'viewer' }));
    const welcome = await nextMessage(ws, 'welcome');
    assert.deepEqual(
      welcome.agents.map((a) => a.name).sort(),
      ['Agent_1', 'Agent_2'],
    );
    assert.ok(welcome.agents.every((a) => typeof a.color === 'string'));
    assert.deepEqual(welcome.structures, structures.list());
    assert.equal(typeof welcome.config.GRID, 'number');
    assert.ok(Array.isArray(welcome.config.PIECE_TYPES));
    ws.close();
  } finally {
    server.close();
  }
});

test('player message updates world.player', async () => {
  const { server, world } = await startServer();
  try {
    const ws = await connect(server.port);
    ws.send(JSON.stringify({ type: 'player', p: [1, 2, 3], yaw: 0.5 }));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(world.lastPlayer, { feet: { x: 1, y: 2, z: 3 }, yaw: 0.5 });
    ws.close();
  } finally {
    server.close();
  }
});

test('chat is routed to runtime.playerChat', async () => {
  const { server, runtime } = await startServer();
  try {
    const ws = await connect(server.port);
    ws.send(JSON.stringify({ type: 'chat', text: 'hello there', to: 'Agent_1' }));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(runtime.playerChatCalls, [{ text: 'hello there', to: 'Agent_1' }]);
    ws.close();
  } finally {
    server.close();
  }
});

test('build and damage are routed to structures with by: "player"', async () => {
  const { server, structures } = await startServer();
  try {
    const ws = await connect(server.port);
    ws.send(JSON.stringify({ type: 'build', piece: 'wall', position: { x: 1, y: 0, z: 2 }, rotation: 90 }));
    ws.send(JSON.stringify({ type: 'damage', target_id: 'p1', active: true }));
    ws.send(JSON.stringify({ type: 'damage', target_id: 'p1', active: false }));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(structures.buildCalls, [{ piece: 'wall', position: { x: 1, y: 0, z: 2 }, rotation: 90, by: 'player' }]);
    assert.deepEqual(structures.damageCalls, [
      { op: 'start', id: 'p1', by: 'player' },
      { op: 'stop', id: 'p1', by: 'player' },
    ]);
    ws.close();
  } finally {
    server.close();
  }
});

test('damage is stopped automatically when the damaging socket disconnects', async () => {
  const { server, structures } = await startServer();
  try {
    const ws = await connect(server.port);
    ws.send(JSON.stringify({ type: 'damage', target_id: 'p1', active: true }));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(structures.damageCalls, [{ op: 'start', id: 'p1', by: 'player' }]);

    ws.close();
    await new Promise((r) => setTimeout(r, 100));

    assert.deepEqual(
      structures.damageCalls,
      [
        { op: 'start', id: 'p1', by: 'player' },
        { op: 'stop', id: 'p1', by: 'player' },
      ],
      'closing the socket mid-hold must stop the damage it left active',
    );
  } finally {
    server.close();
  }
});

test('chat text is capped before reaching runtime.playerChat', async () => {
  const { server, runtime } = await startServer();
  try {
    const ws = await connect(server.port);
    const longText = 'x'.repeat(1000);
    ws.send(JSON.stringify({ type: 'chat', text: longText, to: null }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(runtime.playerChatCalls.length, 1);
    assert.ok(runtime.playerChatCalls[0].text.length <= 500, 'chat text reaching the runtime must be capped');
    ws.close();
  } finally {
    server.close();
  }
});

test('closing the player socket clears world.player', async () => {
  const { server, world } = await startServer();
  try {
    const ws = await connect(server.port);
    ws.send(JSON.stringify({ type: 'player', p: [1, 2, 3], yaw: 0.5 }));
    for (let i = 0; i < 50 && !world.lastPlayer; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(world.lastPlayer, 'player message should have been applied first');
    ws.close();
    for (let i = 0; i < 100 && world.lastPlayer; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(world.lastPlayer, null);
  } finally {
    server.close();
  }
});

test('a connection from a non-localhost browser Origin is rejected', async () => {
  const { server } = await startServer();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, { origin: 'http://evil.example' });
    const outcome = await new Promise((resolve) => {
      ws.once('open', () => resolve('open'));
      ws.once('error', () => resolve('error'));
      ws.once('unexpected-response', () => resolve('error'));
    });
    assert.equal(outcome, 'error');
    const ok = new WebSocket(`ws://127.0.0.1:${server.port}`, { origin: 'http://localhost:5190' });
    await new Promise((resolve, reject) => {
      ok.once('open', resolve);
      ok.once('error', reject);
    });
    ok.close();
  } finally {
    server.close();
  }
});

test('junk messages are ignored without crashing the server', async () => {
  const { server, world, runtime, structures } = await startServer();
  try {
    const ws = await connect(server.port);
    ws.send('not json at all');
    ws.send(JSON.stringify({ no: 'type field' }));
    ws.send(JSON.stringify({ type: 'unknown_type', foo: 'bar' }));
    ws.send(JSON.stringify({ type: 'player', p: ['a', 'b', 'c'], yaw: 'nope' }));
    ws.send(JSON.stringify({ type: 'chat', text: 123 }));
    ws.send(JSON.stringify({ type: 'build', piece: 'wall' })); // missing position/rotation
    ws.send(JSON.stringify({ type: 'damage', target_id: 'p1', active: 'yes' })); // active not boolean
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(world.lastPlayer, null, 'malformed player message must not update world.player');
    assert.deepEqual(runtime.playerChatCalls, []);
    assert.deepEqual(structures.buildCalls, []);
    assert.deepEqual(structures.damageCalls, []);

    // server must still be alive and responsive after all that junk
    ws.send(JSON.stringify({ type: 'hello' }));
    const welcome = await nextMessage(ws, 'welcome');
    assert.equal(welcome.type, 'welcome');
    ws.close();
  } finally {
    server.close();
  }
});

test('state snapshots are broadcast from runtime.snapshot()', async () => {
  const { server } = await startServer();
  try {
    const ws = await connect(server.port);
    const state = await nextMessage(ws, 'state', 3000);
    assert.equal(typeof state.t, 'number');
    assert.deepEqual(state.agents, [{ name: 'Agent_1', p: [1, 2, 3], yaw: 0, moving: false, thinking: false, action: null }]);
    ws.close();
  } finally {
    server.close();
  }
});

test('ready rejects (instead of hanging) when the port is already bound', async () => {
  const first = startWorldServer({ port: 0, world: makeFakeWorld(), runtime: makeFakeRuntime(), structures: makeFakeStructures() });
  await first.ready;
  try {
    const second = startWorldServer({
      port: first.port,
      world: makeFakeWorld(),
      runtime: makeFakeRuntime(),
      structures: makeFakeStructures(),
    });
    await assert.rejects(second.ready);
  } finally {
    first.close();
  }
});

test('runtime say/decision and structures change events are broadcast', async () => {
  const { server, runtime, structures } = await startServer();
  try {
    const ws = await connect(server.port);
    await new Promise((r) => setTimeout(r, 20)); // let the connection register before emitting

    const sayP = nextMessage(ws, 'say');
    runtime.emit('say', { agent: 'Agent_1', text: 'hi', to: null });
    const say = await sayP;
    assert.deepEqual(say, { type: 'say', agent: 'Agent_1', text: 'hi', to: null });

    const decisionP = nextMessage(ws, 'decision');
    runtime.emit('decision', { agent: 'Agent_1', goal: 'wander', reason: 'because', say: null, brain: 'stub', model: null });
    const decision = await decisionP;
    assert.deepEqual(decision, { type: 'decision', agent: 'Agent_1', goal: 'wander', reason: 'because', say: null, brain: 'stub', model: null });

    const structureP = nextMessage(ws, 'structure');
    structures.emit('change', { op: 'add', piece: { id: 'p1', piece: 'wall' } });
    const structureMsg = await structureP;
    assert.deepEqual(structureMsg, { type: 'structure', op: 'add', piece: { id: 'p1', piece: 'wall' } });

    ws.close();
  } finally {
    server.close();
  }
});
