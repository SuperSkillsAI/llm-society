#!/usr/bin/env node
// Builds the study's maps into study/maps/ and checks them.
//   arena-cities: the layout the owner settled on in run 1 (the six cities and the blocks beside the food plants), with a
//                 wall round all of it so nobody wanders off into two kilometres of empty land. This is the study's map.
//   arena-closed: the first version's closed arena (no cities), kept as the alternative.
// Usage: node study/tools/build-map.mjs        No model is called. Takes a minute or two the first time (walking paths).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUDY = path.resolve(HERE, '..'), PROJECT = path.resolve(STUDY, '..');
const out = path.join(STUDY, 'maps');
fs.mkdirSync(out, { recursive: true });
const find = (...candidates) => candidates.map((c) => path.join(PROJECT, c)).find((f) => fs.existsSync(f));

// ---- arena-cities
const sourceFile = find('public/maps/run-01-open.json', 'archive/experiment-v1/runs/main/run-01-arena/map.json', 'experiment/runs/main/run-01-arena/map.json');
if (!sourceFile) { console.error('the source map (run 1\'s final map) was not found'); process.exit(2); }
const m = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
const WALL = [-150, -120, 400, 850];   // x0, z0, x1, z1 in metres: the start, the food, the pond and all six cities lie inside
m.layout.worldBounds = [...WALL];
m.layout.bounds = [...WALL];
fs.writeFileSync(path.join(out, 'arena-cities.json'), JSON.stringify(m));
fs.writeFileSync(path.join(PROJECT, 'public', 'maps', 'arena-cities.json'), JSON.stringify(m));   // the viewer loads maps from here (?map=arena-cities)
console.log(`arena-cities: ${m.zones.length} cities, ${m.layout.blocks.length} blocks, ${m.layout.food.sources.length} food plants, ${m.layout.ponds.length} pond(s); wall ${WALL[2] - WALL[0]} m by ${WALL[3] - WALL[1]} m (from ${path.relative(PROJECT, sourceFile)})`);

// ---- arena-closed
const closedFile = find('public/maps/arena.json', 'archive/experiment-v1/maps/arena.json');
if (closedFile) { fs.copyFileSync(closedFile, path.join(out, 'arena-closed.json')); console.log('arena-closed: copied from the first version'); }

let failed = false;
for (const name of ['arena-cities', ...(closedFile ? ['arena-closed'] : [])]) {
  const r = spawnSync(process.execPath, [path.join(HERE, 'check-map.mjs'), name], { stdio: 'inherit' });
  if (r.status !== 0) failed = true;
  const pic = spawnSync(process.execPath, [path.join(PROJECT, 'tools', 'map', 'map-overview.mjs'), path.join(out, `${name}.png`), path.join(out, `${name}.json`)], { stdio: 'ignore' });
  if (pic.status !== 0) console.log(`(no picture of ${name}: the drawing tool did not run)`);
}
process.exit(failed ? 1 : 0);
