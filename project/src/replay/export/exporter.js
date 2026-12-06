// The export loop: walks the plan, renders motion-blur sub-samples, composes post effects and writes the MP4.
// Browser code. mediabunnyApi.js is imported lazily, so this module loads in Node without mediabunny.
// Time comes only from the plan: nothing here reads the wall clock or random numbers.

import { validateClip } from '../clips.js';
import { planExport, subSamples, exportCost, videoBitrateFor } from './plan.js';
import { collectSpeechEvents, renderClipAudio } from './audioRender.js';
import { collectSpeech, captionLines, drawCaptions, drawLetterbox, drawOverlays, dofParams } from './postfx.js';
import { mergeAudioSettings } from '../audio/settings.js';
import { createNoneProvider } from '../audio/providers.js';

const YIELD_EVERY_FRAMES = 120;   // let the browser repaint during long exports
const HEAD_OFFSET_M = 2.1;        // must match postfx.js so the cached projections line up with drawOverlays

const overlaysOn = (o) => !!(o && (o.names || o.needs || o.thoughts));

// Returns { bytes, frames, durationSeconds, notes }. Throws on an invalid clip or when shouldCancel() is true.
export async function exportClip({
  clip,
  frameRenderer,
  getSpeechBetween = async () => [],
  audioSettings = null,
  provider = null,
  roster = [],
  layout = null,
  tracks = {},
  thoughts = {},
  createComposer = null,
  onProgress = () => {},
  shouldCancel = () => false,
  createCanvas = () => document.createElement('canvas'),
  mediabunny = null,
  ensureLoaded = null,
  applyMood = null,
  zones = null,
}) {
  const v = validateClip(clip);
  if (!v.ok) throw new Error('clip is not valid: ' + v.errors.join('; '));

  const plan = planExport(clip);
  const cost = exportCost(clip);
  const { width, height, fps } = plan;
  const settings = mergeAudioSettings(audioSettings, null);
  const samples = clip.motionBlur.samples;

  const out = createCanvas();
  out.width = width;
  out.height = height;
  const ctx = out.getContext('2d');
  frameRenderer.setSize(width, height);

  let acc = null;
  let accCtx = null;
  if (samples > 1) {
    acc = createCanvas();
    acc.width = width;
    acc.height = height;
    accCtx = acc.getContext('2d');
  }

  let composer = null;
  try {
    // Audio is rendered first, so the writer knows up front whether it needs an audio track.
    const speech = await collectSpeechEvents(clip, getSpeechBetween);
    const audio = await renderClipAudio({
      clip,
      speech,
      settings,
      provider: provider ?? createNoneProvider(),
      roster,
      tracks,
      layout,
    });

    const writer = (mediabunny ?? (await import('./mediabunnyApi.js'))).createMp4Writer({
      width,
      height,
      fps,
      withAudio: audio.hasAudio,
      videoBitrate: videoBitrateFor(width, height),
      audioSampleRate: settings.sampleRate,
    });

    let captionSpeech = [];
    for (const pf of plan.frames) {
      if (shouldCancel()) throw new Error('export cancelled');

      const shot = clip.shots[pf.shotIndex];
      const times = subSamples(clip, pf);
      const centre = Math.floor(times.length / 2);
      const wantOverlays = overlaysOn(shot.overlays);
      const dofOn = !!(shot.lens && shot.lens.dof && shot.lens.dof.enabled && createComposer);

      // Overlays and captions are drawn once per frame, sharp, from the centre sub-sample only.
      let centreAgents = null;
      let centreHeads = null;

      for (let k = 0; k < times.length; k++) {
        const t = times[k];
        if (ensureLoaded) await ensureLoaded(t);
        const { sample, pose } = frameRenderer.prepare({ t, shot, clipT0: pf.clipT0 });
        if (pf.frame === 0 && k === 0) {
          if (zones && typeof zones.ensureLoaded === 'function' && pose?.position) {
            await zones.ensureLoaded(pose.position, 80);
          }
          if (applyMood && pose?.position) applyMood(pose.position);
        } else {
          if (applyMood && pose?.position) applyMood(pose.position);
          if (k === 0 && zones && typeof zones.ensureLoaded === 'function' && pose?.position) {
            await zones.ensureLoaded(pose.position, 80);
          }
        }

        if (k === centre) {
          captionSpeech = collectSpeech(captionSpeech, sample?.speech ?? [], pf.t);
          if (wantOverlays) {
            centreAgents = frameRenderer.getAgents();
            centreHeads = new Map();
            for (const a of centreAgents) {
              const y = a.y + HEAD_OFFSET_M;
              centreHeads.set(`${a.x},${y},${a.z}`, frameRenderer.project(a.x, y, a.z));
            }
          }
        }

        if (dofOn) {
          const dp = dofParams({ dof: shot.lens.dof, agents: frameRenderer.getAgents(), pose });
          if (!composer) {
            composer = createComposer({ dof: dp });
          } else if (typeof composer.setDof === 'function') {
            composer.setDof(dp);
          } else if (composer.bokehPass?.uniforms) {
            if (dp.focus != null && composer.bokehPass.uniforms.focus) composer.bokehPass.uniforms.focus.value = dp.focus;
            if (dp.aperture != null && composer.bokehPass.uniforms.aperture) composer.bokehPass.uniforms.aperture.value = dp.aperture;
            if (dp.maxblur != null && composer.bokehPass.uniforms.maxblur) composer.bokehPass.uniforms.maxblur.value = dp.maxblur;
          }
          composer.render();
        } else {
          frameRenderer.render();
        }

        if (samples === 1) {
          ctx.drawImage(frameRenderer.canvas, 0, 0, width, height);
        } else {
          // Running average: the k-th sample is blended in with weight 1/(k+1), so the result is the mean of all so far.
          accCtx.globalAlpha = k === 0 ? 1 : 1 / (k + 1);
          accCtx.drawImage(frameRenderer.canvas, 0, 0, width, height);
          accCtx.globalAlpha = 1;
        }
      }

      if (samples > 1) ctx.drawImage(acc, 0, 0, width, height);

      if (wantOverlays) {
        const projectCentre = (x, y, z) => centreHeads.get(`${x},${y},${z}`) ?? frameRenderer.project(x, y, z);
        drawOverlays(ctx, { agents: centreAgents, project: projectCentre, settings: shot.overlays, thoughts }, { width, height });
      }
      if (shot.captions) {
        drawCaptions(ctx, captionLines(captionSpeech, pf.t), width, height, { letterbox: shot.letterbox });
      }
      if (shot.letterbox) drawLetterbox(ctx, width, height, shot.letterbox);

      await writer.addFrame(out, pf.tsSeconds, pf.durationSeconds);
      onProgress({ frame: pf.frame + 1, of: plan.frameCount });
      if ((pf.frame + 1) % YIELD_EVERY_FRAMES === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }

    if (audio.hasAudio) await writer.addAudio(audio.samples, settings.sampleRate);
    const bytes = await writer.finalize();
    return {
      bytes,
      frames: plan.frameCount,
      durationSeconds: plan.durationSeconds,
      notes: [...cost.warnings, ...audio.notes],
    };
  } finally {
    if (composer && typeof composer.dispose === 'function') {
      try { composer.dispose(); } catch {}
    }
    out.width = 0;
    out.height = 0;
    if (acc) {
      acc.width = 0;
      acc.height = 0;
    }
  }
}
