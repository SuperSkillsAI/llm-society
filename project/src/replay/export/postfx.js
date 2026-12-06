// Post effects for exported frames: letterbox bars, captions, canvas overlays and depth-of-field numbers.
// The drawing helpers take a 2D context and plain numbers, so they can be tested with a recording fake.
// No THREE import here: the DOF numbers feed a BokehPass in the browser.

import { needBars, thoughtText } from '../../ghost/overlayModel.js';

const SPEECH_KEEP_MS = 10000;
const HEAD_OFFSET_M = 2.1;     // name and bars sit this far above the feet
const DOF_HEAD_OFFSET_M = 1.45; // focus point for depth of field
const DOF_MAX_BLUR = 0.012;
const DOF_BASE_APERTURE = 0.00008;
const DOF_BASE_F = 2.8;

// Bar heights (pixels) for a letterbox ratio such as 2.39. Null, or a ratio not wider than the frame, gives no bars.
export function letterboxRects(width, height, ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return { top: 0, bottom: 0 };
  if (ratio <= width / height) return { top: 0, bottom: 0 };
  const visibleHeight = width / ratio;
  const bar = 2 * Math.round((height - visibleHeight) / 4); // half the spare height, rounded to an even integer
  return { top: bar, bottom: bar };
}

export function drawLetterbox(ctx, width, height, ratio) {
  const rects = letterboxRects(width, height, ratio);
  ctx.fillStyle = '#000';
  if (rects.top > 0) ctx.fillRect(0, 0, width, rects.top);
  if (rects.bottom > 0) ctx.fillRect(0, height - rects.bottom, width, rects.bottom);
  return rects;
}

// Splits text into lines no wider than maxWidth px (measured with ctx, or estimated when the context can't
// measure). Never drops words: a word longer than a line gets a line of its own.
export function wrapText(ctx, text, maxWidth, fontPx) {
  const width = (s) => {
    const m = typeof ctx.measureText === 'function' ? ctx.measureText(s) : null;
    return m && Number.isFinite(m.width) ? m.width : s.length * fontPx * 0.55;
  };
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (line && width(next) > maxWidth) { lines.push(line); line = w; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

// The newest speech items that are still on screen at tMs (shown for holdMs), oldest first, at most maxLines.
export function captionLines(speechItems, tMs, { holdMs = 4000, maxLines = 3 } = {}) {
  const active = (speechItems || [])
    .filter((s) => s.t <= tMs && tMs < s.t + holdMs)
    .slice()
    .sort((a, b) => a.t - b.t); // stable: equal times keep their input order
  return active.slice(-maxLines).map((s) => `${s.agent}: ${s.text}`);
}

// Adds this sample's speech to the rolling list. Items with no time get tMs; items older than 10 s are dropped.
// Does not change prevList.
export function collectSpeech(prevList, sampleSpeech, tMs) {
  const added = (sampleSpeech || []).map((s) => ({ ...s, t: s.t == null ? tMs : s.t }));
  return [...(prevList || []), ...added].filter((s) => s.t >= tMs - SPEECH_KEEP_MS);
}

// White captions, centred, stacked upward from bottomMargin. The default clears the letterbox bar plus 5% of the height.
export function drawCaptions(ctx, lines, width, height, { bottomMargin, letterbox = null } = {}) {
  if (!lines || lines.length === 0) return;
  const fontPx = Math.round(height * 0.032);
  const margin = bottomMargin ?? letterboxRects(width, height, letterbox).bottom + height * 0.05;
  const gap = Math.round(fontPx * 1.25);
  ctx.font = `${fontPx}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#000';
  ctx.fillStyle = '#fff';
  // Each caption wraps onto as many rows as it needs; the rows stack upward from the bottom margin.
  const rows = lines.flatMap((text) => wrapText(ctx, text, width * 0.8, fontPx));
  rows.forEach((text, i) => {
    const y = height - margin - (rows.length - 1 - i) * gap;
    ctx.strokeText(text, width / 2, y);
    ctx.fillText(text, width / 2, y);
  });
}

// Name tags, need bars and thought captions above each visible agent's head.
// agents: getAgents() output. project(x, y, z) -> { x, y, visible } in canvas pixels. settings: { names, needs, thoughts }.
// thoughts: { [name]: decision-like object or string }. Returns how many agents were on screen.
export function drawOverlays(ctx, { agents, project, settings, thoughts = {} }, { width, height }) {
  const on = settings || {};
  const nameFont = Math.round(height * 0.02);
  const thoughtFont = Math.round(height * 0.016);
  const barW = 0.045 * height;
  const barH = 0.006 * height;
  let drawn = 0;

  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#000';
  ctx.fillStyle = '#fff';

  for (const agent of agents || []) {
    const head = project(agent.x, agent.y + HEAD_OFFSET_M, agent.z);
    if (!head || !head.visible) continue;
    drawn++;

    if (on.thoughts) {
      const raw = thoughts ? thoughts[agent.name] : undefined;
      const text = raw ? thoughtText(typeof raw === 'string' ? { reason: raw } : raw) : '';
      if (text) {
        // The whole thought, wrapped into rows that stack upward above the name.
        ctx.font = `${thoughtFont}px sans-serif`;
        const rows = wrapText(ctx, text, Math.max(240, width * 0.3), thoughtFont);
        const rowGap = Math.round(thoughtFont * 1.2);
        rows.forEach((row, i) => {
          const y = head.y - nameFont - 4 - (rows.length - 1 - i) * rowGap;
          ctx.strokeText(row, head.x, y);
          ctx.fillText(row, head.x, y);
        });
      }
    }

    if (on.names) {
      ctx.font = `${nameFont}px sans-serif`;
      ctx.strokeText(agent.name, head.x, head.y);
      ctx.fillText(agent.name, head.x, head.y);
    }

    if (on.needs && agent.needs) {
      const left = head.x - barW / 2;
      needBars(agent.needs).forEach((bar, i) => {
        const top = head.y + 4 + i * (barH + 4);
        ctx.fillStyle = '#333';
        ctx.fillRect(left, top, barW, barH);
        ctx.fillStyle = bar.color;
        ctx.fillRect(left, top, barW * bar.fraction, barH);
      });
      ctx.fillStyle = '#fff';
    }
  }
  return drawn;
}

function asVec(p) {
  return Array.isArray(p) ? { x: p[0], y: p[1], z: p[2] } : p;
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

// Depth-of-field numbers for the BokehPass. focus is the distance to the focus agent's head when it is on
// screen, else to the look-at target. aperture scales with 1/f-number: f/1.4 doubles it, f/5.6 halves it.
export function dofParams({ dof, agents, pose }) {
  const enabled = !!(dof && dof.enabled);
  const f = dof && typeof dof.aperture === 'number' && dof.aperture > 0 ? dof.aperture : DOF_BASE_F;
  const aperture = DOF_BASE_APERTURE * (DOF_BASE_F / f);
  const from = asVec(pose.position);
  const focusAgent = dof && dof.focusAgent ? (agents || []).find((a) => a.name === dof.focusAgent) : null;
  const focus = focusAgent
    ? dist(from, { x: focusAgent.x, y: focusAgent.y + DOF_HEAD_OFFSET_M, z: focusAgent.z })
    : dist(from, asVec(pose.target));
  return { enabled, focus, aperture, maxblur: DOF_MAX_BLUR };
}
