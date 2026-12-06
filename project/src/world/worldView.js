// Glue [W4]: connects worldClient.js to avatars.js + chat.js, sends the local player's feet/yaw
// at SNAPSHOT_HZ-ish (10Hz), and shows a one-line "world server: connected / offline" HUD note.
// Integrated into src/main.js by the orchestrator (not done here) -- see the bottom of this file
// for the exact call main.js should make.
//
// routeWorldMessages() is the only part worth unit-testing: it is pure message dispatch (no DOM,
// no WebSocket) against whatever `avatarManager`/`chatUI`-shaped objects it's given, so
// viewer.test.js exercises it with small fakes. installWorldView() itself is DOM/THREE-dependent
// glue and is not unit-tested directly -- hand-verified once main.js wires it in.
import { connectWorld } from '../net/worldClient.js';
import { createAvatarManager } from '../agents/avatars.js';
import { createChatUI } from '../ui/chat.js';
import { createLogPanel } from '../ui/logPanel.js';

const PLAYER_SEND_HZ = 10;
const PLAYER_SEND_INTERVAL = 1 / PLAYER_SEND_HZ;

// Wires an already-connected `client` (worldClient.js shape: on(type,fn)->unsubscribe, send,
// get connected) to `avatarManager` (avatars.js createAvatarManager()) and `chatUI` (chat.js
// createChatUI()). Either collaborator may be omitted (tests pass only what they're checking).
// Returns an unsubscribe function that removes all the listeners this call added.
//
// Server message shapes (server/net/wsServer.js [W1]):
//   welcome:  { agents:[{name,color}], structures, config }
//   state:    { t, agents:[{name,p:[x,y,z],yaw,moving,thinking,action}] }
//   say:      { agent, text, to, heardBy? }
//   decision: { agent, goal, reason, say, brain, model, args? }
export function routeWorldMessages(client, { avatarManager, chatUI, logUI, onConnection } = {}) {
  if (!client || typeof client.on !== 'function') return () => {};
  const offs = [];

  offs.push(
    client.on('welcome', (msg) => {
      avatarManager?.setRoster?.(msg?.agents || []);
      // The homes that already exist: without this they only appeared after the next change.
      if (msg?.resources) avatarManager?.applyResources?.(msg.resources);
      if (msg?.config) chatUI?.setConfig?.(msg.config);
      onConnection?.(true);
    }),
  );

  offs.push(
    client.on('state', (msg) => {
      avatarManager?.applySnapshot?.(msg);
      const roster = (msg?.agents || [])
        .filter((a) => a && Array.isArray(a.p))
        .map((a) => ({ name: a.name, feet: { x: a.p[0], y: a.p[1], z: a.p[2] } }));
      chatUI?.setAgents?.(roster);
    }),
  );

  offs.push(
    client.on('say', (msg) => {
      avatarManager?.applySay?.(msg);
      chatUI?.pushSay?.(msg);
      logUI?.pushSay?.(msg);
    }),
  );

  offs.push(
    client.on('decision', (msg) => {
      avatarManager?.applyDecision?.(msg);
      logUI?.pushDecision?.(msg);
    }),
  );

  // resources: { foods, stashes, homes:[{owner,id,x,y,z}] }, sent on change. Only homes are drawn so far.
  offs.push(
    client.on('resources', (msg) => {
      avatarManager?.applyResources?.(msg);
    }),
  );

  // Fires once per lost connection (worldClient.js only emits 'close' after a successful open),
  // and again on 'open'/'welcome' once it reconnects. Also clears transient per-agent state
  // (thinking/goal/history) so avatars don't sit frozen with a stale "thinking…"/goal label, and
  // so interpolation doesn't resume from a sample that may now be tens of seconds old; a later
  // 'welcome' rebuilds the roster as usual.
  offs.push(
    client.on('close', () => {
      avatarManager?.clearTransient?.();
      onConnection?.(false);
    }),
  );
  offs.push(client.on('open', () => onConnection?.(true)));

  return () => {
    for (const off of offs) off?.();
  };
}

// Stand-in for chat.js in ghost mode: the ghost camera cannot talk, so there is no input box and
// nothing to draw. Every method the rest of this file calls exists here as a no-op.
function makeGhostChatStub() {
  return {
    isTyping: () => false,
    update() {},
    setConfig() {},
    setAgents() {},
    pushSay() {},
    dispose() {},
  };
}

// installWorldView({ scene, camera, getPlayerFeet, getYaw, url?, ghost? }) -> view. See contract [W4].
// ghost: true connects as the public watch-only camera (role 'ghost'): no chat, no player messages.
export function installWorldView({ scene, camera, getPlayerFeet, getYaw, url, ghost = false, createBody = null, overlays = null } = {}) {
  const client = connectWorld({ url, role: ghost ? 'ghost' : 'viewer' });
  // createBody and overlays are optional: undefined keeps the avatar manager's own defaults.
  const avatarManager = createAvatarManager({ scene, createBody, overlays: overlays ?? undefined });
  const chatUI = ghost ? makeGhostChatStub() : createChatUI({ client, getPlayerFeet, getYaw });

  const hasDom = typeof document !== 'undefined';
  const logUI = createLogPanel();
  let hudEl = null;
  if (hasDom) {
    hudEl = document.createElement('div');
    hudEl.style.cssText =
      'position:fixed;right:16px;bottom:170px;font:11px Menlo,monospace;opacity:.65;' +
      'text-shadow:0 1px 4px rgba(0,0,0,.7);pointer-events:none;';
    document.body.appendChild(hudEl);
  }
  function setConnected(ok) {
    if (hudEl) hudEl.textContent = `world server: ${ok ? 'connected' : 'offline'}`;
  }
  setConnected(!!client.connected);

  const unroute = routeWorldMessages(client, { avatarManager, chatUI, logUI, onConnection: setConnected });

  let sendAcc = 0;
  function update(dt) {
    avatarManager.update(dt, camera);
    chatUI.update?.(dt);

    // player position/yaw -> server, throttled to ~10Hz regardless of frame rate. Skipped while
    // typing's own exitPointerLock leaves getYaw()/getPlayerFeet() unchanged, which is fine --
    // standing still while chatting is the expected behaviour.
    // Ghost mode never sends this: a watch-only camera has no body for the server to place.
    if (ghost) return;
    sendAcc += dt;
    if (sendAcc >= PLAYER_SEND_INTERVAL) {
      sendAcc = 0;
      const feet = typeof getPlayerFeet === 'function' ? getPlayerFeet() : null;
      const yaw = typeof getYaw === 'function' ? getYaw() : 0;
      if (feet) client.send({ type: 'player', p: [feet.x, feet.y, feet.z], yaw });
    }
  }

  return {
    client,
    avatarManager,
    chatUI,
    update,
    isTyping: () => chatUI.isTyping(),
    colliders: () => [], // avatars block nothing; player walks through them
    structures: null, // orchestrator assigns structuresView.js's set here once it exists
    dispose() {
      unroute();
      avatarManager.dispose();
      chatUI.dispose?.();
      logUI.dispose();
      client.close();
      hudEl?.remove();
    },
  };
}

// ---- how src/main.js should call this (orchestrator wiring, not done in this file) ----
//
// import { installWorldView } from './world/worldView.js';
// ... after `player`/`controller`/`PLAYER_H` exist ...
// const worldView = installWorldView({
//   scene, camera,
//   getPlayerFeet: () => ({ x: player.position.x, y: player.position.y - PLAYER_H, z: player.position.z }),
//   getYaw: () => yaw,
// });
//
// In frame(now), right after the existing `update(dt);` call:
//   worldView.update(dt);
//
// In the keydown listener, the guard must be the FIRST statement -- before `keys.add(e.code)`,
// before the KeyF fly toggle, before the Digit0-8 teleports -- otherwise typing "w"/"f"/a digit
// into chat also moves/flies/teleports the player:
//   addEventListener('keydown', (e) => {
//     if (worldView.isTyping()) return;
//     keys.add(e.code);
//     ... (existing body unchanged)
//   });
// Leave the matching `keyup` listener UNGUARDED, so any key held down before chat opened still
// clears normally when released (otherwise it reads as stuck-held once chat closes).
//
// Also update main.js's existing pointerlockchange handler (currently
// `document.addEventListener('pointerlockchange', () => { $('start').style.display =
// document.pointerLockElement ? 'none' : 'flex'; });`) to also stay hidden while chat is open:
//   document.addEventListener('pointerlockchange', () => {
//     $('start').style.display = (document.pointerLockElement || worldView.isTyping()) ? 'none' : 'flex';
//   });
// Without this, opening chat (which exits pointer lock) pops the full-screen #start title overlay
// behind the chat box every time, and clicking it re-requests pointer lock mid-typing.
//
// Once structuresView.js (S2) exists, the orchestrator should also assign
// worldView.structures = structuresView for whoever reads that slot.
