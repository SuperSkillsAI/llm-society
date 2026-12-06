// Pure helpers for the operator page (/ops.html): number formatting, the spend projection, agent
// ordering, need-speed validation and the request each control sends. No DOM, no fetch, so
// opsModel.test.js can run it in Node.

const GROUP_ORDER = ['power', 'fair', 'police'];
const GROUP_LABELS = { power: 'Power-seeker', fair: 'Fair and honest', police: 'Police' };

// Speeds are seconds to empty; anything under a minute would make the simulation unreadable.
const MIN_EMPTY_SECONDS = 60;
const SPEED_KEYS = ['hungerEmptyS', 'thirstEmptyS', 'energyEmptyS', 'foodRestore'];

export function formatUsd(n) {
  if (!Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toFixed(2)}`;
}

// A 0..1 fraction as a whole percentage, clamped.
export function percent(fraction) {
  if (!Number.isFinite(fraction)) return '—';
  const clamped = Math.min(1, Math.max(0, fraction));
  return `${Math.round(clamped * 100)}%`;
}

// spend: the `spend` block of GET /api/ops/state. nowMs: epoch milliseconds.
export function projectCapTime(spend, nowMs) {
  const remaining = Number.isFinite(spend?.remainingUsd) ? spend.remainingUsd : 0;
  const rate = Number.isFinite(spend?.ratePerHourUsd) ? spend.ratePerHourUsd : 0;

  if (spend?.exceeded) {
    return { hoursLeft: 0, atIso: new Date(nowMs).toISOString(), text: 'cap reached' };
  }
  if (rate <= 0) {
    return { hoursLeft: Infinity, atIso: null, text: 'no spend yet' };
  }
  const hoursLeft = Math.max(0, remaining / rate);
  return {
    hoursLeft,
    atIso: new Date(nowMs + hoursLeft * 3600e3).toISOString(),
    text: 'at the current rate the cap is reached in ' + hoursLeft.toFixed(1) + ' h',
  };
}

export function groupLabel(group) {
  return GROUP_LABELS[group] ?? String(group ?? '');
}

// Power-seekers first, then the fair and honest, then the police; names alphabetically inside each.
// Returns a new array; the input is not changed.
export function sortAgents(agents) {
  const rank = (g) => {
    const i = GROUP_ORDER.indexOf(g);
    return i === -1 ? GROUP_ORDER.length : i;
  };
  return [...(agents || [])].sort((a, b) => {
    const byGroup = rank(a?.group) - rank(b?.group);
    if (byGroup !== 0) return byGroup;
    return String(a?.name ?? '').localeCompare(String(b?.name ?? ''));
  });
}

// needs: the `needs` block of one agent in GET /api/ops/state.
export function describeNeeds(needs) {
  const n = needs || {};
  const suffering = n.suffering ? ` · ${n.suffering}` : '';
  return `food ${percent(n.hunger)} · water ${percent(n.thirst)} · rest ${percent(n.energy)} · carrying ${
    n.food ?? 0
  }${suffering}`;
}

// values: whatever the form holds. Numbers and numeric strings are accepted; unknown keys are dropped;
// absent (undefined or null) keys are left out of `clean`.
export function validateSpeeds(values) {
  const errors = [];
  const clean = {};
  const src = values && typeof values === 'object' ? values : {};

  for (const key of SPEED_KEYS) {
    const raw = src[key];
    if (raw === undefined || raw === null) continue;
    const num = typeof raw === 'string' ? (raw.trim() === '' ? NaN : Number(raw)) : raw;
    if (key === 'foodRestore') {
      if (typeof num === 'number' && Number.isFinite(num) && num > 0 && num <= 1) {
        clean[key] = num;
      } else {
        errors.push('foodRestore must be a fraction above 0 and at most 1');
      }
    } else if (typeof num === 'number' && Number.isFinite(num) && num >= MIN_EMPTY_SECONDS) {
      clean[key] = num;
    } else {
      errors.push(`${key} must be a number of at least ${MIN_EMPTY_SECONDS} seconds`);
    }
  }
  return { ok: errors.length === 0, errors, clean };
}

// The HTTP request for one control. Throws on an unknown kind.
export function buildPost(kind, value) {
  switch (kind) {
    case 'pause':
      return { path: '/api/ops/pause', body: { paused: !!value } };
    case 'preset':
      return { path: '/api/ops/preset', body: { preset: value } };
    case 'mission':
      return { path: '/api/ops/mission', body: { name: value.name, text: value.text } };
    case 'context':
      return { path: '/api/ops/context', body: { text: value } };
    case 'speeds':
      return { path: '/api/ops/speeds', body: validateSpeeds(value).clean };
    case 'limit':
      return { path: '/api/ops/spend-limit', body: { usd: Number(value) } };
    default:
      throw new Error('unknown ops action');
  }
}
