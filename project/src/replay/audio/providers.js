// Speech providers behind one shape: { id, voices, async synthesize(text, voiceId) -> { samples, sampleRate } }.
// The provider is chosen later; each adapter loads its own dependency only when first used.
import { KOKORO_VOICES } from './voices.js';

const NONE_RATE = 24000;
const ELEVEN_RATE = 24000;
// Kept in a variable so the bundler does not try to resolve the package at build time; it is optional.
const KOKORO_MODULE = 'kokoro-js';
const KOKORO_MISSING = 'kokoro-js is not installed: run `npm install kokoro-js` in the combined-world folder after the owner picks Kokoro';

// 16-bit little-endian PCM bytes -> Float32 in -1..1. DataView keeps the byte order fixed on any CPU.
export function pcm16ToFloat32(arrayBuffer) {
  const count = Math.floor(arrayBuffer.byteLength / 2);
  const view = new DataView(arrayBuffer);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

// Silence with a plausible spoken length, so the exporter can still place the line on the timeline.
export function createNoneProvider() {
  return {
    id: 'none',
    voices: ['silent'],
    async synthesize(text) {
      const duration = Math.min(8, Math.max(0.6, String(text).length * 0.06));
      return { samples: new Float32Array(Math.round(duration * NONE_RATE)), sampleRate: NONE_RATE };
    },
  };
}

export function createKokoroProvider({
  loadModule = () => import(/* @vite-ignore */ KOKORO_MODULE),
  modelId = 'onnx-community/Kokoro-82M-v1.0-ONNX',
  dtype = 'q8',
  device = 'wasm',
} = {}) {
  // Cache the promise, not the result, so parallel first calls share one model load.
  let ttsPromise = null;
  const getTts = () => {
    if (!ttsPromise) {
      ttsPromise = (async () => {
        let mod;
        try {
          mod = await loadModule();
        } catch {
          throw new Error(KOKORO_MISSING);
        }
        return mod.KokoroTTS.from_pretrained(modelId, { dtype, device });
      })();
      // a failed load clears the cache so a later call can retry
      ttsPromise.catch(() => { ttsPromise = null; });
    }
    return ttsPromise;
  };
  return {
    id: 'kokoro',
    voices: KOKORO_VOICES,
    async synthesize(text, voiceId) {
      const tts = await getTts();
      const out = await tts.generate(text, { voice: voiceId });
      return { samples: out.audio, sampleRate: out.sampling_rate };
    },
  };
}

export function createElevenLabsProvider({
  apiKey,
  voiceIds = [],
  fetchImpl = fetch,
  modelId = 'eleven_multilingual_v2',
} = {}) {
  return {
    id: 'elevenlabs',
    voices: voiceIds,
    async synthesize(text, voiceId) {
      // the key is only ever sent in the header; it is never logged or put in an error message
      if (!apiKey) throw new Error('ElevenLabs needs an API key');
      const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=pcm_24000`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/pcm' },
        body: JSON.stringify({ text, model_id: modelId }),
      });
      if (!res.ok) throw new Error('ElevenLabs said ' + res.status);
      const samples = pcm16ToFloat32(await res.arrayBuffer());
      return { samples, sampleRate: ELEVEN_RATE };
    },
  };
}

// Unknown ids fall back to silence, so a typo in settings never breaks an export.
export function createProvider(id, options = {}) {
  if (id === 'kokoro') return createKokoroProvider(options);
  if (id === 'elevenlabs') return createElevenLabsProvider(options);
  return createNoneProvider();
}
