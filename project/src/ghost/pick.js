// Ray pick of an agent for the ghost camera's click-to-follow. Pure: origin and dir are [x,y,z]
// arrays, agents are [{ name, x, y, z }] with (x, y, z) the feet. Each agent is tested at its body
// centre (feet + 1 m) against a cylinder-ish radius around the ray.

const BODY_CENTRE_Y = 1.0;

export function pickAgentByRay(origin, dir, agents, { radius = 1.2, maxDistance = 400 } = {}) {
  if (!Array.isArray(origin) || !Array.isArray(dir) || !Array.isArray(agents)) return null;
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  if (!(len > 0)) return null;
  const d = [dir[0] / len, dir[1] / len, dir[2] / len];

  let best = null;
  for (const a of agents) {
    if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) continue;
    const target = [a.x, a.y + BODY_CENTRE_Y, a.z];
    const v = [target[0] - origin[0], target[1] - origin[1], target[2] - origin[2]];
    const t = v[0] * d[0] + v[1] * d[1] + v[2] * d[2];
    if (t <= 0 || t > maxDistance) continue; // behind the camera, or beyond the pick range
    const closest = [origin[0] + d[0] * t, origin[1] + d[1] * t, origin[2] + d[2] * t];
    const perp = Math.hypot(target[0] - closest[0], target[1] - closest[1], target[2] - closest[2]);
    if (perp > radius) continue;
    if (!best || t < best.t) best = { name: a.name, t };
  }
  return best ? best.name : null;
}
