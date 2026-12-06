// Transcript viewer DOM layer. The logic lives in model.js and api.js; this file only builds
// elements, wires the filter controls, and runs the load and live-tail loops. Entry text is always
// set as text content, never as markup, because prompts contain angle brackets.
import {
  KINDS,
  COLLAPSED_BY_DEFAULT,
  kindClass,
  summarize,
  watchUrl,
  mergeEntries,
  columnsFor,
  formatTime,
} from './model.js';
import { fetchEntries, exportUrl } from './api.js';

const PAGE_SIZE = 200;
const MAX_IN_MEMORY = 3000;
const POLL_MS = 2000;
const DEBOUNCE_MS = 300;
const NEAR_BOTTOM_PX = 80;
const MAX_SPLIT_AGENTS = 4;
const CLASS_ORDER = ['brain', 'speech', 'action', 'state', 'admin', 'event'];
const CLASS_TITLE = { brain: 'Brain', speech: 'Speech', action: 'Actions', state: 'State', admin: 'Admin', event: 'Other' };

const STYLE = `
:root {
  --bg: #f6f7f9; --fg: #1b1d22; --muted: #5f6672; --line: #d9dee6; --card: #ffffff;
  --accent: #3553d1; --err: #b42318; --code-bg: #eef1f5;
  --brain: #7a4fd1; --speech: #1f6fbf; --action: #b8561a; --state: #15805f; --admin: #a3262e; --event: #5d6470;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14161a; --fg: #e8eaee; --muted: #9aa3b2; --line: #2b303a; --card: #1d2128;
    --accent: #93a8ff; --err: #ff8a80; --code-bg: #101317;
    --brain: #b197ff; --speech: #6cb4ff; --action: #ffa566; --state: #5fd6ae; --admin: #ff8a8f; --event: #a4adba;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
#app { min-width: 0; }
.top { position: sticky; top: 0; z-index: 2; background: var(--bg); padding: 12px 16px 8px; border-bottom: 1px solid var(--line); }
.top .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
h1 { font-size: 18px; margin: 0 8px 0 0; }
.status { margin: 6px 0 0; color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.status.error { color: var(--err); }
.btn, .chip, .load-older, .field input {
  font: inherit; border: 1px solid var(--line); border-radius: 999px; background: var(--card); color: var(--fg);
}
.btn { display: inline-block; padding: 6px 12px; text-decoration: none; }
button.chip, button.btn, .load-older { cursor: pointer; padding: 4px 10px; }
.chip[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
.filters { padding: 10px 16px; border-bottom: 1px solid var(--line); display: grid; gap: 8px; }
.filters .row, .kind-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; min-width: 0; }
.label { font-weight: 600; color: var(--muted); min-width: 72px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
.field { display: flex; flex-direction: column; font-size: 12px; color: var(--muted); gap: 2px; min-width: 0; max-width: 100%; }
.field input { padding: 5px 9px; border-radius: 8px; max-width: 100%; min-width: 0; }
.field input[type="search"], .field input[type="text"] { width: 200px; }
.fields { align-items: flex-end; }
.split { font-size: 13px; display: inline-flex; align-items: center; gap: 6px; }
.feed { padding: 12px 16px 48px; display: grid; gap: 10px; min-width: 0; }
.load-older { justify-self: center; }
.list { display: grid; gap: 8px; min-width: 0; align-content: start; }
.columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: 12px; min-width: 0; }
.col { min-width: 0; }
.col h2 { font-size: 14px; margin: 0 0 6px; overflow-wrap: anywhere; }
.card { background: var(--card); border: 1px solid var(--line); border-left: 4px solid var(--event); border-radius: 8px; padding: 8px 10px; min-width: 0; }
.card.c-brain { border-left-color: var(--brain); }
.card.c-speech { border-left-color: var(--speech); }
.card.c-action { border-left-color: var(--action); }
.card.c-state { border-left-color: var(--state); }
.card.c-admin { border-left-color: var(--admin); }
.meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 12px; color: var(--muted); }
.badge { padding: 1px 8px; border-radius: 999px; color: #fff; background: var(--event); font-weight: 600; overflow-wrap: anywhere; }
.badge.b-brain { background: var(--brain); }
.badge.b-speech { background: var(--speech); }
.badge.b-action { background: var(--action); }
.badge.b-state { background: var(--state); }
.badge.b-admin { background: var(--admin); }
.who { font-weight: 600; color: var(--fg); overflow-wrap: anywhere; }
.summary { margin: 4px 0; overflow-wrap: anywhere; }
.actions { display: flex; gap: 12px; align-items: center; }
.watch { font-size: 13px; color: var(--accent); text-decoration: none; font-weight: 600; }
details summary { cursor: pointer; color: var(--muted); font-size: 12px; margin-top: 4px; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 0; padding: 8px; background: var(--code-bg); border-radius: 6px; font: 12px/1.4 ui-monospace, Menlo, Consolas, monospace; max-width: 100%; }
.empty, .hint { color: var(--muted); margin: 8px 0; }
button:focus-visible, a:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

function el(tag, props = {}, kids = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'text') node.textContent = String(value);
    else if (key === 'class') node.className = value;
    else if (key === 'on') {
      for (const [type, fn] of Object.entries(value)) node.addEventListener(type, fn);
    } else node.setAttribute(key, String(value));
  }
  for (const kid of kids) if (kid) node.append(kid);
  return node;
}

function injectStyle() {
  if (document.getElementById('transcript-style')) return;
  document.head.append(el('style', { id: 'transcript-style', text: STYLE }));
}

function toggleIn(list, value) {
  const at = list.indexOf(value);
  if (at >= 0) list.splice(at, 1);
  else list.push(value);
}

function chip(label, onClick, extraClass = '') {
  return el('button', {
    type: 'button',
    class: `chip ${extraClass}`.trim(),
    'aria-pressed': 'false',
    text: label,
    on: { click: onClick },
  });
}

function labeled(text, control) {
  return el('label', { class: 'field' }, [el('span', { text }), control]);
}

// datetime-local value -> epoch ms; empty or invalid -> null.
function parseLocal(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function buildCard(entry) {
  const cls = kindClass(entry.kind);
  const body = el('details', {}, [
    el('summary', { text: 'Details' }),
    el('pre', { text: String(entry.text ?? '') }),
    el('pre', { text: JSON.stringify(entry.data ?? {}, null, 2) }),
  ]);
  body.open = !COLLAPSED_BY_DEFAULT.includes(entry.kind);
  return el('article', { class: `card c-${cls}` }, [
    el('header', { class: 'meta' }, [
      el('time', { text: formatTime(entry.t) }),
      el('span', { class: `badge b-${cls}`, text: entry.kind }),
      el('span', { class: 'who', text: entry.agent ?? 'world' }),
    ]),
    el('p', { class: 'summary', text: summarize(entry) }),
    el('div', { class: 'actions' }, [
      el('a', { class: 'watch', href: watchUrl(entry), target: '_blank', rel: 'noopener', text: '▶ Watch' }),
    ]),
    body,
  ]);
}

// Keep only the newest entries; the oldest are dropped from memory (the server still has them).
function capEntries(list) {
  return list.length > MAX_IN_MEMORY ? list.slice(list.length - MAX_IN_MEMORY) : list;
}

function isNearBottom() {
  return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - NEAR_BOTTOM_PX;
}

function scrollToEnd() {
  window.scrollTo(0, document.documentElement.scrollHeight);
}

// Builds the viewer inside root. Returns { dispose() } that stops timers and empties root.
export function createTranscriptView(root) {
  injectStyle();

  const filters = {
    agents: [],
    kinds: [],
    place: '',
    from: null,
    to: null,
    text: '',
    after: null,
    before: null,
  };
  const seenAgents = new Set();
  const cards = new Map(); // entry id -> card element, reused between renders
  const kindButtons = new Map();
  const debounceTimers = new Map();
  let entries = []; // ascending by t, then id
  let hasOlder = false;
  let generation = 0; // bumped on every filter change; late responses from older generations are dropped
  let polling = false;
  let live = false;
  let liveTimer = null;
  let disposed = false;

  // ---- top bar ----
  const status = el('p', { class: 'status', role: 'status' });
  const liveButton = el('button', {
    type: 'button',
    class: 'btn',
    'aria-pressed': 'false',
    text: 'Live tail',
    on: { click: () => toggleLive() },
  });
  const exportText = el('a', { class: 'btn', text: 'Export text' });
  const exportJson = el('a', { class: 'btn', text: 'Export JSON' });
  const top = el('header', { class: 'top' }, [
    el('div', { class: 'row' }, [el('h1', { text: 'Transcript' }), liveButton, exportText, exportJson]),
    status,
  ]);

  // ---- filter panel ----
  const agentChips = el('div', { class: 'chips', role: 'group', 'aria-label': 'Agents' });
  const kindRows = CLASS_ORDER.map((cls) =>
    el('div', { class: 'kind-row' }, [
      el('span', { class: 'label', text: CLASS_TITLE[cls] }),
      ...KINDS.filter((kind) => kindClass(kind) === cls).map((kind) => {
        const button = chip(kind, () => {
          toggleIn(filters.kinds, kind);
          onFilterChange();
        }, `k-${cls}`);
        kindButtons.set(kind, button);
        return button;
      }),
    ]),
  );

  const placeInput = el('input', { type: 'search', placeholder: 'e.g. Meridian City', 'aria-label': 'Place' });
  const fromInput = el('input', { type: 'datetime-local', 'aria-label': 'From time' });
  const toInput = el('input', { type: 'datetime-local', 'aria-label': 'To time' });
  const searchInput = el('input', { type: 'search', placeholder: 'Search text', 'aria-label': 'Search text' });
  const splitCheck = el('input', { type: 'checkbox', 'aria-label': 'Split view' });

  placeInput.addEventListener('input', () =>
    debounce('place', () => {
      filters.place = placeInput.value.trim();
      onFilterChange();
    }),
  );
  searchInput.addEventListener('input', () =>
    debounce('text', () => {
      filters.text = searchInput.value.trim();
      onFilterChange();
    }),
  );
  fromInput.addEventListener('change', () => {
    filters.from = parseLocal(fromInput.value);
    onFilterChange();
  });
  toInput.addEventListener('change', () => {
    filters.to = parseLocal(toInput.value);
    onFilterChange();
  });
  splitCheck.addEventListener('change', () => render({}));

  const filterPanel = el('section', { class: 'filters' }, [
    el('div', { class: 'row' }, [el('span', { class: 'label', text: 'Agents' }), agentChips]),
    ...kindRows,
    el('div', { class: 'row fields' }, [
      labeled('Place', placeInput),
      labeled('From', fromInput),
      labeled('To', toInput),
      labeled('Search', searchInput),
      el('label', { class: 'split' }, [splitCheck, el('span', { text: 'Split view' })]),
    ]),
  ]);

  const feed = el('section', { class: 'feed' });
  root.replaceChildren(top, filterPanel, feed);

  // ---- helpers ----
  function debounce(key, fn) {
    clearTimeout(debounceTimers.get(key));
    debounceTimers.set(key, setTimeout(fn, DEBOUNCE_MS));
  }

  function setStatus(text, isError = false) {
    status.textContent = `${text}${live ? ' · live tail on' : ''}`;
    status.classList.toggle('error', isError);
  }

  function rememberAgents(list) {
    for (const entry of list) if (entry.agent) seenAgents.add(entry.agent);
  }

  function syncFilterChrome() {
    for (const [kind, button] of kindButtons) {
      button.setAttribute('aria-pressed', String(filters.kinds.includes(kind)));
    }
    const names = [...seenAgents];
    for (const name of filters.agents) if (!seenAgents.has(name)) names.push(name);
    names.sort((a, b) => a.localeCompare(b));
    agentChips.replaceChildren(
      ...names.map((name) => {
        const button = chip(name, () => {
          toggleIn(filters.agents, name);
          onFilterChange();
        }, 'agent');
        button.setAttribute('aria-pressed', String(filters.agents.includes(name)));
        return button;
      }),
    );
    const exportFilters = { ...filters, order: 'asc' };
    exportText.href = exportUrl(exportFilters, 'text');
    exportJson.href = exportUrl(exportFilters, 'json');
  }

  // ---- loading ----
  function onFilterChange() {
    syncFilterChrome();
    reload();
  }

  async function reload() {
    const gen = ++generation;
    setStatus('Loading…');
    try {
      const { entries: got, next } = await fetchEntries({ ...filters, limit: PAGE_SIZE, order: 'desc' });
      if (gen !== generation || disposed) return;
      rememberAgents(got);
      entries = capEntries(mergeEntries([], got));
      hasOlder = next !== null;
      render({ toEnd: true });
      setStatus(`${entries.length} entries loaded`);
    } catch (err) {
      if (gen !== generation || disposed) return;
      entries = [];
      hasOlder = false;
      render({});
      setStatus(err.message, true);
    }
  }

  async function loadOlder(button) {
    if (entries.length === 0) return;
    const gen = generation;
    const oldestId = entries.reduce((min, e) => Math.min(min, e.id), Infinity);
    const heightBefore = document.documentElement.scrollHeight;
    button.disabled = true;
    setStatus('Loading older entries…');
    try {
      const { entries: got, next } = await fetchEntries({
        ...filters,
        before: oldestId,
        limit: PAGE_SIZE,
        order: 'desc',
      });
      if (gen !== generation || disposed) return;
      rememberAgents(got);
      entries = capEntries(mergeEntries(entries, got));
      hasOlder = next !== null;
      render({});
      // Keep the reader where they were: the new entries are added above them.
      window.scrollBy(0, document.documentElement.scrollHeight - heightBefore);
      setStatus(`${entries.length} entries loaded`);
    } catch (err) {
      if (gen !== generation || disposed) return;
      setStatus(err.message, true);
    } finally {
      button.disabled = false;
    }
  }

  function toggleLive() {
    live = !live;
    liveButton.setAttribute('aria-pressed', String(live));
    if (live) {
      liveTimer = setInterval(pollOnce, POLL_MS);
      pollOnce();
    } else {
      clearInterval(liveTimer);
      liveTimer = null;
    }
    setStatus(`${entries.length} entries loaded`);
  }

  async function pollOnce() {
    if (polling || disposed) return;
    polling = true;
    const gen = generation;
    try {
      const newestId = entries.reduce((max, e) => Math.max(max, e.id), 0);
      const query = entries.length
        ? { ...filters, after: newestId, limit: PAGE_SIZE, order: 'asc' }
        : { ...filters, limit: PAGE_SIZE, order: 'desc' };
      const { entries: got } = await fetchEntries(query);
      if (gen !== generation || disposed || got.length === 0) return;
      const nearEnd = isNearBottom();
      rememberAgents(got);
      entries = capEntries(mergeEntries(entries, got));
      render({});
      if (nearEnd) scrollToEnd();
      setStatus(`${entries.length} entries loaded`);
    } catch (err) {
      if (gen === generation && !disposed) setStatus(err.message, true);
    } finally {
      polling = false;
    }
  }

  // ---- rendering ----
  function column(name, list, cardFor) {
    return el('section', { class: 'col' }, [
      el('h2', { text: `${name} (${list.length})` }),
      el('div', { class: 'list' }, list.map(cardFor)),
    ]);
  }

  function render({ toEnd = false }) {
    const shown = new Set();
    const cardFor = (entry) => {
      shown.add(entry.id);
      let card = cards.get(entry.id);
      if (!card) {
        card = buildCard(entry);
        cards.set(entry.id, card);
      }
      return card;
    };

    const children = [];
    if (hasOlder) {
      children.push(
        el('button', {
          type: 'button',
          class: 'load-older',
          text: 'Load older',
          on: { click: (ev) => loadOlder(ev.currentTarget) },
        }),
      );
    }

    const splitOn = splitCheck.checked && filters.agents.length >= 2;
    if (entries.length === 0) {
      children.push(el('p', { class: 'empty', text: 'No entries for these filters yet.' }));
    }
    if (splitOn) {
      const agents = filters.agents.slice(0, MAX_SPLIT_AGENTS);
      const columns = columnsFor(entries, agents);
      const cols = agents.map((name) => column(name, columns[name], cardFor));
      if (columns.world.length > 0) cols.push(column('world', columns.world, cardFor));
      children.push(el('div', { class: 'columns' }, cols));
    } else {
      if (splitCheck.checked) {
        children.push(el('p', { class: 'hint', text: 'Select 2 to 4 agents in the filters to compare them side by side.' }));
      }
      children.push(el('div', { class: 'list' }, entries.map(cardFor)));
    }

    for (const id of [...cards.keys()]) if (!shown.has(id)) cards.delete(id);
    feed.replaceChildren(...children);
    syncFilterChrome();
    if (toEnd) scrollToEnd();
  }

  // Start: fill the filter chrome and load the newest page.
  syncFilterChrome();
  reload();

  return {
    dispose() {
      disposed = true;
      generation++;
      clearInterval(liveTimer);
      for (const timer of debounceTimers.values()) clearTimeout(timer);
      debounceTimers.clear();
      cards.clear();
      root.replaceChildren();
    },
  };
}
