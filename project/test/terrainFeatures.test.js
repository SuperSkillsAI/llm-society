// Tests for the layout shaping of the countryside (src/terrainFeatures.js, wired into makeHeight).
// Uses the real src/layout.json and the patched src/manifest.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { makeHeight } from '../src/terrain.js';

const manifest = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));
const { layout, ...plainManifest } = manifest;   // same manifest, without the layout key
const L = layout;
const shaped = makeHeight(manifest);
const plain = makeHeight(plainManifest);

const bedDepth = L.river.bedDepth;
const poolDepth = bedDepth + L.waterfall.dropHeight;

function centroidOf(poly) {
  return [
    poly.reduce((s, p) => s + p[0], 0) / poly.length,
    poly.reduce((s, p) => s + p[1], 0) / poly.length,
  ];
}

test('spawn height is unchanged by the layout', () => {
  assert.equal(shaped(0, 0), plain(0, 0));
});

test('the middle of the river is dug down by the river bed depth', () => {
  const a = L.river.edgeA[20], b = L.river.edgeB[20];
  const x = a[0] + (b[0] - a[0]) * 0.3, z = a[1] + (b[1] - a[1]) * 0.3;
  const drop = plain(x, z) - shaped(x, z);
  assert.ok(drop >= 2.4 && drop <= 2.6, `river drop was ${drop.toFixed(3)} m`);
});

test('the waterfall pool centre is dug by bed depth plus drop height', () => {
  const [cx, cz] = L.waterfall.pool.center;
  const drop = plain(cx, cz) - shaped(cx, cz);
  assert.ok(Math.abs(drop - poolDepth) <= 0.05, `pool drop was ${drop.toFixed(3)} m, expected ${poolDepth}`);
});

test('the S box centroid is levelled to ground height', () => {
  const [cx, cz] = centroidOf(L.sBox.polygon);
  assert.ok(Math.abs(shaped(cx, cz)) <= 0.05, `S box height ${shaped(cx, cz).toFixed(3)}`);
});

test('the west cliff drops 14 m west of the edge line and leaves the east side alone', () => {
  // a vertex well clear of the road corridor (|z| >= 14), where the countryside is deliberately
  // left alone; the edge's southern end (z near 0) sits right beside the road
  const poly = L.westEdge.polyline;
  const [mx, mz] = poly.reduce((best, p) => (Math.abs(p[1] + 90) < Math.abs(best[1] + 90) ? p : best));
  const westDrop = plain(mx - 40, mz) - shaped(mx - 40, mz);
  assert.ok(Math.abs(westDrop - L.westEdge.cliffHeight) <= 0.05, `cliff drop ${westDrop.toFixed(3)} m`);
  assert.equal(shaped(mx + 40, mz), plain(mx + 40, mz));
});

test('ground within 6 m of a zone is exactly the plain countryside', () => {
  const [x0, z0, x1, z1] = manifest.zones.find((z) => z.id === 'meridian').rect;
  const zMid = (z0 + z1) / 2;
  assert.equal(shaped(x0 - 3, zMid), plain(x0 - 3, zMid));
  assert.equal(shaped(x1 + 5, zMid), plain(x1 + 5, zMid));
});

test('heights are finite for 2000 seeded random points across the world', () => {
  // seeded LCG (no Math.random) so a failure is reproducible
  let s = 20261013 >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const [wx0, wz0, wx1, wz1] = manifest.world;
  for (let i = 0; i < 2000; i++) {
    const x = wx0 + rnd() * (wx1 - wx0);
    const z = wz0 + rnd() * (wz1 - wz0);
    const h = shaped(x, z);
    assert.ok(Number.isFinite(h), `non-finite height ${h} at ${x.toFixed(1)},${z.toFixed(1)}`);
  }
});
