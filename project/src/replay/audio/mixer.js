// Speech scheduling and mixing for a clip. Pure: plain arrays and Float32Arrays only.
// Times: speech `t` and clip bounds are epoch milliseconds; sample and frame positions are offsets from clipStartMs.

// Linear resampling. Endpoints map exactly to the first and last input samples.
export function resampleLinear(samples, fromRate, toRate) {
  if (fromRate === toRate) return Float32Array.from(samples);
  const outLen = resampledLength(samples.length, fromRate, toRate);
  const out = new Float32Array(outLen);
  const step = fromRate / toRate;
  for (let i = 0; i < outLen; i++) {
    const pos = i * step;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = samples[i0] + (samples[i1] - samples[i0]) * frac;
  }
  return out;
}

function resampledLength(n, fromRate, toRate) {
  return fromRate === toRate ? n : Math.round((n * toRate) / fromRate);
}

// Which speech events fall inside the clip, and where they start.
export function planMix({ speech, clipStartMs, clipEndMs, sampleRate = 48000, fps = 24 }) {
  const placements = [];
  for (const ev of speech || []) {
    if (ev.t < clipStartMs || ev.t >= clipEndMs) continue;
    const offsetSec = (ev.t - clipStartMs) / 1000;
    placements.push({
      agent: ev.agent,
      text: ev.text,
      to: ev.to,
      startSample: Math.round(offsetSec * sampleRate),
      startFrame: Math.round(offsetSec * fps),
    });
  }
  // Array sort is stable, so events with the same start keep their input order.
  placements.sort((a, b) => a.startSample - b.startSample);
  return placements;
}

// Adds each line into one mono buffer at its start sample, then soft-limits the result.
// lines: Map from speech text to { samples, sampleRate }.
export function renderMix({ placements, lines, lengthSamples, sampleRate = 48000, gain = 1 }) {
  const out = new Float32Array(lengthSamples);
  for (const p of placements) {
    const line = lines.get(p.text);
    if (!line) continue;
    const data = resampleLinear(line.samples, line.sampleRate, sampleRate);
    const start = p.startSample;
    for (let i = 0; i < data.length; i++) {
      const at = start + i;
      if (at < 0) continue;
      if (at >= lengthSamples) break;
      out[at] += data[i];
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = Math.tanh(out[i] * gain);
  return out;
}

// Where each line ends, in output samples. Used to check that speech stays in sync to the end of a clip.
export function speechEndSamples(placements, lines, sampleRate = 48000) {
  return placements.map((p) => {
    const line = lines.get(p.text);
    if (!line) return p.startSample;
    return p.startSample + resampledLength(line.samples.length, line.sampleRate, sampleRate);
  });
}
