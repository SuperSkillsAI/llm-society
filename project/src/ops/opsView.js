// The operator page (/ops.html): plain DOM, no framework. Everything is built with createElement and
// textContent only, so names and mission text from the server cannot inject markup.
//
// Layout: top bar (pause, presets, spend), agents (one card each, with a personal map), missions,
// world context, need speeds. State is polled every 3 s, but polling pauses while a text field or
// number input has focus so typing is never overwritten. Agent cards are updated in place (created
// once per name), so a focused field keeps its focus across polls.
import { fetchState, post } from './opsApi.js';
import {
  formatUsd,
  percent,
  projectCapTime,
  groupLabel,
  sortAgents,
  describeNeeds,
  validateSpeeds,
} from './opsModel.js';
import { drawAgentMap } from './opsMap.js';

const BOUNDS = [-260, -1300, 2300, 900]; // world rectangle the maps cover, metres [x0,z0,x1,z1]
const MAP_SIZE = { width: 320, height: 220, cell: 25 };
const POLL_MS = 3000;
const PRESETS = ['lively', 'normal', 'economy'];
const SPEED_FIELDS = [
  { key: 'hungerEmptyS', label: 'Food runs out after (hours)', hours: true },
  { key: 'thirstEmptyS', label: 'Water runs out after (hours)', hours: true },
  { key: 'energyEmptyS', label: 'Rest runs out after (hours)', hours: true },
  { key: 'foodRestore', label: 'Food restored per meal (fraction, above 0 up to 1)', hours: false },
];

const CSS = `
:root { --bg:#f4f6f9; --card:#ffffff; --ink:#1b2430; --muted:#5b6674; --line:#d6dce5; --accent:#2f6fde; --bad:#c0392b; --btn:#e8edf4; --on:#2f6fde; --onink:#ffffff; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg:#0f141b; --card:#171e27; --ink:#e6ebf2; --muted:#9aa6b6; --line:#2a3440; --accent:#6aa2ff; --bad:#ff7b72; --btn:#222c38; --on:#6aa2ff; --onink:#0f141b; } }
:root[data-theme="dark"] { --bg:#0f141b; --card:#171e27; --ink:#e6ebf2; --muted:#9aa6b6; --line:#2a3440; --accent:#6aa2ff; --bad:#ff7b72; --btn:#222c38; --on:#6aa2ff; --onink:#0f141b; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.45 -apple-system, system-ui, sans-serif; overflow-x:hidden; }
.wrap { padding:16px; max-width:980px; margin:0 auto; }
h1 { font-size:18px; margin:0 0 12px; }
h2 { font-size:15px; margin:22px 0 8px; }
h3 { font-size:15px; margin:0; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px; margin-bottom:12px; min-width:0; }
.muted { color:var(--muted); font-size:13px; }
.row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.btn { min-height:40px; min-width:40px; padding:0 14px; border:1px solid var(--line); border-radius:8px; background:var(--btn); color:var(--ink); font:inherit; cursor:pointer; }
.btn.on { background:var(--on); color:var(--onink); border-color:var(--on); }
.btn.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
.btn:disabled { opacity:.5; cursor:default; }
input[type=number], textarea { min-height:40px; border:1px solid var(--line); border-radius:8px; padding:8px; background:var(--card); color:var(--ink); font:inherit; }
input[type=number] { width:140px; max-width:100%; }
textarea { width:100%; resize:vertical; }
.bar { height:10px; background:var(--btn); border-radius:5px; overflow:hidden; margin:8px 0; }
.fill { height:100%; background:var(--accent); width:0%; }
.err { color:var(--bad); }
.status { min-height:20px; margin:4px 0 0; font-size:13px; }
.cards { display:grid; grid-template-columns:repeat(auto-fill, minmax(290px, 1fr)); gap:12px; }
.pill { display:inline-block; font-size:12px; padding:2px 8px; border-radius:999px; background:var(--btn); color:var(--muted); margin-left:6px; }
.decision { border-top:1px solid var(--line); margin-top:8px; padding-top:8px; font-size:13px; }
.map { display:block; width:100%; max-width:320px; height:auto; border:1px solid var(--line); border-radius:8px; margin-top:8px; }
.speeds { display:grid; grid-template-columns:repeat(auto-fill, minmax(220px, 1fr)); gap:10px; }
.speeds label { display:flex; flex-direction:column; gap:4px; font-size:13px; color:var(--muted); }
p { margin:6px 0; }
`;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function button(label, cls, onClick) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

// Sets a field's value from the server unless the operator is editing it.
function syncField(field, value) {
  if (document.activeElement === field || field.dataset.dirty === '1') return;
  const v = value === undefined || value === null ? '' : String(value);
  if (field.value !== v) field.value = v;
}

function markDirty(field) {
  field.addEventListener('input', () => {
    field.dataset.dirty = '1';
  });
}

function typingNow() {
  const a = document.activeElement;
  return !!a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT');
}

// Keeps one DOM node per name. New items are inserted in order; existing nodes are not moved, so a
// focused field keeps focus across polls.
function keyedList(container, create) {
  const entries = new Map();
  return function sync(items, update) {
    const wanted = new Set(items.map((i) => i.name));
    for (const [name, entry] of entries) {
      if (!wanted.has(name)) {
        entry.el.remove();
        entries.delete(name);
      }
    }
    let prev = null;
    for (const item of items) {
      let entry = entries.get(item.name);
      const slot = prev ? prev.el.nextSibling : container.firstChild;
      if (!entry) {
        entry = create(item);
        entries.set(item.name, entry);
        container.insertBefore(entry.el, slot);
      } else if (slot !== entry.el) {
        container.insertBefore(entry.el, slot);
      }
      update(entry, item);
      prev = entry;
    }
  };
}

export function createOpsView(root) {
  let disposed = false;
  let state = null;
  let timer = null;
  let lastRefreshFailed = false;

  root.textContent = '';
  const style = el('style');
  style.textContent = CSS;
  root.appendChild(style);
  const wrap = el('div', 'wrap');
  root.appendChild(wrap);

  // ---- status line ----
  const status = el('div', 'status');
  status.setAttribute('role', 'status');
  function setStatus(text, isError) {
    status.textContent = text;
    status.classList.toggle('err', !!isError);
  }

  // ---- top bar: pause, presets, spend ----
  wrap.appendChild(el('h1', null, 'Operator'));
  const top = el('section', 'card');
  const controls = el('div', 'row');
  const pauseBtn = button('Pause', 'btn', () => act(() => post('pause', !state?.paused), state?.paused ? 'resumed' : 'paused'));
  controls.appendChild(pauseBtn);
  const presetBtns = {};
  for (const p of PRESETS) {
    presetBtns[p] = button(p[0].toUpperCase() + p.slice(1), 'btn', () => act(() => post('preset', p), `preset ${p}`));
    controls.appendChild(presetBtns[p]);
  }
  top.appendChild(controls);

  const spendTotals = el('div', 'muted');
  const spendBar = el('div', 'bar');
  const spendFill = el('div', 'fill');
  spendBar.appendChild(spendFill);
  const capText = el('div', 'muted');
  const limitRow = el('div', 'row');
  limitRow.style.marginTop = '8px';
  const limitInput = el('input');
  limitInput.type = 'number';
  limitInput.min = '0';
  limitInput.step = '1';
  limitInput.setAttribute('aria-label', 'Daily spend limit in dollars');
  markDirty(limitInput);
  const limitSave = button('Save limit', 'btn primary', () => {
    const usd = Number(limitInput.value);
    if (!(usd > 0)) return setStatus('The daily limit must be above $0.', true);
    act(() => post('limit', usd), `limit ${formatUsd(usd)}`, () => {
      limitInput.dataset.dirty = '0';
    });
  });
  limitRow.append(el('span', 'muted', 'Daily limit (USD)'), limitInput, limitSave);
  top.append(spendTotals, spendBar, capText, limitRow);
  wrap.appendChild(top);
  wrap.appendChild(status);

  // ---- agents ----
  wrap.appendChild(el('h2', null, 'Agents'));
  const agentsEl = el('div', 'cards');
  wrap.appendChild(agentsEl);

  const syncAgents = keyedList(agentsEl, (item) => {
    const card = el('article', 'card');
    const head = el('div', 'row');
    const name = el('h3');
    const group = el('span', 'pill');
    head.append(name, group);
    const zone = el('div', 'muted');
    const action = el('div');
    const needs = el('div');
    const home = el('div', 'muted');
    const decision = el('div', 'decision');
    const mapBtn = button('Map', 'btn', () => {
      entry.mapOpen = !entry.mapOpen;
      mapBtn.textContent = entry.mapOpen ? 'Hide map' : 'Map';
      mapWrap.hidden = !entry.mapOpen;
      if (entry.mapOpen) drawMap(entry);
    });
    const mapWrap = el('div');
    mapWrap.hidden = true;
    const canvas = document.createElement('canvas');
    canvas.className = 'map';
    canvas.width = MAP_SIZE.width;
    canvas.height = MAP_SIZE.height;
    const places = el('div', 'muted');
    mapWrap.append(canvas, places);
    card.append(head, zone, action, needs, home, decision, el('div', null), mapBtn, mapWrap);
    const entry = { el: card, name, group, zone, action, needs, home, decision, mapBtn, mapWrap, canvas, places, mapOpen: false, agent: null };
    return entry;
  });

  function drawMap(entry) {
    const a = entry.agent;
    const ctx = entry.canvas.getContext?.('2d');
    if (!ctx || !a) return;
    drawAgentMap(
      ctx,
      { cells: a.mapCells || [], position: a.position || null, places: [] },
      { ...MAP_SIZE, bounds: BOUNDS },
    );
    const known = Array.isArray(a.knownPlaces) ? a.knownPlaces : [];
    entry.places.textContent = `Known places: ${known.length ? known.join(', ') : 'none yet'}`;
  }

  function updateAgent(entry, a) {
    entry.agent = a;
    entry.name.textContent = a.name;
    entry.group.textContent = groupLabel(a.group);
    entry.zone.textContent = a.zone ? `In ${a.zone}` : 'Outside every zone';
    entry.action.textContent = `Doing: ${a.action || 'nothing in particular'}`;
    entry.needs.textContent = describeNeeds(a.needs);
    entry.home.textContent = a.home ? `Home: ${a.home.id}` : 'No home yet';
    const ld = a.lastDecision;
    if (!ld) {
      entry.decision.textContent = 'No decision yet.';
    } else {
      entry.decision.textContent = '';
      entry.decision.append(el('div', null, ld.goal || 'no goal'), el('div', 'muted', ld.reason || ''));
      entry.decision.append(el('div', 'muted', `${ld.model || ld.brain || 'model ?'} · ${formatUsd(ld.costUsd)}`));
    }
    if (entry.mapOpen) drawMap(entry);
  }

  // ---- missions ----
  wrap.appendChild(el('h2', null, 'Missions'));
  wrap.appendChild(el('p', 'muted', 'Saved missions apply from the agent’s next decision.'));
  const missionsEl = el('div', 'cards');
  wrap.appendChild(missionsEl);
  const syncMissions = keyedList(missionsEl, (item) => {
    const card = el('article', 'card');
    const name = el('h3', null, item.name);
    const ta = el('textarea');
    ta.rows = 3;
    ta.setAttribute('aria-label', `Mission for ${item.name}`);
    markDirty(ta);
    const save = button('Save mission', 'btn primary', () =>
      act(() => post('mission', { name: item.name, text: ta.value }), `mission for ${item.name}`, () => {
        ta.dataset.dirty = '0';
      }),
    );
    card.append(name, ta, el('div', null), save);
    return { el: card, ta };
  });

  // ---- world context ----
  wrap.appendChild(el('h2', null, 'World context'));
  const contextCard = el('section', 'card');
  const contextTa = el('textarea');
  contextTa.rows = 5;
  contextTa.setAttribute('aria-label', 'World context');
  markDirty(contextTa);
  const contextSave = button('Save context', 'btn primary', () =>
    act(() => post('context', contextTa.value), 'context', () => {
      contextTa.dataset.dirty = '0';
    }),
  );
  contextCard.append(contextTa, el('div', null), contextSave);
  wrap.appendChild(contextCard);

  // ---- need speeds ----
  wrap.appendChild(el('h2', null, 'Need speeds'));
  const speedsCard = el('section', 'card');
  const speedsGrid = el('div', 'speeds');
  const speedInputs = SPEED_FIELDS.map((f) => {
    const input = el('input');
    input.type = 'number';
    input.step = f.hours ? '0.1' : '0.05';
    input.min = f.hours ? '0.02' : '0.01';
    input.setAttribute('aria-label', f.label);
    markDirty(input);
    const label = el('label');
    label.append(el('span', null, f.label), input);
    speedsGrid.appendChild(label);
    return { ...f, input };
  });
  const speedErr = el('div', 'err');
  const speedSave = button('Save need speeds', 'btn primary', () => {
    const raw = {};
    for (const f of speedInputs) {
      const text = f.input.value.trim();
      if (text === '') continue;
      const num = Number(text);
      raw[f.key] = f.hours ? num * 3600 : num;
    }
    const check = validateSpeeds(raw);
    speedErr.textContent = check.ok ? '' : check.errors.join('; ');
    if (!check.ok) return setStatus('Fix the need speeds first.', true);
    act(() => post('speeds', check.clean), 'need speeds', () => {
      for (const f of speedInputs) f.input.dataset.dirty = '0';
    });
  });
  speedsCard.append(speedsGrid, speedErr, el('div', null), speedSave);
  wrap.appendChild(speedsCard);

  // ---- actions and refresh ----
  async function act(fn, doneText, onOk) {
    try {
      await fn();
      onOk?.();
      setStatus(doneText ? `${doneText}: saved` : 'saved', false);
      await refresh();
    } catch (err) {
      setStatus(err?.message || 'request failed', true);
    }
  }

  function renderSpend() {
    const sp = state.spend || {};
    const total = Number.isFinite(sp.totalUsd) ? sp.totalUsd : 0;
    const limit = Number.isFinite(sp.limitUsd) ? sp.limitUsd : 0;
    const frac = limit > 0 ? total / limit : NaN;
    spendTotals.textContent =
      `${formatUsd(total)} of ${formatUsd(limit)} today · ${sp.decisions ?? 0} decisions · ` +
      `${formatUsd(sp.ratePerHourUsd)} per hour`;
    spendFill.style.width = Number.isFinite(frac) ? percent(frac) : '0%';
    capText.textContent = projectCapTime(sp, Date.now()).text;
    syncField(limitInput, Number.isFinite(limit) && limit > 0 ? limit : '');
  }

  function render() {
    if (!state) return;
    pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
    for (const p of PRESETS) {
      const on = state.preset === p;
      presetBtns[p].classList.toggle('on', on);
      presetBtns[p].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    renderSpend();
    const agents = sortAgents(state.agents || []);
    syncAgents(agents, updateAgent);
    syncMissions(agents, (entry, a) => syncField(entry.ta, a.mission ?? ''));
    syncField(contextTa, state.context ?? '');
    const sp = state.needSpeeds || {};
    for (const f of speedInputs) {
      const v = sp[f.key];
      if (!Number.isFinite(v)) continue;
      syncField(f.input, f.hours ? Number((v / 3600).toFixed(3)) : v);
    }
  }

  async function refresh() {
    if (disposed) return;
    try {
      state = await fetchState();
      if (lastRefreshFailed) setStatus('', false);
      lastRefreshFailed = false;
      render();
    } catch (err) {
      lastRefreshFailed = true;
      setStatus(err?.message || 'could not reach the world server', true);
    }
  }

  function schedule() {
    if (disposed) return;
    timer = setTimeout(async () => {
      // Skip the fetch while the operator is typing; the next tick catches up.
      if (!typingNow()) await refresh();
      schedule();
    }, POLL_MS);
  }

  refresh();
  schedule();

  return {
    dispose() {
      disposed = true;
      clearTimeout(timer);
      root.textContent = '';
    },
  };
}
