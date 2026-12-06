// Streams worlds in and out by distance so only what's near you is in memory.
// Every zone always shows a ~100 KB silhouette on the horizon; the full world
// (visual + collision) loads when you get close and is fully freed when you leave.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { MeshBVH } from 'three-mesh-bvh';
import { buildZoneSkirt, skirtMesh } from './physics/zoneSkirt.js';

// ?load=<m>&max=<n> in the URL overrides these (used by tools/video/flythrough.mjs for wide aerial shots)
const params = new URLSearchParams(globalThis.location?.search ?? '');
const LOAD_DIST = Number(params.get('load')) || 120;           // start loading when this close to a world's edge (m)
const UNLOAD_DIST = Math.max(260, LOAD_DIST + 140);           // free it past this
const MAX_RESIDENT = Number(params.get('max')) || 3;           // never more than this many full worlds at once

export function rectDist(r, x, z) {
  const dx = Math.max(r[0] - x, x - r[2]), dz = Math.max(r[1] - z, z - r[3]);
  if (dx <= 0 && dz <= 0) return Math.max(dx, dz);
  return Math.hypot(Math.max(dx, 0), Math.max(dz, 0));
}

function disposeTree(root) {
  root.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (const m of mats) {
      for (const k in m) {
        const t = m[k];
        if (t && t.isTexture) { t.source?.data?.close?.(); t.dispose(); }
      }
      m.dispose();
    }
  });
}

export class ZoneManager {
  constructor(scene, manifest, { height = null } = {}) {
    this.scene = scene;
    this.height = height;   // host terrain height: needed for the sunk-zone embankments
    this.skirtMat = new THREE.MeshLambertMaterial({ color: 0x55703a });
    this.loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    this.worker = new Worker(new URL('./bvh.worker.js', import.meta.url), { type: 'module' });
    this.pending = new Map();
    this.worker.onmessage = ({ data }) => { this.pending.get(data.id)?.(data); this.pending.delete(data.id); };
    this.busy = false;
    this.zones = manifest.zones.map((z) => ({ ...z, state: 'idle', dist: Infinity, group: null, collider: null, skirt: null, far: null, loadMs: 0 }));
    this.onChange = () => {};
  }

  // Horizon silhouettes for every world: tiny, loaded once at startup.
  async loadSilhouettes() {
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });   // silhouettes ship without normals
    await Promise.all(this.zones.map(async (z) => {
      const g = await this.loader.loadAsync(`zones/${z.id}.far.glb`);
      g.scene.traverse((o) => { if (o.isMesh) o.material = mat; });
      g.scene.position.set(...z.offset);
      g.scene.updateMatrixWorld(true);
      g.scene.traverse((o) => { o.matrixAutoUpdate = false; });
      z.far = g.scene;
      this.scene.add(z.far);
    }));
  }

  get colliders() {
    const out = [];
    for (const z of this.zones) { if (z.collider) out.push(z.collider); if (z.skirt) out.push(z.skirt); }
    return out;
  }
  get resident() { return this.zones.filter((z) => z.state !== 'idle'); }

  update(pos) {
    for (const z of this.zones) z.dist = rectDist(z.rect, pos.x, pos.z);
    const byDist = [...this.zones].sort((a, b) => a.dist - b.dist);
    const wanted = new Set(byDist.filter((z) => z.dist < LOAD_DIST).slice(0, MAX_RESIDENT));
    for (const z of this.zones) {
      if (z.state === 'ready' && !wanted.has(z) && (z.dist > UNLOAD_DIST || this.resident.length > MAX_RESIDENT)) this.unload(z);
    }
    if (!this.busy) {
      const next = byDist.find((z) => wanted.has(z) && z.state === 'idle');
      if (next && this.resident.length >= MAX_RESIDENT) {
        // make room: drop the farthest loaded world you're no longer near
        const victim = this.resident.filter((z) => z.state === 'ready' && !wanted.has(z)).sort((a, b) => b.dist - a.dist)[0];
        if (victim) this.unload(victim);
      }
      if (next && this.resident.length < MAX_RESIDENT) this.load(next);
    }
  }

  async ensureLoaded(pos, maxDist = 80) {
    if (!pos) return;
    const px = pos.x ?? (Array.isArray(pos) ? pos[0] : 0);
    const pz = pos.z ?? (Array.isArray(pos) ? (pos.length === 2 ? pos[1] : pos[2]) : 0);
    for (const z of this.zones) z.dist = rectDist(z.rect, px, pz);
    const nearby = this.zones.filter((z) => z.dist <= maxDist);
    await Promise.all(nearby.map((z) => {
      if (z.state === 'ready') return Promise.resolve();
      if (z._loadPromise) return z._loadPromise;
      return this.load(z);
    }));
  }

  async load(z) {
    if (z.state === 'ready') return;
    if (z._loadPromise) return z._loadPromise;
    this.busy = true; z.state = 'loading'; this.onChange();
    const t0 = performance.now();
    z._loadPromise = (async () => {
      try {
        const [vis, col] = await Promise.all([
          this.loader.loadAsync(`zones/${z.id}.glb`),
          this.loader.loadAsync(`zones/${z.id}.col.glb`),
        ]);
        const group = vis.scene;
        group.position.set(...z.offset);
        group.updateMatrixWorld(true);
        group.traverse((o) => { o.matrixAutoUpdate = false; });

        // collision soup -> plain float32 world-space positions -> BVH in the worker
        let src = null; col.scene.traverse((o) => { if (o.isMesh && !src) src = o; });
        col.scene.position.set(...z.offset);
        col.scene.updateMatrixWorld(true);
        // Positions are quantized (normalized int16), so transform each vertex after decoding it.
        // geometry.applyMatrix4 would write world coordinates back into the int16 attribute and clamp them to ±1.
        const a = src.geometry.attributes.position, position = new Float32Array(a.count * 3), v = new THREE.Vector3();
        for (let i = 0; i < a.count; i++) {
          v.fromBufferAttribute(a, i).applyMatrix4(src.matrixWorld);
          position[i * 3] = v.x; position[i * 3 + 1] = v.y; position[i * 3 + 2] = v.z;
        }
        const index = new Uint32Array(src.geometry.index.array);
        disposeTree(col.scene);
        const id = `${z.id}:${t0}`;
        const res = await new Promise((ok) => { this.pending.set(id, ok); this.worker.postMessage({ id, position, index }, [position.buffer, index.buffer]); });
        const cg = new THREE.BufferGeometry();
        cg.setAttribute('position', new THREE.BufferAttribute(res.position, 3));
        cg.boundsTree = MeshBVH.deserialize(res.serialized, cg, { setIndex: true });
        cg.computeBoundingBox();

        if (z.state !== 'loading') { disposeTree(group); cg.dispose(); return; }   // unloaded while we were loading
        this.scene.add(group);
        if (z.far) z.far.visible = false;
        z.group = group;
        z.collider = new THREE.Mesh(cg);
        z.collider.name = `${z.id}-collider`;
        // sunk zones: solid, visible embankment from the road up onto the zone's ground, so you can't
        // slide underneath it (see src/physics/zoneSkirt.js)
        const soup = this.height && buildZoneSkirt(z, z.collider, this.height);
        if (soup) {
          z.skirt = skirtMesh(soup, `${z.id}-skirt`);
          z.skirt.material = this.skirtMat;
          z.skirt.matrixAutoUpdate = false;
          this.scene.add(z.skirt);
        }
        z.state = 'ready';
        z.loadMs = Math.round(performance.now() - t0);
      } catch (e) {
        console.error('zone load failed', z.id, e);
        z.state = 'idle';
      } finally {
        this.busy = false;
        z._loadPromise = null;
        this.onChange();
      }
    })();
    return z._loadPromise;
  }

  unload(z) {
    z._loadPromise = null;
    if (z.group) { this.scene.remove(z.group); disposeTree(z.group); }
    if (z.collider) { z.collider.geometry.dispose(); }
    if (z.skirt) { this.scene.remove(z.skirt); z.skirt.geometry.dispose(); }
    z.group = null; z.collider = null; z.skirt = null; z.state = 'idle';
    if (z.far) z.far.visible = true;
    this.onChange();
  }
}
