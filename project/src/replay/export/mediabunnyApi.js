// The only module that imports 'mediabunny'. Everything else (and every Node test) stays free of it.
//
// Real API of mediabunny 1.61.4 (checked in node_modules/mediabunny/src):
//   Output:            new Output({ format, target })            (output.ts:510)
//                      output.addVideoTrack(source, { frameRate }) (output.ts:671)
//                      output.addAudioTrack(source, metadata)     (output.ts:727)
//                      await output.start()                       (output.ts:899)
//                      await output.finalize()                    (output.ts:1004)
//                      output.target.buffer -> ArrayBuffer | null after finalize
//   Mp4OutputFormat:   new Mp4OutputFormat(options?)              (output-format.ts:316)
//   BufferTarget:      new BufferTarget(); .buffer: ArrayBuffer   (target.ts:122)
//   CanvasSource:      new CanvasSource(canvas, { codec, bitrate }) (media-source.ts:1414)
//                      await source.add(timestampSec, durationSec) (media-source.ts:1447)
//   AudioBufferSource: new AudioBufferSource({ codec, bitrate })  (media-source.ts:2632)
//                      await source.add(audioBuffer)              (media-source.ts:2664)
//   Reading back:      new Input({ formats: ALL_FORMATS, source: new BufferSource(bytes) }) (input.ts:150)
//                      await input.getPrimaryVideoTrack()          (input.ts:433)
//                      await track.computePacketStats()            (input-track.ts:389) -> { packetCount, averagePacketRate, averageBitrate }
//                      await input.computeDuration()               (input.ts:360) -> seconds
//                      input.dispose()                              (input.ts:521)
//
// AudioBuffer is a browser type; addAudio is only called in the browser export.

import {
  AudioBufferSource,
  BufferSource,
  BufferTarget,
  CanvasSource,
  Input,
  ALL_FORMATS,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';

const VIDEO_CODEC = 'avc';
const AUDIO_CODEC = 'aac';
const AUDIO_BITRATE = 128000;

// videoBitrate is chosen by the caller (see videoBitrateFor in plan.js); 8 Mbit is the fallback.
// width and height are part of the contract; the canvas passed to addFrame carries the real size.
export function createMp4Writer({ width, height, fps, withAudio, videoBitrate = 8e6, audioSampleRate = 48000 }) {
  const bitrate = videoBitrate;
  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
  let video = null;
  let audio = null;
  let started = null;

  // Created lazily so a canvas can be passed in at the first addFrame call. The track must be added before start().
  function ensureVideo(canvas) {
    if (!video) {
      video = new CanvasSource(canvas, { codec: VIDEO_CODEC, bitrate });
      output.addVideoTrack(video, { frameRate: fps });
    }
    return video;
  }

  function ensureStarted() {
    if (!started) {
      if (withAudio) {
        audio = new AudioBufferSource({ codec: AUDIO_CODEC, bitrate: AUDIO_BITRATE });
        output.addAudioTrack(audio);
      }
      started = output.start();
    }
    return started;
  }

  return {
    async addFrame(canvas, timestampSeconds, durationSeconds) {
      const src = ensureVideo(canvas);
      await ensureStarted();
      await src.add(timestampSeconds, durationSeconds);
    },

    async addAudio(float32Mono, sampleRate = audioSampleRate) {
      if (!withAudio) throw new Error('addAudio called on a writer created without audio');
      if (!(float32Mono instanceof Float32Array)) throw new TypeError('addAudio expects a Float32Array');
      await ensureStarted();
      // AudioBufferSource only accepts AudioBuffer instances, so the samples are copied into one.
      const buffer = new AudioBuffer({ length: float32Mono.length, numberOfChannels: 1, sampleRate });
      buffer.copyToChannel(float32Mono, 0);
      await audio.add(buffer);
    },

    async finalize() {
      await ensureStarted();
      await output.finalize();
      return new Uint8Array(output.target.buffer);
    },
  };
}

// Reads an MP4 back and reports its packet count and duration. Used by tools/checks/export-check.mjs.
export async function countVideoPackets(bytes) {
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(bytes) });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('no video track in file');
    const stats = await track.computePacketStats();
    const durationSeconds = await input.computeDuration();
    return { packetCount: stats.packetCount, durationSeconds };
  } finally {
    input.dispose();
  }
}
