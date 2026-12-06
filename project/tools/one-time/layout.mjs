// Lay the compressed zones out along one long boulevard and write src/manifest.json.
// Reads public/zones/<id>.json (written by compress.mjs). Re-run after any re-compress.
import fs from 'node:fs';
import { io, flatten } from '../city-assets/lib.mjs';

const SEA_LEVEL = -0.45;

const ROAD = 16;        // boulevard width (m)
const SETBACK = 22;     // road edge -> zone edge
const GAP = 55;         // between neighbouring zones on the same side
const START = 40;       // first zones begin this far east of the spawn

// side: -1 north of the road, +1 south. under: 'flat' = terrain fills the zone's gaps at ground level,
// 'sunk' = the zone brings its own terrain, so the host terrain drops away beneath it.
const PLAN = [
  { id: 'meridian', side: -1, mood: 'day', under: 'flat' },
  { id: 'frontline', side: -1, mood: 'dusk', under: 'flat' },
  { id: 'elderbloom', side: -1, mood: 'day', under: 'sunk' },
  { id: 'octree', side: -1, mood: 'day', under: 'sunk' },
  { id: 'neon', side: 1, mood: 'night', under: 'flat' },
  { id: 'meshcity', side: 1, mood: 'day', under: 'flat' },
  { id: 'fortnite-city', side: 1, mood: 'night', under: 'flat' },
  { id: 'fortnite-og', side: 0, mood: 'day', under: 'sea' },
];

const stats = Object.fromEntries(PLAN.filter(p => fs.existsSync(`public/zones/${p.id}.json`))
  .map(p => [p.id, JSON.parse(fs.readFileSync(`public/zones/${p.id}.json`, 'utf8'))]));

const cursor = { '-1': START, '1': START };
const zones = [];
let key = 1;
for (const p of PLAN) {
  const s = stats[p.id]; if (!s) continue;
  const { min, max } = s.bounds;
  const w = max[0] - min[0], d = max[2] - min[2];
  const cx = (min[0] + max[0]) / 2, cz = (min[2] + max[2]) / 2;
  let x, z;
  if (p.side === 0) {                      // the finale sits across the end of the road
    x = Math.max(cursor['-1'], cursor['1']) + 40 + w / 2;
    z = 0;
  } else {
    x = cursor[p.side] + w / 2;
    z = p.side * (ROAD / 2 + SETBACK + d / 2);
    cursor[p.side] += w + GAP;
  }
  const oy = -s.edgeY;
  const offset = [x - cx, oy, z - cz];
  zones.push({
    id: p.id, name: s.name, key: key++, mood: p.mood, under: p.under,
    offset: offset.map(v => +v.toFixed(2)),
    rect: [x - w / 2, z - d / 2, x + w / 2, z + d / 2].map(v => +v.toFixed(2)),
    top: +(max[1] + oy).toFixed(1), bottom: +(min[1] + oy).toFixed(1),
    mb: s.files,
  });
}

const all = zones.flatMap(z => [z.rect]);
const world = [Math.min(...all.map(r => r[0])) - 300, Math.min(...all.map(r => r[1])) - 300, Math.max(...all.map(r => r[2])) + 300, Math.max(...all.map(r => r[3])) + 300];
const roadEnd = Math.max(...zones.filter(z => z.under !== 'sea').map(z => z.rect[2])) + 40;

// an island zone: the road carries on as a causeway through the shallows until it reaches dry land
let causewayEnd = roadEnd;
const isle = zones.find(z => z.under === 'sea');
if (isle) {
  const soup = flatten(await io.read(`public/zones/${isle.id}.col.glb`));
  const top = new Map();
  for (let i = 0; i < soup.pos.length; i += 3) {
    const x = soup.pos[i] + isle.offset[0], y = soup.pos[i + 1] + isle.offset[1], z = soup.pos[i + 2] + isle.offset[2];
    if (Math.abs(z) > ROAD / 2) continue;
    const b = Math.floor(x / 4);
    top.set(b, Math.max(top.get(b) ?? -Infinity, y));
  }
  const bins = [...top.keys()].sort((a, b) => a - b);
  const land = bins.find(b => top.get(b) > SEA_LEVEL + 0.3);
  causewayEnd = land != null ? land * 4 + 6 : isle.rect[0];
  isle.sea = SEA_LEVEL;
  // the coast there is a cliff: ramp the causeway up to the clifftop at a walkable ~20% grade
  var ramp = null;
  if (land != null) {
    const y = Math.max(top.get(land), top.get(land + 1) ?? -Infinity);
    if (y > 0.5) ramp = { x0: +(causewayEnd - y / 0.2).toFixed(1), x1: +causewayEnd.toFixed(1), y: +y.toFixed(2) };
  }
}
const manifest = {
  road: { x0: -60, x1: +causewayEnd.toFixed(1), width: ROAD, seaLevel: SEA_LEVEL, ramp },
  spawn: { x: 0, z: 0, yaw: -Math.PI / 2 },
  world: world.map(v => Math.round(v)),
  zones,
};
fs.writeFileSync('src/manifest.json', JSON.stringify(manifest, null, 1));
for (const z of zones) console.log(`${z.key} ${z.id.padEnd(13)} rect ${z.rect.map(v => v.toFixed(0)).join(',').padEnd(24)} y ${z.offset[1]}  ${z.mood}/${z.under}  ${z.mb.glb}MB`);
console.log('world', manifest.world, 'road', manifest.road);
