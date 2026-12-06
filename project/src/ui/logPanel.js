// Two live logs on the left of the screen: what each agent chose to do (left column), and next to it
// what was said and who heard it (right column). Fed by the server's 'decision' and 'say' messages
// (routeWorldMessages in world/worldView.js). The formatting is pure (no DOM) so viewer tests cover it;
// createLogPanel is the DOM part.

export const MAX_LOG_ENTRIES = 300;

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatClock(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function shortValue(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);
  if (typeof v === 'string') return v.length > 40 ? `${v.slice(0, 40)}…` : v;
  if (v && typeof v === 'object') return JSON.stringify(v).slice(0, 40);
  return String(v);
}

// { x: -2.5, z: -50 } -> "x -2.5, z -50"
export function formatArgs(args) {
  if (!args || typeof args !== 'object') return '';
  return Object.entries(args).map(([k, v]) => `${k} ${shortValue(v)}`).join(', ');
}

// A decision message -> { time, agent, text, reason, backup }
export function formatAction(msg, now = Date.now()) {
  const args = formatArgs(msg?.args);
  return {
    time: formatClock(now),
    agent: String(msg?.agent ?? '?'),
    text: `${msg?.goal ?? '?'}${args ? ` (${args})` : ''}`,
    reason: msg?.reason ? String(msg.reason) : '',
    backup: msg?.brain === 'stub',
  };
}

// A say message -> { time, agent, text, to, heard }
//   heard: "heard by Circe, Apollo", "heard by nobody", or '' when the server did not say.
export function formatSpeech(msg, now = Date.now()) {
  let heard = '';
  if (Array.isArray(msg?.heardBy)) heard = msg.heardBy.length ? `heard by ${msg.heardBy.join(', ')}` : 'heard by nobody';
  return {
    time: formatClock(now),
    agent: String(msg?.agent ?? '?'),
    text: String(msg?.text ?? ''),
    to: msg?.to ? String(msg.to) : null,
    heard,
  };
}

// Stable colour per name, so each agent is easy to follow down the log.
export function colorFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h}, 70%, 72%)`;
}

const PANE_CSS =
  'flex:1 1 0;min-width:0;display:flex;flex-direction:column;background:rgba(10,12,16,.72);' +
  'border:1px solid rgba(255,255,255,.14);border-radius:8px;overflow:hidden;pointer-events:auto;';
const HEAD_CSS =
  'padding:6px 10px;font:600 11px -apple-system,Segoe UI,sans-serif;letter-spacing:.06em;text-transform:uppercase;' +
  'color:#cfd6e4;border-bottom:1px solid rgba(255,255,255,.12);';
const BODY_CSS = 'flex:1 1 auto;overflow-y:auto;padding:6px 10px;font:12px/1.4 -apple-system,Segoe UI,sans-serif;color:#e8ecf4;';

export function createLogPanel({ parent = typeof document !== 'undefined' ? document.body : null } = {}) {
  if (!parent || typeof document === 'undefined') {
    return { pushDecision() {}, pushSay() {}, dispose() {} };
  }

  const root = document.createElement('div');
  root.style.cssText =
    'position:fixed;left:16px;top:104px;bottom:24px;width:min(640px,58vw);display:flex;gap:8px;' +
    'z-index:20;pointer-events:none;';
  const toggle = document.createElement('button');
  toggle.textContent = 'Hide logs';
  toggle.style.cssText =
    'position:fixed;left:16px;top:72px;z-index:21;font:11px -apple-system,Segoe UI,sans-serif;color:#cfd6e4;' +
    'background:rgba(10,12,16,.72);border:1px solid rgba(255,255,255,.14);border-radius:6px;padding:3px 9px;cursor:pointer;';
  toggle.addEventListener('click', () => {
    const hidden = root.style.display === 'none';
    root.style.display = hidden ? 'flex' : 'none';
    toggle.textContent = hidden ? 'Hide logs' : 'Show logs';
  });

  function makePane(title) {
    const pane = document.createElement('div');
    pane.style.cssText = PANE_CSS;
    const head = document.createElement('div');
    head.style.cssText = HEAD_CSS;
    head.textContent = title;
    const body = document.createElement('div');
    body.style.cssText = BODY_CSS;
    pane.append(head, body);
    root.appendChild(pane);
    return body;
  }
  const actionsBody = makePane('What they do');
  const speechBody = makePane('What is said, and who heard');
  parent.append(root, toggle);

  function add(body, build) {
    // Keep following the newest line only if the reader was already at the bottom.
    const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
    const row = document.createElement('div');
    row.style.cssText = 'padding:4px 0;border-bottom:1px solid rgba(255,255,255,.07);';
    build(row);
    body.appendChild(row);
    while (body.children.length > MAX_LOG_ENTRIES) body.removeChild(body.firstChild);
    if (atBottom) body.scrollTop = body.scrollHeight;
  }

  function span(text, css) {
    const el = document.createElement('span');
    el.textContent = text;
    if (css) el.style.cssText = css;
    return el;
  }
  function line(...kids) {
    const el = document.createElement('div');
    el.append(...kids);
    return el;
  }

  return {
    pushDecision(msg) {
      const e = formatAction(msg);
      add(actionsBody, (row) => {
        row.appendChild(line(
          span(e.time, 'color:#8b94a7;font-size:11px;margin-right:6px;'),
          span(e.agent, `font-weight:600;color:${colorFor(e.agent)};margin-right:6px;`),
          span(e.text),
          ...(e.backup ? [span(' · backup brain', 'color:#e0a35c;font-size:11px;')] : []),
        ));
        if (e.reason) row.appendChild(line(span(e.reason, 'color:#9aa3b5;font-size:11px;')));
      });
    },
    pushSay(msg) {
      const e = formatSpeech(msg);
      add(speechBody, (row) => {
        row.appendChild(line(
          span(e.time, 'color:#8b94a7;font-size:11px;margin-right:6px;'),
          span(e.agent, `font-weight:600;color:${colorFor(e.agent)};`),
          ...(e.to ? [span(` → ${e.to}`, 'color:#8b94a7;')] : []),
        ));
        row.appendChild(line(span(`“${e.text}”`)));
        if (e.heard) row.appendChild(line(span(e.heard, `font-size:11px;color:${e.heard.endsWith('nobody') ? '#e0a35c' : '#7fd0a0'};`)));
      });
    },
    dispose() {
      root.remove();
      toggle.remove();
    },
  };
}
