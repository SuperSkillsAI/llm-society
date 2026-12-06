// Per-zone settings for tools/city-assets/compress.mjs. Sources are only ever read.
import os from 'node:os';
import { primSize } from './lib.mjs';
const HOME = os.homedir();
const WORLDS = `${HOME}/llm-society-sim/3D Worlds`;

export const ZONES = {
  octree: { scale: 1.3,
    name: 'Octree Arena',
    src: `${HOME}/llm-society-sim/3D Worlds/5 - Source projects/fps-octree/public/map.glb`,
    texMax: 512, simplify: false, colTris: 50_000,
    // the arena is a sealed box (the original game spawned you inside): a doorway through the road-side
    // wall (world z -30 -> local +22.3), its floor sloping 19 deg from road level (world 0 -> local
    // -0.22) down to the inner slope (world -0.88 at z -32.5 -> local -1.10 at +19.8)
    carve: [{ size: [2.4, 10, 6], position: [0, -0.22, 22.33], rotX: -19.4, frame: { from: 0.05, to: -3.2, height: 3.4 } }],
  },
  elderbloom: {
    name: 'Elderbloom Hollow',
    src: `${HOME}/llm-society-sim/mesh-world/assets/world.glb`,
    texMax: 64, pixel: true, dropMaps: true, quality: 70, fixUnrealExport: true,
    thin: { minCount: 1000, keep: 0.08 },    // grass / fern / flower scatter
    ratio: 0.25, error: 0.01,                 // chunky low-poly
    // Walls/fences/doors/bollards are GPU-instanced across the whole village (up to ~600
    // instances for one wall type), so a low instance-count cutoff here was excluding real
    // building walls from collision, not just dense scatter. Only drop truly dense clutter
    // (grass/flowers run into the thousands) or sub-knee-height props, same as the default rule.
    colSkip: (node, count, prim) => count > 2000 || primSize(node, prim) < 0.8,
    // decimate oversized per-primitive detail (stone-wall bump geometry etc.) before the global
    // soup pass below, so walls keep their basic blocking shape instead of being eroded along with
    // everything else when the soup has to lose a lot of triangles at once
    // 0.15 was eroding/welding thin structural detail (door frames, wall edges) enough to open
    // new gaps and close off doorway openings in the final soup-level simplify below; 0.32 keeps
    // enough per-primitive shape that the (now much smaller) global cut stays shape-preserving.
    colSimplify: { ratio: 0.32, error: 0.01 },
    colTris: 420_000, colError: 0.003,
    // Elderbloom is a valley ringed by a ~10 m landscape ridge with no way in. A walkable pass through
    // the road-side ridge, in front of the road (world x~648 -> local x~0; world z -30 -> local +76),
    // down to the valley floor (world z~-52 -> local +54). See sculptCorridor in compress.mjs.
    sculpt: [{ from: [0, 76.6], to: [0, 54], halfWidth: 4, falloff: 6 }],
    colExact: /^LandscapeComponent/,   // ground collision = the rendered heightfield, undecimated
  },
  'fortnite-og': {
    name: 'Fortnite OG Island',
    src: `${WORLDS}/3 - Fortnite OG Map (downloaded)/athena_-_fortnite_og_map (1).glb`,
    scale: 60, texMax: 4096, quality: 85, groundY: 3,   // land sits just above the sea
    ratio: 0.2, error: 0.0005,
    colTris: 450_000, colError: 0.0003,   // was 250k: the simplifier opened walk-through gaps
  },
  // baked from the code-built worlds by tools/city-assets/bake-web.mjs / tools/city-assets/bake-blender.py
  // collision budget raised: at the 150k default the simplifier ate walls (walk-through) and filled doorways
  meridian: { name: 'Meridian City', src: 'sources/meridian.glb', dropGroundPlanes: 300, texMax: 512, ratio: 0.7, error: 0.001, join: true, colTris: 420_000, colError: 0.0005 },
  meshcity: { name: 'Mesh City', src: 'sources/meshcity.glb', dropGroundPlanes: 200, dropAbove: 40, texMax: 512, ratio: 0.7, error: 0.001, join: true },
  neon: { name: 'Neon Hollow', src: 'sources/neon.glb', texMax: 512, ratio: 0.3, error: 0.002, join: true },
  frontline: {
    name: 'Frontline Zero Hour', src: 'sources/frontline.glb', texMax: 512, ratio: 0.8, error: 0.001, join: true,
    dropIf: (b) => b.min[1] > 35 && b.max[1] - b.min[1] > 10,   // its 18 m sun disc hanging over the level
  },
  'fortnite-city': {
    name: 'Fortnite City', src: 'sources/fortnite-city.glb', texMax: 512, ratio: 0.8, error: 0.001,
    // the Higgsfield-made ground sheets are tilted/broken in the source; the host terrain replaces them
    dropNodes: /^(ENV_|ROAD_.*exit_extensions|SIDEWALK_block\.002|Street_Curbs_Lights|Grass)/,
    // its generated textures lived in /tmp and are gone: give each material a plausible colour instead
    recolor: {
      TEX_plaster: { base: [0.86, 0.8, 0.7] }, TEX_metal: { base: [0.56, 0.58, 0.62], metal: 0.5, rough: 0.5 },
      TEX_glass: { base: [0.08, 0.1, 0.14], emissive: [0.95, 0.78, 0.45], rough: 0.2 },
      TEX_neon: { base: [1, 0.4, 0.75], emissive: [1, 0.3, 0.7] }, TEX_tile: { base: [0.78, 0.72, 0.62] },
      TEX_roof: { base: [0.3, 0.26, 0.26] }, TEX_tanbrick: { base: [0.74, 0.58, 0.42] }, TEX_grass: { base: [0.28, 0.5, 0.2] },
      Blue: { base: [0.22, 0.42, 0.8] }, Cream: { base: [0.94, 0.89, 0.76] }, Wood: { base: [0.5, 0.33, 0.2] },
      White: { base: [0.93, 0.93, 0.93] }, Teal: { base: [0.12, 0.62, 0.66] }, Coral: { base: [1, 0.5, 0.4] },
      Metal: { base: [0.6, 0.62, 0.66], metal: 0.5, rough: 0.45 }, Roof: { base: [0.3, 0.26, 0.26] },
      Tile: { base: [0.78, 0.72, 0.62] }, Concrete: { base: [0.62, 0.62, 0.6] }, Purple: { base: [0.58, 0.32, 0.85] },
    },
  },
};
