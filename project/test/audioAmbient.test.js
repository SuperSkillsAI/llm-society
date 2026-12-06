// Pure tests for ambient gains, noise loops, footstep timing and the footstep click. No WebAudio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLayout } from '../shared/layout.js';
import { ambientGains, makeNoiseBuffer } from '../src/replay/audio/ambient.js';
import { footstepTimes, makeFootstepClick } from '../src/replay/audio/footsteps.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const layout = createLayout(JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'map-original', 'layout.json'), 'utf8')));

// seeded LCG -> numbers in [0, 1)
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('ambientGains: river is full on the river edge, zero at spawn; wind >= 0.15; all gains in 0..1', () => {
  const edge = layout.data.river.edgeA;
  const onEdge = edge[Math.floor(edge.length / 2)];
  const atEdge = ambientGains({ listener: { x: onEdge[0], y: 0, z: onEdge[1] }, layout });
  assert.ok(atEdge.river >= 0.99, `river on edge ${atEdge.river}`);

  const spawn = ambientGains({ listener: { x: 0, y: 0, z: 0 }, layout });
  assert.equal(spawn.river, 0, 'the river is more than 150 m from spawn');
  assert.ok(spawn.wind >= 0.15);

  const rand = rng(77);
  const [x0, z0, x1, z1] = layout.bounds;
  for (let i = 0; i < 200; i++) {
    const g = ambientGains({
      listener: { x: x0 + rand() * (x1 - x0), y: rand() * 100, z: z0 + rand() * (z1 - z0) },
      layout,
    });
    for (const k of ['river', 'waterfall', 'wind']) {
      assert.ok(g[k] >= 0 && g[k] <= 1, `${k} = ${g[k]}`);
    }
  }
});

test('ambientGains: waterfall is 1 at the drop point and 0 beyond 250 m', () => {
  const [dx, dz] = layout.data.waterfall.drop;
  const at = ambientGains({ listener: { x: dx, y: 0, z: dz }, layout });
  assert.equal(at.waterfall, 1);
  const far = ambientGains({ listener: { x: dx + 251, y: 0, z: dz }, layout });
  assert.equal(far.waterfall, 0);
});

test('makeNoiseBuffer: deterministic, right length, peak 0.9, loops, kinds differ, unknown kind throws', () => {
  const a = makeNoiseBuffer('river', 1, 8000);
  const b = makeNoiseBuffer('river', 1, 8000);
  assert.equal(a.length, 8000);
  assert.ok(a.every((v, i) => v === b[i]), 'same kind gives the same buffer');

  const peak = Math.max(...a.map(Math.abs));
  assert.ok(Math.abs(peak - 0.9) < 1e-6, `peak ${peak}`);
  assert.ok(Math.abs(a[0] - a[a.length - 1]) <= 0.05, `loop ends ${a[0]} / ${a[a.length - 1]}`);

  const wind = makeNoiseBuffer('wind', 1, 8000);
  assert.ok(a.some((v, i) => v !== wind[i]), 'river and wind differ');

  assert.throws(() => makeNoiseBuffer('rain', 1, 8000), /unknown ambient kind/);
});

test('footstepTimes: walking, standing still and slow walking', () => {
  // 7 m at 1.4 m/s in 5 s, one sample every 100 ms
  const walk = [];
  for (let i = 0; i <= 50; i++) walk.push({ t: i * 100, x: 0.14 * i, z: 0, speed: 1.4 });
  const steps = footstepTimes({ track: walk, stride: 0.7, minSpeed: 0.3 });
  assert.equal(steps.length, 10);
  steps.forEach((s, k) => assert.equal(s.foot, k % 2 === 0 ? 'left' : 'right'));
  for (let k = 1; k < steps.length; k++) assert.ok(steps[k].t > steps[k - 1].t, 'times strictly increase');

  const still = walk.map((p) => ({ ...p, speed: 0 }));
  assert.equal(footstepTimes({ track: still }).length, 0);

  const slow = walk.map((p) => ({ ...p, speed: 0.2 }));
  assert.equal(footstepTimes({ track: slow, minSpeed: 0.3 }).length, 0);
});

test('makeFootstepClick: 0.08 s, peak 0.9, quiet tail', () => {
  const click = makeFootstepClick(48000);
  assert.equal(click.length, Math.round(0.08 * 48000));
  const peak = Math.max(...click.map(Math.abs));
  assert.ok(Math.abs(peak - 0.9) < 1e-6, `peak ${peak}`);
  const tail = click.slice(-200);
  const head = click.slice(0, 200);
  const tailMax = Math.max(...tail.map(Math.abs));
  const headMax = Math.max(...head.map(Math.abs));
  assert.ok(tailMax < 0.05, `tail ${tailMax}`);
  assert.ok(headMax > tailMax * 10, 'head is much louder than the tail');
});
