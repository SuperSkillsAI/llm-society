// One fixed voice per person. Pure: the same roster always gets the same voices,
// whatever order the names arrive in.

export const KOKORO_VOICES = ['am_adam', 'af_bella', 'am_michael', 'af_nicole', 'bm_george', 'af_sarah', 'bm_lewis', 'bf_emma'];

const byName = (a, b) => {
  const la = a.toLowerCase(), lb = b.toLowerCase();
  if (la !== lb) return la < lb ? -1 : 1;
  // equal ignoring case: break the tie on the exact text so the order never depends on input order
  return a < b ? -1 : a > b ? 1 : 0;
};

// roster: array of names. voiceIds: array of voice ids. -> { [name]: voiceId }
// Names are sorted; the i-th name gets voiceIds[i % voiceIds.length], so a roster larger than the
// voice list wraps around.
export function assignVoices(roster, voiceIds) {
  if (!voiceIds || voiceIds.length === 0) throw new Error('no voices available');
  const names = [...new Set(roster)].sort(byName);
  const out = {};
  names.forEach((name, i) => {
    out[name] = voiceIds[i % voiceIds.length];
  });
  return out;
}

// The assigned voice for a name. An unknown name gets `fallback` (default: the first Kokoro voice),
// so the result is never undefined.
export function voiceFor(assignment, name, fallback = KOKORO_VOICES[0]) {
  if (assignment && Object.prototype.hasOwnProperty.call(assignment, name)) return assignment[name];
  return fallback;
}
