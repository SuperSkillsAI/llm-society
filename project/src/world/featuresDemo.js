// Private demo page for the layout features (features.html). No websocket, no zones: the countryside,
// the road, the sea and the layout features only. window.__demo lets the check script take top-down
// renders, place the camera, run browser sprint tests and measure the frame rate.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import manifest from '../manifest.json';
import { makeHeight, buildTerrain, buildRoad, buildSea } from '../terrain.js';
import { CharacterController, CAPSULE } from '../physics/characterController.js';
import { createFeatureColliders } from './featureColliders.js';
import { createFeatures } from './features.js';

const canvas = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(1);
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xbcd6ea);
const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x4a5a3a, 1.4);
const sun = new THREE.DirectionalLight(0xfff1dc, 2.6);
sun.position.set(-300, 520, 240);
scene.add(hemi, sun, sun.target);

const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.5, 6000);
camera.position.set(400, 260, -200);
camera.lookAt(400, 0, -500);

// ---- countryside, road and sea, exactly as src/main.js builds them ----
const height = makeHeight(manifest);
const terrain = buildTerrain(manifest, height);
const road = buildRoad(manifest);
scene.add(terrain, road);
const sea = buildSea(manifest);
if (sea) scene.add(sea);
terrain.geometry.boundsTree = new MeshBVH(terrain.geometry, { maxLeafTris: 10 });
terrain.geometry.computeBoundingBox();

// ---- layout walls and the features ----
const colliders = createFeatureColliders({ layout: manifest.layout, height });
const features = createFeatures({ scene, layout: manifest.layout, height, colliders });
features.setTime(0);

function render() {
  renderer.render(scene, camera);
}

// Projects the whole world rect straight down. The aspect of the canvas is kept by letterboxing the
// world rect inside it. North (negative z) is at the top of the picture.
function topDown(w, h) {
  const [x0, z0, x1, z1] = manifest.world;
  const worldW = x1 - x0, worldH = z1 - z0;
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  const canvasAspect = w / h;
  let viewW, viewH;
  if (canvasAspect > worldW / worldH) { viewH = worldH * 1.02; viewW = viewH * canvasAspect; }
  else { viewW = worldW * 1.02; viewH = viewW / canvasAspect; }
  renderer.setSize(w, h, false);
  const cam = new THREE.OrthographicCamera(-viewW / 2, viewW / 2, viewH / 2, -viewH / 2, 0.1, 10000);
  cam.up.set(0, 0, -1);
  cam.position.set(cx, 5000, cz);
  cam.lookAt(cx, 0, cz);
  cam.updateProjectionMatrix();
  renderer.render(scene, cam);
  const url = renderer.domElement.toDataURL('image/png');
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.render(scene, camera);
  return url;
}

function place(x, y, z, yaw = 0, pitch = 0) {
  camera.position.set(x, y, z);
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  render();
}

// Browser sprint test: the real character controller, the terrain and every layout collider.
// `from` is the start [x, z] on the ground, `dir` a direction [dx, dz] (normalised here).
// Returns the sampled path, the end position and the lowest feet height on the way.
function walk({ from, dir, seconds = 4, sprint = true }) {
  const DT = 1 / 60;
  const controller = new CharacterController();
  const [x, z] = from;
  const state = {
    position: new THREE.Vector3(x, height(x, z) + CAPSULE.height + 0.05, z),
    velocity: new THREE.Vector3(),
    onGround: false,
  };
  const len = Math.hypot(dir[0], dir[1]) || 1;
  const speed = sprint ? 9 : 4.5;
  const move = new THREE.Vector3((dir[0] / len) * speed, 0, (dir[1] / len) * speed);
  const colliderList = [terrain, ...colliders.meshes()];
  const getColliders = () => colliderList;
  const path = [];
  let minY = Infinity;
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) {
    controller.step(state, { move, jump: false }, DT, getColliders);
    path.push([state.position.x, state.position.z]);
    minY = Math.min(minY, state.position.y - CAPSULE.height);
  }
  const end = path[path.length - 1];
  return { end, y: state.position.y - CAPSULE.height, minY, path };
}

// Average frames per second of the render loop over `seconds`, measured between rAF callbacks.
function fps(seconds = 4) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let frames = 0;
    let last = t0;
    const frame = (now) => {
      render();
      frames++;
      last = now;
      if (now - t0 < seconds * 1000) requestAnimationFrame(frame);
      else resolve(frames / ((last - t0) / 1000));
    };
    requestAnimationFrame(frame);
  });
}

function setTime(t) {
  features.setTime(t);
  render();
}

window.__demo = {
  THREE, scene, camera, renderer, height, terrain, colliders, features, manifest,
  setTime, topDown, place, render, walk, fps,
};

render();
