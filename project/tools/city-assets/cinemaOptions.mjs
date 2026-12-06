// Settings for the cinema bake (tools/city-assets/compress.mjs --cinema): full-resolution, unsimplified,
// no pixel filter, no scatter thinning. Pure functions only, so the rules can be unit-tested
// without loading a source GLB.

// Largest allowed x/z gap (metres) between a cinema file and its live twin. Above this the
// two would no longer line up when swapped in place.
export const ALIGN_TOLERANCE = 0.5;

export function cinemaSettings(cfg) {
  return {
    simplify: false,
    dropMaps: false,
    pixel: false,
    thin: false,
    texMax: cfg.cinemaTexMax ?? 4096,
    quality: cfg.cinemaQuality ?? 90,
    meshoptLevel: 'medium',
  };
}

export function cinemaPath(id) {
  return `public/cinema/${id}.cinema.glb`;
}

export function cinemaStatsPath(id) {
  return `public/cinema/${id}.cinema.json`;
}

// Largest absolute difference (m) between the min/max x and z values of two bounds objects.
// The first argument is the bounds measured from the live GLB (public/zones/<id>.glb), not the
// stats json, which can drift from the file it describes. Height (y) is ignored: the live file's
// ground estimate is not the footprint.
export function alignmentError(liveBounds, cinemaBounds) {
  let worst = 0;
  for (const key of ['min', 'max']) {
    for (const axis of [0, 2]) {
      worst = Math.max(worst, Math.abs(liveBounds[key][axis] - cinemaBounds[key][axis]));
    }
  }
  return worst;
}
