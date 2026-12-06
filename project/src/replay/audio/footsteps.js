// Footstep timing from a walked track, and the click sound used for each step. Pure.

const EPS = 1e-9; // metres: absorbs floating-point drift so a step exactly at a multiple of stride still counts

// track: [{ t (ms), x, z, speed (m/s) }] sorted by t.
// Emits one step each time the ground distance walked passes a multiple of `stride`, while the agent
// moves at or above `minSpeed`. Feet alternate: even steps are 'left', odd steps 'right'.
// Positions and times are linearly interpolated at the crossing point; t is rounded to whole ms.
export function footstepTimes({ track, stride = 0.7, minSpeed = 0.3 }) {
  const out = [];
  let dist = 0;     // metres walked since the last stop
  let mark = 1;     // next multiple of stride to emit
  let steps = 0;    // total steps so far (drives the foot)
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1], b = track[i];
    if (a.speed < minSpeed || b.speed < minSpeed) {
      dist = 0;
      mark = 1;
      continue;
    }
    const seg = Math.hypot(b.x - a.x, b.z - a.z);
    if (seg === 0) continue;
    const start = dist;
    dist += seg;
    while (mark * stride <= dist + EPS) {
      const f = Math.min(1, Math.max(0, (mark * stride - start) / seg));
      out.push({
        t: Math.round(a.t + f * (b.t - a.t)),
        x: a.x + f * (b.x - a.x),
        z: a.z + f * (b.z - a.z),
        foot: steps % 2 === 0 ? 'left' : 'right',
      });
      steps++;
      mark++;
    }
  }
  return out;
}

// A short heel-strike click: seeded noise with a fast exponential decay, 0.08 s, peak 0.9.
export function makeFootstepClick(sampleRate = 48000) {
  const n = Math.round(0.08 * sampleRate);
  const out = new Float32Array(n);
  let s = 5;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const noise = (s / 4294967296) * 2 - 1;
    const t = i / sampleRate;
    out[i] = noise * Math.exp(-t * 60);
    peak = Math.max(peak, Math.abs(out[i]));
  }
  if (peak > 0) {
    const scale = 0.9 / peak;
    for (let i = 0; i < n; i++) out[i] *= scale;
  }
  return out;
}
