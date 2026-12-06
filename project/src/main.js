// All Worlds: every map laid out along one road, streamed in and out as you walk.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { MeshBVH } from 'three-mesh-bvh';
import baseManifest from './manifest.json';
import { makeHeight, buildTerrain, buildRoad, buildSea } from './terrain.js';
import { ZoneManager, rectDist } from './zones.js';
import { CharacterController } from './physics/characterController.js';
import { installWorldView } from './world/worldView.js';
import { createStructuresView } from './structures/structuresView.js';
import { resolveMode, overlayDefaults, ghostStart, zoneViewpoint } from './app/modes.js';
import { createGhost } from './ghost/ghostCamera.js';
import { installGhostControls } from './ghost/ghostControls.js';
import { createFeatureColliders } from './world/featureColliders.js';
import { createFeatures } from './world/features.js';
import { createBody } from './avatars/body.js';
import { createTheatre } from './app/theatre.js';

// ---- player tuning (same feel as the Elderbloom walker) ----
const PLAYER_R = 0.35, PLAYER_H = 1.75, GRAVITY = -22, WALK = 4.5, SPRINT = 9, FLY = 30, JUMP = 8;

// An experiment run has its own food and water: ?map=<name> loads public/maps/<name>.json instead of the base map.
const mapName = new URLSearchParams(location.search).get('map');
const manifest = /^[\w-]+$/.test(mapName ?? '')
  ? await fetch(`maps/${mapName}.json`).then((r) => r.json()).catch((e) => { console.error(`map ${mapName}: ${e.message}`); return baseManifest; })
  : baseManifest;

const $ = (id) => document.getElementById(id);
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.prepend(renderer.domElement);
// ghost (the public watch-only camera) unless ?walk=1; replay/clip links also open the theatre
const mode = resolveMode(location.search);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.1, 5000);
camera.rotation.order = 'YXZ';
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight);
});

// ---- lighting + sky (one shared set; the mood shifts per world) ----
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x4a5a3a, 1.4);
const sun = new THREE.DirectionalLight(0xfff1dc, 2.6);
sun.position.set(-300, 520, 240);
scene.add(hemi, sun, sun.target);

const skyUniforms = { top: { value: new THREE.Color() }, horizon: { value: new THREE.Color() }, glow: { value: 1 } };
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(4500, 32, 16),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false, uniforms: skyUniforms,
    vertexShader: 'varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }',
    fragmentShader: `uniform vec3 top; uniform vec3 horizon; uniform float glow; varying vec3 vP;
      void main(){ float h = clamp(vP.y, 0., 1.); vec3 c = mix(horizon, top, pow(h, .55));
        vec3 sd = normalize(vec3(-300., 520., 240.)); c += vec3(1., .85, .6) * pow(max(dot(vP, sd), 0.), 180.) * glow;
        gl_FragColor = vec4(c, 1.); }`,
  }),
);
sky.frustumCulled = false;
scene.add(sky);
scene.fog = new THREE.Fog(0xbcd8ef, 260, 2600);

const MOODS = {
  day: { top: 0x3f7fd0, horizon: 0xc4ddf0, sun: 2.3, hemi: 1.0, env: 0.45, exposure: 1.0, glow: 1 },
  dusk: { top: 0x2b3a66, horizon: 0xe7a36f, sun: 1.5, hemi: 0.9, env: 0.5, exposure: 1.0, glow: 0.7 },
  night: { top: 0x040816, horizon: 0x1b2442, sun: 0.15, hemi: 0.5, env: 0.3, exposure: 1.3, glow: 0 },
};
const moodNow = { top: new THREE.Color(), horizon: new THREE.Color(), sun: 0, hemi: 0, env: 0, exposure: 1, glow: 1 };
const tmpC = new THREE.Color();
function applyMood(pos) {
  if (pos && zones?.zones) {
    const px = pos.x ?? (Array.isArray(pos) ? pos[0] : 0);
    const pz = pos.z ?? (Array.isArray(pos) ? (pos.length === 2 ? pos[1] : pos[2]) : 0);
    for (const z of zones.zones) z.dist = rectDist(z.rect, px, pz);
  }
  // blend from day toward whichever themed world you're closest to
  let best = null, w = 0;
  for (const z of zones.zones) {
    if (z.mood === 'day') continue;
    const k = 1 - THREE.MathUtils.smoothstep(z.dist, -20, 30);   // full mood once you're inside, fades out on the road
    if (k > w) { w = k; best = MOODS[z.mood]; }
  }
  const a = MOODS.day, b = best || a;
  moodNow.top.setHex(a.top).lerp(tmpC.setHex(b.top), w);
  moodNow.horizon.setHex(a.horizon).lerp(tmpC.setHex(b.horizon), w);
  for (const k of ['sun', 'hemi', 'env', 'exposure', 'glow']) moodNow[k] = a[k] + (b[k] - a[k]) * w;
  skyUniforms.top.value.copy(moodNow.top); skyUniforms.horizon.value.copy(moodNow.horizon); skyUniforms.glow.value = moodNow.glow;
  scene.fog.color.copy(moodNow.horizon);
  sun.intensity = moodNow.sun; hemi.intensity = moodNow.hemi;
  scene.environmentIntensity = moodNow.env;
  renderer.toneMappingExposure = moodNow.exposure;
  if (pos) {
    if (pos.x !== undefined && pos.y !== undefined && pos.z !== undefined) {
      sky.position.copy(pos);
    } else if (Array.isArray(pos)) {
      sky.position.set(pos[0], pos[1] ?? 0, pos[2] ?? 0);
    }
  }
}

// ---- countryside + road (procedural, instant) ----
const height = makeHeight(manifest);
const terrain = buildTerrain(manifest, height);
const road = buildRoad(manifest);
scene.add(terrain, road);
const sea = buildSea(manifest);
if (sea) scene.add(sea);
terrain.geometry.boundsTree = new MeshBVH(terrain.geometry, { maxLeafTris: 10 });
terrain.geometry.computeBoundingBox();

// ---- visual features (red wall, track walls, river, waterfall, food area, S box) + their colliders ----
const featureColliders = createFeatureColliders({ layout: manifest.layout, height });
const features = createFeatures({ scene, layout: manifest.layout, height, colliders: featureColliders });

// ---- worlds ----
const zones = new ZoneManager(scene, manifest, { height });
zones.onChange = () => {
  const loading = zones.zones.find((z) => z.state === 'loading');
  $('chip').style.display = loading ? 'block' : 'none';
  if (loading) $('chip').querySelector('span').textContent = `loading ${loading.name}…`;
};
const silhouettesReady = zones.loadSilhouettes().then(() => { $('startLoad').textContent = `${manifest.zones.length} worlds ready`; });

// ---- player ----
const player = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), onGround: false, fly: false };
let yaw = 0, pitch = 0;
// Where the view is centred: the walking player, or the ghost camera in ghost mode.
function focusPos() { return mode.ghost ? camera.position : player.position; }
function viewYaw() { return mode.ghost ? camera.rotation.y : yaw; }
function teleport(x, z, faceYaw) {
  player.position.set(x, height(x, z) + PLAYER_H + 0.5, z);
  player.velocity.set(0, 0, 0);
  yaw = faceYaw; pitch = -0.04;
}
function toZone(z) {
  // stand on the road in front of the world, looking into it
  const cx = (z.rect[0] + z.rect[2]) / 2, cz = (z.rect[1] + z.rect[3]) / 2;
  if (z.under === 'sea') return teleport(manifest.road.x1 - 10, 0, -Math.PI / 2);
  teleport(cx, 0, cz < 0 ? 0 : Math.PI);
}
teleport(manifest.spawn.x, manifest.spawn.z, manifest.spawn.yaw);

const keys = new Set();
let walkDragging = false, walkDragMoved = 0, walkLastX = 0, walkLastY = 0;

$('start').addEventListener('click', () => {
  $('start').style.display = 'none';
});

addEventListener('keydown', (e) => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
  if (worldView?.isTyping?.()) return;
  if (e.code === 'KeyV' && !e.repeat && !theatre?.isActive?.()) {
    toggleCameraMode();
    return;
  }
  if (!mode.walk || theatre?.isActive?.()) return;
  keys.add(e.code);
  if (e.code === 'KeyF' && !e.repeat) { player.fly = !player.fly; player.velocity.set(0, 0, 0); }
  const n = e.code.startsWith('Digit') ? +e.code.slice(5) : -1;
  if (n === 0) teleport(manifest.spawn.x, manifest.spawn.z, manifest.spawn.yaw);
  const z = zones.zones.find((q) => q.key === n);
  if (z) toZone(z);
  if (['Space', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
    e.preventDefault();
  }
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => { keys.clear(); walkDragging = false; });

renderer.domElement.addEventListener('mousedown', (e) => {
  $('start').style.display = 'none';
  if (!mode.walk || theatre?.isActive?.()) return;
  if (e.button !== 0 && e.button !== 2) return;
  walkDragging = true;
  walkDragMoved = 0;
  walkLastX = e.clientX;
  walkLastY = e.clientY;
});
addEventListener('mouseup', () => { walkDragging = false; });
renderer.domElement.addEventListener('click', () => {
  $('start').style.display = 'none';
  if (!mode.walk || theatre?.isActive?.()) return;
  if (walkDragMoved > 5) { walkDragMoved = 0; return; }
  const p = renderer.domElement.requestPointerLock?.();
  p?.catch?.(() => {});
});
addEventListener('mousemove', (e) => {
  if (!mode.walk || theatre?.isActive?.()) return;
  if (document.pointerLockElement === renderer.domElement) {
    yaw -= e.movementX * 0.0022;
    pitch = Math.max(-1.5, Math.min(1.5, pitch - e.movementY * 0.0022));
    return;
  }
  if (!walkDragging) return;
  const dx = Number.isFinite(e.movementX) && e.movementX !== 0 ? e.movementX : e.clientX - walkLastX;
  const dy = Number.isFinite(e.movementY) && e.movementY !== 0 ? e.movementY : e.clientY - walkLastY;
  walkLastX = e.clientX;
  walkLastY = e.clientY;
  walkDragMoved += Math.hypot(dx, dy);
  yaw -= dx * 0.0022;
  pitch = Math.max(-1.5, Math.min(1.5, pitch - dy * 0.0022));
});

// capsule vs every nearby collider (terrain + whichever worlds are loaded); step-up, slope limit,
// ground snapping and wall/ceiling depenetration all live in the DOM-free controller so the same
// code can run headless (e.g. for AI agents) outside the browser.
const controller = new CharacterController({ radius: PLAYER_R, height: PLAYER_H, gravity: GRAVITY, jumpSpeed: JUMP });
const flyController = new CharacterController({ radius: PLAYER_R, height: PLAYER_H, gravity: 0, jumpSpeed: 0 });
// ---- agents + built pieces (the headless world server is authoritative; this is the viewer) ----
const getPlayerFeet = () => ({ x: player.position.x, y: player.position.y - PLAYER_H, z: player.position.z });
const worldView = installWorldView({
  scene, camera, getPlayerFeet, getYaw: () => yaw,
  url: mode.world ?? undefined, ghost: mode.ghost,
  createBody: (opts) => createBody({ ...opts, quality: 'live' }),
  overlays: overlayDefaults(location.search),
});
const structuresView = createStructuresView({
  scene, camera, client: worldView.client, getPlayerFeet, getYaw: () => yaw,
  getSceneColliders: () => [terrain, ...zones.colliders, ...featureColliders.meshes()],
  showHints: mode.walk, // the "B: build mode" hint belongs to walking mode only
});
worldView.structures = structuresView;
function getColliders() { return [terrain, ...zones.colliders, ...structuresView.colliders(), ...featureColliders.meshes()]; }

// ---- ghost viewer (default): a free camera that agents cannot see. Always initialised so you can
// switch between Free Fly and Walk (Player) mode at any time or fly freely inside the Replay Theatre. ----
const startPose = ghostStart(manifest);
const ghost = createGhost(startPose);
let theatre = null;
const ghostControls = installGhostControls({
  canvas: renderer.domElement,
  ghost,
  getAgents: () => worldView.avatarManager.getAgentList(),
  onPick: () => {},
  onUnfollow: () => {},
  onFreeMove: () => theatre?.freeCamera?.(),
  isEnabled: () => mode.ghost || !!theatre?.isActive?.(),
});
// 1 to 8 jump to a world's viewpoint, 0 back to the start pose; ignored while typing in a field
addEventListener('keydown', (e) => {
  if (!mode.ghost && !theatre?.isActive?.()) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
  const n = e.code.startsWith('Digit') ? +e.code.slice(5) : -1;
  if (n === 0) { theatre?.freeCamera?.(); ghost.follow(null); ghost.setPose(startPose); }
  const z = zones.zones.find((q) => q.key === n);
  if (z) { theatre?.freeCamera?.(); ghost.follow(null); ghost.setPose(zoneViewpoint(z)); }
});

function updateCamModeButton() {
  const btn = $('btnCamMode');
  if (btn) btn.textContent = mode.walk ? 'Mode: Walk (Player)' : 'Mode: Free Fly';
}
function toggleCameraMode() {
  if (mode.ghost) {
    // Switch from Free Fly -> Walk (Player) at current camera X/Z (or current height if above ground)
    const cx = camera.position.x, cz = camera.position.z;
    const groundY = height(cx, cz) + PLAYER_H + 0.25;
    player.position.set(cx, Math.max(groundY, Math.min(camera.position.y, groundY + 12)), cz);
    player.velocity.set(0, 0, 0);
    player.fly = false;
    yaw = ghost.state.yaw;
    pitch = Math.max(-1.5, Math.min(1.5, ghost.state.pitch));
    ghost.follow(null);
    mode.ghost = false;
    mode.walk = true;
  } else {
    // Switch from Walk (Player) -> Free Fly at current player camera pose
    ghost.follow(null);
    ghost.setPose({
      position: [camera.position.x, Math.max(camera.position.y, height(camera.position.x, camera.position.z) + 2.2), camera.position.z],
      yaw,
      pitch,
    });
    keys.clear();
    mode.walk = false;
    mode.ghost = true;
  }
  updateCamModeButton();
}
updateCamModeButton();
$('btnCamMode')?.addEventListener('click', () => toggleCameraMode());

// ---- server messages for the visual features: broken track walls and food stock ----
// the live food stock, kept so the theatre can put it back after a replay has moved it
const liveFood = new Map();
worldView.client.on('welcome', (m) => {
  // brokenSections lists the walls that are broken right now. Anything this viewer still shows as
  // broken but the server no longer lists is put back; the listed ones are marked broken.
  const ids = m.brokenSections ?? [];
  const stale = featureColliders.brokenIds().filter((id) => !ids.includes(id));
  features.restoreBroken(stale);
  featureColliders.restoreBroken(stale);
  for (const id of ids) {
    features.markSectionBroken(id);
    featureColliders.breakSection(id);
  }
  for (const f of (m.resources?.foods ?? [])) { liveFood.set(f.id, f.stock); features.setFoodStock(f.id, f.stock); }
});
worldView.client.on('structure', (m) => {
  if (m.op === 'remove' && typeof m.piece?.id === 'string' && m.piece.id.startsWith('tw-')) {
    features.markSectionBroken(m.piece.id);
    featureColliders.breakSection(m.piece.id);
  }
});
worldView.client.on('resources', (m) => {
  for (const f of (m.foods ?? [])) { liveFood.set(f.id, f.stock); features.setFoodStock(f.id, f.stock); }
});

// ---- overlay switches (top bar panel) ----
const OVERLAY_BOXES = { names: 'ov_names', bubbles: 'ov_bubbles', needBars: 'ov_needBars', thoughts: 'ov_thoughts', homes: 'ov_homes' };
{
  const current = worldView.avatarManager.getOverlays();
  for (const [key, id] of Object.entries(OVERLAY_BOXES)) $(id).checked = !!current[key];
  for (const id of Object.values(OVERLAY_BOXES)) {
    $(id).addEventListener('change', () => {
      const patch = {};
      for (const [k, boxId] of Object.entries(OVERLAY_BOXES)) patch[k] = $(boxId).checked;
      worldView.avatarManager.setOverlays(patch);
    });
  }
  $('btnOverlays').addEventListener('click', () => {
    const p = $('overlayPanel');
    p.style.display = p.style.display === 'none' ? 'flex' : 'none';
  });
}

// ---- replay theatre: the recorded world on the same page. Its code loads only when first opened. ----
// The HTTP origin of the world server: the replay API sits on the same port as the websocket.
function apiBaseFor(wsUrl) {
  return wsUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
}
theatre = createTheatre({
  THREE, scene, camera, renderer, worldView, features, featureColliders, manifest, height,
  mount: $('theatre'),
  apiBase: () => mode.api ?? apiBaseFor(mode.world ?? worldView.client?.target ?? import.meta.env?.VITE_WORLD_URL ?? 'ws://127.0.0.1:5193'),
  params: mode.replay,
  ghost,
  liveFood,
  zones,
  applyMood,
  structuresView,
});
// Opening the theatre drops any follow-cam target and hides the crosshair; closing restores both.
function openTheatre(params) {
  ghost?.follow(null);
  $('cross').style.display = 'none';
  return theatre.open(params);
}
function closeTheatre() {
  $('cross').style.display = '';
  theatre.close();
}
$('btnTheatre').addEventListener('click', () => { openTheatre({ t: 0 }); });
$('btnLiveBack').addEventListener('click', () => closeTheatre());
if (mode.theatre) silhouettesReady.then(() => openTheatre(mode.replay));

const fwd = new THREE.Vector3(), right = new THREE.Vector3(), dir = new THREE.Vector3(), moveVel = new THREE.Vector3();
function update(dt) {
  const fast = keys.has('ShiftLeft') || keys.has('ShiftRight');
  const speed = player.fly ? FLY : fast ? SPRINT : WALK;
  fwd.set(-Math.sin(yaw), 0, -Math.cos(yaw)); right.set(Math.cos(yaw), 0, -Math.sin(yaw));
  dir.set(0, 0, 0);
  if (keys.has('KeyW') || keys.has('ArrowUp')) dir.add(fwd);
  if (keys.has('KeyS') || keys.has('ArrowDown')) dir.sub(fwd);
  if (keys.has('KeyD') || keys.has('ArrowRight')) dir.add(right);
  if (keys.has('KeyA') || keys.has('ArrowLeft')) dir.sub(right);
  if (dir.lengthSq() > 0) dir.normalize();   // dir is now a unit horizontal direction, or zero

  // a world that's still streaming in under your feet holds you in place instead of dropping you
  const here = zones.zones.find((z) => z.dist < 0);
  const waiting = here && here.state !== 'ready' && here.under === 'sunk';

  if (player.fly) {
    // flying still collides (no noclip): same capsule, zero gravity, vertical speed from Space/Shift
    moveVel.copy(dir).multiplyScalar(speed);
    player.velocity.y = ((keys.has('Space') || keys.has('KeyE')) ? speed : 0) - ((fast || keys.has('KeyC') || keys.has('KeyQ')) ? speed : 0);
    flyController.step(player, { move: moveVel, jump: false }, dt, getColliders);
  } else if (waiting) {
    // the zone under you hasn't streamed in yet, so there is nothing to collide with: hold still
    // (moving now would carry you into or under buildings that appear a moment later)
    player.velocity.set(0, 0, 0);
    player.onGround = false;
  } else {
    moveVel.copy(dir).multiplyScalar(speed);
    controller.step(player, { move: moveVel, jump: keys.has('Space') }, dt, getColliders);
    // safety net: never end up under the countryside or the world's floor
    const floor = height(player.position.x, player.position.z) + PLAYER_H;
    if (!here && player.position.y < floor - 0.5) { player.position.y = floor; player.velocity.y = 0; }
    if (player.position.y < -120) toZone(here || zones.zones[0]);
  }
  camera.position.copy(player.position);
  camera.rotation.set(pitch, yaw, 0);
}

// ---- minimap ----
const map = $('map').getContext('2d');
const [wx0, wz0, wx1, wz1] = manifest.world;
function drawMap() {
  const W = 460, H = 300, s = Math.min(W / (wx1 - wx0), H / (wz1 - wz0));
  const ox = (W - (wx1 - wx0) * s) / 2, oz = (H - (wz1 - wz0) * s) / 2;
  const X = (x) => ox + (x - wx0) * s, Z = (z) => oz + (z - wz0) * s;
  map.clearRect(0, 0, W, H);
  map.fillStyle = 'rgba(255,255,255,.35)';
  map.fillRect(X(manifest.road.x0), Z(-manifest.road.width / 2) - 1, (manifest.road.x1 - manifest.road.x0) * s, Math.max(2, manifest.road.width * s));
  map.font = 'bold 18px -apple-system, sans-serif'; map.textAlign = 'center'; map.textBaseline = 'middle';
  for (const z of zones.zones) {
    map.fillStyle = z.state === 'ready' ? 'rgba(255,215,107,.55)' : z.state === 'loading' ? 'rgba(255,215,107,.3)' : 'rgba(140,180,230,.28)';
    map.fillRect(X(z.rect[0]), Z(z.rect[1]), (z.rect[2] - z.rect[0]) * s, (z.rect[3] - z.rect[1]) * s);
    map.fillStyle = '#fff';
    map.fillText(String(z.key), X((z.rect[0] + z.rect[2]) / 2), Z((z.rect[1] + z.rect[3]) / 2));
  }
  const fp = focusPos(), fy = viewYaw();
  const px = X(fp.x), pz = Z(fp.z);
  map.fillStyle = '#ff5a4a'; map.beginPath(); map.arc(px, pz, 6, 0, 7); map.fill();
  map.strokeStyle = '#ff5a4a'; map.lineWidth = 3; map.beginPath(); map.moveTo(px, pz);
  map.lineTo(px - Math.sin(fy) * 16, pz - Math.cos(fy) * 16); map.stroke();
}

// ---- loop ----
let last = performance.now(), frames = 0, fpsT = 0, fps = 0, lastZone = null;
function frame(now) {
  const real = (now - last) / 1000, dt = Math.min(0.05, real); last = now;
  const focus = focusPos();
  zones.update(focus);
  const theatreOn = theatre.isActive();
  // the theatre owns the camera while a recorded agent is followed or a rig is set; the free rig stays with the ghost
  if (theatreOn) {
    if (theatre.cameraIsFree()) ghostControls.update(dt, camera);
  } else if (mode.ghost) {
    ghostControls.update(dt, camera);
  } else {
    update(dt);
  }
  if (theatreOn) {
    theatre.update(real * 1000);
  } else {
    worldView.update(dt);
    structuresView.update(dt);
    features.setTime(performance.now() / 1000);
  }
  applyMood(focus);
  renderer.render(scene, camera);

  frames++; fpsT += real;
  if (fpsT >= 0.5) {
    fps = Math.round(frames / fpsT); frames = 0; fpsT = 0;
    const here = zones.zones.find((z) => z.dist < 0);
    const name = here ? here.name : 'Open Country';
    if (name !== lastZone) {
      lastZone = name;
      $('zone').textContent = name;
      $('zoneSub').textContent = here ? `world ${here.key} of ${zones.zones.length}` : 'walk the road · worlds on both sides';
    }
    const m = renderer.info.memory, r = renderer.info.render;
    $('stat').textContent = `${fps} fps${mode.ghost ? ' · GHOST' : player.fly ? ' · FLY' : ''}\n` +
      `${zones.resident.map((z) => `${z.name}${z.state === 'loading' ? ' …' : ''}`).join('\n') || 'no worlds loaded'}\n` +
      `${r.triangles.toLocaleString()} tris · ${r.calls} draws · ${m.geometries} geo · ${m.textures} tex`;
    drawMap();
  }
}
renderer.setAnimationLoop(frame);

// debug/verification hooks (used by tools/checks/walkthrough.mjs)
window.__world = {
  THREE, scene, camera, renderer, player, zones, manifest, height, controller, worldView, structuresView,
  mode, ghost, features, featureColliders, getAgents: () => worldView.avatarManager.getAgentList(),
  step: (dt = 1 / 60) => { zones.update(player.position); update(dt); applyMood(player.position); },
  goto: (key) => { const z = zones.zones.find((q) => q.key === key); if (z) toZone(z); },
  teleport, setView: (y, p) => { yaw = y; pitch = p; },
  render: () => renderer.render(scene, camera),
};
