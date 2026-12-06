// Loads a rigged character GLB (exported by the owner, see public/characters/README.md) and
// normalizes it to the same body convention as the procedural human: origin at the feet, 1.75 m
// tall, facing -Z. If no file exists the caller keeps the procedural placeholder.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

// Same height as the procedural human at heightScale 1 (see proceduralHuman.js).
export const CHARACTER_HEIGHT = 1.75;

// Clip names the owner may use, in order of preference. Anything not found falls back to idle.
export const CLIP_ALIASES = {
  idle: ['idle', 'Idle', 'IDLE'],
  walk: ['walk', 'Walk', 'Walking'],
  run: ['run', 'Run', 'Running'],
  gather: ['gather', 'Gather', 'PickUp', 'pickup'],
  build: ['build', 'Build', 'Hammer'],
  destroy: ['destroy', 'Destroy', 'Attack'],
  rest: ['rest', 'Rest', 'Sit', 'Sitting'],
  eat: ['eat', 'Eat'],
  drink: ['drink', 'Drink'],
  talk: ['talk', 'Talk', 'Talking'],
  record: ['record', 'Record', 'Camera'],
};

// Live file for the viewer; the optional .hq file is for cinema renders.
export function characterUrls(name, base = '/characters') {
  const file = encodeURIComponent(name);
  return { live: `${base}/${file}.glb`, cinema: `${base}/${file}.hq.glb` };
}

// Generated characters (Higgsfield / Meshy) name clips like "Armature|Casual_Walk|baselayer", so after
// the exact aliases a clip whose name contains one of the anim's aliases (any case) also counts.
function matchClip(clips, names) {
  const exact = clips.find((c) => names.includes(c.name));
  if (exact) return exact;
  const lower = names.map((n) => n.toLowerCase());
  return clips.find((c) => lower.some((n) => String(c.name).toLowerCase().includes(n))) ?? null;
}

// First clip whose name matches the anim's aliases, else the idle clip, else null.
export function findClip(clips, anim) {
  return matchClip(clips, CLIP_ALIASES[anim] ?? []) ?? matchClip(clips, CLIP_ALIASES.idle);
}

// Shared animation files, one per sim anim (public/characters/anims/<anim>.glb), made once and used by
// every character that has the same skeleton (all the generated robots do). Each file holds only the
// skeleton and one clip. Loaded once per page; a missing file is simply skipped.
const sharedClipCache = new Map(); // base -> Promise<AnimationClip[]>
export function loadSharedClips(base = '/characters/anims', { loader = null, anims = Object.keys(CLIP_ALIASES) } = {}) {
  if (!sharedClipCache.has(base)) {
    const gltfLoader = loader ?? new GLTFLoader();
    const one = async (anim) => {
      try {
        const gltf = await gltfLoader.loadAsync(`${base}/${encodeURIComponent(anim)}.glb`);
        const clip = (gltf.animations ?? [])[0];
        if (!clip) return null;
        clip.name = anim;
        return clip;
      } catch {
        return null;
      }
    };
    sharedClipCache.set(base, Promise.all(anims.map(one)).then((list) => list.filter(Boolean)));
  }
  return sharedClipCache.get(base);
}

// The character's own clips plus every shared clip for an anim it has no clip for.
export function withSharedClips(ownClips, sharedClips) {
  const out = [...ownClips];
  for (const clip of sharedClips) {
    const ownMatch = matchClip(ownClips, CLIP_ALIASES[clip.name] ?? [clip.name]);
    if (!ownMatch) out.push(clip);
  }
  return out;
}

// Fetches a GLB. Rejects with the loader's error when the file is missing.
export async function loadCharacter(url, { loader = new GLTFLoader() } = {}) {
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.loadAsync(url);
  // The glTF asset can say which way the character faces. Mark it so normalizeCharacter turns it.
  if (gltf.asset?.extras?.facing === '+z') gltf.scene.userData.facing = '+z';
  return { scene: gltf.scene, clips: gltf.animations ?? [] };
}

// Wraps a loaded scene so that: it faces -Z, its feet are at y = 0, it is CHARACTER_HEIGHT tall,
// and its x/z centre is at the origin. The returned group is what gets added to the body.
export function normalizeCharacter(scene) {
  const holder = new THREE.Group();
  const inner = scene;
  inner.position.set(0, 0, 0);
  inner.rotation.set(0, scene.userData?.facing === '+z' ? Math.PI : 0, 0);
  holder.add(inner);

  // Measure before scaling so the offset and scale are in the same units.
  holder.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(holder);
  const height = box.max.y - box.min.y;
  if (!(height > 0)) throw new Error('normalizeCharacter: scene has no height');
  const cx = (box.min.x + box.max.x) / 2;
  const cz = (box.min.z + box.max.z) / 2;
  inner.position.set(-cx, -box.min.y, -cz);
  holder.scale.setScalar(CHARACTER_HEIGHT / height);
  return holder;
}
