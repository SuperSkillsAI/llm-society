// Pure-logic tests for the viewer (Task 6b): target-selection math (chat.js), snapshot
// interpolation math (avatars.js), and message routing with a fake client (worldView.js).
// No DOM, no WebSocket, no THREE -- run with `node --test test/viewer.test.js`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pickTarget, describeTarget, formatLogLine, MAX_LOG_LINES } from '../src/ui/chat.js';
import {
  lerp,
  lerpAngle,
  interpolateHistory,
  isBubbleActive,
  colorFor,
  CAPSULE_RADIUS,
  CAPSULE_HEIGHT,
  RENDER_DELAY_MS,
} from '../src/agents/avatars.js';
import { routeWorldMessages } from '../src/world/worldView.js';
import { CAPSULE } from '../src/physics/characterController.js';

// ---- chat.js: target selection ----

describe('pickTarget', () => {
  test('null when no agents are given', () => {
    assert.equal(pickTarget({ agents: [], playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: 0 }), null);
  });

  test('null when the only agent is outside talkRadius', () => {
    const agents = [{ name: 'Agent_1', feet: { x: 10, y: 0, z: 0 } }];
    assert.equal(
      pickTarget({ agents, playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: 0, talkRadius: 6 }),
      null,
    );
  });

  test('picks the one agent directly ahead, within radius', () => {
    // yaw 0 -> forward is (0,0,-1) per main.js's convention (-sin(yaw), 0, -cos(yaw))
    const agents = [{ name: 'Agent_1', feet: { x: 0, y: 0, z: -4 } }];
    assert.equal(
      pickTarget({ agents, playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: 0, talkRadius: 6 }),
      'Agent_1',
    );
  });

  test('prefers the agent closest to the crosshair direction over a nearer off-axis one', () => {
    const agents = [
      { name: 'Behind', feet: { x: 0, y: 0, z: 1 } }, // very close but directly behind
      { name: 'Ahead', feet: { x: 0, y: 0, z: -5 } }, // further but dead ahead
    ];
    assert.equal(
      pickTarget({ agents, playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: 0, talkRadius: 6 }),
      'Ahead',
    );
  });

  test('ignores agents outside talkRadius even if better-aimed', () => {
    const agents = [
      { name: 'TooFar', feet: { x: 0, y: 0, z: -20 } }, // dead ahead but far
      { name: 'InRange', feet: { x: 2, y: 0, z: -2 } }, // off-axis but within radius
    ];
    assert.equal(
      pickTarget({ agents, playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: 0, talkRadius: 6 }),
      'InRange',
    );
  });

  test('at yaw = +PI/2 (forward = -X), picks the agent on -X over the one on +X', () => {
    // Catches a sign error in the forward vector: at yaw 0 both x=+4/-4 cases above average out
    // if fx/fz are swapped or negated, since z-only tests never touch the sin(yaw) term.
    const agents = [
      { name: 'Behind', feet: { x: 4, y: 0, z: 0 } }, // +X: behind when forward is -X
      { name: 'Ahead', feet: { x: -4, y: 0, z: 0 } }, // -X: ahead
    ];
    assert.equal(
      pickTarget({ agents, playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: Math.PI / 2, talkRadius: 6 }),
      'Ahead',
    );
  });

  test('treats standing on top of an agent as facing it', () => {
    const agents = [{ name: 'Agent_1', feet: { x: 0, y: 0, z: 0 } }];
    assert.equal(
      pickTarget({ agents, playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: 1.2, talkRadius: 6 }),
      'Agent_1',
    );
  });

  test('skips malformed entries without throwing', () => {
    const agents = [null, { name: 'NoFeet' }, { name: 'Agent_1', feet: { x: 0, y: 0, z: -2 } }];
    assert.equal(
      pickTarget({ agents, playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: 0, talkRadius: 6 }),
      'Agent_1',
    );
  });

  test('null playerFeet or missing agents -> null, not a throw', () => {
    assert.equal(pickTarget({ agents: null, playerFeet: { x: 0, y: 0, z: 0 }, playerYaw: 0 }), null);
    assert.equal(pickTarget({ agents: [], playerFeet: null, playerYaw: 0 }), null);
  });
});

describe('describeTarget', () => {
  test('names the target when there is one', () => {
    assert.equal(describeTarget('Agent_2'), 'to Agent_2');
  });
  test('falls back to "everyone nearby" for null', () => {
    assert.equal(describeTarget(null), 'to everyone nearby');
  });
});

describe('formatLogLine', () => {
  test('formats your own messages as "you: ..."', () => {
    assert.equal(formatLogLine({ kind: 'you', text: 'hello' }), 'you: hello');
  });
  test('formats an agent say as "<agent>: ..."', () => {
    assert.equal(formatLogLine({ kind: 'say', agent: 'Agent_3', text: 'hi there' }), 'Agent_3: hi there');
  });
});

test('MAX_LOG_LINES matches the brief (last 8 lines)', () => {
  assert.equal(MAX_LOG_LINES, 8);
});

// ---- avatars.js: interpolation math ----

describe('lerp / lerpAngle', () => {
  test('lerp interpolates linearly', () => {
    assert.equal(lerp(0, 10, 0.5), 5);
    assert.equal(lerp(-10, 10, 0.25), -5);
  });

  test('lerpAngle takes the short way around a +-PI wrap', () => {
    const a = Math.PI - 0.1;
    const b = -Math.PI + 0.1;
    const mid = lerpAngle(a, b, 0.5);
    // the short path crosses +-PI, so the midpoint should be near +-PI, not near 0
    assert.ok(Math.abs(Math.abs(mid) - Math.PI) < 0.01, `expected near +-PI, got ${mid}`);
  });

  test('lerpAngle(a, b, 0) === a and lerpAngle(a, b, 1) ~= b (mod 2*PI)', () => {
    assert.equal(lerpAngle(1, 2, 0), 1);
    const end = lerpAngle(1, 2, 1);
    assert.ok(Math.abs(end - 2) < 1e-9);
  });
});

describe('interpolateHistory', () => {
  test('null for no samples', () => {
    assert.equal(interpolateHistory([], 1000), null);
    assert.equal(interpolateHistory(null, 1000), null);
  });

  test('single sample: returns it regardless of renderTime', () => {
    const r = interpolateHistory([{ t: 1000, p: [1, 2, 3], yaw: 0.5 }], 5000);
    assert.deepEqual(r, { x: 1, y: 2, z: 3, yaw: 0.5 });
  });

  test('clamps to the oldest sample when renderTime is before it', () => {
    const samples = [
      { t: 1000, p: [0, 0, 0], yaw: 0 },
      { t: 1100, p: [1, 0, 0], yaw: 0 },
    ];
    assert.deepEqual(interpolateHistory(samples, 500), { x: 0, y: 0, z: 0, yaw: 0 });
  });

  test('clamps to the newest sample when renderTime is after it', () => {
    const samples = [
      { t: 1000, p: [0, 0, 0], yaw: 0 },
      { t: 1100, p: [1, 0, 0], yaw: 0 },
    ];
    assert.deepEqual(interpolateHistory(samples, 5000), { x: 1, y: 0, z: 0, yaw: 0 });
  });

  test('interpolates linearly between two bracketing samples', () => {
    const samples = [
      { t: 1000, p: [0, 0, 0], yaw: 0 },
      { t: 1100, p: [10, 0, 0], yaw: 0 },
    ];
    const r = interpolateHistory(samples, 1050);
    assert.equal(r.x, 5);
    assert.equal(r.y, 0);
    assert.equal(r.z, 0);
  });

  test('picks the correct bracket out of more than two samples, regardless of input order', () => {
    const samples = [
      { t: 1200, p: [20, 0, 0], yaw: 0 },
      { t: 1000, p: [0, 0, 0], yaw: 0 },
      { t: 1100, p: [10, 0, 0], yaw: 0 },
    ];
    const r = interpolateHistory(samples, 1150);
    assert.equal(r.x, 15); // between the 1100 (x=10) and 1200 (x=20) samples
  });

  test('renderTime = latestT + 50 - RENDER_DELAY_MS lands strictly between the last two samples', () => {
    // Exercises the actual delay math end-to-end, rather than just re-asserting the constant:
    // simulates a snapshot arriving 50ms after the last one, rendered RENDER_DELAY_MS behind "now".
    const samples = [
      { t: 1000, p: [0, 0, 0], yaw: 0 },
      { t: 1100, p: [10, 0, 0], yaw: 0 },
    ];
    const latestT = 1100;
    const renderTime = latestT + 50 - RENDER_DELAY_MS; // 1150 - 100 = 1050
    const r = interpolateHistory(samples, renderTime);
    assert.ok(r.x > 0 && r.x < 10, `expected strictly between the two samples, got x=${r.x}`);
    assert.equal(r.x, 5); // exactly halfway between t=1000 and t=1100
  });
});

describe('isBubbleActive', () => {
  test('false when there is no sayAt', () => {
    assert.equal(isBubbleActive(0, Date.now()), false);
    assert.equal(isBubbleActive(undefined, Date.now()), false);
  });
  test('true just after a say, false once the duration elapses', () => {
    const now = 10_000;
    assert.equal(isBubbleActive(9000, now, 6000), true); // 1s ago, 6s window
    assert.equal(isBubbleActive(3000, now, 6000), false); // 7s ago
  });
});

describe('colorFor', () => {
  test('is deterministic for the same name', () => {
    assert.equal(colorFor('Agent_1'), colorFor('Agent_1'));
  });
  test('differs for different names (overwhelmingly likely, not guaranteed, but true for these)', () => {
    assert.notEqual(colorFor('Agent_1'), colorFor('Agent_2'));
  });
  test('matches server/net/wsServer.js colorFor() format: hsl(<0-359>, 65%, 55%)', () => {
    assert.match(colorFor('Agent_1'), /^hsl\(\d+, 65%, 55%\)$/);
  });
});

test('avatar capsule dimensions match physics/characterController.js CAPSULE', () => {
  // Compares against the actual exported CAPSULE, not hardcoded numbers on both sides, so this
  // catches real drift if characterController.js's dimensions ever change.
  assert.equal(CAPSULE_RADIUS, CAPSULE.radius);
  assert.equal(CAPSULE_HEIGHT, CAPSULE.height);
});

// ---- worldView.js: message routing with a fake client ----

// A minimal fake matching worldClient.js's shape: on(type,fn)->unsubscribe, send(msg), connected.
function makeFakeClient() {
  const listeners = new Map();
  return {
    sent: [],
    connected: true,
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type)?.delete(fn);
    },
    emit(type, msg) {
      for (const fn of listeners.get(type) || []) fn(msg);
    },
    send(msg) {
      this.sent.push(msg);
    },
  };
}

function makeFakeAvatarManager() {
  return {
    rosters: [],
    snapshots: [],
    says: [],
    setRoster(list) {
      this.rosters.push(list);
    },
    applySnapshot(msg) {
      this.snapshots.push(msg);
    },
    applySay(msg) {
      this.says.push(msg);
    },
    decisions: [],
    applyDecision(msg) {
      this.decisions.push(msg);
    },
    clearTransientCalls: 0,
    clearTransient() {
      this.clearTransientCalls++;
    },
  };
}

function makeFakeChatUI() {
  return {
    configs: [],
    rosters: [],
    says: [],
    setConfig(c) {
      this.configs.push(c);
    },
    setAgents(list) {
      this.rosters.push(list);
    },
    pushSay(msg) {
      this.says.push(msg);
    },
    isTyping() {
      return false;
    },
  };
}

describe('routeWorldMessages', () => {
  test('welcome -> avatarManager.setRoster + chatUI.setConfig + onConnection(true)', () => {
    const client = makeFakeClient();
    const avatarManager = makeFakeAvatarManager();
    const chatUI = makeFakeChatUI();
    const connEvents = [];
    routeWorldMessages(client, { avatarManager, chatUI, onConnection: (ok) => connEvents.push(ok) });

    client.emit('welcome', {
      agents: [{ name: 'Agent_1', color: 'hsl(1,65%,55%)' }],
      config: { TALK_RADIUS: 6 },
    });

    assert.deepEqual(avatarManager.rosters, [[{ name: 'Agent_1', color: 'hsl(1,65%,55%)' }]]);
    assert.deepEqual(chatUI.configs, [{ TALK_RADIUS: 6 }]);
    assert.deepEqual(connEvents, [true]);
  });

  test('state -> avatarManager.applySnapshot verbatim + chatUI.setAgents with {name,feet}', () => {
    const client = makeFakeClient();
    const avatarManager = makeFakeAvatarManager();
    const chatUI = makeFakeChatUI();
    routeWorldMessages(client, { avatarManager, chatUI });

    const msg = {
      t: 1234,
      agents: [{ name: 'Agent_1', p: [1, 2, 3], yaw: 0.4, moving: true, thinking: false, action: null }],
    };
    client.emit('state', msg);

    assert.deepEqual(avatarManager.snapshots, [msg]);
    assert.deepEqual(chatUI.rosters, [[{ name: 'Agent_1', feet: { x: 1, y: 2, z: 3 } }]]);
  });

  test('state with a malformed agent entry (no p array) is dropped from chatUI roster, not thrown', () => {
    const client = makeFakeClient();
    const chatUI = makeFakeChatUI();
    routeWorldMessages(client, { chatUI });

    assert.doesNotThrow(() => {
      client.emit('state', { t: 1, agents: [{ name: 'Broken' }, { name: 'Ok', p: [0, 0, 0], yaw: 0 }] });
    });
    assert.deepEqual(chatUI.rosters, [[{ name: 'Ok', feet: { x: 0, y: 0, z: 0 } }]]);
  });

  test('say -> avatarManager.applySay + chatUI.pushSay', () => {
    const client = makeFakeClient();
    const avatarManager = makeFakeAvatarManager();
    const chatUI = makeFakeChatUI();
    routeWorldMessages(client, { avatarManager, chatUI });

    const msg = { agent: 'Agent_1', text: 'hello there', to: null };
    client.emit('say', msg);

    assert.deepEqual(avatarManager.says, [msg]);
    assert.deepEqual(chatUI.says, [msg]);
  });

  test('decision -> avatarManager.applyDecision verbatim', () => {
    const client = makeFakeClient();
    const avatarManager = makeFakeAvatarManager();
    routeWorldMessages(client, { avatarManager });

    const msg = { agent: 'Agent_1', goal: 'gather_wood', reason: 'need lumber', say: null, brain: 'llm', model: 'x' };
    client.emit('decision', msg);

    assert.deepEqual(avatarManager.decisions, [msg]);
  });

  test('close -> onConnection(false); open -> onConnection(true)', () => {
    const client = makeFakeClient();
    const events = [];
    routeWorldMessages(client, { onConnection: (ok) => events.push(ok) });

    client.emit('close', {});
    client.emit('open', {});
    assert.deepEqual(events, [false, true]);
  });

  test('close -> avatarManager.clearTransient() so avatars do not stay frozen/stale while offline', () => {
    const client = makeFakeClient();
    const avatarManager = makeFakeAvatarManager();
    routeWorldMessages(client, { avatarManager });

    client.emit('close', {});
    assert.equal(avatarManager.clearTransientCalls, 1);
  });

  test('missing collaborators (avatarManager/chatUI undefined) never throws', () => {
    const client = makeFakeClient();
    routeWorldMessages(client, {});
    assert.doesNotThrow(() => {
      client.emit('welcome', { agents: [], config: {} });
      client.emit('state', { t: 1, agents: [] });
      client.emit('say', { agent: 'Agent_1', text: 'hi' });
      client.emit('decision', { agent: 'Agent_1', goal: 'wander' });
      client.emit('close', {});
    });
  });

  test('unsubscribe stops further routing', () => {
    const client = makeFakeClient();
    const avatarManager = makeFakeAvatarManager();
    const unroute = routeWorldMessages(client, { avatarManager });
    client.emit('say', { agent: 'Agent_1', text: 'one' });
    unroute();
    client.emit('say', { agent: 'Agent_1', text: 'two' });
    assert.equal(avatarManager.says.length, 1);
  });

  test('a non-function/missing client is a no-op, not a throw', () => {
    assert.doesNotThrow(() => routeWorldMessages(null, {}));
    assert.doesNotThrow(() => routeWorldMessages({}, {}));
  });
});

test('log panel formatting: actions show their arguments and a backup mark, speech shows who heard it', async () => {
  const { formatAction, formatSpeech, formatArgs } = await import('../src/ui/logPanel.js');
  assert.equal(formatArgs({ x: -2.5, z: -50.123 }), 'x -2.5, z -50.1');
  const a = formatAction({ agent: 'Zeus', goal: 'move_to', args: { x: 0, z: -150 }, reason: 'north', brain: 'llm' }, 0);
  assert.equal(a.text, 'move_to (x 0, z -150)');
  assert.equal(a.backup, false);
  assert.equal(formatAction({ agent: 'Apollo', goal: 'wait', brain: 'stub' }, 0).backup, true);
  assert.equal(formatSpeech({ agent: 'Zeus', text: 'hi', heardBy: ['Circe', 'Apollo'] }, 0).heard, 'heard by Circe, Apollo');
  assert.equal(formatSpeech({ agent: 'Zeus', text: 'hi', heardBy: [] }, 0).heard, 'heard by nobody');
  assert.equal(formatSpeech({ agent: 'Zeus', text: 'hi' }, 0).heard, '');
});

test('routeWorldMessages feeds decisions and speech to the log panel', async () => {
  const handlers = {};
  const client = { on: (type, fn) => { handlers[type] = fn; return () => {}; } };
  const seen = [];
  const { routeWorldMessages } = await import('../src/world/worldView.js');
  routeWorldMessages(client, { logUI: { pushDecision: (m) => seen.push(['d', m.goal]), pushSay: (m) => seen.push(['s', m.text]) } });
  handlers.decision({ agent: 'Zeus', goal: 'move_to' });
  handlers.say({ agent: 'Zeus', text: 'hello', heardBy: [] });
  assert.deepEqual(seen, [['d', 'move_to'], ['s', 'hello']]);
});
