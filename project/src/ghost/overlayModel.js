// Pure rules for the in-world overlays (name tags, speech, need bars, home markers, thought
// captions). avatars.js reads these and does the DOM/THREE work; nothing here touches either, so the
// rules can be tested in Node.

export const DEFAULT_OVERLAYS = { names: true, bubbles: true, needBars: false, thoughts: false, homes: true };

// Thoughts are never cut: the live card and the exported video both wrap the whole reason onto more lines.
const THOUGHT_MAX = Infinity;
export const LIVE_THOUGHT_MAX = Infinity;

// Only the known keys survive; values are coerced to booleans. Missing keys fall back to base.
export function mergeOverlays(base = DEFAULT_OVERLAYS, patch = {}) {
  const out = {};
  for (const key of Object.keys(DEFAULT_OVERLAYS)) {
    const fromPatch = patch && typeof patch === 'object' ? patch[key] : undefined;
    const fromBase = base && typeof base === 'object' ? base[key] : undefined;
    let v = fromPatch !== undefined ? fromPatch : fromBase;
    if (v === undefined) v = DEFAULT_OVERLAYS[key];
    out[key] = Boolean(v);
  }
  return out;
}

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function barColor(fraction) {
  if (fraction > 0.5) return '#5fb86b';
  if (fraction > 0.25) return '#e0b23a';
  return '#d9534f';
}

// needs: { h, t, e } or { hunger, thirst, energy }, each 0..1 (server shape is the short one).
export function needBars(needs) {
  const n = needs || {};
  const pick = (short, long) => {
    const v = n[short] !== undefined ? n[short] : n[long];
    return clamp01(v);
  };
  const bars = [
    { key: 'hunger', label: 'Food', fraction: pick('h', 'hunger') },
    { key: 'thirst', label: 'Water', fraction: pick('t', 'thirst') },
    { key: 'energy', label: 'Rest', fraction: pick('e', 'energy') },
  ];
  return bars.map((b) => ({ ...b, color: barColor(b.fraction) }));
}

export function nameLabel(name, sufferState) {
  return sufferState ? `${name} — ${sufferState}` : name;
}

// Decision reason, trimmed so the whole caption (including the ellipsis) is at most 140 characters.
export function thoughtText(decision, max = THOUGHT_MAX) {
  const s = String(decision?.reason ?? '').trim();
  if (!s) return '';
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + '…';
}

// The line under an agent's name: the reason when the thoughts overlay is on, else the goal.
export function captionFor(decision, overlays) {
  if (overlays?.thoughts) return thoughtText(decision, LIVE_THOUGHT_MAX);
  return decision?.goal ? String(decision.goal) : '';
}

export function homeLabel(owner) {
  if (owner === null || owner === undefined || owner === '') return 'Abandoned Home';
  return `${owner}'s Home`;
}

// resources message: { homes: [{ owner, id, x, y, z }] }. Entries without finite x/z are skipped.
export function homeMarkers(resourcesMsg) {
  const list = Array.isArray(resourcesMsg?.homes) ? resourcesMsg.homes : [];
  const out = [];
  for (const h of list) {
    if (!h || !Number.isFinite(h.x) || !Number.isFinite(h.z)) continue;
    out.push({
      owner: h.owner ?? null,
      id: h.id,
      x: h.x,
      y: Number.isFinite(h.y) ? h.y : 0,
      z: h.z,
      label: homeLabel(h.owner ?? null),
    });
  }
  return out;
}
