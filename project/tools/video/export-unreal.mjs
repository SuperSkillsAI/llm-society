#!/usr/bin/env node
// Exports what Unreal Engine needs to render this world: the ground (a heightmap), the map's layout, and the
// movement of every agent for each highlight clip, already in Unreal's own coordinates.
//   node tools/video/export-unreal.mjs map                          -> unreal/map/
//   node tools/video/export-unreal.mjs clips recordings/quick-3     -> unreal/clips/<clip>.json  (from highlights.json)
//
// Coordinates: the sim is x east, y up, z south, metres. Unreal here is X = east, Y = south, Z = up, in centimetres
// (so a point is [x*100, z*100, y*100]). A robot's facing is exported as ueYawDeg, ready to use in Unreal.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { makeHeight } from '../../src/terrain.js';
import { applyFrame, emptyState, parseChunkText } from '../../shared/replayFormat.js';

const W = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(W, 'unreal');
const mode = process.argv[2];
const CM = 100;

// sim yaw (0 = facing north = -z, positive turns left) -> Unreal yaw in degrees (0 = facing +X east, positive turns toward +Y south)
const ueYaw = (yaw) => Math.round(((Math.atan2(-Math.cos(yaw), -Math.sin(yaw)) * 180) / Math.PI) * 10) / 10;

if (mode === 'map') {
  const manifest = JSON.parse(fs.readFileSync(path.join(W, 'src', 'manifest.json'), 'utf8'));
  const height = makeHeight(manifest);
  const [bx0, bz0, bx1] = manifest.layout.worldBounds;           // -260, -1300, 2300 ...
  const size = Math.ceil(bx1 - bx0);                             // a square covering the whole world, east to west
  const N = 2017;                                                // one of Unreal's landscape sizes (2017 x 2017 samples)
  const step = size / (N - 1);
  const Z_SCALE = 100;                                           // Unreal landscape Z scale: one 16-bit step = Z_SCALE/128 cm
  const raw = Buffer.alloc(N * N * 2);
  let hMin = Infinity, hMax = -Infinity;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const h = height(bx0 + i * step, bz0 + j * step);
    hMin = Math.min(hMin, h); hMax = Math.max(hMax, h);
    const v = Math.max(0, Math.min(65535, Math.round(32768 + (h * CM * 128) / Z_SCALE)));
    raw.writeUInt16LE(v, (j * N + i) * 2);
  }
  fs.mkdirSync(path.join(OUT, 'map'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'map', 'heightmap.r16'), raw);
  const toUnreal = (p) => [Math.round(p[0] * CM), Math.round(p[1] * CM)];
  fs.writeFileSync(path.join(OUT, 'map', 'map.json'), JSON.stringify({
    note: 'Landscape import: heightmap.r16 is 16-bit little-endian, N x N samples, north (smallest z) is the first row. Landscape location = originCm, scale X and Y = sampleSpacingCm, scale Z = zScale.',
    units: 'centimetres, Unreal axes X east, Y south, Z up',
    samples: N, sampleSpacingCm: Math.round(step * CM * 100) / 100, zScale: Z_SCALE, originCm: [Math.round(bx0 * CM), Math.round(bz0 * CM), 0],
    heightRangeM: [Math.round(hMin * 100) / 100, Math.round(hMax * 100) / 100], worldBoundsM: manifest.layout.worldBounds,
    zones: manifest.zones.map((z) => ({ id: z.id, name: z.name ?? z.id, rectCm: z.rect.map((v) => Math.round(v * CM)) })),
    road: manifest.road, spawn: manifest.spawn,
    layout: manifest.layout,
  }, null, 1));
  console.log(`map: ${N}x${N} heightmap (${Math.round(step * 100) / 100} m between samples), heights ${hMin.toFixed(1)}..${hMax.toFixed(1)} m -> unreal/map/`);
} else if (mode === 'clips') {
  const dir = path.resolve(process.argv[3] || '.');
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'replay', 'index.json'), 'utf8'));
  const T0 = Math.min(...index.chunks.map((c) => c.startT));
  const clips = JSON.parse(fs.readFileSync(path.join(dir, 'highlights.json'), 'utf8'));
  const FPS = 30;
  const cache = new Map();
  const load = (c) => { if (!cache.has(c.file)) cache.set(c.file, parseChunkText(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'replay', c.file))).toString())); return cache.get(c.file); };
  fs.mkdirSync(path.join(OUT, 'clips'), { recursive: true });
  for (const clip of clips) {
    const t0 = T0 + clip.at * 1000, t1 = t0 + clip.seconds * 1000;
    const chunks = index.chunks.filter((c) => c.endT >= t0 - 20000 && c.startT <= t1).sort((a, b) => a.startT - b.startT);
    const frames = chunks.flatMap((c) => load(c).frames).sort((a, b) => a.t - b.t);
    // start from the last full snapshot at or before the window, then replay frames forward
    let start = 0;
    for (let i = 0; i < frames.length; i++) { if (frames[i].t > t0) break; if (frames[i].k === 'S') start = i; }
    const state = emptyState();
    const tracks = {};
    const speech = [];
    let fi = start;
    for (let s = 0; s <= clip.seconds * FPS; s++) {
      const ts = t0 + (s * 1000) / FPS;
      while (fi < frames.length && frames[fi].t <= ts) {
        applyFrame(state, frames[fi]);
        if (frames[fi].t >= t0) for (const c of frames[fi].c || []) speech.push({ tSec: Math.round(((frames[fi].t - t0) / 1000) * 100) / 100, agent: c.agent ?? c[0], text: c.text ?? c[1], to: c.to ?? c[2] ?? null });
        fi++;
      }
      for (const [name, a] of state.agents) {
        (tracks[name] ||= []).push([Math.round(a.x * CM), Math.round(a.z * CM), Math.round(a.y * CM), ueYaw(a.yaw), a.speed, a.anim]);
      }
    }
    const out = {
      name: clip.file.replace(/\.mp4$/, ''), fps: FPS, seconds: clip.seconds, startedAt: new Date(t0).toISOString(),
      note: 'tracks[agent][frame] = [X cm, Y cm, Z cm, ueYawDeg, speed m/s, animation]. One entry per 1/fps second.',
      focus: clip.agent, people: clip.people, score: clip.score, camera: clip.rig, speech, thoughts: clip.thoughts, evidence: clip.evidence, tracks,
    };
    fs.writeFileSync(path.join(OUT, 'clips', `${String(clip.rank).padStart(2, '0')}.json`), JSON.stringify(out));
    console.log(`clip ${clip.rank}: ${Object.keys(tracks).length} agents x ${(tracks[clip.agent] || []).length} frames, ${speech.length} lines of speech`);
  }
} else {
  console.error('usage: node tools/video/export-unreal.mjs map | clips <recording folder>');
  process.exit(2);
}
