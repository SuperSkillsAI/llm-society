// Free-fly camera for the public watch-only "ghost" viewer. Pure math on plain arrays: no THREE,
// no DOM, so ghost.test.js can exercise every rule. The ghost never collides with anything and
// agents cannot see it; it only moves inside WORLD_LIMITS. ghostControls.js feeds it key/mouse input
// and copies the result onto the real THREE camera with applyTo().

export const GHOST_BASE_SPEED = 20; // m/s at speedScale 1
export const FAST_FACTOR = 4; // Shift multiplies the speed by this
export const SPEED_MIN = 0.1;
export const SPEED_MAX = 20;
export const WORLD_LIMITS = { x0: -360, z0: -1400, x1: 2400, z1: 1000, yMin: -5, yMax: 400 };

const PITCH_LIMIT = 1.55;
const WHEEL_STEP = 1.15;

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

// Shortest-path angle blend, same idea as avatars.js lerpAngle. Kept local so this file stays free of
// THREE imports.
function lerpAngle(a, b, t) {
  const diff = (((b - a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return a + diff * t;
}

export function createGhost({ position = [0, 30, 40], yaw = 0, pitch = -0.2 } = {}) {
  const state = {
    position: [...position],
    yaw,
    pitch,
    speedScale: 1,
    following: null,
  };

  return {
    state,

    // Mouse look. dx/dy are pixels of pointer movement (movementX/Y).
    look(dx, dy, sensitivity = 0.0022) {
      state.yaw -= dx * sensitivity;
      state.pitch = clamp(state.pitch - dy * sensitivity, -PITCH_LIMIT, PITCH_LIMIT);
    },

    // Mouse wheel: each notch changes the flight speed by about 15 %.
    wheel(deltaY) {
      const next = state.speedScale * (deltaY < 0 ? WHEEL_STEP : 1 / WHEEL_STEP);
      state.speedScale = clamp(next, SPEED_MIN, SPEED_MAX);
    },

    // keys: a Set of KeyboardEvent.code strings currently held.
    update(dt, keys) {
      if (state.following) return; // the follow-cam owns the pose while an agent is followed

      const { yaw: ry, pitch: rp } = state;
      const f = [-Math.sin(ry) * Math.cos(rp), Math.sin(rp), -Math.cos(ry) * Math.cos(rp)];
      const r = [Math.cos(ry), 0, -Math.sin(ry)];

      const dir = [0, 0, 0];
      const add = (v, k) => {
        dir[0] += v[0] * k;
        dir[1] += v[1] * k;
        dir[2] += v[2] * k;
      };
      if (keys.has('KeyW') || keys.has('ArrowUp')) add(f, 1);
      if (keys.has('KeyS') || keys.has('ArrowDown')) add(f, -1);
      if (keys.has('KeyD') || keys.has('ArrowRight')) add(r, 1);
      if (keys.has('KeyA') || keys.has('ArrowLeft')) add(r, -1);
      if (keys.has('Space') || keys.has('KeyE')) add([0, 1, 0], 1);
      if (keys.has('KeyC') || keys.has('KeyQ')) add([0, 1, 0], -1);

      // Diagonal moves are normalised so W+D covers the same distance per second as W alone.
      const len = Math.hypot(dir[0], dir[1], dir[2]);
      if (len > 1) {
        dir[0] /= len;
        dir[1] /= len;
        dir[2] /= len;
      }

      const fast = keys.has('ShiftLeft') || keys.has('ShiftRight');
      const speed = GHOST_BASE_SPEED * state.speedScale * (fast ? FAST_FACTOR : 1);
      const [x, y, z] = state.position;
      state.position = [
        clamp(x + dir[0] * speed * dt, WORLD_LIMITS.x0, WORLD_LIMITS.x1),
        clamp(y + dir[1] * speed * dt, WORLD_LIMITS.yMin, WORLD_LIMITS.yMax),
        clamp(z + dir[2] * speed * dt, WORLD_LIMITS.z0, WORLD_LIMITS.z1),
      ];
    },

    // name = agent name to follow; null (or empty) releases the follow.
    follow(name) {
      state.following = name ? String(name) : null;
    },

    // Used by "LIVE" jumps and by the follow-cam easing. Only the fields given are overwritten.
    setPose({ position, yaw, pitch } = {}) {
      if (Array.isArray(position) && position.length === 3) state.position = [...position];
      if (Number.isFinite(yaw)) state.yaw = yaw;
      if (Number.isFinite(pitch)) state.pitch = clamp(pitch, -PITCH_LIMIT, PITCH_LIMIT);
    },

    // Writes the pose onto any camera-like object (THREE.PerspectiveCamera in the browser).
    applyTo(camera) {
      camera.rotation.order = 'YXZ';
      camera.position.set(state.position[0], state.position[1], state.position[2]);
      camera.rotation.set(state.pitch, state.yaw, 0);
    },
  };
}

// Pose that puts the camera behind an agent, looking at its head. a = { x, y, z, yaw } with (x, z)
// the feet in metres and y the feet height. Agent forward is (-sin(yaw), 0, -cos(yaw)), the same
// convention as the rest of the world.
export function followPose(agent, { distance = 5, height = 2.2 } = {}) {
  const fx = -Math.sin(agent.yaw);
  const fz = -Math.cos(agent.yaw);
  const position = [agent.x - fx * distance, agent.y + height, agent.z - fz * distance];
  const target = [agent.x, agent.y + 1.45, agent.z];
  const dir = [target[0] - position[0], target[1] - position[1], target[2] - position[2]];
  const yaw = Math.atan2(-dir[0], -dir[2]);
  const pitch = Math.atan2(dir[1], Math.hypot(dir[0], dir[2]));
  return { position, yaw, pitch };
}

// Blends the current pose toward the goal. halfLife is the time for half of the remaining gap to
// close, so the motion is frame-rate independent.
export function easeToward(current, goal, dtSeconds, halfLifeSeconds = 0.25) {
  const k = 1 - 0.5 ** (dtSeconds / halfLifeSeconds);
  const position = current.position.map((v, i) => v + (goal.position[i] - v) * k);
  return {
    position,
    yaw: lerpAngle(current.yaw, goal.yaw, k),
    pitch: current.pitch + (goal.pitch - current.pitch) * k,
  };
}
