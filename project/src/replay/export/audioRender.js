// Audio for one exported clip: spoken lines at their recorded times, ambient sound and footsteps.
// Pure compute (no WebAudio): the caller turns the Float32Array into an AudioBuffer for the MP4 writer.
// Times: speech and track times are clip-output milliseconds (tClip); samples are offsets from 0.

import { clipDurationMs, shotDurationMs } from '../clips.js';
import { planMix, resampleLinear } from '../audio/mixer.js';
import { assignVoices, voiceFor } from '../audio/voices.js';
import { ambientGains, makeNoiseBuffer } from '../audio/ambient.js';
import { footstepTimes, makeFootstepClick } from '../audio/footsteps.js';

const AMBIENT_LOOP_SECONDS = 4;
const AMBIENT_LEVEL = 0.3;      // ambient bed is kept well under the voices
const FOOTSTEP_RANGE_M = 60;    // footsteps fade to silent at this distance from the camera
const SPAWN_LISTENER = { x: 0, y: 1.75, z: 0 };
const KINDS = ['river', 'waterfall', 'wind'];

// Every speech event in the clip, placed on the clip's output timeline.
// getSpeechBetween(t0, t1) -> [{ agent, text, to, t }] recorded in [t0, t1).
// A shot at speed s runs its recorded span s times faster, so its events move by (t - startT) / speed.
export async function collectSpeechEvents(clip, getSpeechBetween) {
  const out = [];
  let shotOffsetMs = 0;
  for (const shot of clip.shots) {
    const items = (await getSpeechBetween(shot.startT, shot.endT)) || [];
    for (const e of items) {
      if (e.t < shot.startT || e.t >= shot.endT) continue;
      out.push({
        agent: e.agent,
        text: e.text,
        to: e.to ?? null,
        tClip: shotOffsetMs + (e.t - shot.startT) / shot.speed,
      });
    }
    shotOffsetMs += shotDurationMs(shot);
  }
  return out.sort((a, b) => a.tClip - b.tClip);
}

// Returns { samples: Float32Array | null, hasAudio, notes }. samples is null when nothing was mixed.
export async function renderClipAudio({
  clip,
  speech = [],
  settings,
  provider,
  roster = [],
  tracks = {},
  layout = null,
  sampleRate = settings.sampleRate,
}) {
  const notes = [];
  const durationMs = clipDurationMs(clip);
  const lengthSamples = Math.round((durationMs / 1000) * sampleRate);
  const out = new Float32Array(lengthSamples);
  let mixed = false;

  const voicesOn = !!settings.voices && !!provider && provider.id !== 'none';
  const ambientOn = !!settings.ambient && !!layout;
  const footstepsOn = !!settings.footsteps && !!tracks.agents;
  if (settings.ambient && !layout) notes.push('ambient sound needs a map layout; skipped');
  if (!voicesOn && !ambientOn && !footstepsOn) return { samples: null, hasAudio: false, notes };

  const cameraAt = (sec) => {
    const p = tracks.camera ? tracks.camera(Math.max(0, sec)) : null;
    return p || SPAWN_LISTENER;
  };
  if ((ambientOn || footstepsOn) && !tracks.camera) {
    notes.push('no camera track: ambient and footsteps were placed from the spawn point');
  }

  // Voices: each line is synthesised once per voice and text, then placed at its recorded time.
  if (voicesOn && speech.length > 0) {
    const names = [...new Set([...roster, ...speech.map((s) => s.agent)])];
    let voices = null;
    try {
      voices = assignVoices(names, provider.voices);
    } catch (err) {
      notes.push(`voices unavailable: ${err.message}`);
    }
    if (voices) {
      const lines = new Map();
      const failed = new Set();
      const placed = [];
      for (const s of speech) {
        const voice = voiceFor(voices, s.agent);
        const key = `${voice}\n${s.text}`;
        if (!lines.has(key) && !failed.has(key)) {
          try {
            lines.set(key, await provider.synthesize(s.text, voice));
          } catch (err) {
            failed.add(key);
            notes.push(`no voice for ${s.agent}: ${err.message}`);
          }
        }
        if (lines.has(key)) placed.push({ agent: s.agent, text: key, to: s.to, t: s.tClip });
      }
      // Summed here rather than through renderMix: renderMix soft-limits each call, and the single limiter
      // at the end must be the only one, or loud overlaps are squashed twice.
      const placements = planMix({ speech: placed, clipStartMs: 0, clipEndMs: durationMs, sampleRate, fps: clip.fps });
      for (const p of placements) {
        const line = lines.get(p.text);
        if (!line) continue;
        const data = resampleLinear(line.samples, line.sampleRate, sampleRate);
        for (let i = 0; i < data.length; i++) {
          const at = p.startSample + i;
          if (at >= lengthSamples) break;
          out[at] += data[i] * settings.voiceGain;
        }
        mixed = true;
      }
    }
  }

  // Ambient bed: the gains are measured once per second and ramped linearly between seconds, so nothing clicks.
  if (ambientOn && lengthSamples > 0) {
    const seconds = Math.ceil(lengthSamples / sampleRate);
    const gains = [];
    for (let k = 0; k <= seconds; k++) gains.push(ambientGains({ listener: cameraAt(k), layout }));
    const loops = {};
    for (const kind of KINDS) loops[kind] = makeNoiseBuffer(kind, AMBIENT_LOOP_SECONDS, sampleRate);
    const scale = settings.ambientGain * AMBIENT_LEVEL;
    for (let i = 0; i < lengthSamples; i++) {
      const pos = i / sampleRate;
      const k = Math.floor(pos);
      const frac = pos - k;
      const g0 = gains[k];
      const g1 = gains[k + 1];
      let v = 0;
      for (const kind of KINDS) {
        const g = g0[kind] + (g1[kind] - g0[kind]) * frac;
        const loop = loops[kind];
        v += loop[i % loop.length] * g * scale;
      }
      out[i] += v;
    }
    mixed = true;
  }

  // Footsteps: one click per step, quieter the further the agent is from the camera at that moment.
  if (footstepsOn) {
    const click = makeFootstepClick(sampleRate);
    for (const track of Object.values(tracks.agents)) {
      for (const step of footstepTimes({ track })) {
        const sec = step.t / 1000;
        const cam = cameraAt(Math.floor(sec));
        const dist = Math.hypot(step.x - cam.x, step.z - cam.z);
        const gain = Math.max(0, 1 - dist / FOOTSTEP_RANGE_M) * settings.footstepGain;
        if (gain <= 0) continue;
        const start = Math.round(sec * sampleRate);
        for (let i = 0; i < click.length; i++) {
          const at = start + i;
          if (at < 0) continue;
          if (at >= lengthSamples) break;
          out[at] += click[i] * gain;
        }
        mixed = true;
      }
    }
  }

  if (!mixed) return { samples: null, hasAudio: false, notes };
  // Soft limit so overlapping lines can never clip past -1..1.
  for (let i = 0; i < lengthSamples; i++) out[i] = Math.tanh(out[i]);
  return { samples: out, hasAudio: true, notes };
}
