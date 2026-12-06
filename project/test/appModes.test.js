// Tests for src/app/modes.js: which mode the page opens in, the overlay query flags, and the ghost's
// start and zone-viewpoint poses. Pure functions only, no DOM and no THREE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveMode, overlayDefaults, ghostStart, zoneViewpoint } from '../src/app/modes.js';
import { DEFAULT_OVERLAYS } from '../src/ghost/overlayModel.js';

const manifest = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/manifest.json', import.meta.url), 'utf8'));

// Forward vector for a yaw/pitch pose, same formula as ghostCamera.js.
function forward({ yaw, pitch }) {
  const cp = Math.cos(pitch);
  return [-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp];
}

function unit(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  return v.map((c) => c / len);
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

test('no parameters opens the ghost viewer, not walking and not the theatre', () => {
  const m = resolveMode('');
  assert.equal(m.ghost, true);
  assert.equal(m.walk, false);
  assert.equal(m.theatre, false);
  assert.equal(m.world, null);
  assert.equal(m.api, null);
});

test('?walk=1 switches to the walking player', () => {
  const m = resolveMode('?walk=1');
  assert.equal(m.walk, true);
  assert.equal(m.ghost, false);
});

test('a replay time or a clip opens the theatre with the parsed replay fields', () => {
  const byTime = resolveMode('?replay=1760000000000&agent=Tom&speed=2');
  assert.equal(byTime.theatre, true);
  assert.equal(byTime.replay.t, 1760000000000);
  assert.equal(byTime.replay.agent, 'Tom');
  assert.equal(byTime.replay.speed, 2);
  assert.equal(byTime.ghost, true, 'the theatre sits on top of the ghost viewer');

  const byClip = resolveMode('?clip=c1');
  assert.equal(byClip.theatre, true);
  assert.equal(byClip.replay.clip, 'c1');
});

test('world and api overrides are read, and empty values count as absent', () => {
  const m = resolveMode('?world=ws://10.0.0.5:5191&api=https://example.test');
  assert.equal(m.world, 'ws://10.0.0.5:5191');
  assert.equal(m.api, 'https://example.test');
  assert.equal(resolveMode('?world=&api=').world, null);
});

test('overlayDefaults flips exactly the flags given and ignores values other than 0 or 1', () => {
  const o = overlayDefaults('?needs=1&thoughts=1&names=0');
  assert.deepEqual(o, { ...DEFAULT_OVERLAYS, needBars: true, thoughts: true, names: false });

  const ignored = overlayDefaults('?needs=yes&homes=maybe');
  assert.deepEqual(ignored, DEFAULT_OVERLAYS);
});

test('ghostStart is finite, at least 20 m up, and faces the spawn point', () => {
  const start = ghostStart(manifest);
  const values = [...start.position, start.yaw, start.pitch];
  assert.ok(values.every(Number.isFinite), 'every component is a finite number');
  assert.ok(start.position[1] >= 20, 'the camera starts at least 20 m above the ground');

  const toSpawn = [
    manifest.spawn.x - start.position[0],
    1.5 - start.position[1],
    manifest.spawn.z - start.position[2],
  ];
  assert.ok(dot(unit(forward(start)), unit(toSpawn)) > 0.99, 'the ghost looks at the spawn');
});

test('zoneViewpoint for the Meridian zone looks at its centre', () => {
  const zone = manifest.zones.find((z) => z.id === 'meridian');
  assert.ok(zone, 'the manifest has the Meridian zone');

  const pose = zoneViewpoint(zone);
  const [x0, z0, x1, z1] = zone.rect;
  const centre = [(x0 + x1) / 2, 0, (z0 + z1) / 2];
  const toCentre = [centre[0] - pose.position[0], centre[1] - pose.position[1], centre[2] - pose.position[2]];
  assert.ok(dot(unit(forward(pose)), unit(toCentre)) > 0.99, 'the view is aimed at the zone centre');
});

// The "B: build mode" hint is only for walking mode: main.js must pass showHints tied to mode.walk.
test('main.js passes showHints from mode.walk to the structures view', () => {
  const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.match(main, /showHints:\s*mode\.walk\b/);
});

// The start screen must scroll on short or narrow windows: a @media rule sets overflow-y: auto on #start.
test('index.html lets #start scroll on short or narrow screens', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /@media[^{]*\{\s*#start\s*\{[^}]*overflow-y:\s*auto/);
});
