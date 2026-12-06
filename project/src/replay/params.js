// URL parameters for replay mode: ?replay=<t>&agent=<Name>&speed=<n>&clip=<id>. Pure: no DOM, no THREE.
// The watch links (sent out by the transcript and the clip editor) and the player both use these rules,
// so a link built here always parses back to the same values.

const SPEED_MIN = 0.25;
const SPEED_MAX = 60;

// Accepts a search string ("?a=1"), a bare query ("a=1") or a URLSearchParams object.
function toParams(search) {
  if (search instanceof URLSearchParams) return search;
  return new URLSearchParams(typeof search === 'string' ? search : '');
}

// Missing and empty values both mean "not given", so they become null.
function present(params, key) {
  const raw = params.get(key);
  if (raw === null || raw.trim() === '') return null;
  return raw;
}

export function parseReplayParams(search) {
  const params = toParams(search);

  const rawT = present(params, 'replay');
  const t = rawT === null ? null : Number(rawT);

  const rawSpeed = present(params, 'speed');
  const speedValue = rawSpeed === null ? null : Number(rawSpeed);
  const speed = Number.isFinite(speedValue) && speedValue >= SPEED_MIN && speedValue <= SPEED_MAX ? speedValue : null;

  return {
    t: t !== null && Number.isFinite(t) ? t : null,
    agent: present(params, 'agent'),
    speed,
    clip: present(params, 'clip'),
  };
}

// Builds the link. A clip-only link (no time) is just /?clip=<id>, the form the clip editor shares.
export function buildReplayUrl({ t = null, agent = null, speed = null, clip = null } = {}, base = '') {
  const hasT = typeof t === 'number' && Number.isFinite(t);
  if (!hasT && clip != null && clip !== '') {
    return `${base}/?clip=${encodeURIComponent(clip)}`;
  }
  if (!hasT) return `${base}/`;

  let url = `${base}/?replay=${t}`;
  if (agent != null && agent !== '') url += `&agent=${encodeURIComponent(agent)}`;
  if (typeof speed === 'number' && Number.isFinite(speed)) url += `&speed=${speed}`;
  if (clip != null && clip !== '') url += `&clip=${encodeURIComponent(clip)}`;
  return url;
}

// True when the page should open the replay player: a time or a clip was asked for.
export function isReplayMode(search) {
  const params = toParams(search);
  return params.has('replay') || params.has('clip');
}
