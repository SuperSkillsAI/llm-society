// Event and speech index over the recorded frames: a flat, time-sorted list the replay UI can search.
// Pure: no DOM, no THREE.

// Builds one list entry per recorded world event (`e`) and per spoken line (`c`), in time order.
export function buildEventIndex(frames) {
  const out = [];
  for (const f of frames || []) {
    for (const item of f.e || []) {
      out.push({
        t: item.t ?? f.t,
        kind: 'event',
        type: item.type,
        agent: item.agent ?? item.actor ?? null,
        text: item.text ?? item.detail ?? '',
        to: item.to ?? null,
        data: item,
      });
    }
    for (const c of f.c || []) {
      out.push({
        t: f.t,
        kind: 'speech',
        type: 'say',
        agent: c.agent ?? null,
        text: c.text ?? '',
        to: c.to ?? null,
        data: c,
      });
    }
  }
  // Array sort is stable, so entries with the same time keep their recorded order.
  out.sort((a, b) => a.t - b.t);
  return out;
}

// A filter field that is undefined or null is ignored. Text matching is a case-insensitive substring.
function matches(entry, filter = {}) {
  if (filter.type != null && entry.type !== filter.type) return false;
  if (filter.agent != null && entry.agent !== filter.agent) return false;
  if (filter.text != null) {
    const needle = String(filter.text).toLowerCase();
    if (!String(entry.text).toLowerCase().includes(needle)) return false;
  }
  if (filter.fromT != null && entry.t < filter.fromT) return false;
  if (filter.toT != null && entry.t > filter.toT) return false;
  return true;
}

export function searchEvents(index, filter = {}) {
  return (index || []).filter((entry) => matches(entry, filter));
}

// The first match strictly after t (direction 1) or strictly before t (direction -1), or null.
export function nextEvent(index, t, direction = 1, filter = {}) {
  const list = index || [];
  if (direction >= 0) {
    for (const entry of list) {
      if (entry.t > t && matches(entry, filter)) return entry;
    }
    return null;
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (entry.t < t && matches(entry, filter)) return entry;
  }
  return null;
}
