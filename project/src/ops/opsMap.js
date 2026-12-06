// Draws one agent's personal map onto a 2D canvas context. Pure drawing against whatever context it
// is given (a real CanvasRenderingContext2D in the page, a recording fake in the tests).
//
// Cells are the agent's explored 25 m squares [cx, cz]. The world rectangle `bounds` is scaled to fit
// the canvas and centred; the agent is a red dot at its position.

const BACKGROUND = '#10151c';
const CELL_FILL = 'rgba(120,180,230,0.55)';
const OUTLINE = 'rgba(255,255,255,0.35)';
const PLACE_FILL = '#f0c15a';
const AGENT_FILL = '#e5484d';

// Returns the number of explored cells drawn.
export function drawAgentMap(ctx, { cells = [], position = null, places = [] } = {}, opts = {}) {
  const { width, height, bounds, cell = 25 } = opts;
  const [x0, z0, x1, z1] = bounds;
  const spanX = Math.max(1, x1 - x0);
  const spanZ = Math.max(1, z1 - z0);
  const s = Math.min(width / spanX, height / spanZ);
  const ox = (width - spanX * s) / 2;
  const oz = (height - spanZ * s) / 2;
  const X = (x) => ox + (x - x0) * s;
  const Z = (z) => oz + (z - z0) * s;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = BACKGROUND;
  ctx.fillRect(0, 0, width, height);

  const size = Math.max(1, cell * s);
  let drawn = 0;
  ctx.fillStyle = CELL_FILL;
  for (const c of cells) {
    if (!Array.isArray(c) || c.length < 2) continue;
    ctx.fillRect(X(c[0] * cell), Z(c[1] * cell), size, size);
    drawn++;
  }

  ctx.strokeStyle = OUTLINE;
  ctx.strokeRect(X(x0), Z(z0), spanX * s, spanZ * s);

  ctx.font = '11px -apple-system, sans-serif';
  ctx.fillStyle = PLACE_FILL;
  for (const p of places || []) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) continue;
    const px = X(p.x);
    const pz = Z(p.z);
    ctx.beginPath();
    ctx.arc(px, pz, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillText(String(p.name ?? ''), px + 5, pz - 4);
  }

  if (position && Number.isFinite(position.x) && Number.isFinite(position.z)) {
    ctx.fillStyle = AGENT_FILL;
    ctx.beginPath();
    ctx.arc(X(position.x), Z(position.z), 4, 0, Math.PI * 2);
    ctx.fill();
  }

  return drawn;
}
