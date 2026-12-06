// One body per agent. It starts as the procedural human so something always renders, then swaps to
// the real character GLB if the owner has exported one. Poses are set from data (anim, speed, t,
// phase), never from the wall clock, so live and replay show the same frame for the same input.
import * as THREE from 'three';
import { createProceduralHuman } from './proceduralHuman.js';
import { poseFor, normalizeAnim, ANIMS } from './pose.js';
import { characterUrls, loadCharacter, normalizeCharacter, findClip, loadSharedClips, withSharedClips } from './characterLoader.js';

const WALK_FREQ_BASE = 0.9;
const WALK_FREQ_PER_MPS = 0.35;
const WALK_SPEED_CAP = 6;
const GESTURE_RATE = 0.8; // must match pose.js so the procedural and GLB bodies agree

const TIMED_ANIMS = new Set(['gather', 'eat', 'drink', 'rest', 'record']);

// Names we have already warned about, so a missing file logs once per agent name, not every frame.
const warnedNames = new Set();

function posMod(x) {
  return ((x % 1) + 1) % 1;
}

function warnOnce(name, err) {
  if (warnedNames.has(name)) return;
  warnedNames.add(name);
  console.warn(`[avatars] no character file for ${name}; using the procedural body (${err?.message ?? err})`);
}

// Frees every geometry and material under an object. Character GLBs bring their own, so the
// procedural human's dispose() cannot be used on them.
function disposeTree(root) {
  root.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) m.dispose();
    }
  });
}

export function createBody({ name, color = null, characterBase = '/characters', quality = 'live' } = {}) {
  const proc = createProceduralHuman({ name, color });
  const group = new THREE.Group();
  group.name = `body-${name ?? 'agent'}`;
  group.add(proc.group);

  let character = null; // the normalized GLB wrapper, once loaded
  let mixer = null;
  let actions = {}; // anim name -> AnimationAction
  let clipDurations = {}; // anim name -> clip duration in seconds
  let lastRequest = null; // replayed onto the character when it finishes loading
  let disposed = false;
  let walkPhase = 0;
  let lastWalkT = null;

  // Loads the GLB for `quality`. Cinema falls back to the live file if the .hq file is missing.
  async function tryLoad() {
    const urls = characterUrls(name, characterBase);
    const candidates = quality === 'cinema' ? [urls.cinema, urls.live] : [urls.live];
    let lastErr = null;
    for (const url of candidates) {
      try {
        const loaded = await loadCharacter(url);
        const shared = await loadSharedClips(`${characterBase}/anims`);
        return { ...loaded, clips: withSharedClips(loaded.clips, shared) };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error('no character URL');
  }

  function adopt({ scene, clips }) {
    const normalized = normalizeCharacter(scene);
    group.remove(proc.group);
    proc.dispose();
    group.add(normalized);
    character = normalized;
    mixer = new THREE.AnimationMixer(character);
    actions = {};
    clipDurations = {};
    for (const anim of ANIMS) {
      const clip = findClip(clips, anim);
      if (!clip) continue;
      actions[anim] = mixer.clipAction(clip, character);
      clipDurations[anim] = clip.duration;
    }
  }

  // Time within the clip, as a fraction 0..1. Locomotion cycles with speed; everything else uses the
  // recorded phase when given, otherwise the same slow gesture rate as the procedural body.
  function fractionFor(anim, t, speed, phase, walkPh = null) {
    if (anim === 'walk' || anim === 'run') {
      if (walkPh != null && Number.isFinite(walkPh)) return posMod(walkPh);
      const freq = WALK_FREQ_BASE + WALK_FREQ_PER_MPS * Math.min(Math.max(0, speed), WALK_SPEED_CAP);
      return posMod(t * freq);
    }
    const hasValidPhase = phase != null && Number.isFinite(phase);
    // Timed actions accept recorded progress phase. Cyclic actions (build, destroy, idle, talk) only accept
    // explicit phase if it represents active progress (0 < phase < 1); phase: 0 (sent by replay for non-timed
    // actions) falls back to continuous clock-driven gesture progress.
    const useGesturePhase = hasValidPhase && (TIMED_ANIMS.has(anim) ? true : (phase > 0 && phase < 1));
    if (useGesturePhase) return posMod(phase);
    return posMod(t * GESTURE_RATE);
  }

  function applyCharacter({ anim, speed, t, phase, walkPhase: wp = null }) {
    // Obstacle blocking parity (F14): when walking into an obstacle at speed <= 0.05, switch GLB
    // model to 'idle' action to match procedural avatar (which has stride amplitude 0).
    const blocked = (anim === 'walk' || anim === 'run') && speed <= 0.05;
    const effectiveAnim = (blocked && actions['idle']) ? 'idle' : anim;
    const action = actions[effectiveAnim];
    const duration = clipDurations[effectiveAnim] || 0;
    for (const [other, act] of Object.entries(actions)) {
      if (other !== effectiveAnim) act.weight = 0;
    }
    if (!action) {
      // No clip for this anim (the owner's file has none, not even idle): show the bind pose.
      for (const act of Object.values(actions)) act.weight = 0;
      mixer.update(0);
      return;
    }
    action.enabled = true;
    action.weight = 1;
    action.time = fractionFor(effectiveAnim, t, speed, phase, wp) * duration;
    if (!action.isRunning()) action.play();
    // Evaluate at the set time without advancing it, so the frame depends only on the inputs.
    mixer.update(0);
  }

  // Start the load now. It never rejects: any failure keeps the procedural body.
  const ready = (async () => {
    try {
      const loaded = await tryLoad();
      if (disposed) {
        disposeTree(loaded.scene);
        return 'procedural';
      }
      adopt(loaded);
      if (lastRequest) applyCharacter(lastRequest);
      return 'character';
    } catch (err) {
      warnOnce(name, err);
      return 'procedural';
    }
  })();

  function setPose({ anim, speed = 0, t = 0, phase = null } = {}) {
    const a = normalizeAnim(anim);
    const sp = Number.isFinite(speed) ? Math.max(0, speed) : 0;
    const time = Number.isFinite(t) ? t : 0;
    const ph = phase != null && Number.isFinite(phase) ? phase : null;

    if (a === 'walk' || a === 'run') {
      const freq = WALK_FREQ_BASE + WALK_FREQ_PER_MPS * Math.min(sp, WALK_SPEED_CAP);
      if (ph != null && ph > 0 && ph < 1) {
        walkPhase = posMod(ph);
        lastWalkT = time;
      } else if (lastWalkT !== null && Math.abs(time - lastWalkT) <= 6.0) {
        const dt = time - lastWalkT;
        walkPhase = posMod(walkPhase + dt * freq);
        lastWalkT = time;
      } else {
        walkPhase = posMod(time * freq);
        lastWalkT = time;
      }
    } else {
      lastWalkT = null;
    }

    lastRequest = { anim: a, speed: sp, t: time, phase: ph, walkPhase };
    if (character) {
      applyCharacter(lastRequest);
    } else {
      proc.setPose(poseFor({ anim: a, t: time, speed: sp, phase: (a === 'walk' || a === 'run') ? walkPhase : ph }));
    }
  }

  // Nothing to step: animation is driven by setPose. Kept so callers can treat all bodies alike.
  function update(_dt) {}

  function isReal() {
    return character !== null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (character) {
      if (mixer) mixer.stopAllAction();
      group.remove(character);
      disposeTree(character);
      character = null;
      mixer = null;
      actions = {};
    } else {
      proc.dispose();
    }
  }

  return { group, ready, setPose, update, isReal, dispose, getWalkPhase: () => walkPhase };
}
