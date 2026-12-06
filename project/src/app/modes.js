// Page modes from the query string. Pure: no DOM, no THREE, so test/appModes.test.js runs in Node.
// The public page is a watch-only ghost camera by default; ?walk=1 keeps the old walking player, and
// a replay or clip link opens the theatre on top of the same world.
import { parseReplayParams, isReplayMode } from '../replay/params.js';
import { DEFAULT_OVERLAYS, mergeOverlays } from '../ghost/overlayModel.js';

// Overlay key -> the query flag that switches it (the flag names are the short public ones).
const OVERLAY_FLAGS = [
  ['names', 'names'],
  ['bubbles', 'bubbles'],
  ['needBars', 'needs'],
  ['thoughts', 'thoughts'],
  ['homes', 'homes'],
];

// Eye height used when the ghost looks at an agent's head or the spawn point, in metres.
const SPAWN_EYE_Y = 1.5;
const GHOST_START_HEIGHT = 25; // metres above the ground at the start pose
const GHOST_START_SOUTH = 40; // metres south of the spawn (south is +z)
const GHOST_START_WEST = 20; // metres west of the spawn (west is -x)
const ZONE_VIEW_HEIGHT = 90; // metres above the zone centre
const ZONE_VIEW_SOUTH = 120; // metres south of the zone centre

export function resolveMode(search) {
  const params = new URLSearchParams(search ?? '');
  const walk = params.has('walk');
  return {
    walk,
    ghost: !walk,
    theatre: isReplayMode(params),
    replay: parseReplayParams(params),
    world: params.get('world') || null,
    api: params.get('api') || null,
  };
}

// Overlay switches from the query. Only '1' and '0' count; anything else keeps the default.
export function overlayDefaults(search) {
  const params = new URLSearchParams(search ?? '');
  const patch = {};
  for (const [key, flag] of OVERLAY_FLAGS) {
    const raw = params.get(flag);
    if (raw === '1') patch[key] = true;
    else if (raw === '0') patch[key] = false;
  }
  return mergeOverlays(DEFAULT_OVERLAYS, patch);
}

// Pose of the ghost before anyone moves it: above the road, 40 m south and 20 m west of the spawn,
// looking at the spawn point. Yaw and pitch are built from the same vector as the forward formula
// in ghostCamera.js, so the camera faces the spawn exactly.
export function ghostStart(manifest) {
  const sx = manifest.spawn.x;
  const sz = manifest.spawn.z;
  const position = [sx - GHOST_START_WEST, GHOST_START_HEIGHT, sz + GHOST_START_SOUTH];
  return lookAt(position, [sx, SPAWN_EYE_Y, sz]);
}

// Pose that shows a whole zone: 90 m above its centre and 120 m south of it, looking at the centre.
export function zoneViewpoint(zone) {
  const [x0, z0, x1, z1] = zone.rect;
  const cx = (x0 + x1) / 2;
  const cz = (z0 + z1) / 2;
  const position = [cx, ZONE_VIEW_HEIGHT, cz + ZONE_VIEW_SOUTH];
  return lookAt(position, [cx, 0, cz]);
}

// Yaw and pitch that point the ghost from `from` at `to`. Forward is (-sin yaw cos pitch, sin pitch,
// -cos yaw cos pitch), so yaw = atan2(-dx, -dz) and pitch = atan2(dy, horizontal distance).
function lookAt(from, to) {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const yaw = Math.atan2(-dx, -dz);
  const pitch = Math.atan2(dy, Math.hypot(dx, dz));
  return { position: from, yaw, pitch };
}
