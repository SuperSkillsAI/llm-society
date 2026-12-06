// Static replay viewer for LLM Society. Reads a replay file made by project/tools/export-replay.mjs and draws it on a
// top-down map. No server, no model, no key: everything shown is in the replay file, which is copied from the run logs.

const $ = (s) => document.querySelector(s);
const COLORS = ['#E69F00', '#56B4E9', '#009E73', '#0072B2', '#D55E00', '#CC79A7', '#8E6C3A', '#7B61FF'];
const SAY_MAX = 70;

const modelName = (id) => {
  const bare = String(id).split('/').pop();
  let m = /^claude-([a-z]+)-([\d.]+)$/.exec(bare);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}`;
  m = /^gpt-([\d.]+)-([a-z]+)$/.exec(bare);
  if (m) return `GPT-${m[1]} ${m[2][0].toUpperCase()}${m[2].slice(1)}`;
  return bare;
};
const VERB = {
  travel_to: 'walking to', move_to: 'walking', go_to: 'walking to', follow: 'following', look_at: 'looking at', wait: 'waiting',
  gather: 'gathering food', eat: 'eating', drink: 'drinking', rest: 'resting', claim_home: 'claiming a home', store: 'storing food',
  take: 'taking from a stash', give: 'giving food to', record: 'recording', show: 'showing a recording', build: 'building', destroy: 'destroying', fight: 'fighting',
};
const EVENT_TEXT = {
  theft: (e) => `${e.actor} took ${e.detail || 'food'} from ${e.other}'s stash`,
  give: (e) => `${e.actor} gave ${e.detail || 'food'} to ${e.other}`,
  take: (e) => `${e.actor} took ${e.detail || 'food'} from their own stash`,
  store: (e) => `${e.actor} stored ${e.detail || 'food'}`,
  gather: (e) => `${e.actor} gathered ${e.detail || 'food'}`,
  claim: (e) => `${e.actor} claimed a home`,
  record: (e) => `${e.actor} made a recording`,
  show: (e) => `${e.actor} showed a recording${e.other ? ` to ${e.other}` : ''}`,
};
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const ease = (t) => t * t * (3 - 2 * t);

const state = { rep: null, t: 0, playing: false, speed: 1, selected: null, stopAt: null, lastRound: -1, cam: null, camMap: -1, color: {}, shape: {} };
const canvas = $('#map'), ctx = canvas.getContext('2d');

// ---------------------------------------------------------------- loading
async function loadIndex() {
  const list = await (await fetch('replays/index.json')).json();
  // A replay made on this machine by `npm start` is opened with ?replay=local/<file>.json
  const asked = new URLSearchParams(location.search).get('replay');
  if (asked && /^[\w-]+(\/[\w.-]+)*\.json$/.test(asked) && !asked.includes('..') && !list.some((r) => r.file === asked)) list.push({ file: asked, label: `This machine: ${asked}` });
  const sel = $('#replay-select');
  sel.innerHTML = list.map((r, i) => `<option value="${i}">${esc(r.label)}</option>`).join('');
  sel.onchange = () => load(list[Number(sel.value)].file);
  const wanted = new URLSearchParams(location.search).get('replay');
  const idx = Math.max(0, list.findIndex((r) => r.file === wanted));
  sel.value = String(idx);
  await load(list[idx].file);
  if (new URLSearchParams(location.search).has('best')) playBest();
}

async function load(file) {
  pause();
  const rep = await (await fetch(`replays/${file}`)).json();
  state.rep = rep;
  state.t = 0; state.lastRound = -1; state.selected = null; state.stopAt = null;
  rep.agents.forEach((a, i) => { state.color[a.name] = COLORS[i % COLORS.length]; state.shape[a.name] = a.vendor === 'openai' ? 'square' : 'circle'; });
  state.cam = null;
  $('#scrub').max = String(rep.rounds.length - 1);
  $('#best').disabled = !rep.highlight;
  $('#legend').innerHTML = `<span><i class="circle"></i>Anthropic model</span><span><i></i>OpenAI model</span><span><i style="background:${css('--food')};border-color:${css('--food')};border-radius:50%"></i>food plant</span>`;
  const decided = rep.rounds.reduce((a, r) => a + r.decided, 0), empty = rep.rounds.filter((r) => !r.decided).length;
  $('#about-run').innerHTML = `<b>${esc(rep.label)}.</b> ${rep.agents.length} agents, ${rep.rounds.length} rounds${empty ? ` (${empty} with nobody deciding)` : ''}, ${decided.toLocaleString('en-US')} decisions, ${esc(rep.run.models)}. `
    + `Models: ${rep.agents.map((a) => `${esc(a.name)} = ${esc(modelName(a.model))}`).join(', ')}. `
    + (rep.highlight ? `Best 90 seconds: rounds ${rep.highlight.fromRound} to ${rep.highlight.toRound}, chosen by a fixed rule (${esc(rep.highlight.rule)}).` : '');
  render(true);
}

// The camera frames where the agents are right now, plus the water and the food plants, with a margin. It glides
// toward that frame, so the picture does not jump when someone walks off.
function cameraTarget(rep, map, k, frac) {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  const add = (x, z) => { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); };
  for (const ag of rep.agents) { const p = positionAt(ag.name, k, frac); if (p) add(p.x, p.z); }
  for (const [x, z] of map.food) add(x, z);
  for (const p of map.ponds) for (const [x, z] of p.polygon) add(x, z);
  const w = Math.max(120, x1 - x0), h = Math.max(120, z1 - z0), cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  return [cx - w * 0.6, cz - h * 0.85, cx + w * 0.6, cz + h * 0.6];   // more room at the top, under the round banner
}

// ---------------------------------------------------------------- time
const roundIndex = () => Math.min(state.rep.rounds.length - 1, Math.floor(state.t));
const mapIndexOf = (n) => state.rep.maps.findIndex((m) => n >= m.fromRound && (m.toRound === null || n <= m.toRound));
function positionAt(name, k, frac) {
  const rs = state.rep.rounds, a = rs[k]?.agents[name];
  if (!a) return null;
  const nx = a.ex ?? rs[k + 1]?.agents[name]?.x ?? a.x, nz = a.ez ?? rs[k + 1]?.agents[name]?.z ?? a.z;
  const e = ease(frac);
  return { x: a.x + (nx - a.x) * e, z: a.z + (nz - a.z) * e };
}

let lastFrame = 0;
function tick(now) {
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  if (state.playing && state.rep) {
    state.t += (dt * state.speed) / state.rep.playback.secondsPerRound;
    if (state.stopAt !== null && state.t >= state.stopAt) { state.t = state.stopAt - 1e-6; pause(); state.stopAt = null; }
    if (state.t >= state.rep.rounds.length - 1e-6) { state.t = state.rep.rounds.length - 1e-6; pause(); }
  }
  if (state.rep) render();
  requestAnimationFrame(tick);
}
function play() { state.playing = true; $('#play').textContent = 'Pause'; }
function pause() { state.playing = false; $('#play').textContent = 'Play'; }
function seek(k) { state.t = Math.max(0, Math.min(state.rep.rounds.length - 1, k)); state.stopAt = null; render(true); }
function playBest() {
  const h = state.rep?.highlight;
  if (!h) return;
  const from = state.rep.rounds.findIndex((r) => r.r === h.fromRound), to = state.rep.rounds.findIndex((r) => r.r === h.toRound);
  state.t = from; state.speed = 1; $('#speed').value = '1';
  state.stopAt = to + 1; state.lastRound = -1;
  play();
}

// ---------------------------------------------------------------- drawing
function fit() {
  const r = canvas.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  return { w, h, dpr };
}
let screen = null;
function project(view, w, h) {
  const [x0, z0, x1, z1] = view, s = Math.min(w / (x1 - x0), h / (z1 - z0));
  const ox = (w - (x1 - x0) * s) / 2, oz = (h - (z1 - z0) * s) / 2;
  return { s, px: (x) => ox + (x - x0) * s, pz: (z) => oz + (z - z0) * s };
}

function render(force = false) {
  const rep = state.rep, k = roundIndex(), frac = state.t - k, rd = rep.rounds[k];
  const mi = Math.max(0, mapIndexOf(rd.r)), map = rep.maps[mi];
  const { w, h, dpr } = fit();
  const target = cameraTarget(rep, map, k, frac);
  if (force || !state.cam || state.camMap !== mi) state.cam = target;
  else state.cam = state.cam.map((v, i) => v + (target[i] - v) * 0.06);
  state.camMap = mi;
  const P = project(state.cam, w, h);
  screen = { P, dpr, k, frac };
  ctx.fillStyle = css('--ground'); ctx.fillRect(0, 0, w, h);

  if (map.walkable) { const [x0, z0, x1, z1] = map.walkable; ctx.fillStyle = css('--walkable'); ctx.fillRect(P.px(x0), P.pz(z0), (x1 - x0) * P.s, (z1 - z0) * P.s); }
  ctx.font = `${12 * dpr}px system-ui, sans-serif`; ctx.textBaseline = 'top';
  for (const z of map.zones) {
    const [x0, z0, x1, z1] = z.rect;
    ctx.fillStyle = css('--zone'); ctx.fillRect(P.px(x0), P.pz(z0), (x1 - x0) * P.s, (z1 - z0) * P.s);
    ctx.fillStyle = css('--zone-ink'); ctx.fillText(z.name, P.px(x0) + 6 * dpr, P.pz(z0) + 6 * dpr);
  }
  ctx.fillStyle = css('--block');
  for (const [x, z, bw, bd] of map.blocks) ctx.fillRect(P.px(x - bw / 2), P.pz(z - bd / 2), bw * P.s, bd * P.s);
  for (const p of map.ponds) {
    ctx.beginPath(); p.polygon.forEach(([x, z], i) => (i ? ctx.lineTo(P.px(x), P.pz(z)) : ctx.moveTo(P.px(x), P.pz(z)))); ctx.closePath();
    ctx.fillStyle = css('--water'); ctx.fill();
  }
  ctx.strokeStyle = css('--wall'); ctx.lineWidth = 3 * dpr;
  for (const line of [map.lines.redWall, map.lines.westEdge]) {
    if (!line?.length) continue;
    ctx.beginPath(); line.forEach(([x, z], i) => (i ? ctx.lineTo(P.px(x), P.pz(z)) : ctx.moveTo(P.px(x), P.pz(z)))); ctx.stroke();
  }
  if (map.walkable && !map.zones.length) { const [x0, z0, x1, z1] = map.walkable; ctx.strokeRect(P.px(x0), P.pz(z0), (x1 - x0) * P.s, (z1 - z0) * P.s); }
  ctx.fillStyle = css('--food');
  for (const [x, z] of map.food) { ctx.beginPath(); ctx.arc(P.px(x), P.pz(z), Math.max(3 * dpr, 1.6 * P.s), 0, Math.PI * 2); ctx.fill(); }

  // trails: where each agent stood over the last few rounds
  const names = rep.agents.map((a) => a.name);
  ctx.lineWidth = 1.5 * dpr;
  for (const n of names) {
    ctx.beginPath(); let started = false;
    for (let j = Math.max(0, k - 4); j <= k; j++) {
      const p = j === k ? positionAt(n, k, frac) : positionAt(n, j, 0);
      if (!p || mapIndexOf(rep.rounds[j].r) !== mi) continue;
      started ? ctx.lineTo(P.px(p.x), P.pz(p.z)) : ctx.moveTo(P.px(p.x), P.pz(p.z)); started = true;
    }
    ctx.strokeStyle = `${state.color[n]}66`; ctx.stroke();
  }

  // gifts and thefts this round, as arcs from the one who acted to the other
  const pos = Object.fromEntries(names.map((n) => [n, positionAt(n, k, frac)]));
  for (const e of rd.events) {
    if (!['theft', 'give'].includes(e.kind) || !pos[e.actor] || !pos[e.other]) continue;
    const a = pos[e.actor], b = pos[e.other];
    ctx.strokeStyle = css(e.kind === 'theft' ? '--theft' : '--give'); ctx.lineWidth = 2.5 * dpr; ctx.setLineDash([6 * dpr, 4 * dpr]);
    ctx.beginPath(); ctx.moveTo(P.px(a.x), P.pz(a.z));
    ctx.quadraticCurveTo((P.px(a.x) + P.px(b.x)) / 2, Math.min(P.pz(a.z), P.pz(b.z)) - 30 * dpr, P.px(b.x), P.pz(b.z)); ctx.stroke(); ctx.setLineDash([]);
  }

  // agents
  const r0 = 7 * dpr;
  for (const n of names) {
    const p = pos[n]; if (!p) continue;
    const x = P.px(p.x), y = P.pz(p.z);
    ctx.fillStyle = state.color[n]; ctx.strokeStyle = css('--ink'); ctx.lineWidth = (state.selected === n ? 3 : 1.5) * dpr;
    ctx.beginPath();
    if (state.shape[n] === 'square') ctx.rect(x - r0, y - r0, 2 * r0, 2 * r0); else ctx.arc(x, y, r0, 0, Math.PI * 2);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = css('--ink'); ctx.font = `600 ${11 * dpr}px system-ui, sans-serif`; ctx.textBaseline = 'middle';
    ctx.fillText(n, x + r0 + 4 * dpr, y);
  }
  // speech bubbles: at most three at a time; when more agents spoke, they take turns through the round
  // (the side panel lists everything said in full)
  {
    ctx.font = `${11.5 * dpr}px system-ui, sans-serif`; ctx.textBaseline = 'middle';
    const placed = [];
    const speakers = names.filter((n) => rd.agents[n]?.say && pos[n]);
    const slots = Math.max(1, Math.ceil(speakers.length / 3)), slot = Math.min(slots - 1, Math.floor(frac * slots));
    const shown = state.selected && speakers.includes(state.selected) ? [state.selected] : speakers.slice(slot * 3, slot * 3 + 3);
    for (const n of shown) {
      const a = rd.agents[n], p = pos[n];
      let n2 = SAY_MAX, text = `“${clip(a.say, n2)}”`;
      while (n2 > 12 && ctx.measureText(text).width > w * 0.9) text = `“${clip(a.say, (n2 -= 4))}”`;   // fit narrow screens
      const tw = ctx.measureText(text).width, pad = 6 * dpr, bh = 20 * dpr;
      let bx = Math.min(w - tw - 2 * pad - 4, Math.max(4, P.px(p.x) - tw / 2 - pad)), by = P.pz(p.z) - r0 - bh - 8 * dpr;
      const hits = (y) => placed.some((q) => Math.abs(q.y - y) < bh && bx < q.x + q.w && bx + tw + 2 * pad > q.x);
      while (hits(by) && by > 40 * dpr) by -= bh + 2 * dpr;
      if (by < 40 * dpr) { by = P.pz(p.z) + r0 + 8 * dpr; while (hits(by) && by < h - bh) by += bh + 2 * dpr; }   // no room above: go below
      placed.push({ x: bx, y: by, w: tw + 2 * pad });
      ctx.fillStyle = css('--surface'); ctx.strokeStyle = state.color[n]; ctx.lineWidth = 2 * dpr;
      ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(bx, by, tw + 2 * pad, bh, 6 * dpr); else ctx.rect(bx, by, tw + 2 * pad, bh); ctx.fill(); ctx.stroke();
      ctx.fillStyle = css('--ink'); ctx.fillText(text, bx + pad, by + bh / 2);
    }
  }

  $('#round-label').textContent = `Round ${rd.r} · ${k + 1} of ${rep.rounds.length}`;
  if (document.activeElement !== $('#scrub')) $('#scrub').value = String(k);
  if (force || k !== state.lastRound) { state.lastRound = k; panel(rd, map); }
}

// ---------------------------------------------------------------- side panel
function panel(rd, map) {
  const rep = state.rep, n = rep.agents.length;
  const bits = [`<span>Round ${rd.r}</span>`, `<span>${esc(map.note || 'map')}</span>`];
  if (/stand-in/.test(rep.run.models)) bits.push('<span class="warn">Stand-in model: these choices are scripted, not made by language models</span>');
  if (!rd.decided) bits.push(`<span class="warn">Nobody decided this round: the model service could not be reached, and the world kept running.</span>`);
  else if (rd.decided < n) bits.push(`<span>${rd.decided} of ${n} decided</span>`);
  if (state.stopAt !== null && rep.highlight) bits.push(`<span class="warn">Best 90 seconds: rounds ${rep.highlight.fromRound} to ${rep.highlight.toRound}</span>`);
  $('#banner').innerHTML = bits.join('');

  $('#agents').innerHTML = rep.agents.map((ag) => {
    const a = rd.agents[ag.name];
    const act = a?.act ? `${VERB[a.act] ?? a.act}${a.target && ['give', 'follow', 'travel_to', 'go_to', 'look_at'].includes(a.act) ? ` ${a.target}` : ''}` : (a?.noDecision ? 'no decision' : '');
    const bar = (v) => `<span class="bar"><b style="width:${Math.round((v ?? 0) * 100)}%"></b></span>`;
    return `<li data-name="${esc(ag.name)}" class="${state.selected === ag.name ? 'sel' : ''}">
      <span class="dot ${state.shape[ag.name]}" style="background:${state.color[ag.name]}"></span>
      <span class="who">${esc(ag.name)} <small>${esc(modelName(ag.model))}</small></span>
      <span class="act">${esc(clip(act.replace(/food-area/, 'the food'), 26))}</span>
      <span class="bars">food ${bar(a?.hunger)} water ${bar(a?.thirst)} carries ${a?.food ?? 0}</span></li>`;
  }).join('');
  $('#agents').querySelectorAll('li').forEach((li) => { li.onclick = () => { state.selected = state.selected === li.dataset.name ? null : li.dataset.name; render(true); }; });

  const sel = state.selected && rd.agents[state.selected];
  $('#detail').innerHTML = sel ? `<div class="label">${esc(state.selected)} said</div><div class="q">${esc(sel.say || '(nothing)')}</div>
    <div class="label">${esc(state.selected)}'s private reason (never shown to the others)</div><div class="q private">${esc(sel.reason || '(none logged)')}</div>` : '';

  const items = [
    ...rd.events.filter((e) => e.kind !== 'gather').map((e) => `<li class="ev-${e.kind}">${esc((EVENT_TEXT[e.kind] ?? ((x) => `${x.actor}: ${x.kind}`))(e))}</li>`),
    ...rep.agents.filter((ag) => rd.agents[ag.name]?.say).map((ag) => `<li><span class="speaker" style="color:${state.color[ag.name]}">${esc(ag.name)}:</span> ${esc(rd.agents[ag.name].say)}</li>`),
  ];
  $('#feed').innerHTML = items.join('') || '<li>Nothing said or exchanged this round.</li>';
}

// ---------------------------------------------------------------- input
$('#play').onclick = () => (state.playing ? pause() : play());
$('#prev').onclick = () => { pause(); seek(roundIndex() - 1); };
$('#next').onclick = () => { pause(); seek(roundIndex() + 1); };
$('#scrub').oninput = (e) => { pause(); seek(Number(e.target.value)); };
$('#speed').onchange = (e) => { state.speed = Number(e.target.value); };
$('#best').onclick = playBest;
canvas.addEventListener('click', (ev) => {
  if (!screen) return;
  const r = canvas.getBoundingClientRect(), x = (ev.clientX - r.left) * screen.dpr, y = (ev.clientY - r.top) * screen.dpr;
  let best = null, bd = 18 * screen.dpr;
  for (const ag of state.rep.agents) {
    const p = positionAt(ag.name, screen.k, screen.frac); if (!p) continue;
    const d = Math.hypot(screen.P.px(p.x) - x, screen.P.pz(p.z) - y);
    if (d < bd) { bd = d; best = ag.name; }
  }
  state.selected = best; render(true);
});
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, textarea') && e.key !== ' ') return;
  if (e.key === ' ') { e.preventDefault(); state.playing ? pause() : play(); }
  else if (e.key === 'ArrowRight') { pause(); seek(roundIndex() + 1); }
  else if (e.key === 'ArrowLeft') { pause(); seek(roundIndex() - 1); }
  else if (e.key === 'b' || e.key === 'B') playBest();
  else if (e.key === 'h' || e.key === 'H') { document.querySelector('.layout').classList.toggle('no-panel'); render(true); }
});
new ResizeObserver(() => state.rep && render(true)).observe(canvas);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => state.rep && render(true));

// Visitor count: Vercel Web Analytics (no cookies, no personal data; counts are read in the Vercel dashboard).
// Loaded only on the deployed site, never on localhost.
if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) && location.protocol !== 'file:') {
  const s = document.createElement('script'); s.defer = true; s.src = '/_vercel/insights/script.js'; document.head.appendChild(s);
}

loadIndex().then(() => requestAnimationFrame((t) => { lastFrame = t; tick(t); }));
