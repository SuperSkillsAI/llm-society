#!/usr/bin/env node
// Draws the whole map from above: shaded ground, the road, the red wall, ponds, food, blocks and every world.
// Usage: node tools/map/map-overview.mjs [out.png] [map.json]
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';
import { makeHeight } from '../../src/terrain.js';

const W = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = process.argv[2] || path.join(W, 'unreal', 'map-overview.png');
const m = JSON.parse(fs.readFileSync(process.argv[3] || path.join(W, 'src', 'manifest.json'), 'utf8'));
const L = m.layout, height = makeHeight(m);
const [x0, z0, x1, z1] = L.worldBounds, S = 0.65;
const PW = Math.round((x1 - x0) * S), PH = Math.round((z1 - z0) * S);
const px = (x) => ((x - x0) * S).toFixed(1), pz = (z) => ((z - z0) * S).toFixed(1);

// ground: lit from the north-west, so hills and valleys show
const rgb = Buffer.alloc(PW * PH * 3);
const H = (i, j) => height(x0 + i / S, z0 + j / S);
for (let j = 0; j < PH; j++) for (let i = 0; i < PW; i++) {
  const h = H(i, j), dx = H(i + 1, j) - H(i - 1, j), dz = H(i, j + 1) - H(i, j - 1);
  const shade = Math.max(-1, Math.min(1, (-dx - dz) * 0.5));
  const k = (j * PW + i) * 3, base = h < -2 ? [92, 112, 82] : [104, 140, 84];
  const f = 1 + shade * 0.45 + Math.max(-0.2, Math.min(0.3, h / 40));
  rgb[k] = Math.min(255, base[0] * f); rgb[k + 1] = Math.min(255, base[1] * f); rgb[k + 2] = Math.min(255, base[2] * f);
}
const pts = (a) => a.map((p) => `${px(p[0])},${pz(p[1])}`).join(' ');
const poly = (a, style) => `<polygon points="${pts(a)}" ${style}/>`;
const line = (a, style) => `<polyline points="${pts(a)}" fill="none" ${style}/>`;
const colors = { meridian: '#d9d9e8', frontline: '#c0504d', elderbloom: '#8e6bbf', octree: '#4aa36c', neon: '#b04ad9', meshcity: '#e0a030', 'fortnite-city': '#3a86d9', 'fortnite-og': '#d9c030' };
const label = (x, z, t, size = 15, fill = '#fff') => `<text x="${px(x)}" y="${pz(z)}" font-family="Helvetica,Arial,sans-serif" font-size="${size}" font-weight="700" fill="${fill}" stroke="#000" stroke-width="3" paint-order="stroke" text-anchor="middle">${t}</text>`;
const svg = [`<svg xmlns="http://www.w3.org/2000/svg" width="${PW}" height="${PH}">`];
for (const p of L.ponds ?? []) svg.push(poly(p.polygon, 'fill="#3b86c9" stroke="#2c6aa8" stroke-width="1"'));
for (const w of L.walls ?? []) svg.push(line(w.points, 'stroke="#d0d4da" stroke-width="3"'));
for (const b of L.blocks ?? []) svg.push(`<rect x="${px(b.x - b.w / 2)}" y="${pz(b.z - b.d / 2)}" width="${(b.w * S).toFixed(1)}" height="${(b.d * S).toFixed(1)}" fill="#b9a27a"/>`);
for (const f of L.food.sources) svg.push(`<circle cx="${px(f.x)}" cy="${pz(f.z)}" r="5" fill="#ff5a3c" stroke="#000" stroke-width="1"/>`);
svg.push(poly(L.track.outline, 'fill="#55555a" fill-opacity="0.55" stroke="#2a2a2e" stroke-width="2"'));
svg.push(line(L.redWall.centerline, 'stroke="#d82e2e" stroke-width="5"'));
svg.push(poly(L.sBox.polygon, 'fill="#999" fill-opacity="0.35" stroke="#555" stroke-width="2"'));
svg.push(line(L.westEdge.polyline, 'stroke="#7a5230" stroke-width="5"'));
for (const z of m.zones) svg.push(`<rect x="${px(z.rect[0])}" y="${pz(z.rect[1])}" width="${((z.rect[2] - z.rect[0]) * S).toFixed(1)}" height="${((z.rect[3] - z.rect[1]) * S).toFixed(1)}" fill="${colors[z.id] || '#fff'}" fill-opacity="0.55" stroke="${colors[z.id] || '#fff'}" stroke-width="2"/>`);
for (const z of m.zones) svg.push(label((z.rect[0] + z.rect[2]) / 2, (z.rect[1] + z.rect[3]) / 2, z.name || z.id, z.id === 'fortnite-og' ? 26 : 13));
for (const g of [L.redWall.gate, ...(L.track.gates || [])]) svg.push(`<circle cx="${px(g.x)}" cy="${pz(g.z)}" r="6" fill="#fff" stroke="#000" stroke-width="2"/>`);
svg.push(label(L.redWall.gate.x, L.redWall.gate.z - 12, 'gate in the red wall'));
svg.push(label(m.spawn.x, m.spawn.z + 22, 'START', 13, '#ffe27a'));
svg.push(label(300, -440, 'the great red wall', 14, '#ffb0b0'));
svg.push(label(0, 0, '', 1));
svg.push(`<text x="14" y="${PH - 14}" font-family="Helvetica,Arial,sans-serif" font-size="14" fill="#fff" stroke="#000" stroke-width="3" paint-order="stroke">north is up. 1000 m = ${Math.round(1000 * S)} px</text>`);
svg.push('</svg>');
await sharp(rgb, { raw: { width: PW, height: PH, channels: 3 } }).composite([{ input: Buffer.from(svg.join('')) }]).png().toFile(out);
console.log(`${PW}x${PH} -> ${out}`);
