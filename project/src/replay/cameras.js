// Camera math for replay shots. Pure: no THREE, no DOM.
// A camera pose is { position:[x,y,z], target:[x,y,z], fov } with fov in degrees (vertical).
// A rig says how the pose follows the recorded world; cameraFor() turns a rig into a pose at time t.

const DEG = Math.PI / 180;
const EYE_HEIGHT = 1.6;
const HEAD_HEIGHT = 1.45;
// Smoothing steps are fixed, so the result does not depend on the render frame rate.
const SMOOTH_STEP_MS = 1000 / 60;

export function fovFromFocal(focalMm, sensorHeightMm = 24) {
  return 2 * Math.atan(sensorHeightMm / (2 * focalMm)) / DEG;
}

export function focalFromFov(fovDeg, sensorHeightMm = 24) {
  return sensorHeightMm / (2 * Math.tan((fovDeg * DEG) / 2));
}

export function eyeOf(agent) {
  return [agent.x, agent.y + EYE_HEIGHT, agent.z];
}

export function headOf(agent) {
  return [agent.x, agent.y + HEAD_HEIGHT, agent.z];
}

// Project convention: yaw 0 faces -z, and yaw grows counter-clockwise seen from above.
function forwardOf(yaw) {
  return [-Math.sin(yaw), 0, -Math.cos(yaw)];
}

function rightOf(yaw) {
  return [Math.cos(yaw), 0, -Math.sin(yaw)];
}

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];

function wrapAngle(a) {
  return ((((a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
}

// Uniform Catmull-Rom through p1 and p2, with p0 and p3 as the neighbours.
function catmullRom(p0, p1, p2, p3, u) {
  const u2 = u * u;
  const u3 = u2 * u;
  return 0.5 * (
    2 * p1
    + (-p0 + p2) * u
    + (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2
    + (-p0 + 3 * p1 - 3 * p2 + p3) * u3
  );
}

function pathPose(rig, tt) {
  // Keys are sorted on a copy, so the caller's array is not reordered.
  const keys = [...rig.keys].sort((a, b) => a.t - b.t);
  const n = keys.length;
  if (tt <= keys[0].t) return poseOfKey(keys[0], rig.fov);
  if (tt >= keys[n - 1].t) return poseOfKey(keys[n - 1], rig.fov);

  let i = 0;
  while (i < n - 2 && keys[i + 1].t <= tt) i++;
  const k1 = keys[i];
  const k2 = keys[i + 1];
  // Exact key times return the key itself, so the path passes through its keys without rounding.
  if (tt === k1.t) return poseOfKey(k1, rig.fov);
  if (tt === k2.t) return poseOfKey(k2, rig.fov);

  const k0 = keys[Math.max(i - 1, 0)];
  const k3 = keys[Math.min(i + 2, n - 1)];
  const u = (tt - k1.t) / (k2.t - k1.t);
  const mix = (get) => [0, 1, 2].map((c) => catmullRom(get(k0)[c], get(k1)[c], get(k2)[c], get(k3)[c], u));
  const fovOf = (k) => (typeof k.fov === 'number' ? k.fov : rig.fov);
  return {
    position: mix((k) => k.position),
    target: mix((k) => k.target),
    fov: catmullRom(fovOf(k0), fovOf(k1), fovOf(k2), fovOf(k3), u),
  };
}

function poseOfKey(key, fallbackFov) {
  return {
    position: [...key.position],
    target: [...key.target],
    fov: typeof key.fov === 'number' ? key.fov : fallbackFov,
  };
}

// The agent a rig follows, or null when it is not in the context.
function agentOf(ctx, name) {
  if (!ctx || !ctx.agents) return null;
  const agent = ctx.agents instanceof Map ? ctx.agents.get(name) : ctx.agents[name];
  return agent || null;
}

export function cameraFor(rig, ctx) {
  const clipT0 = ctx.clipT0 ?? 0;
  const elapsedS = (ctx.t - clipT0) / 1000;

  switch (rig.type) {
    case 'free':
      return rig;

    case 'follow': {
      const agent = agentOf(ctx, rig.agent);
      if (!agent) return null;
      const distance = rig.distance ?? 5;
      const height = rig.height ?? 2.2;
      const head = headOf(agent);
      const back = scale(forwardOf(agent.yaw), -distance);
      return {
        position: add(add(head, back), [0, height - HEAD_HEIGHT, 0]),
        target: head,
        fov: rig.fov ?? 60,
      };
    }

    case 'shoulder': {
      const agent = agentOf(ctx, rig.agent);
      if (!agent) return null;
      const side = rig.side ?? 1;
      const head = headOf(agent);
      const fwd = forwardOf(agent.yaw);
      const right = rightOf(agent.yaw);
      const offset = add(scale(right, 0.45 * side), scale(fwd, -1.1));
      return {
        position: add(add(head, offset), [0, 0.35, 0]),
        target: add(head, scale(fwd, 12)),
        fov: rig.fov ?? 50,
      };
    }

    case 'orbit': {
      const agent = agentOf(ctx, rig.agent);
      if (!agent) return null;
      const radius = rig.radius ?? 6;
      const height = rig.height ?? 2.5;
      const angle = (rig.angle0 ?? 0) + (rig.omega ?? 0.4) * elapsedS;
      const head = headOf(agent);
      return {
        position: add(head, [Math.sin(angle) * radius, height - HEAD_HEIGHT, Math.cos(angle) * radius]),
        target: head,
        fov: rig.fov ?? 55,
      };
    }

    case 'tripod': {
      let target;
      if (Array.isArray(rig.lookAt)) {
        target = [...rig.lookAt];
      } else {
        const agent = agentOf(ctx, rig.lookAt);
        if (!agent) return null;
        target = headOf(agent);
      }
      return { position: [...rig.position], target, fov: rig.fov ?? 50 };
    }

    case 'pov': {
      const agent = agentOf(ctx, rig.agent);
      if (!agent) return null;
      const eye = eyeOf(agent);
      return {
        position: eye,
        target: add(eye, scale(forwardOf(agent.yaw), 10)),
        fov: rig.fov ?? 75,
      };
    }

    case 'drone': {
      const agent = agentOf(ctx, rig.agent);
      if (!agent) return null;
      const radius = rig.radius ?? 25;
      const height = rig.height ?? 18;
      const angle = (rig.angle0 ?? 0) + (rig.omega ?? 0.15) * elapsedS;
      return {
        position: [agent.x + Math.sin(angle) * radius, agent.y + height, agent.z + Math.cos(angle) * radius],
        target: [agent.x, agent.y + 1, agent.z],
        fov: rig.fov ?? 60,
      };
    }

    case 'path': {
      if (!Array.isArray(rig.keys) || rig.keys.length < 2) {
        throw new Error('path camera needs at least 2 keys');
      }
      return pathPose(rig, elapsedS * 1000);
    }

    default:
      throw new Error('unknown camera rig type: ' + rig.type);
  }
}

// Exponential smoothing of a yaw history [{t, yaw}] (sorted by t), integrated at fixed steps from the
// first sample to t. The smoothed value lags behind a turn and never takes the long way round.
export function smoothYaw(samples, t, halfLifeMs = 400) {
  if (!samples || samples.length === 0) return 0;
  let y = samples[0].yaw;
  let cur = samples[0].t;
  let idx = 0;
  while (cur < t) {
    const step = Math.min(SMOOTH_STEP_MS, t - cur);
    while (idx + 1 < samples.length && samples[idx + 1].t <= cur) idx++;
    const diff = wrapAngle(samples[idx].yaw - y);
    y += diff * (1 - 0.5 ** (step / halfLifeMs));
    cur += step;
  }
  // Keep the value in (-pi, pi] only when the integration has drifted past it, so a steady yaw is returned exactly.
  if (y > Math.PI || y < -Math.PI) y = wrapAngle(y);
  return y;
}

export function defaultRigFor(kind, agentName, free = null) {
  switch (kind) {
    case 'free':
      return {
        type: 'free',
        position: free?.position ?? [0, 2, 10],
        target: free?.target ?? [0, 1.5, 0],
        fov: free?.fov ?? 50,
      };
    case 'follow':
      return { type: 'follow', agent: agentName, distance: 5, height: 2.2, fov: 60 };
    case 'shoulder':
      return { type: 'shoulder', agent: agentName, side: 1, fov: 50 };
    case 'orbit':
      return { type: 'orbit', agent: agentName, radius: 6, height: 2.5, angle0: 0, omega: 0.4, fov: 55 };
    case 'tripod':
      return { type: 'tripod', position: [0, 2, 6], lookAt: agentName, fov: 50 };
    case 'pov':
      return { type: 'pov', agent: agentName, fov: 75 };
    case 'drone':
      return { type: 'drone', agent: agentName, radius: 25, height: 18, omega: 0.15, angle0: 0, fov: 60 };
    default:
      throw new Error('unknown camera rig kind: ' + kind);
  }
}
