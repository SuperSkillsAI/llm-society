// DOM input for the ghost camera: keyboard flight, mouse look under pointer lock, wheel speed,
// click-to-follow and the F key. ghostCamera.js does the math; this file only reads events and hands
// the results over. Each frame, update(dt, camera) either flies the ghost or eases it toward the
// followed agent, then writes the pose onto the THREE camera.
import { pickAgentByRay } from './pick.js';
import { followPose, easeToward } from './ghostCamera.js';

// Forward vector for the ghost's current yaw/pitch, same formula as ghostCamera.update().
function forwardOf(state) {
  const cp = Math.cos(state.pitch);
  return [-Math.sin(state.yaw) * cp, Math.sin(state.pitch), -Math.cos(state.yaw) * cp];
}

function isEditable(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!target.isContentEditable;
}

const MOVE_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Space', 'KeyC', 'KeyE', 'KeyQ',
]);

export function installGhostControls({
  canvas,
  ghost,
  getAgents,
  onPick = () => {},
  onUnfollow = () => {},
  onFreeMove = () => {},
  isEnabled = () => true,
}) {
  const keys = new Set();
  const offs = []; // functions that remove one listener each
  let dragging = false;
  let dragMoved = 0;
  let lastX = 0;
  let lastY = 0;

  function listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    offs.push(() => target.removeEventListener(type, fn, opts));
  }

  // Agents may be missing or throw during a reconnect; treat that as "none visible right now".
  function agentsNow() {
    try {
      return getAgents?.() || [];
    } catch {
      return [];
    }
  }

  function stopFollowing() {
    ghost.follow(null);
    onUnfollow();
  }

  function nearestAgentName() {
    const p = ghost.state.position;
    let best = null;
    let bestD = Infinity;
    for (const a of agentsNow()) {
      if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) continue;
      const d = Math.hypot(a.x - p[0], a.y + 1 - p[1], a.z - p[2]); // to body centre
      if (d < bestD) {
        bestD = d;
        best = a.name;
      }
    }
    return best;
  }

  listen(window, 'keydown', (e) => {
    if (!isEnabled() || isEditable(e.target)) return; // never fly while typing into a field or in walk mode
    if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault(); // keep Space/Arrows from scrolling the page
    keys.add(e.code);
    if (MOVE_KEYS.has(e.code)) {
      if (ghost.state.following) stopFollowing();
      onFreeMove();
    }
    if (e.repeat) return;
    if (e.code === 'KeyF') {
      if (ghost.state.following) {
        stopFollowing();
      } else {
        const name = nearestAgentName();
        if (name) {
          ghost.follow(name);
          onPick(name);
        }
      }
    }
    if ((e.code === 'Escape' || e.code === 'Backspace') && ghost.state.following) {
      stopFollowing();
    }
  });
  listen(window, 'keyup', (e) => {
    keys.delete(e.code);
  });
  listen(window, 'blur', () => {
    keys.clear();
    dragging = false;
  });

  listen(canvas, 'mousedown', (e) => {
    if (!isEnabled()) return;
    if (e.button !== 0 && e.button !== 2) return;
    dragging = true;
    dragMoved = 0;
    lastX = e.clientX;
    lastY = e.clientY;
  });

  listen(window, 'mouseup', () => {
    dragging = false;
  });

  listen(document, 'mousemove', (e) => {
    if (!isEnabled()) return;
    if (document.pointerLockElement === canvas) {
      if (ghost.state.following) return; // the follow-cam owns the view while an agent is followed
      onFreeMove();
      ghost.look(e.movementX, e.movementY);
      return;
    }
    if (!dragging) return;
    const dx = Number.isFinite(e.movementX) && e.movementX !== 0 ? e.movementX : e.clientX - lastX;
    const dy = Number.isFinite(e.movementY) && e.movementY !== 0 ? e.movementY : e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    dragMoved += Math.hypot(dx, dy);
    if (dragMoved > 4) {
      if (ghost.state.following) stopFollowing();
      onFreeMove();
    }
    if (!ghost.state.following) {
      ghost.look(dx, dy);
    }
  });

  listen(canvas, 'click', () => {
    if (!isEnabled()) return;
    if (dragMoved > 5) {
      dragMoved = 0;
      return; // finished a drag-to-look gesture; do not lock pointer or pick an agent
    }
    if (document.pointerLockElement !== canvas) {
      // Short click takes the mouse for pointer-lock look; dragging works even without pointer lock.
      const p = canvas.requestPointerLock?.();
      p?.catch?.(() => {});
      return;
    }
    const name = pickAgentByRay(ghost.state.position, forwardOf(ghost.state), agentsNow());
    if (name) {
      ghost.follow(name);
      onPick(name);
    }
  });

  listen(
    canvas,
    'wheel',
    (e) => {
      if (!isEnabled()) return;
      e.preventDefault();
      ghost.wheel(e.deltaY);
    },
    { passive: false },
  );

  return {
    keys,

    update(dt, camera) {
      if (ghost.state.following) {
        const name = ghost.state.following;
        const agent = agentsNow().find((a) => a && a.name === name);
        if (!agent) {
          stopFollowing(); // the agent left the world (or the roster); release the camera
        } else {
          const goal = followPose({
            x: agent.x,
            y: agent.y,
            z: agent.z,
            yaw: Number.isFinite(agent.yaw) ? agent.yaw : 0,
          });
          const current = { position: [...ghost.state.position], yaw: ghost.state.yaw, pitch: ghost.state.pitch };
          ghost.setPose(easeToward(current, goal, dt));
        }
      } else {
        ghost.update(dt, keys);
      }
      if (camera) ghost.applyTo(camera);
    },

    dispose() {
      for (const off of offs.splice(0)) off();
      keys.clear();
    },
  };
}
