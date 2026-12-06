// Joint angles for each animation, as plain numbers (radians, metres for hipsY). No THREE here, so
// the same math drives the procedural human, tests, and any future renderer. Pure and
// deterministic: no Math.random and no Date, so the same inputs always give the same pose (replay
// depends on this).

export const ANIMS = [
  'idle',
  'walk',
  'run',
  'gather',
  'build',
  'destroy',
  'rest',
  'eat',
  'drink',
  'talk',
  'record',
];

const TAU = 2 * Math.PI;

// Walk and run cadence: faster speed means more cycles per second, capped at 6 m/s.
const WALK_FREQ_BASE = 0.9;
const WALK_FREQ_PER_MPS = 0.35;
const WALK_SPEED_CAP = 6;
const AMP_FULL_SPEED = 3; // m/s at which the stride reaches full size
const GESTURE_RATE = 0.8; // cycles per second for gestures that have no recorded phase

export function normalizeAnim(a) {
  return ANIMS.includes(a) ? a : 'idle';
}

// Positive modulo: JavaScript's % keeps the sign of the dividend.
function posMod(x) {
  return ((x % 1) + 1) % 1;
}

const TIMED_ANIMS = new Set(['gather', 'eat', 'drink', 'rest', 'record']);

export function walkCycle(t, speed, phase = null) {
  const sp = Math.max(0, Number.isFinite(speed) ? speed : 0);
  const freq = WALK_FREQ_BASE + WALK_FREQ_PER_MPS * Math.min(sp, WALK_SPEED_CAP);
  const p = phase != null && Number.isFinite(phase) ? posMod(phase) : posMod(t * freq);
  return {
    phase: p,
    amp: Math.min(1, sp / AMP_FULL_SPEED),
  };
}

function baseFields() {
  return {
    hipsY: 0,
    torsoPitch: 0,
    torsoYaw: 0,
    headPitch: 0,
    headYaw: 0,
    lArmPitch: 0,
    lArmRoll: 0,
    lElbow: 0,
    rArmPitch: 0,
    rArmRoll: 0,
    rElbow: 0,
    lLegPitch: 0,
    lKnee: 0,
    rLegPitch: 0,
    rKnee: 0,
    held: 0,
    prop: null,
  };
}

// Returns the pose for one frame. `phase`, when a finite number, replaces the time-based phase for
// gestures (the recorded animation phase in replay).
export function poseFor({ anim, t = 0, speed = 0, phase = null } = {}) {
  const name = normalizeAnim(anim);
  const time = Number.isFinite(t) ? t : 0;
  const hasValidPhase = phase != null && Number.isFinite(phase);
  // Timed actions accept recorded progress phase. Cyclic actions (build, destroy) only accept explicit phase
  // if it represents active progress (0 < phase < 1); phase: 0 (sent by replay for non-timed actions) falls
  // back to continuous clock-driven gesture progress.
  const useGesturePhase = hasValidPhase && (TIMED_ANIMS.has(name) ? true : (phase > 0 && phase < 1));
  const p = useGesturePhase ? phase : posMod(time * GESTURE_RATE);
  const out = baseFields();

  switch (name) {
    case 'idle': {
      out.torsoPitch = 0.02 * Math.sin(TAU * 0.25 * time);
      out.lArmPitch = 0.05;
      out.rArmPitch = 0.05;
      out.lElbow = 0.1;
      out.rElbow = 0.1;
      break;
    }
    case 'walk':
    case 'run': {
      const { phase: wp, amp } = walkCycle(time, speed, phase);
      const s = Math.sin(TAU * wp);
      // Running swings the limbs 40% wider than walking.
      const swing = name === 'run' ? 1.4 : 1;
      out.lLegPitch = 0.6 * amp * s * swing;
      out.rLegPitch = -0.6 * amp * s * swing;
      out.lKnee = 0.5 * amp * Math.max(0, -s);
      out.rKnee = 0.5 * amp * Math.max(0, s);
      out.lArmPitch = -0.5 * amp * s * swing;
      out.rArmPitch = 0.5 * amp * s * swing;
      out.lElbow = 0.3 * amp;
      out.rElbow = 0.3 * amp;
      out.torsoPitch = 0.05 + 0.12 * amp * (name === 'run' ? 1 : 0);
      out.hipsY = 0.03 * amp * Math.abs(Math.sin(TAU * wp * 2));
      break;
    }
    case 'gather': {
      const w = Math.sin(Math.PI * p);
      out.torsoPitch = 0.7 * w;
      out.rArmPitch = 1.2 * w;
      out.lKnee = 0.5 * w;
      out.rKnee = 0.5 * w;
      out.hipsY = -0.12 * w;
      out.prop = 'food';
      out.held = p > 0.5 ? 1 : 0;
      break;
    }
    case 'build': {
      out.rArmPitch = -1.0 + 1.4 * Math.abs(Math.sin(TAU * p * 2));
      out.rElbow = 0.9;
      out.lArmPitch = -0.4;
      out.torsoPitch = 0.12;
      out.prop = 'hammer';
      out.held = 1;
      break;
    }
    case 'destroy': {
      // Same hammer pose as build, with a wider, harder swing.
      out.rArmPitch = -1.4 + 2.0 * Math.abs(Math.sin(TAU * p * 1.5));
      out.rElbow = 0.9;
      out.lArmPitch = -0.4;
      out.torsoPitch = 0.2 * Math.sin(TAU * p * 1.5);
      out.prop = 'hammer';
      out.held = 1;
      break;
    }
    case 'rest': {
      out.hipsY = -0.55;
      out.lLegPitch = -1.45;
      out.rLegPitch = -1.45;
      out.lKnee = 1.5;
      out.rKnee = 1.5;
      out.torsoPitch = 0.25;
      out.headPitch = 0.3;
      out.lArmPitch = -0.6;
      out.rArmPitch = -0.6;
      break;
    }
    case 'eat':
    case 'drink': {
      const w = Math.sin(Math.PI * p);
      out.rArmPitch = -1.5 * w;
      out.rElbow = 1.9 * w;
      out.held = 1;
      if (name === 'eat') {
        out.headPitch = -0.1 * w;
        out.prop = 'food';
      } else {
        out.headPitch = -0.25 * w;
        out.prop = 'cup';
      }
      break;
    }
    case 'talk': {
      out.rArmPitch = -0.6 + 0.5 * Math.sin(TAU * time * 1.3);
      out.lArmPitch = -0.5 + 0.4 * Math.sin(TAU * time * 1.1 + 1);
      out.lElbow = 0.9;
      out.rElbow = 0.9;
      out.headYaw = 0.2 * Math.sin(TAU * time * 0.7);
      out.torsoYaw = 0.1 * Math.sin(TAU * time * 0.5);
      break;
    }
    case 'record': {
      out.lArmPitch = -1.35;
      out.rArmPitch = -1.35;
      out.lElbow = 1.3;
      out.rElbow = 1.3;
      out.prop = 'camera';
      out.held = 1;
      out.headPitch = 0;
      break;
    }
    default:
      break;
  }
  return out;
}
