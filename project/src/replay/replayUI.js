// Player controls for the replay: a bar fixed to the bottom of the page. Plain DOM, one injected <style>,
// light and dark through prefers-color-scheme, phone-friendly. Every label is set with textContent, never as
// raw markup. All decisions live in replayController.js; this file only shows the snapshot and forwards clicks.

const SPEED_OPTIONS = [0.25, 0.5, 1, 2, 5, 10, 30, 60];
const SPEED_LABELS = ['0.25×', '0.5×', '1×', '2×', '5×', '10×', '30×', '60×'];
const RIG_BUTTONS = [
  ['free', 'Free'],
  ['follow', 'Follow'],
  ['shoulder', 'Shoulder'],
  ['orbit', 'Orbit'],
  ['tripod', 'Tripod'],
  ['pov', 'POV'],
  ['drone', 'Drone'],
];
const SEARCH_DEBOUNCE_MS = 300;
const STYLE_ID = 'replay-ui-style';

const CSS = `
:root {
  --rp-bg: rgba(255, 255, 255, 0.94);
  --rp-fg: #161616;
  --rp-muted: #6b6b6b;
  --rp-border: rgba(0, 0, 0, 0.14);
  --rp-accent: #2f6fdb;
  --rp-live: #d6302a;
  --rp-error: #b3261e;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --rp-bg: rgba(20, 20, 24, 0.94);
    --rp-fg: #ededf0;
    --rp-muted: #9a9aa3;
    --rp-border: rgba(255, 255, 255, 0.16);
    --rp-accent: #6ea2ff;
    --rp-live: #ff6b63;
    --rp-error: #ff8a80;
  }
}
:root[data-theme="dark"] {
  --rp-bg: rgba(20, 20, 24, 0.94);
  --rp-fg: #ededf0;
  --rp-muted: #9a9aa3;
  --rp-border: rgba(255, 255, 255, 0.16);
  --rp-accent: #6ea2ff;
  --rp-live: #ff6b63;
  --rp-error: #ff8a80;
}
.rp-bar {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 20;
  box-sizing: border-box; padding: 8px 12px calc(8px + env(safe-area-inset-bottom));
  background: var(--rp-bg); color: var(--rp-fg); border-top: 1px solid var(--rp-border);
  font: 14px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
  display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center;
  max-height: 48vh; overflow-y: auto;
}
.rp-bar * { box-sizing: border-box; }
.rp-bar button, .rp-bar select, .rp-bar input[type="text"] {
  min-height: 36px; font: inherit; color: inherit;
  background: transparent; border: 1px solid var(--rp-border); border-radius: 8px; padding: 4px 9px;
}
.rp-bar button { cursor: pointer; min-width: 36px; }
.rp-bar button:disabled { opacity: 0.4; cursor: default; }
.rp-bar button.rp-on { background: var(--rp-accent); border-color: var(--rp-accent); color: #fff; }
.rp-bar button.rp-live-on { background: var(--rp-live); border-color: var(--rp-live); color: #fff; }
.rp-bar input[type="range"] { flex: 1 1 180px; min-width: 120px; accent-color: var(--rp-accent); }
.rp-bar input[type="text"] { flex: 1 1 140px; min-width: 110px; }
.rp-bar .rp-time { font-variant-numeric: tabular-nums; white-space: nowrap; min-width: 9.5em; }
.rp-bar .rp-group { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.rp-bar .rp-muted { color: var(--rp-muted); font-size: 13px; }
.rp-bar .rp-error { color: var(--rp-error); width: 100%; font-size: 13px; }
.rp-bar .rp-error[hidden] { display: none; }
@media (max-width: 600px) {
  .rp-bar { gap: 6px; padding-left: 8px; padding-right: 8px; }
  .rp-bar .rp-group { flex: 1 1 100%; }
}
`;

// HH:MM:SS in UTC, the clock the transcript and the replay frames use.
export function formatTime(t) {
  if (typeof t !== 'number' || !Number.isFinite(t)) return '--:--:--';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toISOString().slice(11, 19) + ' UTC';
}

function makeEl(doc, tag, props = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child);
  return node;
}

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return null;
  const style = makeEl(doc, 'style', { id: STYLE_ID });
  style.textContent = CSS;
  doc.head.append(style);
  return style;
}

function describeEntry(entry) {
  const who = entry.agent ? `${entry.agent} ` : '';
  const what = entry.kind === 'speech' ? 'says' : entry.type;
  return `${formatTime(entry.t)}  ${who}${what}: ${entry.text}`.trim();
}

export function createReplayUI({ root, controller, onFrame = () => {} }) {
  if (!root || !controller) throw new Error('createReplayUI needs a root element and a controller');
  const doc = root.ownerDocument || globalThis.document;
  const styleEl = ensureStyle(doc);

  let scrubbing = false;
  let agentKey = null;
  let searchTimer = null;
  let disposed = false;

  const playBtn = makeEl(doc, 'button', { type: 'button', 'aria-label': 'Play or pause', title: 'Play or pause (Space)' });
  const back = makeEl(doc, 'button', { type: 'button', 'aria-label': 'Step back one frame', title: 'Step back (,)', text: '⏮' });
  const forward = makeEl(doc, 'button', { type: 'button', 'aria-label': 'Step forward one frame', title: 'Step forward (.)', text: '⏭' });
  const timeLabel = makeEl(doc, 'span', { className: 'rp-time', text: '--:--:--' });
  const timeline = makeEl(doc, 'input', { type: 'range', step: '1000', min: '0', max: '0', value: '0', 'aria-label': 'Playhead' });
  const speedSel = makeEl(doc, 'select', { 'aria-label': 'Playback speed', title: 'Speed ([ and ])' },
    SPEED_OPTIONS.map((v, i) => makeEl(doc, 'option', { value: String(v), text: SPEED_LABELS[i] })));
  const liveBtn = makeEl(doc, 'button', { type: 'button', text: 'LIVE', title: 'Go to the live server (L)' });
  const searchInput = makeEl(doc, 'input', { type: 'text', placeholder: 'Search events and speech', 'aria-label': 'Search events', enterkeyhint: 'search' });
  const prevHit = makeEl(doc, 'button', { type: 'button', 'aria-label': 'Previous match', text: '◀' });
  const nextHit = makeEl(doc, 'button', { type: 'button', 'aria-label': 'Next match', text: '▶' });
  const searchCount = makeEl(doc, 'span', { className: 'rp-muted' });
  const hitText = makeEl(doc, 'span', { className: 'rp-muted' });
  const rigButtons = new Map(RIG_BUTTONS.map(([kind, label]) => [kind, makeEl(doc, 'button', { type: 'button', text: label })]));
  const agentSel = makeEl(doc, 'select', { 'aria-label': 'Agent to follow' });
  const errorLine = makeEl(doc, 'div', { className: 'rp-error', role: 'alert', hidden: '' });

  const bar = makeEl(doc, 'div', { className: 'rp-bar', role: 'region', 'aria-label': 'Replay controls' }, [
    makeEl(doc, 'div', { className: 'rp-group' }, [playBtn, back, forward, speedSel, liveBtn]),
    makeEl(doc, 'div', { className: 'rp-group', style: 'flex: 1 1 260px' }, [timeline, timeLabel]),
    makeEl(doc, 'div', { className: 'rp-group' }, [searchInput, prevHit, nextHit, searchCount, hitText]),
    makeEl(doc, 'div', { className: 'rp-group' }, [
      ...rigButtons.values(),
      agentSel,
    ]),
    errorLine,
  ]);
  root.append(bar);

  // The timeline only seeks on release: dragging shows the label, and the playhead is not fought over.
  timeline.addEventListener('input', () => {
    scrubbing = true;
    timeLabel.textContent = formatTime(Number(timeline.value));
  });
  timeline.addEventListener('change', async () => {
    scrubbing = false;
    await controller.seek(Number(timeline.value));
    refresh();
  });

  playBtn.addEventListener('click', () => {
    controller.toggle();
    refresh();
  });
  back.addEventListener('click', async () => {
    await controller.stepFrame(-1);
    refresh();
  });
  forward.addEventListener('click', async () => {
    await controller.stepFrame(1);
    refresh();
  });
  speedSel.addEventListener('change', () => {
    controller.setSpeed(Number(speedSel.value));
    refresh();
  });
  liveBtn.addEventListener('click', async () => {
    await controller.goLive();
    refresh();
  });

  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, SEARCH_DEBOUNCE_MS);
  });
  function runSearch() {
    searchTimer = null;
    const text = searchInput.value.trim();
    const found = controller.search(text ? { text } : {});
    searchCount.textContent = text ? `${found.length} found` : '';
    hitText.textContent = '';
  }
  async function jump(direction) {
    const entry = await controller.jumpToEvent(direction);
    hitText.textContent = entry ? describeEntry(entry) : direction > 0 ? 'no later match' : 'no earlier match';
    refresh();
  }
  prevHit.addEventListener('click', () => jump(-1));
  nextHit.addEventListener('click', () => jump(1));

  for (const [kind, button] of rigButtons) {
    button.addEventListener('click', () => {
      controller.setRigKind(kind);
      refresh();
    });
  }
  agentSel.addEventListener('change', () => {
    controller.follow(agentSel.value || null);
    refresh();
  });

  // The index of the listed speed nearest to v, so an off-list value still steps from a sensible place.
  function nearestSpeedIndex(v) {
    let best = 0;
    for (let i = 1; i < SPEED_OPTIONS.length; i++) {
      if (Math.abs(SPEED_OPTIONS[i] - v) < Math.abs(SPEED_OPTIONS[best] - v)) best = i;
    }
    return best;
  }

  function speedStep(direction) {
    const index = nearestSpeedIndex(controller.snapshot().speed);
    const next = SPEED_OPTIONS[Math.min(SPEED_OPTIONS.length - 1, Math.max(0, index + direction))];
    controller.setSpeed(next);
    refresh();
  }

  async function onKey(event) {
    if (disposed || event.ctrlKey || event.metaKey || event.altKey) return;
    const active = doc.activeElement;
    const tag = active ? active.tagName : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (active && active.isContentEditable)) return;
    switch (event.key) {
      case ' ':
        event.preventDefault();
        controller.toggle();
        break;
      case ',':
        await controller.stepFrame(-1);
        break;
      case '.':
        await controller.stepFrame(1);
        break;
      case '[':
        speedStep(-1);
        return;
      case ']':
        speedStep(1);
        return;
      case 'l':
      case 'L':
        await controller.goLive();
        break;
      default:
        return;
    }
    refresh();
  }
  doc.addEventListener('keydown', onKey);

  // Shows a snapshot (controller.snapshot()) without rebuilding any control.
  function update(snap) {
    if (!snap) return;
    const hasRange = snap.rangeStartT !== null && snap.rangeEndT !== null && snap.rangeEndT !== undefined;
    if (hasRange) {
      timeline.min = String(snap.rangeStartT);
      timeline.max = String(snap.rangeEndT);
    }
    if (!scrubbing) {
      timeline.value = String(snap.t);
      timeLabel.textContent = formatTime(snap.t);
    }
    playBtn.textContent = snap.playing ? '⏸' : '▶';
    playBtn.setAttribute('aria-label', snap.playing ? 'Pause' : 'Play');
    if (speedSel.value !== String(snap.speed) && SPEED_OPTIONS.includes(snap.speed)) speedSel.value = String(snap.speed);
    liveBtn.classList.toggle('rp-live-on', !!snap.live);
    for (const [kind, button] of rigButtons) button.classList.toggle('rp-on', snap.rigType === kind);

    // The agent list follows the sample's names; it is rebuilt only when that list changes.
    const names = controller.agentNames();
    const key = names.join('\u0000');
    if (key !== agentKey) {
      agentKey = key;
      while (agentSel.firstChild) agentSel.removeChild(agentSel.firstChild);
      agentSel.append(makeEl(doc, 'option', { value: '', text: 'no agent' }));
      for (const name of names) agentSel.append(makeEl(doc, 'option', { value: name, text: name }));
    }
    agentSel.value = snap.followAgent && names.includes(snap.followAgent) ? snap.followAgent : '';

    errorLine.textContent = snap.error || '';
    if (snap.error) errorLine.removeAttribute('hidden');
    else errorLine.setAttribute('hidden', '');

    onFrame(snap);
  }

  function refresh() {
    update(controller.snapshot());
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(searchTimer);
    doc.removeEventListener('keydown', onKey);
    bar.remove();
    if (styleEl) styleEl.remove();
  }

  return { update, dispose };
}
