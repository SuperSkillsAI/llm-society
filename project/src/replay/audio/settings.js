// Audio settings for the clip exporter. Pure: no browser, no files.
// Every patch is sanitised here so a bad value never reaches the mixer.

const PROVIDER_IDS = ['none', 'kokoro', 'elevenlabs'];
const BOOL_KEYS = ['voices', 'ambient', 'footsteps'];
const GAIN_KEYS = ['ambientGain', 'footstepGain', 'voiceGain'];
const GAIN_MAX = 2;

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function defaultAudioSettings() {
  return {
    voices: true,
    voiceProvider: 'none',
    ambient: false,
    footsteps: false,
    ambientGain: 0.5,
    footstepGain: 0.35,
    voiceGain: 1,
    sampleRate: 48000,
  };
}

// Returns a new object. Unknown keys are ignored; a bad provider id keeps the previous value.
// Gains are clamped to 0..GAIN_MAX; non-numeric gains are ignored.
export function mergeAudioSettings(base, patch) {
  const out = defaultAudioSettings();
  for (const source of [base || {}, patch || {}]) {
    for (const key of BOOL_KEYS) {
      if (has(source, key)) out[key] = !!source[key];
    }
    if (has(source, 'voiceProvider') && PROVIDER_IDS.includes(source.voiceProvider)) {
      out.voiceProvider = source.voiceProvider;
    }
    for (const key of GAIN_KEYS) {
      const v = source[key];
      if (has(source, key) && typeof v === 'number' && Number.isFinite(v)) {
        out[key] = Math.min(GAIN_MAX, Math.max(0, v));
      }
    }
    const rate = source.sampleRate;
    if (has(source, 'sampleRate') && typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
      out.sampleRate = Math.round(rate);
    }
  }
  return out;
}
