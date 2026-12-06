// Folds the whiteboard map (src/layout.json) into src/manifest.json so the browser and the server
// both receive it through the manifest. Run after every change to layout.json:
//   node tools/one-time/patch-manifest.mjs           write the patched manifest
//   node tools/one-time/patch-manifest.mjs --check   change nothing; exit 1 when the manifest is out of date
// Only world, layout and areas are touched; road, spawn and zones keep their values.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAYOUT_PATH = path.join(ROOT, 'src', 'layout.json');
const MANIFEST_PATH = path.join(ROOT, 'src', 'manifest.json');
const BACKUP_PATH = path.join(ROOT, 'src', 'manifest.before-map.json');

const check = process.argv.includes('--check');

const layout = JSON.parse(fs.readFileSync(LAYOUT_PATH, 'utf8'));
const original = fs.readFileSync(MANIFEST_PATH, 'utf8');
const manifest = JSON.parse(original);

// new keys go last; `world` already exists so it keeps its position
manifest.world = layout.worldBounds;
manifest.layout = layout;
manifest.areas = [
  { id: 'north-country', rect: [-60, -880, 2300, -30], y: [-20, 60] },
  { id: 'south-country', rect: [-60, 30, 920, 850], y: [-20, 60] },
  // northern food fields: food sources 1-13 and the river bank sit north of z = -880
  { id: 'food-fields', rect: [-60, -1260, 1400, -880], y: [-20, 60] },
];

const next = JSON.stringify(manifest, null, 2) + '\n';

if (check) {
  if (next === original) {
    console.log('manifest is up to date');
    process.exit(0);
  }
  console.error('manifest is out of date: run node tools/one-time/patch-manifest.mjs');
  process.exit(1);
}

// keep the pre-map manifest once, so the old countryside can be compared or restored
if (!fs.existsSync(BACKUP_PATH)) fs.copyFileSync(MANIFEST_PATH, BACKUP_PATH);

if (next !== original) {
  const tmp = `${MANIFEST_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, MANIFEST_PATH);
  console.log(`wrote ${path.relative(ROOT, MANIFEST_PATH)}`);
} else {
  console.log('manifest already up to date');
}
