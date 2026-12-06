// The world's own clock for a study run, and its seeded dice.
//
// Clock: time that only passes while the world runs. While the agents think, while the run is paused and while the server
// is switched off, it stands still. Everything an agent can perceive as time (how long ago something happened, how old a
// recording is, the stamp on its own notes) is read from this clock, so a slow model, a pause or a restart never changes
// what any agent sees. It starts at the real time of the run's first start, and a checkpoint carries it on.
export function createWorldClock(startMs = Date.now()) {
  let ms = Number.isFinite(startMs) ? startMs : Date.now();
  return {
    now: () => Math.round(ms),
    advance(seconds) { if (seconds > 0) ms += seconds * 1000; },
    set(value) { if (Number.isFinite(value)) ms = value; },
  };
}

// Dice with a memory: the same seed gives the same rolls, and the place in the sequence can be saved and put back, so a
// fight after a restart is decided by the same roll it would have had without one.
export function createDice(seed = 1) {
  let a = seed >>> 0;
  return {
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    state: () => a,
    setState(value) { if (Number.isFinite(value)) a = value >>> 0; },
  };
}
