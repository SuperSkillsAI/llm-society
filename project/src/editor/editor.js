// Map editor (editor.html): move the cities, reshape the walls and grounds, draw walls, ponds, food fields
// and blocks, place food, trees, rocks and signposts, sculpt the hills, then save into src/manifest.json and
// src/layout.json (the dev server's /__editor/map endpoint, vite.config.js). The picture is drawn by the same
// code as the viewer (terrain.js, features.js), so what you see here is what the sim and the viewer get.
import * as THREE from 'three';
import { MapControls } from 'three/examples/jsm/controls/MapControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { makeHeight, buildTerrain, buildRoad, groundColor } from '../terrain.js';
import { shoreLevel } from '../terrainFeatures.js';
import { createFeatureColliders } from '../world/featureColliders.js';
import { createFeatures } from '../world/features.js';
import { createSculpt } from '../../shared/sculpt.js';
import {
  listObjects, pick, handlesOf, setVertex, insertVertex, removeVertex, moveBy, snapGate, moveCorner, normaliseRect,
  walkable, sculptable, nextId, fillField, blockCorners, hasClosingDup, round2, foodIsBush, inPoly,
} from './model.js';

const $ = (id) => document.getElementById(id);
const TOOLS = [
  ['Pick', [['select', 'Select / move', 'V']]],
  ['Draw', [['wall', 'Wall', 'W'], ['pond', 'Pond', 'P'], ['field', 'Food field', 'F'], ['block', 'Block', 'H']]],
  ['Place', [['food', 'Food', 'B'], ['tree', 'Tree', 'T'], ['pine', 'Pine', 'I'], ['rock', 'Rock', 'R'], ['place', 'Sign (name)', 'N']]],
  ['Ground', [['sculpt', 'Sculpt', 'S']]],
  ['Remove', [['erase', 'Erase', 'E']]],
];
const HINTS = {
  select: 'Click to select, drag to move. Drag white dots to reshape, blue dots to add a point.',
  wall: 'Click to add wall points. Double-click or Enter to finish.',
  pond: 'Click around the pond’s shore. Double-click or Enter to finish.',
  field: 'Click around the field. Double-click or Enter to finish; food is planted inside.',
  block: 'Click to place a block (a solid box agents can’t walk through).',
  food: 'Click to place food agents can gather.',
  tree: 'Click to place, or drag to paint trees.', pine: 'Click to place, or drag to paint pines.', rock: 'Click to place, or drag to paint rocks.',
  place: 'Click to put up a signpost with a name agents will learn.',
  sculpt: 'Drag to raise. Shift lower, Option flatten, Cmd smooth. [ ] size.',
  erase: 'Click a thing to delete it, or drag over trees, rocks and food.',
};
const COLORS = { zone: 0xffffff, area: 0x7fd4ff, redWall: 0xff5a4e, cliff: 0xc08a50, wall: 0xd0d4da, pond: 0x5ab4ff, field: 0xf0d060, sBox: 0xffd76b, track: 0x30343a, block: 0xe0c49a, sel: 0x4fa3ff, hover: 0xffffff };
const POINT_COLORS = { spawn: 0xffe27a, gate: 0x7aa2ff, food: 0xff5a3c, tree: 0x3ca04a, pine: 0x2f7a3e, rock: 0xb0b0aa, place: 0xffffff };

// ---------------------------------------------------------------- state
let M = null;                 // the working copy of src/manifest.json
let sculpt = null, height = null, flatHeight = null;
let terrain = null, features = null, colliders = null;
let tool = 'select';
let selected = null;          // { key, vertex: index|null }
let hover = null;             // key
let drawing = null;           // { kind, points: [[x,z]] }
let drag = null;              // what the pointer is doing right now
let dirty = false;
const undoStack = [], redoStack = [];
const brush = { radius: 24, strength: 6 };
const opts = { wallHeight: 4, wallThickness: 1, wallColor: '#8a8f99', pondDepth: 2.5, fieldSpacing: 14, food: 'bush', blockW: 8, blockD: 8, blockH: 4, scatter: 7, propSize: 1 };
let cursor = null;            // last ground point under the mouse
let needsRender = true;
let spaceDown = false;

// ---------------------------------------------------------------- three
THREE.Mesh.prototype.raycast = acceleratedRaycast;
const canvas = $('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xbcd6ea);
scene.fog = new THREE.Fog(0xbcd6ea, 1800, 5200);
const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x4a5a3a, 1.4);
const sun = new THREE.DirectionalLight(0xfff1dc, 2.6);
sun.position.set(-300, 520, 240);
scene.add(hemi, sun, sun.target);
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 1, 9000);
const controls = new MapControls(camera, canvas);
controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN };
controls.enableDamping = false;
controls.zoomToCursor = true;
controls.minDistance = 8;
controls.maxDistance = 4200;
controls.maxPolarAngle = Math.PI * 0.47;
controls.addEventListener('change', () => { needsRender = true; });
const overlay = new THREE.Group(); overlay.name = 'overlay'; scene.add(overlay);
const zoneGroups = new Map();   // zone id -> Group (silhouette, and the full city when "detailed cities" is on)
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
const raycaster = new THREE.Raycaster(); raycaster.firstHitOnly = true;
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

// ---------------------------------------------------------------- loading and saving
async function load() {
  const res = await fetch('/__editor/map');
  if (!res.ok) throw new Error(`could not load the map (${res.status}): is this the dev server (npm run dev)?`);
  M = await res.json();
  M.areas = M.areas ?? [];
  sculpt = createSculpt(M.layout.sculpt);
  remakeHeight();
  terrain = buildTerrain(M, height);
  terrain.geometry.boundsTree = new MeshBVH(terrain.geometry, { maxLeafTris: 10 });
  scene.add(terrain, buildRoad(M));
  rebuildFeatures();
  await loadSilhouettes();
  const s = M.spawn;
  camera.position.set(s.x + 300, 700, s.z + 380);
  controls.target.set(s.x + 300, 0, s.z - 120);
  controls.update();
  redrawOverlay();
  renderUI();
}

function remakeHeight() {
  height = makeHeight(M, { sculpt });
  // each pond's water level is the lowest ground along its shore (the pond itself does not change its shore)
  let changed = false;
  for (const p of M.layout.ponds ?? []) {
    const level = shoreLevel(p.polygon, height);
    if (p.level !== level) { p.level = level; changed = true; }
  }
  if (changed) height = makeHeight(M, { sculpt });
  flatHeight = makeHeight(M, { sculpt: createSculpt(null) });   // the ground without the sculpting, for flatten/smooth
}

function stateNow() {
  return { json: JSON.stringify({ zones: M.zones, areas: M.areas, spawn: M.spawn, layout: { ...M.layout, sculpt: undefined } }), sculpt: sculpt.snapshot() };
}
function pushUndo() {
  undoStack.push(stateNow());
  if (undoStack.length > 80) undoStack.shift();
  redoStack.length = 0;
  dirty = true;
  renderTop();
}
function restore(st) {
  const d = JSON.parse(st.json);
  M.zones = d.zones; M.areas = d.areas; M.spawn = d.spawn;
  const keepSculpt = M.layout.sculpt;
  M.layout = d.layout; M.layout.sculpt = keepSculpt;
  sculpt.restore(st.sculpt);
  for (const z of M.zones) zoneGroups.get(z.id)?.position.set(...z.offset);
  if (selected && !findObj(selected.key)) selected = null;
  rebuildAll();
}
function undo() { if (!undoStack.length) return; redoStack.push(stateNow()); restore(undoStack.pop()); dirty = true; }
function redo() { if (!redoStack.length) return; undoStack.push(stateNow()); restore(redoStack.pop()); dirty = true; }

async function save() {
  const out = JSON.parse(JSON.stringify(M));
  const sj = sculpt.toJSON();
  if (Object.keys(sj.chunks).length) out.layout.sculpt = sj; else delete out.layout.sculpt;
  for (const k of ['walls', 'blocks', 'ponds', 'foodFields', 'props', 'places']) if (out.layout[k] && !out.layout[k].length) delete out.layout[k];
  try {
    const res = await fetch('/__editor/map', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(out) });
    const r = await res.json();
    if (!res.ok || !r.ok) throw new Error(r.error || `HTTP ${res.status}`);
    dirty = false;
    renderTop();
    toast('Saved. Restart the world server to use the new map.');
  } catch (e) {
    toast(`Not saved: ${e.message}`, true);
  }
}

// ---------------------------------------------------------------- the picture
function rebuildAll() {
  remakeHeight();
  updateGround(null);
  rebuildFeatures();
  redrawOverlay();
  renderUI();
}

// Re-reads the ground heights (and colours) inside box [x0, z0, x1, z1], or everywhere when box is null.
const tmpColor = new THREE.Color();
function updateGround(box) {
  const g = terrain.userData.grid, geo = terrain.geometry;
  const pos = geo.attributes.position, col = geo.attributes.color, nor = geo.attributes.normal;
  const W = g.nx + 1;
  const clampI = (v, n) => Math.max(0, Math.min(n, v));
  const ix0 = box ? clampI(Math.floor((box[0] - g.x0) / g.step) - 1, g.nx) : 0;
  const ix1 = box ? clampI(Math.ceil((box[2] - g.x0) / g.step) + 1, g.nx) : g.nx;
  const iz0 = box ? clampI(Math.floor((box[1] - g.z0) / g.step) - 1, g.nz) : 0;
  const iz1 = box ? clampI(Math.ceil((box[3] - g.z0) / g.step) + 1, g.nz) : g.nz;
  for (let iz = iz0; iz <= iz1; iz++) {
    for (let ix = ix0; ix <= ix1; ix++) {
      const i = iz * W + ix, x = g.x0 + ix * g.step, z = g.z0 + iz * g.step, y = height(x, z);
      pos.setY(i, y);
      groundColor(x, z, y, tmpColor);
      col.setXYZ(i, tmpColor.r, tmpColor.g, tmpColor.b);
    }
  }
  if (!box) geo.computeVertexNormals();
  else {
    const hAt = (ix, iz) => pos.getY(clampI(iz, g.nz) * W + clampI(ix, g.nx));
    for (let iz = Math.max(0, iz0 - 1); iz <= Math.min(g.nz, iz1 + 1); iz++) {
      for (let ix = Math.max(0, ix0 - 1); ix <= Math.min(g.nx, ix1 + 1); ix++) {
        const nx = -(hAt(ix + 1, iz) - hAt(ix - 1, iz)) / (2 * g.step), nz = -(hAt(ix, iz + 1) - hAt(ix, iz - 1)) / (2 * g.step);
        const len = Math.hypot(nx, 1, nz);
        nor.setXYZ(iz * W + ix, nx / len, 1 / len, nz / len);
      }
    }
  }
  pos.needsUpdate = true; col.needsUpdate = true; nor.needsUpdate = true;
  geo.computeBoundingSphere();
  geo.boundsTree.refit();
  needsRender = true;
}

function disposeColliders(c) {
  if (!c) return;
  for (const s of c.statics) s.mesh.geometry.dispose();
  for (const s of c.sections.values()) s.mesh.geometry.dispose();
}
function rebuildFeatures() {
  features?.dispose();
  disposeColliders(colliders);
  colliders = createFeatureColliders({ layout: M.layout, height });
  features = createFeatures({ scene, layout: M.layout, height, colliders });
  features.setTime(0);
  needsRender = true;
}

// Big edits (the ground under a city, a pond, a cliff) re-read the whole ground; it takes about half a second.
function afterEdit(o) {
  const ground = !o || o.type === 'zone' || o.ground;
  if (ground) {
    $('busy').style.display = 'block';
    setTimeout(() => { remakeHeight(); updateGround(null); rebuildFeatures(); redrawOverlay(); renderUI(); $('busy').style.display = 'none'; }, 20);
  } else {
    if (o.type === 'area' || o.key === 'spawn') { redrawOverlay(); renderUI(); return; }
    remakeHeight();
    rebuildFeatures();
    redrawOverlay();
    renderUI();
  }
}

async function loadSilhouettes() {
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  await Promise.all(M.zones.map(async (z) => {
    const grp = new THREE.Group();
    grp.position.set(...z.offset);
    zoneGroups.set(z.id, grp);
    scene.add(grp);
    try {
      const g = await loader.loadAsync(`zones/${z.id}.far.glb`);
      g.scene.traverse((o) => { if (o.isMesh) o.material = mat; });
      g.scene.name = 'far';
      grp.add(g.scene);
    } catch { /* no silhouette: the outline still shows where it is */ }
  }));
  needsRender = true;
}
async function setDetail(on) {
  for (const z of M.zones) {
    const grp = zoneGroups.get(z.id);
    if (!grp) continue;
    const far = grp.getObjectByName('far'), full = grp.getObjectByName('full');
    if (on && !full) {
      toast(`loading ${z.name}…`);
      try {
        const g = await loader.loadAsync(`zones/${z.id}.glb`);
        g.scene.name = 'full';
        grp.add(g.scene);
      } catch (e) { toast(`could not load ${z.name}: ${e.message}`, true); }
    }
    if (grp.getObjectByName('full')) grp.getObjectByName('full').visible = on;
    if (far) far.visible = !on || !grp.getObjectByName('full');
    needsRender = true;
  }
  toast(on ? 'Detailed cities on' : 'Detailed cities off');
}

// ---------------------------------------------------------------- overlay: outlines, markers, handles
const LIFT = 0.7;
function drape(pts, closed, step = 5) {
  const out = [];
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]), k = Math.max(1, Math.ceil(len / step));
    for (let j = 0; j < k; j++) {
      const t = j / k, x = a[0] + (b[0] - a[0]) * t, z = a[1] + (b[1] - a[1]) * t;
      out.push(x, height(x, z) + LIFT, z);
    }
  }
  const last = closed ? pts[0] : pts[pts.length - 1];
  out.push(last[0], height(last[0], last[1]) + LIFT, last[1]);
  return out;
}
const rectPts = (r) => [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
function addLine(points, color, { dashed = false, opacity = 0.95 } = {}) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
  const m = dashed
    ? new THREE.LineDashedMaterial({ color, dashSize: 8, gapSize: 6, depthTest: false, transparent: true, opacity })
    : new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity });
  const line = new THREE.Line(g, m);
  if (dashed) line.computeLineDistances();
  line.renderOrder = 10;
  overlay.add(line);
}
function addPoints(list, color, size) {
  if (!list.length) return;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(list.flatMap(([x, z]) => [x, height(x, z) + LIFT + 0.3, z]), 3));
  const p = new THREE.Points(g, new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false, transparent: true }));
  p.renderOrder = 12;
  overlay.add(p);
}

function findObj(key) { return listObjects(M).find((o) => o.key === key) ?? null; }

function redrawOverlay() {
  for (const c of [...overlay.children]) { c.geometry.dispose(); c.material.dispose(); overlay.remove(c); }
  const objs = listObjects(M);
  const showAreas = $('optAreas').checked;
  addLine(drape(rectPts(M.layout.worldBounds), true, 40), 0x445566, { opacity: 0.6 });
  for (const o of objs) {
    const isSel = selected?.key === o.key, isHover = hover === o.key && !isSel;
    const hi = isSel ? COLORS.sel : isHover ? COLORS.hover : null;
    if (o.type === 'zone') addLine(drape(rectPts(o.rect), true), hi ?? COLORS.zone, { opacity: hi ? 1 : 0.55 });
    else if (o.type === 'area') { if (showAreas || isSel) addLine(drape(rectPts(o.rect), true, 10), hi ?? COLORS.area, { dashed: true, opacity: hi ? 1 : 0.7 }); }
    else if (o.type === 'line') addLine(drape(o.pts, false), hi ?? COLORS[o.what] ?? 0xffffff);
    else if (o.type === 'poly') addLine(drape(o.pts, !hasClosingDup(o.pts)), hi ?? COLORS[o.what] ?? 0xffffff);
    else if (o.type === 'block') addLine(drape(blockCorners(o.ref), true, 2), hi ?? COLORS.block);
  }
  // point things, one cloud per kind; the selected or hovered one drawn bigger
  const byKind = {};
  for (const o of objs) if (o.type === 'point') (byKind[o.what] ??= []).push([o.ref.x, o.ref.z]);
  for (const [k, list] of Object.entries(byKind)) addPoints(list, POINT_COLORS[k] ?? 0xffffff, k === 'spawn' || k === 'gate' ? 11 : 7);
  for (const key of [hover, selected?.key]) {
    const o = key && objs.find((x) => x.key === key);
    if (o?.type === 'point') addPoints([[o.ref.x, o.ref.z]], key === selected?.key ? COLORS.sel : 0xffffff, 14);
  }
  // handles of the selected thing
  const sel = selected && objs.find((o) => o.key === selected.key);
  const hs = handlesOf(sel);
  addPoints(hs.filter((h) => h.kind !== 'mid').map((h) => [h.x, h.z]), 0xffffff, 10);
  addPoints(hs.filter((h) => h.kind === 'mid').map((h) => [h.x, h.z]), 0x4fa3ff, 7);
  if (selected?.vertex != null) {
    const h = hs.find((x) => x.kind !== 'mid' && x.i === selected.vertex);
    if (h) addPoints([[h.x, h.z]], 0xff9a3c, 13);
  }
  // what is being drawn
  if (drawing && drawing.points.length) {
    const pts = cursor ? [...drawing.points, [cursor.x, cursor.z]] : drawing.points;
    addLine(drape(pts, drawing.kind !== 'wall' && pts.length > 2), 0xffa040);
    addPoints(drawing.points, 0xffa040, 9);
  }
  // the sculpt brush
  if (tool === 'sculpt' && cursor) {
    const ring = [];
    for (let k = 0; k <= 48; k++) { const a = (k / 48) * Math.PI * 2; ring.push([cursor.x + Math.cos(a) * brush.radius, cursor.z + Math.sin(a) * brush.radius]); }
    addLine(drape(ring, false, 3), sculptable(M, cursor.x, cursor.z) ? 0xffffff : 0xff6060);
  }
  if (tool === 'erase' && cursor) {
    const ring = [];
    for (let k = 0; k <= 32; k++) { const a = (k / 32) * Math.PI * 2; ring.push([cursor.x + Math.cos(a) * 4, cursor.z + Math.sin(a) * 4]); }
    addLine(drape(ring, false, 2), 0xff6060);
  }
  needsRender = true;
}

// ---------------------------------------------------------------- names over things
const labelsEl = $('labels');
function drawLabels() {
  labelsEl.textContent = '';
  if (!$('optLabels').checked || !M) return;
  const items = [];
  for (const z of M.zones) items.push([(z.rect[0] + z.rect[2]) / 2, (z.rect[1] + z.rect[3]) / 2, z.name, 8, false]);
  for (const p of M.layout.ponds ?? []) { const c = centroid(p.polygon); items.push([c[0], c[1], p.name || 'pond', 2, true]); }
  for (const f of M.layout.foodFields ?? []) { const c = centroid(f.polygon); items.push([c[0], c[1], f.name || 'food field', 2, true]); }
  for (const p of M.layout.places ?? []) items.push([p.x, p.z, p.name, 3, true]);
  items.push([M.spawn.x, M.spawn.z, 'start', 3, true]);
  const v = new THREE.Vector3(), w = innerWidth, h = innerHeight;
  for (const [x, z, text, lift, small] of items) {
    v.set(x, height(x, z) + lift, z).project(camera);
    if (v.z > 1 || v.z < -1 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1) continue;
    const d = document.createElement('div');
    if (small) d.className = 'small';
    d.textContent = text;
    d.style.left = `${((v.x + 1) / 2) * w}px`;
    d.style.top = `${((1 - v.y) / 2) * h}px`;
    labelsEl.appendChild(d);
  }
}
const centroid = (pts) => [pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length];

// ---------------------------------------------------------------- pointer: ground point, tolerance, handles
const ndc = new THREE.Vector2();
function groundAt(e) {
  const r = canvas.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(terrain, false)[0];
  if (hit) return hit.point;
  const p = new THREE.Vector3();
  return raycaster.ray.intersectPlane(groundPlane, p) ? p : null;
}
// metres that `px` screen pixels cover at a ground point
function metresPerPx(p, px = 1) {
  const d = camera.position.distanceTo(p);
  return (px * 2 * d * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / canvas.clientHeight;
}
function screenOf(x, z) {
  const v = new THREE.Vector3(x, height(x, z) + LIFT, z).project(camera);
  return [((v.x + 1) / 2) * canvas.clientWidth, ((1 - v.y) / 2) * canvas.clientHeight];
}
function handleAt(e, o) {
  const r = canvas.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  let best = null, bd = 11;
  for (const h of handlesOf(o)) {
    const [sx, sy] = screenOf(h.x, h.z), d = Math.hypot(sx - mx, sy - my) + (h.kind === 'mid' ? 2 : 0);
    if (d < bd) { bd = d; best = h; }
  }
  return best;
}
const clampWorld = (x, z) => {
  const [x0, z0, x1, z1] = M.layout.worldBounds;
  return [Math.min(x1 - 2, Math.max(x0 + 2, x)), Math.min(z1 - 2, Math.max(z0 + 2, z))];
};

canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || spaceDown || !M) return;
  const p = groundAt(e);
  if (!p) return;
  canvas.setPointerCapture(e.pointerId);
  const [x, z] = clampWorld(p.x, p.z);
  const tol = metresPerPx(p, 9);

  if (tool === 'select') {
    const sel = selected && findObj(selected.key);
    const h = sel && handleAt(e, sel);
    if (h) {
      pushUndo();
      let i = h.i;
      if (h.kind === 'mid') i = insertVertex(sel, h.i, h.x, h.z);
      selected = { key: sel.key, vertex: h.kind === 'corner' ? null : i };
      drag = { kind: h.kind === 'corner' ? 'corner' : 'vertex', key: sel.key, i, moved: h.kind === 'mid' };
      redrawOverlay(); renderUI();
      return;
    }
    const o = pick(listObjects(M), x, z, tol);
    selected = o ? { key: o.key, vertex: null } : null;
    if (o) drag = { kind: 'body', key: o.key, last: [x, z], moved: false, undone: false };
    redrawOverlay(); renderUI();
    return;
  }
  if (tool === 'wall' || tool === 'pond' || tool === 'field') {
    if (!drawing) drawing = { kind: tool, points: [] };
    drawing.points.push([round2(x), round2(z)]);
    redrawOverlay(); renderUI();
    return;
  }
  if (tool === 'block') { pushUndo(); addBlock(x, z); return; }
  if (tool === 'food') { pushUndo(); addFood(x, z); afterEdit({ type: 'point' }); return; }
  if (tool === 'place') { addPlace(x, z); return; }
  if (tool === 'tree' || tool === 'pine' || tool === 'rock') {
    pushUndo();
    addProp(tool, x, z);
    drag = { kind: 'scatter', last: [x, z] };
    redrawOverlay();
    return;
  }
  if (tool === 'sculpt') {
    pushUndo();
    drag = { kind: 'sculpt', target: height(x, z), t: performance.now(), mode: modeOf(e) };
    sculptAt(x, z, 0.05, drag);
    return;
  }
  if (tool === 'erase') {
    const o = pick(listObjects(M), x, z, tol);
    pushUndo();
    if (o && !o.builtin && o.type !== 'point') { deleteObj(o); return; }
    drag = { kind: 'erase', removed: eraseNear(x, z) };
  }
});

// a double-click finishes a wall or shape (its two clicks added the same point twice; finishDrawing drops the copy)
canvas.addEventListener('dblclick', () => { if (drawing) finishDrawing(); });

canvas.addEventListener('pointermove', (e) => {
  if (!M) return;
  const p = groundAt(e);
  if (!p) return;
  const [x, z] = clampWorld(p.x, p.z);
  cursor = { x, z };
  renderStatus();
  if (!drag) {
    if (tool === 'select' || tool === 'erase') {
      const o = pick(listObjects(M), x, z, metresPerPx(p, 9));
      const key = o?.key ?? null;
      const onHandle = tool === 'select' && selected && handleAt(e, findObj(selected.key));
      canvas.style.cursor = onHandle ? 'grab' : o ? 'pointer' : 'default';
      if (key !== hover) { hover = key; redrawOverlay(); }
    } else canvas.style.cursor = 'crosshair';
    if (drawing || tool === 'sculpt' || tool === 'erase') redrawOverlay();
    return;
  }
  const o = drag.key && findObj(drag.key);
  if (drag.kind === 'vertex' && o) { setVertex(o, drag.i, x, z); drag.moved = true; redrawOverlay(); }
  else if (drag.kind === 'corner' && o) { moveCorner(o, drag.i, x, z); drag.moved = true; redrawOverlay(); }
  else if (drag.kind === 'body' && o) {
    const dx = x - drag.last[0], dz = z - drag.last[1];
    if (!drag.moved && Math.hypot(dx, dz) < metresPerPx(p, 3)) return;
    if (!drag.undone) { pushUndo(); drag.undone = true; }
    moveBy(o, dx, dz);
    if (o.what === 'gate') snapGate(o);
    if (o.type === 'zone') zoneGroups.get(o.ref.id)?.position.set(...o.ref.offset);
    drag.last = [x, z]; drag.moved = true;
    redrawOverlay(); renderUI();
  } else if (drag.kind === 'scatter') {
    if (Math.hypot(x - drag.last[0], z - drag.last[1]) >= opts.scatter) { addProp(tool, x, z); drag.last = [x, z]; redrawOverlay(); }
  } else if (drag.kind === 'sculpt') {
    const now = performance.now(), dt = Math.min(0.1, (now - drag.t) / 1000);
    drag.t = now; drag.mode = modeOf(e);
    sculptAt(x, z, dt, drag);
    redrawOverlay();
  } else if (drag.kind === 'erase') { drag.removed += eraseNear(x, z); redrawOverlay(); }
});

canvas.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const d = drag; drag = null;
  try { canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
  const o = d.key && findObj(d.key);
  if (d.kind === 'corner' && o) { normaliseRect(o.rect); afterEdit(o); }
  else if ((d.kind === 'vertex' || d.kind === 'body') && o && d.moved) afterEdit(o);
  else if (d.kind === 'scatter') afterEdit({ type: 'point' });
  else if (d.kind === 'sculpt') {
    // a pond on the painted ground gets its new water level
    if ((M.layout.ponds ?? []).length) { remakeHeight(); updateGround(null); }
    rebuildFeatures(); redrawOverlay();
  }
  else if (d.kind === 'erase') { if (d.removed) afterEdit({ type: 'point' }); else undoStack.pop(); }
});

function modeOf(e) { return e.shiftKey ? 'lower' : e.altKey ? 'flatten' : (e.metaKey || e.ctrlKey) ? 'smooth' : 'raise'; }

// ---------------------------------------------------------------- making things
const L = () => M.layout;
function finishDrawing() {
  if (!drawing) return;
  const { kind, points } = drawing;
  drawing = null;
  const need = kind === 'wall' ? 2 : 3;
  // a double-click adds the same point twice: drop near-duplicates at the end
  while (points.length > 1 && Math.hypot(points.at(-1)[0] - points.at(-2)[0], points.at(-1)[1] - points.at(-2)[1]) < 0.5) points.pop();
  if (points.length < need) { toast(`A ${kind === 'wall' ? 'wall needs 2' : 'shape needs 3'} points or more.`, true); redrawOverlay(); return; }
  pushUndo();
  let o;
  if (kind === 'wall') {
    L().walls ??= [];
    const w = { id: nextId(L().walls, 'wall'), points, height: opts.wallHeight, thickness: opts.wallThickness, color: opts.wallColor };
    L().walls.push(w); o = `wall:${w.id}`;
  } else if (kind === 'pond') {
    L().ponds ??= [];
    const id = nextId(L().ponds, 'pond');
    const p = { id, name: L().ponds.length ? `the ${['second', 'third', 'fourth', 'fifth'][L().ponds.length - 1] ?? 'other'} pond` : 'the pond', polygon: points, depth: opts.pondDepth };
    L().ponds.push(p); o = `pond:${p.id}`;
  } else {
    L().foodFields ??= [];
    const f = { id: nextId(L().foodFields, 'field'), polygon: points };
    L().foodFields.push(f); o = `field:${f.id}`;
    const spots = fillField(points, opts.fieldSpacing);
    spots.forEach(([x, z], i) => addFood(x, z, i % 3 === 2 ? 'tree' : 'bush'));
    toast(`Planted ${spots.length} food in the field.`);
  }
  selected = { key: o, vertex: null };
  afterEdit(kind === 'pond' ? { ground: true } : { type: 'line' });
}
function addFood(x, z, kind = opts.food) {
  const F = L().food;
  if (!F.sources.length || F.paths !== false) { F.paths = false; F.soilRadius = 3; }
  F.itemsPerSource ??= 3;
  F.sources.push({ id: nextId(F.sources, 'food', kind === 'bush' ? 'odd' : 'even'), x: round2(x), z: round2(z) });
}
function addProp(kind, x, z) {
  L().props ??= [];
  const s = round2(opts.propSize * (0.75 + Math.random() * 0.55));
  L().props.push({ id: nextId(L().props, kind), kind, x: round2(x), z: round2(z), s });
}
function addBlock(x, z) {
  L().blocks ??= [];
  const b = { id: nextId(L().blocks, 'block'), x: round2(x), z: round2(z), w: opts.blockW, d: opts.blockD, h: opts.blockH, rot: 0, color: '#b9a27a' };
  L().blocks.push(b);
  selected = { key: `block:${b.id}`, vertex: null };
  afterEdit({ type: 'block' });
}
function addPlace(x, z) {
  const name = prompt('What is this place called? (agents learn the name when they find it)', 'the old well');
  if (!name || !name.trim()) return;
  pushUndo();
  L().places ??= [];
  const p = { id: nextId(L().places, 'place'), name: name.trim(), x: round2(x), z: round2(z) };
  L().places.push(p);
  selected = { key: `place:${p.id}`, vertex: null };
  afterEdit({ type: 'point' });
}
function deleteObj(o) {
  if (!o || o.builtin) { toast('Built-in pieces can be moved and reshaped, not deleted.', true); return; }
  if (o.list) o.list.splice(o.list.indexOf(o.ref), 1);
  if (o.what === 'field') {
    // the food planted in a field goes with it
    const F = L().food;
    F.sources = F.sources.filter((s) => !inPoly(o.pts, s.x, s.z));
  }
  if (selected?.key === o.key) selected = null;
  afterEdit(o.what === 'pond' ? { ground: true } : { type: 'line' });
}
function eraseNear(x, z, r = 4) {
  let n = 0;
  const near = (it) => Math.hypot(it.x - x, it.z - z) <= r;
  for (const key of ['props', 'places']) {
    const list = L()[key];
    if (!list) continue;
    const keep = list.filter((it) => !near(it));
    n += list.length - keep.length;
    L()[key] = keep;
  }
  const F = L().food, keep = F.sources.filter((s) => !near(s));
  n += F.sources.length - keep.length;
  F.sources = keep;
  return n;
}

// ---------------------------------------------------------------- sculpting
function sculptAt(x, z, dt, d) {
  const r = brush.radius;
  const rate = brush.strength * dt;
  const box = sculpt.paint(x, z, r, (wx, wz, cur) => {
    if (!sculptable(M, wx, wz)) return cur;
    const f = 1 - Math.min(1, Math.hypot(wx - x, wz - z) / r), fall = f * f * (3 - 2 * f);
    if (d.mode === 'raise') return cur + rate * fall;
    if (d.mode === 'lower') return cur - rate * fall;
    const now = flatHeight(wx, wz) + cur;
    let target = d.target;
    if (d.mode === 'smooth') {
      const c = sculpt.cell * 2;
      target = (height(wx + c, wz) + height(wx - c, wz) + height(wx, wz + c) + height(wx, wz - c)) / 4;
    }
    return cur + (target - now) * Math.min(1, 6 * dt) * fall;
  });
  updateGround(box);
  dirty = true;
  renderTop();
}

// ---------------------------------------------------------------- UI: toolbar, side panel, status
function renderTools() {
  const el = $('tools');
  el.textContent = '';
  for (const [group, list] of TOOLS) {
    const g = document.createElement('div'); g.className = 'group'; g.textContent = group; el.appendChild(g);
    for (const [id, label, key] of list) {
      const b = document.createElement('button');
      b.className = tool === id ? 'on' : '';
      b.innerHTML = `${label}<kbd>${key}</kbd>`;
      b.onclick = () => setTool(id);
      el.appendChild(b);
    }
  }
}
function setTool(id) {
  if (drawing && id !== tool) drawing = null;
  tool = id;
  hover = null;
  renderTools(); renderUI(); redrawOverlay();
}
function renderTop() {
  $('save').className = dirty ? 'unsaved' : '';
  $('save').textContent = dirty ? 'Save •' : 'Saved';
  $('undo').disabled = !undoStack.length; $('redo').disabled = !redoStack.length;
}

function field(parent, label, value, onChange, type = 'number', attrs = {}) {
  const row = document.createElement('div'); row.className = 'row';
  const s = document.createElement('span'); s.textContent = label; row.appendChild(s);
  const inp = document.createElement('input'); inp.type = type; inp.value = value;
  Object.assign(inp, attrs);
  inp.onchange = () => onChange(type === 'number' || type === 'range' ? Number(inp.value) : inp.value);
  row.appendChild(inp);
  parent.appendChild(row);
  return inp;
}
function button(parent, label, fn, cls = '') {
  const b = document.createElement('button'); b.textContent = label; b.onclick = fn; if (cls) b.className = cls;
  parent.appendChild(b); return b;
}
// edits a property of the selected thing: one undo step, then the right rebuild
function setProp(o, k, v, ground = false) {
  pushUndo();
  o.ref[k] = v;
  afterEdit(ground ? { ground: true } : o);
}

function renderUI() {
  renderTop();
  const el = $('side');
  el.textContent = '';
  const h = document.createElement('h3');
  const hint = document.createElement('div'); hint.className = 'hint';
  el.append(h, hint);
  const o = selected && findObj(selected.key);
  if (tool === 'select' && o) {
    h.textContent = o.label;
    hint.textContent = o.builtin ? 'Built in: move it or reshape it.' : 'Drag to move. Delete key removes it.';
    if (o.type === 'zone') hint.textContent = 'Drag to move the whole city. The ground around it follows.';
    if (o.type === 'area') hint.textContent = 'Agents can walk anywhere inside this rectangle. Drag its corners to resize it.';
    if (o.what === 'gate') hint.textContent = 'Drag along its wall; it stays on the wall.';
    if (o.type === 'line' || o.type === 'poly') {
      const n = handlesOf(o).filter((x) => x.kind === 'vertex').length;
      hint.textContent += ` ${n} points.` + (selected.vertex != null ? ' Delete removes the orange point.' : '');
    }
    if (o.what === 'wall') {
      field(el, 'Height (m)', o.ref.height ?? 4, (v) => setProp(o, 'height', Math.max(0.5, v)), 'number', { step: 0.5, min: 0.5 });
      field(el, 'Thickness (m)', o.ref.thickness ?? 1, (v) => setProp(o, 'thickness', Math.max(0.2, v)), 'number', { step: 0.1, min: 0.2 });
      field(el, 'Colour', o.ref.color ?? '#8a8f99', (v) => setProp(o, 'color', v), 'color');
    }
    if (o.what === 'pond') {
      field(el, 'Name', o.ref.name ?? '', (v) => setProp(o, 'name', v.trim() || 'the pond'), 'text');
      field(el, 'Depth (m)', o.ref.depth ?? 2, (v) => setProp(o, 'depth', Math.max(0.5, v), true), 'number', { step: 0.5, min: 0.5 });
      const near = document.createElement('div'); near.className = 'hint'; near.textContent = 'Agents can drink from it and find it by its name.'; el.appendChild(near);
    }
    if (o.what === 'field') {
      field(el, 'Name', o.ref.name ?? '', (v) => setProp(o, 'name', v.trim() || undefined), 'text');
      const row = document.createElement('div'); row.className = 'buttons'; el.appendChild(row);
      button(row, 'Plant more food here', () => { pushUndo(); fillField(o.pts, opts.fieldSpacing).forEach(([x, z], i) => addFood(x, z, i % 3 === 2 ? 'tree' : 'bush')); afterEdit({ type: 'point' }); });
    }
    if (o.type === 'block') {
      field(el, 'Name', o.ref.name ?? '', (v) => setProp(o, 'name', v.trim() || undefined), 'text');
      field(el, 'Width (m)', o.ref.w, (v) => setProp(o, 'w', Math.max(0.5, v)), 'number', { step: 0.5 });
      field(el, 'Depth (m)', o.ref.d, (v) => setProp(o, 'd', Math.max(0.5, v)), 'number', { step: 0.5 });
      field(el, 'Height (m)', o.ref.h ?? 4, (v) => setProp(o, 'h', Math.max(0.5, v)), 'number', { step: 0.5 });
      field(el, 'Turn (°)', Math.round(((o.ref.rot ?? 0) * 180) / Math.PI), (v) => setProp(o, 'rot', round2((v * Math.PI) / 180)), 'number', { step: 15 });
      field(el, 'Colour', o.ref.color ?? '#b9a27a', (v) => setProp(o, 'color', v), 'color');
    }
    if (o.what === 'place') field(el, 'Name', o.ref.name, (v) => { if (v.trim()) setProp(o, 'name', v.trim()); }, 'text');
    if (['tree', 'pine', 'rock'].includes(o.what)) field(el, 'Size', o.ref.s ?? 1, (v) => setProp(o, 's', Math.max(0.2, v)), 'number', { step: 0.1 });
    if (o.what === 'food') {
      const row = document.createElement('div'); row.className = 'buttons'; el.appendChild(row);
      button(row, foodIsBush(o.ref) ? 'Make it a fruit tree' : 'Make it a bush', () => {
        pushUndo();
        const F = L().food;
        o.ref.id = nextId(F.sources, 'food', foodIsBush(o.ref) ? 'even' : 'odd');
        selected = { key: `food:${o.ref.id}`, vertex: null };
        afterEdit({ type: 'point' });
      });
    }
    if (o.type === 'area') {
      const [x0, z0, x1, z1] = o.rect;
      const info = document.createElement('div'); info.className = 'hint';
      info.textContent = `${Math.round(x1 - x0)} × ${Math.round(z1 - z0)} m`; el.appendChild(info);
    }
    const row = document.createElement('div'); row.className = 'buttons'; el.appendChild(row);
    if ((o.type === 'line' || o.type === 'poly') && selected.vertex != null) button(row, 'Delete point', deleteVertex);
    if (!o.builtin) button(row, 'Delete', () => { pushUndo(); deleteObj(o); }, 'danger');
    const pos = document.createElement('div'); pos.className = 'hint';
    if (o.type === 'point' || o.type === 'block') pos.textContent = `at x ${Math.round(o.ref.x)}, z ${Math.round(o.ref.z)}`;
    if (o.type === 'zone') pos.textContent = `at x ${Math.round(o.rect[0])}…${Math.round(o.rect[2])}, z ${Math.round(o.rect[1])}…${Math.round(o.rect[3])}`;
    el.appendChild(pos);
    return;
  }
  h.textContent = TOOLS.flatMap(([, l]) => l).find(([id]) => id === tool)?.[1] ?? '';
  hint.textContent = HINTS[tool];
  if (tool === 'select') {
    const p = document.createElement('div'); p.className = 'hint';
    p.textContent = 'Nothing selected. Dashed rectangles are where agents can walk; drag their corners to grow them.';
    el.appendChild(p);
  }
  if (tool === 'wall') {
    field(el, 'Height (m)', opts.wallHeight, (v) => { opts.wallHeight = v; }, 'number', { step: 0.5 });
    field(el, 'Thickness (m)', opts.wallThickness, (v) => { opts.wallThickness = v; }, 'number', { step: 0.1 });
    field(el, 'Colour', opts.wallColor, (v) => { opts.wallColor = v; }, 'color');
  }
  if (tool === 'pond') field(el, 'Depth (m)', opts.pondDepth, (v) => { opts.pondDepth = v; }, 'number', { step: 0.5 });
  if (tool === 'field') field(el, 'Food every (m)', opts.fieldSpacing, (v) => { opts.fieldSpacing = Math.max(4, v); }, 'number', { step: 1, min: 4 });
  if (tool === 'block') {
    field(el, 'Width (m)', opts.blockW, (v) => { opts.blockW = v; });
    field(el, 'Depth (m)', opts.blockD, (v) => { opts.blockD = v; });
    field(el, 'Height (m)', opts.blockH, (v) => { opts.blockH = v; });
  }
  if (tool === 'food') {
    const row = document.createElement('div'); row.className = 'buttons'; el.appendChild(row);
    for (const k of ['bush', 'tree']) { const b = button(row, k === 'bush' ? 'Bush' : 'Fruit tree', () => { opts.food = k; renderUI(); }); if (opts.food === k) b.className = 'on'; }
  }
  if (['tree', 'pine', 'rock'].includes(tool)) {
    field(el, 'Size', opts.propSize, (v) => { opts.propSize = v; }, 'number', { step: 0.1 });
    field(el, 'Paint every (m)', opts.scatter, (v) => { opts.scatter = Math.max(1, v); }, 'number', { step: 1 });
  }
  if (tool === 'sculpt') {
    field(el, 'Brush size (m)', brush.radius, (v) => { brush.radius = v; redrawOverlay(); }, 'range', { min: 4, max: 120, step: 1 });
    field(el, 'Strength', brush.strength, (v) => { brush.strength = v; }, 'range', { min: 1, max: 30, step: 1 });
  }
  if (drawing) {
    const p = document.createElement('div'); p.className = 'hint';
    p.textContent = `${drawing.points.length} points so far.`;
    el.appendChild(p);
    const row = document.createElement('div'); row.className = 'buttons'; el.appendChild(row);
    button(row, 'Finish', finishDrawing);
    button(row, 'Cancel', () => { drawing = null; redrawOverlay(); renderUI(); });
  }
}
function deleteVertex() {
  const o = selected && findObj(selected.key);
  if (!o || selected.vertex == null) return;
  pushUndo();
  if (!removeVertex(o, selected.vertex)) { undoStack.pop(); toast(`It needs at least ${o.minPts} points.`, true); return; }
  selected.vertex = null;
  afterEdit(o);
}

function renderStatus() {
  const el = $('status');
  if (!cursor || !M) { el.textContent = ''; return; }
  const { x, z } = cursor;
  const walk = walkable(M, x, z);
  el.innerHTML = `<span>x <b>${Math.round(x)}</b> z <b>${Math.round(z)}</b> height <b>${height(x, z).toFixed(1)} m</b></span>`
    + `<span class="${walk ? '' : 'warn'}">${walk ? 'agents can walk here' : 'agents can’t walk here (outside the walkable areas)'}</span>`
    + `<span>${HINTS[tool]}</span>`;
}

let toastTimer = 0;
function toast(text, bad = false) {
  const t = $('toast');
  t.textContent = text; t.style.display = 'block'; t.style.color = bad ? '#ffb3a8' : '';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.style.display = 'none'; }, 3200);
}

// ---------------------------------------------------------------- keys and buttons
const KEYMAP = Object.fromEntries(TOOLS.flatMap(([, l]) => l).map(([id, , key]) => [key.toLowerCase(), id]));
addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
  if (mod && k === 's') { e.preventDefault(); save(); return; }
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && k === 'y') { e.preventDefault(); redo(); return; }
  if (mod) return;
  if (e.code === 'Space') { spaceDown = true; controls.mouseButtons.LEFT = THREE.MOUSE.PAN; canvas.style.cursor = 'move'; e.preventDefault(); return; }
  if (k === 'escape') { if (drawing) drawing = null; else selected = null; redrawOverlay(); renderUI(); return; }
  if (k === 'enter' && drawing) { finishDrawing(); return; }
  if ((k === 'backspace' || k === 'delete')) {
    e.preventDefault();
    if (drawing) { drawing.points.pop(); if (!drawing.points.length) drawing = null; redrawOverlay(); renderUI(); return; }
    const o = selected && findObj(selected.key);
    if (!o) return;
    if (selected.vertex != null) deleteVertex(); else { pushUndo(); deleteObj(o); }
    return;
  }
  if (k === 'tab') { e.preventDefault(); toggleView(); return; }
  if (k === '?' || (k === '/' && e.shiftKey)) { $('help').style.display = 'block'; return; }
  if (k === '[') { brush.radius = Math.max(4, brush.radius - 4); renderUI(); redrawOverlay(); return; }
  if (k === ']') { brush.radius = Math.min(120, brush.radius + 4); renderUI(); redrawOverlay(); return; }
  if (KEYMAP[k]) setTool(KEYMAP[k]);
});
addEventListener('keyup', (e) => {
  if (e.code === 'Space') { spaceDown = false; controls.mouseButtons.LEFT = null; canvas.style.cursor = 'default'; }
});
addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

let topView = false;   // the editor opens tilted
function toggleView() {
  const t = controls.target, d = camera.position.distanceTo(t);
  if (topView) camera.position.set(t.x, t.y + d * 0.55, t.z + d * 0.75);
  else camera.position.set(t.x, t.y + d, t.z + 0.01);
  topView = !topView;
  $('view').textContent = topView ? '3D view' : 'Top view';
  controls.update();
  needsRender = true;
}
$('view').onclick = toggleView;
$('undo').onclick = undo;
$('redo').onclick = redo;
$('save').onclick = save;
$('helpBtn').onclick = () => { $('help').style.display = 'block'; };
$('helpClose').onclick = () => { $('help').style.display = 'none'; };
$('optAreas').onchange = redrawOverlay;
$('optLabels').onchange = () => { needsRender = true; };
$('optDetail').onchange = (e) => setDetail(e.target.checked);
addEventListener('resize', () => {
  renderer.setSize(innerWidth, innerHeight, false);
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  needsRender = true;
});

function frame() {
  requestAnimationFrame(frame);
  if (!needsRender || !M) return;
  needsRender = false;
  renderer.render(scene, camera);
  drawLabels();
}

// for checks from the browser console / scripts
window.__editor = { get map() { return M; }, camera, controls, redraw: () => { needsRender = true; }, setTool, save, undo, redo, toggleView, get selected() { return selected; } };

renderTools();
load().then(() => { requestAnimationFrame(frame); toast('Map loaded. Press ? for help.'); }).catch((e) => toast(e.message, true));
