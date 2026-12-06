#!/usr/bin/env node
// Prepares a generated (Higgsfield / Meshy) character GLB for the sim, with no Blender:
//   - shrinks every texture to at most --max px (JPEG, via ffmpeg) so the live file stays small,
//   - renames its animation clip to the sim's name (--clip walk),
//   - marks which way it faces (--facing +z) so the loader turns it to face -Z,
//   - or, with --anim-only, keeps only the skeleton and the animation (a shared clip file for every robot).
// Usage:
//   node tools/city-assets/prepare-character.mjs <in.glb> <out.glb> [--clip walk] [--facing +z] [--max 1024] [--anim-only] [--turn-y -90 --height 1.75]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

export function readGlb(buf) {
  if (buf.readUInt32LE(0) !== GLB_MAGIC) throw new Error('not a GLB file');
  let off = 12;
  let json = null;
  let bin = Buffer.alloc(0);
  while (off < buf.length) {
    const len = buf.readUInt32LE(off);
    const type = buf.readUInt32LE(off + 4);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === CHUNK_JSON) json = JSON.parse(data.toString('utf8'));
    else if (type === CHUNK_BIN) bin = Buffer.from(data);
    off += 8 + len;
  }
  if (!json) throw new Error('GLB has no JSON chunk');
  return { json, bin };
}

const pad4 = (n) => (n + 3) & ~3;

export function writeGlb(json, bin) {
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(pad4(jsonBuf.length) - jsonBuf.length, 0x20)]);
  const binPadded = Buffer.concat([bin, Buffer.alloc(pad4(bin.length) - bin.length, 0)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonPadded.length + (binPadded.length ? 8 + binPadded.length : 0), 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jsonPadded.length, 0);
  jh.writeUInt32LE(CHUNK_JSON, 4);
  const parts = [header, jh, jsonPadded];
  if (binPadded.length) {
    const bh = Buffer.alloc(8);
    bh.writeUInt32LE(binPadded.length, 0);
    bh.writeUInt32LE(CHUNK_BIN, 4);
    parts.push(bh, binPadded);
  }
  return Buffer.concat(parts);
}

// Rebuilds the binary chunk with only the buffer views still referenced, in their original order.
// `replace` maps a bufferView index to new bytes (a shrunk image).
function repack(json, bin, replace = new Map()) {
  const used = new Set();
  for (const a of json.accessors ?? []) if (a.bufferView !== undefined) used.add(a.bufferView);
  for (const im of json.images ?? []) if (im.bufferView !== undefined) used.add(im.bufferView);
  const views = json.bufferViews ?? [];
  const remap = new Map();
  const newViews = [];
  const pieces = [];
  let offset = 0;
  views.forEach((v, i) => {
    if (!used.has(i)) return;
    const bytes = replace.get(i) ?? bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
    const aligned = pad4(offset);
    if (aligned > offset) pieces.push(Buffer.alloc(aligned - offset));
    offset = aligned;
    remap.set(i, newViews.length);
    newViews.push({ ...v, buffer: 0, byteOffset: offset, byteLength: bytes.length });
    pieces.push(bytes);
    offset += bytes.length;
  });
  for (const a of json.accessors ?? []) if (a.bufferView !== undefined) a.bufferView = remap.get(a.bufferView);
  for (const im of json.images ?? []) if (im.bufferView !== undefined) im.bufferView = remap.get(im.bufferView);
  json.bufferViews = newViews;
  const out = Buffer.concat(pieces);
  json.buffers = [{ byteLength: out.length }];
  return out;
}

// Shrinks one embedded image with ffmpeg: longest side at most maxPx, saved as JPEG.
function shrinkImage(bytes, mime, maxPx, tmp, i) {
  const src = path.join(tmp, `in-${i}.${mime === 'image/png' ? 'png' : 'jpg'}`);
  const dst = path.join(tmp, `out-${i}.jpg`);
  fs.writeFileSync(src, bytes);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', src, '-vf', `scale='min(${maxPx},iw)':'min(${maxPx},ih)':force_original_aspect_ratio=decrease`, '-q:v', '3', dst]);
  return fs.readFileSync(dst);
}

// Drops everything an animation-only file does not need: meshes, skins, materials, textures, images.
function stripToSkeleton(json) {
  for (const n of json.nodes ?? []) { delete n.mesh; delete n.skin; }
  delete json.meshes; delete json.skins; delete json.materials; delete json.textures; delete json.images; delete json.samplers;
  // Accessors not used by an animation are dropped and the rest re-indexed.
  const keep = new Set();
  for (const a of json.animations ?? []) for (const s of a.samplers) { keep.add(s.input); keep.add(s.output); }
  const map = new Map();
  const acc = [];
  (json.accessors ?? []).forEach((a, i) => { if (keep.has(i)) { map.set(i, acc.length); acc.push(a); } });
  json.accessors = acc;
  for (const a of json.animations ?? []) for (const s of a.samplers) { s.input = map.get(s.input); s.output = map.get(s.output); }
}

// Bakes a turn about the vertical axis and a uniform scale into an unrigged mesh, so it stands
// `height` metres tall with its feet at y = 0 (Tripo models come out 1 m tall, facing +X).
function turnAndScale(json, bin, turnDeg, height) {
  const th = (turnDeg * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
  const read = (ai) => {
    const a = json.accessors[ai]; const v = json.bufferViews[a.bufferView];
    const base = (v.byteOffset ?? 0) + (a.byteOffset ?? 0); const stride = v.byteStride ?? 12;
    return { a, at: (i, k) => base + i * stride + k * 4 };
  };
  const positions = [];
  for (const m of json.meshes ?? []) for (const p of m.primitives) {
    if (p.attributes.POSITION !== undefined) positions.push(p.attributes.POSITION);
  }
  // Measure the turned height first, then scale and drop the feet to y = 0.
  let ymin = Infinity, ymax = -Infinity;
  for (const ai of positions) { const { a, at } = read(ai); for (let i = 0; i < a.count; i++) { const y = bin.readFloatLE(at(i, 1)); ymin = Math.min(ymin, y); ymax = Math.max(ymax, y); } }
  const k = height > 0 && ymax > ymin ? height / (ymax - ymin) : 1;
  const done = new Set();
  for (const m of json.meshes ?? []) for (const p of m.primitives) {
    for (const [name, ai] of Object.entries(p.attributes)) {
      if ((name !== 'POSITION' && name !== 'NORMAL') || done.has(ai)) continue;
      done.add(ai);
      const { a, at } = read(ai);
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < a.count; i++) {
        const x = bin.readFloatLE(at(i, 0)), y = bin.readFloatLE(at(i, 1)), z = bin.readFloatLE(at(i, 2));
        let nx = x * c + z * s, ny = y, nz = -x * s + z * c;
        if (name === 'POSITION') { nx *= k; ny = (ny - ymin) * k; nz *= k; }
        const out = [nx, ny, nz];
        out.forEach((v, j) => { bin.writeFloatLE(v, at(i, j)); lo[j] = Math.min(lo[j], v); hi[j] = Math.max(hi[j], v); });
      }
      a.min = lo; a.max = hi;
    }
  }
}

export function prepare(inFile, outFile, { clip = null, facing = null, maxPx = 1024, animOnly = false, turnY = 0, height = 0 } = {}) {
  const { json, bin } = readGlb(fs.readFileSync(inFile));
  if (turnY || height) turnAndScale(json, bin, turnY, height);
  if (clip && json.animations?.length) json.animations[0].name = clip;
  if (facing) json.asset = { ...json.asset, extras: { ...(json.asset?.extras ?? {}), facing } };
  const replace = new Map();
  if (animOnly) {
    stripToSkeleton(json);
  } else if (json.images?.length) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-char-'));
    try {
      json.images.forEach((im, i) => {
        if (im.bufferView === undefined) return;
        const v = json.bufferViews[im.bufferView];
        const bytes = bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
        replace.set(im.bufferView, shrinkImage(bytes, im.mimeType, maxPx, tmp, i));
        im.mimeType = 'image/jpeg';
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  const newBin = repack(json, bin, replace);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, writeGlb(json, newBin));
  return { bytes: fs.statSync(outFile).size, animations: (json.animations ?? []).map((a) => a.name) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [inFile, outFile, ...rest] = process.argv.slice(2);
  if (!inFile || !outFile) { console.error('usage: node tools/city-assets/prepare-character.mjs <in.glb> <out.glb> [--clip walk] [--facing +z] [--max 1024] [--anim-only]'); process.exit(2); }
  const opt = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : null; };
  const result = prepare(inFile, outFile, { clip: opt('clip'), facing: opt('facing'), maxPx: Number(opt('max') || 1024), animOnly: rest.includes('--anim-only'), turnY: Number(opt('turn-y') || 0), height: Number(opt('height') || 0) });
  console.log(`wrote ${path.basename(outFile)}: ${(result.bytes / 1e6).toFixed(2)} MB, clips: ${result.animations.join(', ') || 'none'}`);
}
