// Procedural ambient sound: gains from the listener's position and noise buffers for the mixer. Pure: no WebAudio.
import { nearestOnPolyline } from '../../../shared/layout.js';

const RIVER_REACH = 150;     // metres: river sound fades out beyond this
const WATERFALL_REACH = 250; // metres: waterfall sound fades out beyond this
const LOOP_FADE = 2000;      // samples used to close the loop without a click
const PEAK = 0.9;

const SEEDS = { river: 11, waterfall: 23, wind: 37 };
const POLE = { river: 0.08, waterfall: 0.4, wind: 0.01 }; // one-pole low-pass coefficient: lower = darker

const clamp01 = (v) => (v > 0 ? (v < 1 ? v : 1) : 0); // NaN maps to 0

// Seeded LCG, values in [-1, 1). Math.imul keeps the arithmetic exact in 32 bits.
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
}

// listener: { x, y, z } in metres (y up). layout: createLayout(...) from shared/layout.js.
// -> { river, waterfall, wind }, each 0..1
export function ambientGains({ listener, layout }) {
  const { x, y, z } = listener;

  // River: nearWater reports one nearest source, so measure the river edges directly when it is the waterfall.
  let riverDistance = Infinity;
  const near = layout.nearWater(x, z, RIVER_REACH);
  if (near && near.kind === 'river') {
    riverDistance = near.distance;
  } else if (layout.data.river) {
    for (const edge of [layout.data.river.edgeA, layout.data.river.edgeB]) {
      riverDistance = Math.min(riverDistance, nearestOnPolyline(edge, x, z).distance);
    }
  }
  const river = clamp01(1 - riverDistance / RIVER_REACH);

  const drop = layout.data.waterfall ? layout.data.waterfall.drop : null;
  const waterfall = drop ? clamp01(1 - Math.hypot(x - drop[0], z - drop[1]) / WATERFALL_REACH) : 0;

  // Wind grows with height: quiet at ground level, up to 0.5 at 60 m and above.
  const wind = 0.15 + 0.35 * clamp01(y / 60);

  return { river, waterfall, wind };
}

// A seamless loop of filtered noise, `seconds` long, peak 0.9.
export function makeNoiseBuffer(kind, seconds, sampleRate = 48000) {
  if (!Object.prototype.hasOwnProperty.call(SEEDS, kind)) throw new Error('unknown ambient kind');
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  const rand = lcg(SEEDS[kind]);
  const a = POLE[kind];
  let y = 0;
  for (let i = 0; i < n; i++) {
    y += a * (rand() - y);
    out[i] = y;
  }

  // Loop closure: blend the last samples toward the first ones so the value at the end equals the value at the start.
  // Done before normalising, so the peak is still exactly PEAK afterwards.
  const fade = Math.min(LOOP_FADE, Math.floor(n / 2));
  if (fade > 0) {
    const head = out.slice(0, fade);
    for (let k = 0; k < fade; k++) {
      const j = n - 1 - k;
      const w = 1 - k / fade; // k = 0 -> the last sample becomes head[0] exactly
      out[j] = out[j] * (1 - w) + head[k] * w;
    }
  }

  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0) {
    const scale = PEAK / peak;
    for (let i = 0; i < n; i++) out[i] *= scale;
  }
  return out;
}
