// Zone pipeline: source GLB -> public/zones/<id>.glb (visual), <id>.col.glb (collision), <id>.far.glb (horizon silhouette)
// usage: node tools/city-assets/compress.mjs <zoneId> [<zoneId> ...] [--col-only | --cinema]
//   --col-only rewrites ONLY <id>.col.glb (collision). It leaves <id>.glb, <id>.far.glb and the
//   bounds/edgeY stats that tools/one-time/layout.mjs turns into zone offsets/rects untouched, so re-baking
//   collision alone can never shift a zone's position in the world.
//   --cinema writes public/cinema/<id>.cinema.glb: full-resolution, unsimplified, same transform as the
//   live bake. It never touches public/zones/. See tools/city-assets/cinemaOptions.mjs.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { getBounds, dedup, prune, weld, simplify, textureCompress, instance, meshopt, resample, unpartition, flatten as flattenNodes, join, cloneDocument } from '@gltf-transform/functions';
import { io, flatten, simplifySoup, writeSoup, soupBounds, fullBounds, primSize, MeshoptSimplifier, MeshoptEncoder } from './lib.mjs';
import { ZONES } from './zones.config.mjs';
import { cinemaSettings, cinemaPath, cinemaStatsPath, alignmentError, ALIGN_TOLERANCE } from './cinemaOptions.mjs';

const OUT = path.resolve('public/zones');
fs.mkdirSync(OUT, { recursive: true });
const NEAREST = 9728, LINEAR_MIPMAP_LINEAR = 9987;
const mb = f => +(fs.statSync(f).size / 1e6).toFixed(2);
const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

async function run(id, { colOnly = false, cinema = false } = {}) {
  const cfg = ZONES[id];
  if (!cfg) throw new Error(`unknown zone ${id}`);
  const cs = cinema ? cinemaSettings(cfg) : null;
  const t0 = Date.now();
  const doc = await io.read(cfg.src);
  const root = doc.getRoot();
  const scene = root.getDefaultScene() || root.listScenes()[0];

  // drop lights, cameras, animation: the host owns lighting and the camera
  for (const n of root.listNodes()) { n.setCamera(null); n.setExtension('KHR_lights_punctual', null); }
  for (const a of root.listAnimations()) a.dispose();
  if (cfg.dropNodes) for (const n of root.listNodes()) if (cfg.dropNodes.test(n.getName())) n.dispose();
  if (cfg.dropIf) for (const n of root.listNodes()) if (n.getMesh() && cfg.dropIf(getBounds(n))) n.dispose();
  // sky decorations (clouds) would stretch the zone's footprint far past the actual town
  if (cfg.dropAbove != null) for (const n of root.listNodes()) {
    if (n.getMesh() && getBounds(n).min[1] > cfg.dropAbove) n.dispose();
  }
  // the host's terrain replaces each world's own giant flat ground sheet
  if (cfg.dropGroundPlanes) for (const n of root.listNodes()) {
    if (!n.getMesh()) continue;
    const b = getBounds(n);
    if (b.max[1] - b.min[1] < 1 && b.max[0] - b.min[0] > cfg.dropGroundPlanes && b.max[2] - b.min[2] > cfg.dropGroundPlanes) n.dispose();
  }

  // Unreal exports: landscapes arrive as untextured pure-black materials (weightmaps don't survive glTF)
  // and some foliage points at a missing magenta texture. Paint the ground and re-green the foliage.
  if (cfg.fixUnrealExport) {
    const px = cfg.texMax ?? 64, raw = Buffer.alloc(px * px * 3);
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < px * px; i++) {
      const tone = rnd(), moss = rnd() < 0.18;
      const [r, g, b] = moss ? [74, 92, 44] : tone < 0.5 ? [76, 87, 51] : [62, 60, 40];
      const n = (rnd() - 0.5) * 22;
      raw[i * 3] = r + n; raw[i * 3 + 1] = g + n; raw[i * 3 + 2] = b + n * 0.6;
    }
    const png = await sharp(raw, { raw: { width: px, height: px, channels: 3 } }).png().toBuffer();
    const ground = doc.createTexture('pixel-ground').setImage(png).setMimeType('image/png');
    let painted = 0, regreened = 0;
    for (const m of root.listMaterials()) {
      const f = m.getBaseColorFactor();
      if (!m.getBaseColorTexture() && f[0] < 0.05 && f[1] < 0.05 && f[2] < 0.05) {
        m.setBaseColorTexture(ground).setBaseColorFactor([1, 1, 1, 1]).setRoughnessFactor(1).setMetallicFactor(0);
        painted++;
      }
      // untextured pure magenta = Unreal's "missing material" (the Black Alder tree canopies): two greens
      if (!m.getBaseColorTexture() && f[0] > 0.9 && f[1] < 0.1 && f[2] > 0.9) {
        m.setBaseColorFactor(/TwoSided/i.test(m.getName()) ? [0.2, 0.32, 0.1, 1] : [0.14, 0.22, 0.08, 1]);
        const e = m.getEmissiveFactor();
        if (e[0] > 0.9 && e[1] < 0.1 && e[2] > 0.9) m.setEmissiveFactor([0, 0, 0]);   // it glows magenta too
        regreened++;
        continue;
      }
      const t = m.getBaseColorTexture();
      if (t && t !== ground) {
        try {
          const { data } = await sharp(Buffer.from(t.getImage())).resize(1, 1, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
          if (data[0] > 150 && data[2] > 150 && data[1] < 110) {   // magenta = missing texture
            m.setBaseColorTexture(null).setBaseColorFactor([0.16, 0.27, 0.08, 1]);
            regreened++;
          }
        } catch { /* unreadable image: leave it */ }
      }
    }
    console.log(`unreal fixups: ${painted} ground materials painted, ${regreened} magenta materials re-greened`);
  }

  // name -> colour for materials whose textures no longer exist on disk (sRGB values, converted to linear)
  if (cfg.recolor) for (const m of root.listMaterials()) {
    const c = cfg.recolor[m.getName()]; if (!c) continue;
    if (!(m.getBaseColorTexture() && c.keepTexture)) {
      m.setBaseColorTexture(null).setBaseColorFactor([...c.base.map(srgbToLinear), 1]);
    }
    if (c.emissive) m.setEmissiveFactor(c.emissive.map(srgbToLinear));
    if (c.metal != null) m.setMetallicFactor(c.metal);
    if (c.rough != null) m.setRoughnessFactor(c.rough);
  }

  // zone-specific: thin dense GPU-instanced scatter (grass, ferns...)
  if (cfg.thin && !cinema) for (const n of root.listNodes()) {
    const inst = n.getExtension('EXT_mesh_gpu_instancing'); if (!inst) continue;
    const attrs = inst.listSemantics().map(s => [s, inst.getAttribute(s)]);
    const count = attrs[0][1].getCount();
    if (count < cfg.thin.minCount) continue;
    const step = Math.round(1 / cfg.thin.keep);
    for (const [, acc] of attrs) {
      const src = acc.getArray(), size = acc.getElementSize(), keep = Math.ceil(count / step);
      const dst = new src.constructor(keep * size);
      for (let i = 0, j = 0; i < count; i += step, j++) for (let k = 0; k < size; k++) dst[j * size + k] = src[i * size + k];
      acc.setArray(dst);
    }
  }

  // wrap everything in a root that scales to metres and recentres XZ on the origin
  const wrap = doc.createNode('zone-root');
  for (const c of scene.listChildren()) { scene.removeChild(c); wrap.addChild(c); }
  scene.addChild(wrap);
  const s = cfg.scale || 1;
  wrap.setScale([s, s, s]);
  if (cfg.rotateY) wrap.setRotation([0, Math.sin(cfg.rotateY / 2), 0, Math.cos(cfg.rotateY / 2)]);
  {
    const b = fullBounds(doc);
    wrap.setTranslation([-(b.min[0] + b.max[0]) / 2, -(cfg.groundY ?? 0) * 1, -(b.min[2] + b.max[2]) / 2]);
  }

  // walkable passes sculpted into the source's landscape heightfield (before visual AND collision are
  // derived from the doc, so what you see is exactly what you walk on)
  if (cfg.sculpt) for (const c of cfg.sculpt) console.log(`sculpt: ${sculptCorridor(doc, c)}`);
  // openings cut through solid walls (CSG subtract, so the cut faces are closed, not see-through)
  if (cfg.carve) for (const c of cfg.carve) console.log(`carve: ${await carveOpening(doc, c)}`);

  // ---- average colour of every texture (for the flat-shaded horizon silhouette) ----
  // Palette-style textures (one atlas of colour swatches) average to mud, so sample each primitive's
  // own UVs instead: a small decoded copy of every texture, looked up at up to 48 of its vertices.
  const px = new Map(), S = 64;
  for (const tex of root.listTextures()) {
    try { px.set(tex, (await sharp(Buffer.from(tex.getImage())).resize(S, S, { fit: 'fill' }).removeAlpha().raw().toBuffer())); } catch { /* unreadable */ }
  }
  const primColor = prim => {
    const m = prim.getMaterial(); if (!m) return [0.6, 0.6, 0.6];
    const f = m.getBaseColorFactor(), t = m.getBaseColorTexture();
    let a = [1, 1, 1];
    const img = t && px.get(t), uv = img && prim.getAttribute(`TEXCOORD_${m.getBaseColorTextureInfo().getTexCoord()}`);
    if (uv) {
      const n = uv.getCount(), step = Math.max(1, Math.floor(n / 48)), e = [0, 0], sum = [0, 0, 0]; let k = 0;
      for (let i = 0; i < n; i += step) {
        uv.getElement(i, e);
        const x = Math.min(S - 1, Math.max(0, Math.floor((e[0] - Math.floor(e[0])) * S)));
        const y = Math.min(S - 1, Math.max(0, Math.floor((e[1] - Math.floor(e[1])) * S)));
        const o = (y * S + x) * 3;
        sum[0] += img[o]; sum[1] += img[o + 1]; sum[2] += img[o + 2]; k++;
      }
      a = sum.map(v => srgbToLinear(v / k / 255));
    }
    const e = m.getEmissiveFactor(), et = m.getEmissiveTexture();
    const glow = et || e.some(v => v > 0.3) ? 0.6 : 0;   // keep lit windows/neon readable from afar
    return [0, 1, 2].map(k => Math.min(1, f[k] * a[k] + e[k] * glow));
  };
  const isCutout = prim => { const m = prim.getMaterial(); return m && m.getAlphaMode() !== 'OPAQUE'; };

  // ---- cinema: same transform as the live bake, full detail, no collision/far/stats output ----
  if (cinema) {
    for (const m of root.listMaterials()) {
      for (const ext of m.listExtensions()) {
        const n = ext.extensionName;
        if (n !== 'KHR_materials_emissive_strength' && n !== 'KHR_materials_unlit') m.setExtension(n, null);
      }
    }
    // textureCompress only shrinks: textures already within cs.texMax keep their source size
    const steps = [dedup(), prune(), weld(), textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [cs.texMax, cs.texMax], quality: cs.quality }), dedup(), prune()];
    if (cfg.join) steps.push(flattenNodes(), join({ keepNamed: false }));
    steps.push(instance({ min: 4 }), prune(), resample(), unpartition(), meshopt({ encoder: MeshoptEncoder, level: cs.meshoptLevel }));
    fs.mkdirSync(path.resolve('public/cinema'), { recursive: true });
    await doc.transform(...steps);
    await io.write(path.resolve(cinemaPath(id)), doc);

    // footprint must line up with the live file, or the cinema file cannot stand in for it
    // The reference is the live GLB itself: the stats json can drift from the file it describes.
    const vb = fullBounds(doc);
    const liveGlb = path.join(OUT, `${id}.glb`);
    let err = null;
    if (fs.existsSync(liveGlb)) { const liveDoc = await io.read(liveGlb); err = alignmentError(fullBounds(liveDoc), vb); }
    const stats = {
      id,
      bounds: { min: vb.min.map(v => +v.toFixed(2)), max: vb.max.map(v => +v.toFixed(2)) },
      megabytes: mb(path.resolve(cinemaPath(id))),
      textures: root.listTextures().length,
      seconds: Math.round((Date.now() - t0) / 1000),
      reference: 'live glb',
      alignmentErrorM: err,
      aligned: err === null ? null : err <= ALIGN_TOLERANCE,
    };
    fs.writeFileSync(path.resolve(cinemaStatsPath(id)), JSON.stringify(stats, null, 1));
    console.log(JSON.stringify(stats));
    if (err !== null && err > ALIGN_TOLERANCE) {
      console.error('WARNING: cinema file is not aligned with the live file');
      process.exitCode = 2;
    }
    return;
  }

  // ---- collision: opaque geometry, no dense scatter, world space, one mesh ----
  // default: walk through dense scatter and anything smaller than a knee-high prop
  const colSkip = cfg.colSkip || ((node, count, prim) => count > 400 || primSize(node, prim) < 0.8);
  // Pre-decimate each source primitive (on a clone - the visual doc below is untouched) before
  // flattening to world space. Some source props carry far more detail than collision needs (e.g.
  // a decorative wall mesh with per-stone bump geometry), and simplifying per-primitive respects
  // mesh boundaries; the alternative - flattening everything to one soup first and simplifying
  // that globally - welds unrelated nearby geometry (a wall base and the ground under it) and
  // erodes thin features unpredictably when it then has to remove a lot of triangles at once.
  // Doing this first means the final soup-level simplify (below) has much less work left to do.
  let colSrcDoc = doc;
  if (cfg.colSimplify !== false) {
    const { ratio = 0.2, error = 0.01 } = cfg.colSimplify || {};
    colSrcDoc = await cloneDocument(doc);
    await colSrcDoc.transform(simplify({ simplifier: MeshoptSimplifier, ratio, error }));
  }
  // cfg.colExact: nodes (e.g. a landscape heightfield) whose collision must match what you see
  // exactly, so slopes stay walkable; they come from the undecimated doc and skip the soup simplify
  const exact = cfg.colExact || null;
  const keep = (node, count, prim) => !isCutout(prim) && !colSkip(node, count, prim);
  let col = flatten(colSrcDoc, { filter: (node, count, prim) => keep(node, count, prim) && !(exact && exact.test(node.getName())) });
  const colExactSoup = exact ? flatten(doc, { filter: (node, count, prim) => keep(node, count, prim) && exact.test(node.getName()) }) : null;
  const colRaw = col.idx.length / 3;
  col = simplifySoup(col, cfg.colTris ?? 150_000, cfg.colError ?? 0.002);
  if (colExactSoup) {
    const base = col.pos.length / 3;
    const idx = new Uint32Array(col.idx.length + colExactSoup.idx.length);
    idx.set(col.idx); for (let i = 0; i < colExactSoup.idx.length; i++) idx[col.idx.length + i] = base + colExactSoup.idx[i];
    const pos = new Float32Array(col.pos.length + colExactSoup.pos.length); pos.set(col.pos); pos.set(colExactSoup.pos, col.pos.length);
    col = { pos, col: null, idx };
  }
  await writeSoup(path.join(OUT, `${id}.col.glb`), col, { name: `${id}-collision` });

  if (colOnly) {
    // Only the collision file changes. Patch the existing stats json's collision-tri/file-size
    // fields in place and stop: bounds/edgeY (and therefore every zone offset/rect in the
    // manifest) are left exactly as they were from the last full bake.
    const statsPath = path.join(OUT, `${id}.json`);
    if (!fs.existsSync(statsPath)) throw new Error(`--col-only needs an existing ${id}.json from a full bake first`);
    const stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    stats.files.col = mb(path.join(OUT, `${id}.col.glb`));
    stats.tris.collisionIn = Math.round(colRaw);
    stats.tris.collision = col.idx.length / 3;
    stats.seconds = Math.round((Date.now() - t0) / 1000);
    fs.writeFileSync(statsPath, JSON.stringify(stats, null, 1));
    console.log(JSON.stringify({ id, colOnly: true, ...stats }));
    return;
  }

  const colB = soupBounds(col.pos), visB = fullBounds(doc);
  // footprint from everything visible; ground estimate from the collision surface
  const bounds = { min: [visB.min[0], colB.min[1], visB.min[2]], max: [visB.max[0], Math.max(colB.max[1], visB.max[1]), visB.max[2]] };
  // typical ground height along the zone's outer rim, so the host can sit the rim on its terrain at y=0
  // (lowest point in each rim cell = the ground there; median over cells ignores walls, props and clouds)
  const edgeY = cfg.groundY != null ? 0 : (() => {
    const G = 24, [x0, , z0] = bounds.min, [x1, , z1] = bounds.max, cell = new Map();
    for (let i = 0; i < col.pos.length; i += 3) {
      const gx = Math.min(G - 1, Math.floor((col.pos[i] - x0) / (x1 - x0) * G));
      const gz = Math.min(G - 1, Math.floor((col.pos[i + 2] - z0) / (z1 - z0) * G));
      if (gx > 1 && gx < G - 2 && gz > 1 && gz < G - 2) continue;
      const k = gx * G + gz, y = col.pos[i + 1];
      if (!cell.has(k) || y < cell.get(k)) cell.set(k, y);
    }
    const ys = [...cell.values()].sort((a, b) => a - b);
    return ys.length ? ys[Math.floor(ys.length / 2)] : 0;
  })();

  // ---- horizon silhouette: coloured, big shapes only, heavily simplified ----
  let far = flatten(doc, {
    filter: (node, count, prim) => !(count > 400),
    instanceStride: (node, count) => Math.ceil(count / 40),
    color: primColor,
  });
  far = simplifySoup(far, cfg.farTris ?? 20_000, 0.02);
  await writeSoup(path.join(OUT, `${id}.far.glb`), far, { name: `${id}-far` });

  // ---- visual ----
  for (const m of root.listMaterials()) {
    for (const ext of m.listExtensions()) {
      const n = ext.extensionName;
      if (n !== 'KHR_materials_emissive_strength' && n !== 'KHR_materials_unlit') m.setExtension(n, null);
    }
    if (cfg.dropMaps) { m.setNormalTexture(null); m.setOcclusionTexture(null); m.setMetallicRoughnessTexture(null); }
    if (cfg.pixel) {
      for (const info of [m.getBaseColorTextureInfo(), m.getEmissiveTextureInfo(), m.getNormalTextureInfo()]) {
        if (info) { info.setMagFilter(NEAREST); info.setMinFilter(LINEAR_MIPMAP_LINEAR); }
      }
    }
  }
  const steps = [dedup(), prune(), weld()];
  if (cfg.simplify !== false) {
    // colExact nodes keep their full geometry in the visual too, so the ground you see is exactly the
    // ground you stand on: snapshot their primitives, simplify everything, then put them back
    const saved = cfg.colExact ? snapshotPrims(doc, cfg.colExact) : null;
    steps.push(simplify({ simplifier: MeshoptSimplifier, ratio: cfg.ratio ?? 0.5, error: cfg.error ?? 0.002 }));
    if (saved) steps.push(() => restorePrims(doc, saved));
  }
  steps.push(
    textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [cfg.texMax ?? 512, cfg.texMax ?? 512], quality: cfg.quality ?? 80 }),
    dedup(), prune(),
  );
  if (cfg.join) steps.push(flattenNodes(), join({ keepNamed: false }));
  // (no palette(): its power-of-two padding is magenta, which bleeds in through mipmaps at distance)
  steps.push(instance({ min: 4 }), prune(), resample(), unpartition());
  steps.push(meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  await doc.transform(...steps);
  const out = path.join(OUT, `${id}.glb`);
  await io.write(out, doc);

  let tris = 0; for (const m of root.listMeshes()) for (const p of m.listPrimitives()) { const i = p.getIndices(); tris += (i ? i.getCount() : p.getAttribute('POSITION').getCount()) / 3; }
  const stats = {
    id, name: cfg.name,
    bounds: { min: bounds.min.map(v => +v.toFixed(2)), max: bounds.max.map(v => +v.toFixed(2)) },
    edgeY: +edgeY.toFixed(2),
    files: { glb: mb(out), col: mb(path.join(OUT, `${id}.col.glb`)), far: mb(path.join(OUT, `${id}.far.glb`)) },
    tris: { visualUnique: Math.round(tris), collisionIn: Math.round(colRaw), collision: col.idx.length / 3, far: far.idx.length / 3 },
    textures: root.listTextures().length, materials: root.listMaterials().length,
    seconds: Math.round((Date.now() - t0) / 1000),
  };
  fs.writeFileSync(path.join(OUT, `${id}.json`), JSON.stringify(stats, null, 1));
  console.log(JSON.stringify(stats));
}

const args = process.argv.slice(2);
const colOnly = args.includes('--col-only');
const cinema = args.includes('--cinema');
if (cinema && colOnly) { console.error('use --cinema or --col-only, not both'); process.exit(1); }
for (const id of args.filter(a => !a.startsWith('--'))) await run(id, { colOnly, cinema });

// Lower the landscape along a straight corridor into a smooth walkable slope, and clear what stands
// in it. corridor (zone-local metres, i.e. after the recentring wrap): { from:[x,z], to:[x,z],
// halfWidth, falloff, landscape: RegExp of heightfield node names }. The slope runs from the
// landscape's own height at `from` to its height at `to`; inside the corridor the ground is cut down
// or filled up to that slope (filling matters where it meets a steep face at the bottom).
function sculptCorridor(doc, { from, to, halfWidth = 4, falloff = 6, landscape = /^LandscapeComponent/ }) {
  const [ax, az] = from, [bx, bz] = to, dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz);
  const ux = dx / len, uz = dz / len;
  const frame = (x, z) => { const rx = x - ax, rz = z - az; return [rx * ux + rz * uz, Math.abs(rx * -uz + rz * ux)]; };   // [along, across]
  const nodes = doc.getRoot().listNodes();
  const land = nodes.filter((n) => n.getMesh() && landscape.test(n.getName()));
  const el = [0, 0, 0];
  const worldPts = (n, fn) => {
    const W = n.getWorldMatrix();
    for (const prim of n.getMesh().listPrimitives()) {
      const P = prim.getAttribute('POSITION');
      for (let i = 0; i < P.getCount(); i++) { P.getElement(i, el); fn(prim, P, i, apply(W, el[0], el[1], el[2]), W); }
    }
  };
  // landscape height at a point = mean y of heightfield vertices within 1.5 m
  const heightAt = (x, z) => {
    let s = 0, k = 0;
    for (const n of land) worldPts(n, (pr, P, i, p) => { if (Math.hypot(p[0] - x, p[2] - z) < 1.5) { s += p[1]; k++; } });
    if (!k) throw new Error(`sculpt: no landscape near (${x}, ${z})`);
    return s / k;
  };
  const y0 = heightAt(ax, az), y1 = heightAt(bx, bz);
  const smoothstep = (t) => t * t * (3 - 2 * t);
  let moved = 0;
  for (const n of land) {
    const edited = new Set();
    worldPts(n, (prim, P, i, p, W) => {
      const [along, across] = frame(p[0], p[2]);
      if (along < -falloff || along > len + falloff || across > halfWidth + falloff) return;
      const t = Math.min(1, Math.max(0, along / len));
      const target = y0 + (y1 - y0) * t;
      // full strength inside the corridor, easing out over `falloff` at the sides and both ends
      const side = across <= halfWidth ? 1 : 1 - smoothstep((across - halfWidth) / falloff);
      const end = along < 0 ? 1 - smoothstep(-along / falloff) : along > len ? 1 - smoothstep((along - len) / falloff) : 1;
      const y = p[1] + (target - p[1]) * side * end;
      // back to the node's local space (landscape nodes: translation/uniform scale, no rotation)
      P.getElement(i, el);
      el[1] = (y - W[13]) / W[5];
      P.setElement(i, el);
      edited.add(prim); moved++;
    });
    for (const prim of edited) recomputeNormals(prim);
  }
  // clear everything standing in the corridor (trees, rocks, fences, grass): drop instances / nodes
  let dropped = 0;
  const inCorridor = (x, z) => { const [along, across] = frame(x, z); return along > -2 && along < len + 2 && across < halfWidth + 1.5; };
  for (const n of nodes) {
    if (!n.getMesh() || land.includes(n)) continue;
    const inst = n.getExtension('EXT_mesh_gpu_instancing');
    if (inst) {
      const T = inst.getAttribute('TRANSLATION'); if (!T) continue;
      const W = n.getWorldMatrix(), keep = [];
      for (let i = 0; i < T.getCount(); i++) { T.getElement(i, el); const p = apply(W, el[0], el[1], el[2]); if (!inCorridor(p[0], p[2])) keep.push(i); }
      if (keep.length === T.getCount()) continue;
      dropped += T.getCount() - keep.length;
      for (const sem of inst.listSemantics()) {
        const a = inst.getAttribute(sem), size = a.getElementSize(), src = a.getArray(), out = new src.constructor(keep.length * size);
        keep.forEach((k, j) => { for (let c = 0; c < size; c++) out[j * size + c] = src[k * size + c]; });
        inst.setAttribute(sem, doc.createAccessor().setType(a.getType()).setArray(out).setNormalized(a.getNormalized()).setBuffer(a.getBuffer()));
      }
      if (!keep.length) n.dispose();
    } else {
      const b = getBounds(n);
      if (b.max[1] - b.min[1] < 15 && inCorridor((b.min[0] + b.max[0]) / 2, (b.min[2] + b.max[2]) / 2)) { n.dispose(); dropped++; }
    }
  }
  return `${moved} landscape vertices lowered (slope ${y0.toFixed(1)} -> ${y1.toFixed(1)} m over ${len.toFixed(0)} m), ${dropped} objects cleared`;
}

function apply(m, x, y, z) {
  return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
}
function recomputeNormals(prim) {
  const P = prim.getAttribute('POSITION'), N = prim.getAttribute('NORMAL'), I = prim.getIndices();
  if (!N || !I) return;
  const n = new Float32Array(P.getCount() * 3), a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0], idx = I.getArray();
  for (let t = 0; t < idx.length; t += 3) {
    P.getElement(idx[t], a); P.getElement(idx[t + 1], b); P.getElement(idx[t + 2], c);
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
    for (const k of [idx[t], idx[t + 1], idx[t + 2]]) { n[k * 3] += fx; n[k * 3 + 1] += fy; n[k * 3 + 2] += fz; }
  }
  const out = [0, 0, 0];
  for (let i = 0; i < P.getCount(); i++) {
    const x = n[i * 3], y = n[i * 3 + 1], z = n[i * 3 + 2], l = Math.hypot(x, y, z);
    if (l < 1e-12) continue;
    N.getElement(i, out);
    const flip = out[0] * x + out[1] * y + out[2] * z < 0 ? -1 : 1;   // keep the original winding's side
    N.setElement(i, [flip * x / l, flip * y / l, flip * z / l]);
  }
}

// Deep copies of the geometry of every primitive under nodes matching `re` (accessors may be
// replaced or disposed by later transforms, so copy the arrays, not the accessor objects).
function snapshotPrims(doc, re) {
  const out = [];
  for (const n of doc.getRoot().listNodes()) {
    if (!n.getMesh() || !re.test(n.getName())) continue;
    for (const prim of n.getMesh().listPrimitives()) {
      const copy = (a) => a && { type: a.getType(), array: a.getArray().slice(), normalized: a.getNormalized() };
      const attrs = {}; for (const sem of prim.listSemantics()) attrs[sem] = copy(prim.getAttribute(sem));
      out.push({ prim, attrs, indices: copy(prim.getIndices()) });
    }
  }
  return out;
}
function restorePrims(doc, saved) {
  const buf = doc.getRoot().listBuffers()[0];
  const make = (c) => doc.createAccessor().setType(c.type).setArray(c.array).setNormalized(c.normalized).setBuffer(buf);
  for (const { prim, attrs, indices } of saved) {
    if (prim.isDisposed()) continue;
    for (const sem of prim.listSemantics()) if (!attrs[sem]) prim.setAttribute(sem, null);
    for (const [sem, c] of Object.entries(attrs)) prim.setAttribute(sem, make(c));
    prim.setIndices(indices ? make(indices) : null);
  }
}

// Subtract a box (zone-local metres) from every mesh it touches. carve: { size:[w,h,d],
// position:[x,y,z] (centre of the box's BOTTOM face), rotX: degrees (tilts the bottom face, e.g. a
// sloping doorway floor) }. Positions/normals/UVs are rebuilt from the CSG result.
async function carveOpening(doc, { size, position, rotX = 0, frame = null }) {
  const THREE = await import('three');
  const { Brush, Evaluator, SUBTRACTION, ADDITION } = await import('three-bvh-csg');
  const box = new THREE.BoxGeometry(...size).translate(0, size[1] / 2, 0);
  const brush = new Brush(box);
  brush.rotation.x = (rotX * Math.PI) / 180;
  brush.position.set(...position);
  brush.updateMatrixWorld(true);
  const bBox = new THREE.Box3().setFromObject(brush);
  const ev = new Evaluator(); ev.useGroups = false;
  let cut = 0;
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    const W = new THREE.Matrix4().fromArray(node.getWorldMatrix()), Winv = W.clone().invert();
    for (const prim of mesh.listPrimitives()) {
      const P = prim.getAttribute('POSITION'), N = prim.getAttribute('NORMAL'), U = prim.getAttribute('TEXCOORD_0'), I = prim.getIndices();
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(P.getArray()), 3));
      if (N) g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(N.getArray()), 3)); else g.computeVertexNormals();
      g.setAttribute('uv', U ? new THREE.BufferAttribute(new Float32Array(U.getArray()), 2) : new THREE.BufferAttribute(new Float32Array(P.getCount() * 2), 2));
      if (I) g.setIndex(new THREE.BufferAttribute(new Uint32Array(I.getArray()), 1));
      const a = new Brush(g); a.applyMatrix4(W); a.updateMatrixWorld(true);
      if (!new THREE.Box3().setFromObject(a).intersectsBox(bBox)) continue;
      let res = ev.evaluate(a, brush, SUBTRACTION);
      // a wall modelled as a hollow shell has no inside for the cut to close, so add a frame: a floor
      // slab on the cut plane and a jamb on each side, spanning `frame.depth` across the wall
      if (frame) for (const part of framePieces(THREE, size, frame)) {
        const fb = new Brush(part.geo); fb.rotation.x = brush.rotation.x; fb.position.copy(brush.position); fb.updateMatrixWorld(true);
        res = ev.evaluate(res, fb, ADDITION);
      }
      const r = res.geometry.applyMatrix4(Winv);
      const n = r.attributes.position.count, buf = doc.getRoot().listBuffers()[0];
      const acc = (arr, type) => doc.createAccessor().setType(type).setArray(arr).setBuffer(buf);
      prim.setAttribute('POSITION', acc(new Float32Array(r.attributes.position.array), 'VEC3'));
      if (N) prim.setAttribute('NORMAL', acc(new Float32Array(r.attributes.normal.array), 'VEC3'));
      if (U) prim.setAttribute('TEXCOORD_0', acc(new Float32Array(r.attributes.uv.array), 'VEC2'));
      for (const sem of prim.listSemantics()) if (!['POSITION', 'NORMAL', 'TEXCOORD_0'].includes(sem)) prim.setAttribute(sem, null);
      prim.setIndices(acc(Uint32Array.from({ length: n }, (_, i) => i), 'SCALAR'));
      cut++;
    }
  }
  return `${cut} primitive(s) cut by a ${size.join('x')} m opening at (${position.join(', ')})`;
}

// Door frame pieces in the carve box's own frame (bottom face centred at the origin, +z = box depth).
// from/to: the frame's extent along the box depth (+z), e.g. from the outer wall face inward.
function framePieces(THREE, [w, , d], { from = d / 2, to = -d / 2, height = 3, slab = 0.4, jamb = 0.25 }) {
  const out = [], depth = from - to, cz = (from + to) / 2;
  out.push({ geo: new THREE.BoxGeometry(w + 2 * jamb, slab, depth).translate(0, -slab / 2, cz) });
  for (const sx of [-1, 1]) out.push({ geo: new THREE.BoxGeometry(jamb, height + slab, depth).translate(sx * (w / 2 + jamb / 2), (height - slab) / 2, cz) });
  return out;
}

