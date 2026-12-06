// Export plan: which recorded moment each output frame shows, and how much work the export is.
// Pure: no DOM, no canvas, no WebCodecs. Frame i always shows recorded time frameTimes(clip)[i].t.

import { frameCount, frameTimes, subFrameTimes } from '../clips.js';

// Video bitrate by frame size, from the export spec: 8 Mbit at 1080p and below, 20 at 1440p, 40 at 4K.
export function videoBitrateFor(width, height) {
  const pixels = width * height;
  if (pixels >= 3840 * 2160 * 0.9) return 40e6;
  if (pixels >= 2560 * 1440 * 0.9) return 20e6;
  return 8e6;
}

// Frame i is timed at i / fps (not accumulated), so there is no drift over a long clip.
export function planExport(clip) {
  const fps = clip.fps;
  const count = frameCount(clip);
  const frames = frameTimes(clip).map((f) => ({
    frame: f.frame,
    shotIndex: f.shotIndex,
    t: f.t,
    clipT0: f.clipT0,
    tsSeconds: f.frame / fps,
    durationSeconds: 1 / fps,
  }));
  return {
    frames,
    frameCount: count,
    durationSeconds: count / fps,
    width: clip.width,
    height: clip.height,
    fps,
  };
}

// Recorded times for the motion-blur sub-samples of one planned frame.
export function subSamples(clip, plannedFrame) {
  const shot = clip.shots[plannedFrame.shotIndex];
  return subFrameTimes(plannedFrame.t, shot.speed, clip.fps, clip.motionBlur);
}

export function exportCost(clip) {
  const plan = planExport(clip);
  const samples = clip.motionBlur.samples;
  const renders = plan.frameCount * samples;
  const warnings = [];
  if (clip.width >= 3840) {
    warnings.push('4K may not fit in memory on an 8 GB Mac; 1080p is recommended');
  }
  if (renders > 20000) {
    warnings.push('this export will take a long time');
  }
  if (clip.fps === 60 && samples > 4) {
    warnings.push('60 fps with many blur samples is very slow; use 24 fps for the film look');
  }
  return {
    frames: plan.frameCount,
    renders,
    megapixels: (clip.width * clip.height) / 1e6,
    warnings,
  };
}

// Equal weights for averaging the sub-samples of one frame.
export function blendWeights(samples) {
  const out = [];
  for (let k = 0; k < samples; k++) out.push(1 / samples);
  return out;
}
