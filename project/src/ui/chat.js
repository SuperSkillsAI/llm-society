// Talk to agents: Enter or T opens a text box at the bottom of the screen (exits pointer lock;
// Esc cancels; Enter sends). Target = the agent within TALK_RADIUS closest to the crosshair
// direction (pickTarget, pure + tested below); nobody in range -> target null, meaning "everyone
// within earshot". Shows who you're talking to and a rolling log of the last 8 lines (says +
// your own messages).
//
// pickTarget/describeTarget/formatLogLine are pure (no DOM) so viewer.test.js can exercise the
// target-selection math directly. createChatUI is DOM-dependent and not unit-tested directly.

const DEFAULT_TALK_RADIUS = 6;
export const MAX_LOG_LINES = 8;

// ---- pure target-selection math ----

// agents: [{ name, feet: {x,y,z} }]. playerFeet: {x,y,z}. playerYaw: radians, same convention as
// src/main.js (forward = (-sin(yaw), 0, -cos(yaw))). Returns the best agent's name, or null if
// none are within talkRadius.
export function pickTarget({ agents, playerFeet, playerYaw, talkRadius = DEFAULT_TALK_RADIUS }) {
  if (!agents || !playerFeet) return null;
  const fx = -Math.sin(playerYaw);
  const fz = -Math.cos(playerYaw);
  let best = null;
  let bestDot = -Infinity;
  for (const a of agents) {
    if (!a || !a.feet) continue;
    const dx = a.feet.x - playerFeet.x;
    const dz = a.feet.z - playerFeet.z;
    const dist = Math.hypot(dx, dz);
    if (dist > talkRadius) continue;
    const dot = dist > 1e-6 ? (dx / dist) * fx + (dz / dist) * fz : 1; // standing on top of them: treat as facing
    if (dot > bestDot) {
      bestDot = dot;
      best = a.name;
    }
  }
  return best;
}

export function describeTarget(name) {
  return name ? `to ${name}` : 'to everyone nearby';
}

// entry: { kind: 'you'|'say', agent, text }
export function formatLogLine(entry) {
  if (entry.kind === 'you') return `you: ${entry.text}`;
  return `${entry.agent}: ${entry.text}`;
}

// ---- DOM chat UI ----

// createChatUI({ client, getPlayerFeet, getYaw, talkRadius }) -> ui. `client` needs only
// send({type:'chat',...}); worldView.js wires setConfig()/setAgents()/pushSay() from the socket.
export function createChatUI({ client, getPlayerFeet, getYaw, talkRadius = DEFAULT_TALK_RADIUS } = {}) {
  let radius = talkRadius;
  let roster = []; // [{ name, feet }], kept current by worldView via setAgents()
  const log = [];
  let typing = false;
  // Locked when the box opens and reused by send(): agents keep moving (and the player's yaw is
  // frozen once pointer lock exits) while the player types, so re-deriving the target from live
  // position/yaw at send-time could pick a different agent than the one the label named at open.
  let lockedTarget = null;
  const hasDom = typeof document !== 'undefined';
  let root = null;
  let input = null;
  let targetLabel = null;
  let logEl = null;
  let keydownHandler = null;
  let pointerLockHandler = null;

  function currentTarget() {
    const feet = typeof getPlayerFeet === 'function' ? getPlayerFeet() : null;
    const yaw = typeof getYaw === 'function' ? getYaw() : 0;
    if (!feet) return null;
    return pickTarget({ agents: roster, playerFeet: feet, playerYaw: yaw, talkRadius: radius });
  }

  // Keeps `log` itself bounded, not just what renderLog() slices to show: both pushSay() and
  // send() append forever otherwise, growing memory without limit over a long, chatty session.
  function trimLog() {
    if (log.length > MAX_LOG_LINES) log.splice(0, log.length - MAX_LOG_LINES);
  }

  function renderLog() {
    if (!logEl) return;
    logEl.innerHTML = '';
    for (const entry of log.slice(-MAX_LOG_LINES)) {
      const row = document.createElement('div');
      row.textContent = formatLogLine(entry);
      logEl.appendChild(row);
    }
  }

  function buildDom() {
    if (!hasDom || root) return;
    root = document.createElement('div');
    root.style.cssText =
      'position:fixed;left:16px;bottom:16px;width:380px;display:flex;flex-direction:column;gap:4px;font:12px -apple-system,sans-serif;pointer-events:none;';
    logEl = document.createElement('div');
    logEl.style.cssText = 'display:flex;flex-direction:column;gap:2px;color:#fff;opacity:.85;text-shadow:0 1px 4px rgba(0,0,0,.75);';
    targetLabel = document.createElement('div');
    targetLabel.style.cssText = 'display:none;color:#ffd76b;font-size:11px;text-shadow:0 1px 4px rgba(0,0,0,.75);';
    input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 500;
    input.placeholder = 'say something…';
    input.style.cssText =
      'display:none;pointer-events:auto;background:rgba(10,16,26,.82);border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:6px;padding:6px 10px;font:12px -apple-system,sans-serif;';
    // main.js's pointerlockchange handler shows the full-screen #start overlay whenever pointer
    // lock is not held, which is true the whole time chat is open (open() just called
    // exitPointerLock()). Clicking that overlay (or the canvas) re-requests pointer lock, which
    // blurs this input while `typing` is still true -- isTyping() would keep WASD/etc suppressed
    // with no way to type. Closing on blur (and, since pointerlockchange fires asynchronously, on
    // the lock actually being re-acquired) keeps the box from going stuck.
    input.addEventListener('blur', () => {
      if (typing) close();
    });
    root.append(logEl, targetLabel, input);
    document.body.appendChild(root);
  }

  function open() {
    buildDom();
    typing = true;
    try {
      if (document.pointerLockElement) document.exitPointerLock();
    } catch {
      /* no pointer lock active */
    }
    lockedTarget = currentTarget();
    targetLabel.textContent = describeTarget(lockedTarget);
    targetLabel.style.display = '';
    input.style.display = '';
    input.value = '';
    input.focus();
  }

  function close() {
    typing = false;
    if (input) {
      input.style.display = 'none';
      input.blur();
    }
    if (targetLabel) targetLabel.style.display = 'none';
  }

  function send() {
    const text = input.value.trim();
    if (text) {
      log.push({ kind: 'you', text });
      trimLog();
      renderLog();
      client?.send?.({ type: 'chat', text, to: lockedTarget });
    }
    close();
  }

  function onKeydown(e) {
    // isComposing: an IME composition's Enter must land in the input, not send a half-typed
    // message. repeat: holding Enter/T must not toggle open/send/close on every auto-repeat.
    // meta/ctrl/alt: Cmd/Ctrl/Alt+T or +Enter are OS/browser shortcuts, not "open chat".
    if (e.isComposing || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!typing) {
      if (e.code === 'Enter' || e.code === 'KeyT') {
        e.preventDefault();
        open();
      }
      return;
    }
    if (e.code === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.code === 'Enter') {
      e.preventDefault();
      send();
    }
    // every other key while typing falls through to the focused <input> as normal text entry
  }

  if (hasDom) {
    keydownHandler = onKeydown;
    document.addEventListener('keydown', keydownHandler);
    // Belt-and-suspenders alongside the blur listener above: covers the case where the lock is
    // re-acquired without the input ever losing focus (observed timing varies by browser).
    pointerLockHandler = () => {
      if (typing && document.pointerLockElement) close();
    };
    document.addEventListener('pointerlockchange', pointerLockHandler);
  }

  return {
    setConfig(config) {
      if (config && typeof config.TALK_RADIUS === 'number') radius = config.TALK_RADIUS;
    },
    setAgents(list) {
      roster = list || [];
    },
    // say message: { agent, text, to }
    pushSay({ agent, text }) {
      log.push({ kind: 'say', agent, text });
      trimLog();
      renderLog();
    },
    isTyping() {
      return typing;
    },
    update() {
      /* chat is event-driven; nothing to do per frame */
    },
    dispose() {
      if (hasDom && keydownHandler) document.removeEventListener('keydown', keydownHandler);
      if (hasDom && pointerLockHandler) document.removeEventListener('pointerlockchange', pointerLockHandler);
      root?.remove();
    },
  };
}
