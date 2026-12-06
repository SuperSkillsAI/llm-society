// Replay time model: where the playhead is, how fast it moves, and whether it follows the live server.
// Pure: no DOM, no THREE, no timers. The caller feeds real elapsed milliseconds into tick().

export const SPEEDS = [0.25, 0.5, 1, 2, 5, 10, 30, 60];
const MIN_SPEED = SPEEDS[0];
const MAX_SPEED = SPEEDS[SPEEDS.length - 1];

// Clamps to the allowed range, then snaps to the nearest listed speed. A tie keeps the lower speed.
function snapSpeed(s) {
  const v = Number.isFinite(s) ? Math.min(MAX_SPEED, Math.max(MIN_SPEED, s)) : 1;
  let best = SPEEDS[0];
  for (const candidate of SPEEDS) {
    if (Math.abs(candidate - v) < Math.abs(best - v)) best = candidate;
  }
  return best;
}

export function createClock({ t = 0, speed = 1, playing = false, minT = null, maxT = null, liveT = null } = {}) {
  let range = { minT, maxT };
  let currentT = t;
  let currentSpeed = snapSpeed(speed);
  let isPlaying = !!playing;
  let isLive = false;
  let liveTime = liveT;

  function clampT(v) {
    let out = v;
    if (range.minT !== null && out < range.minT) out = range.minT;
    if (range.maxT !== null && out > range.maxT) out = range.maxT;
    return out;
  }

  currentT = clampT(currentT);

  function pause() {
    isPlaying = false;
    isLive = false;
  }

  function play() {
    isPlaying = true;
  }

  function seek(v) {
    currentT = clampT(v);
    isLive = false;
    return currentT;
  }

  function tick(realDtMs) {
    if (isLive) {
      if (liveTime !== null) currentT = liveTime;
      return currentT;
    }
    if (!isPlaying) return currentT;
    currentT += realDtMs * currentSpeed;
    if (range.maxT !== null && currentT >= range.maxT) {
      currentT = range.maxT;
      isPlaying = false;
    }
    return currentT;
  }

  function stepFrame(fps, direction = 1) {
    pause();
    currentT = clampT(currentT + direction * (1000 / fps));
    return currentT;
  }

  function setRange(minV, maxV) {
    range = { minT: minV ?? null, maxT: maxV ?? null };
    currentT = clampT(currentT);
  }

  function goLive(v) {
    liveTime = v;
    currentT = v;
    isLive = true;
    isPlaying = true;
    currentSpeed = 1;
  }

  function setLiveT(v) {
    liveTime = v;
    if (isLive) currentT = v;
  }

  return {
    get t() {
      return currentT;
    },
    get speed() {
      return currentSpeed;
    },
    get playing() {
      return isPlaying;
    },
    get live() {
      return isLive;
    },
    play,
    pause,
    toggle() {
      if (isPlaying) pause();
      else play();
      return isPlaying;
    },
    setSpeed(s) {
      currentSpeed = snapSpeed(s);
      return currentSpeed;
    },
    seek,
    tick,
    stepFrame,
    setRange,
    goLive,
    setLiveT,
    snapshot() {
      return { t: currentT, speed: currentSpeed, playing: isPlaying, live: isLive };
    },
  };
}
