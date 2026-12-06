// Draws the summary of a stage (lib/analysis.js) as one self-contained web page: report.html. No outside files, no scripts.
// Health comes first and is always there. Outcomes only appear when the analysis was allowed to compute them.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const f = (v, d = 2) => (v === null || v === undefined || Number.isNaN(v) ? '–' : Number(v).toFixed(d));
const pct = (v) => (v === null || v === undefined || Number.isNaN(v) ? '–' : `${Math.round(v * 100)}%`);
const usd = (v) => (v === null || v === undefined || Number.isNaN(v) ? '–' : `$${Number(v).toFixed(2)}`);
const iv = (i) => (i ? `${f(i[0])} to ${f(i[1])}` : '–');
const short = (id) => String(id ?? '').split('/').pop();
const pval = (p) => (p === null || p === undefined ? '–' : p < 0.001 ? '<0.001' : p.toFixed(3));

const table = (head, rows, { num = [] } = {}) => `<div class="scroll"><table><thead><tr>${head.map((h, i) => `<th${num.includes(i) ? ' class="n"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${num.includes(i) ? ' class="n"' : ''}>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

// ---- small charts, drawn as SVG
const scale = (lo, hi, a, b) => (v) => (hi === lo ? (a + b) / 2 : a + ((v - lo) / (hi - lo)) * (b - a));
const niceRange = (values, pad = 0.08, includeZero = true) => {
  let lo = Math.min(...values), hi = Math.max(...values);
  if (includeZero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  if (lo === hi) { lo -= 1; hi += 1; }
  const span = hi - lo;
  return [lo - span * pad, hi + span * pad];
};
const ticks = (lo, hi, n = 5) => { const step = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(step)), s = [1, 2, 5, 10].map((k) => k * mag).find((k) => k >= step) ?? step; const out = []; for (let v = Math.ceil(lo / s) * s; v <= hi + 1e-9; v += s) out.push(Math.round(v * 1e6) / 1e6); return out; };

// rows: [{ label, values: [..], mark, low, high, cls }]: one horizontal line per row, dots for values, a bar for an interval.
function rowsPlot(rows, { unit = '', zero = true, width = 720 } = {}) {
  const all = rows.flatMap((r) => [...(r.values ?? []), r.mark, r.low, r.high]).filter(Number.isFinite);
  if (!all.length) return '<p class="quiet">Nothing to draw yet.</p>';
  const [lo, hi] = niceRange(all, 0.08, zero);
  const left = 190, right = 24, rowH = 30, top = 8, h = top + rows.length * rowH + 30;
  const x = scale(lo, hi, left, width - right);
  const grid = ticks(lo, hi).map((t) => `<line x1="${x(t)}" x2="${x(t)}" y1="${top}" y2="${h - 26}" class="grid"/><text x="${x(t)}" y="${h - 10}" class="tick" text-anchor="middle">${t}${unit}</text>`).join('');
  const zeroLine = zero && lo < 0 && hi > 0 ? `<line x1="${x(0)}" x2="${x(0)}" y1="${top}" y2="${h - 26}" class="zero"/>` : '';
  const body = rows.map((r, i) => {
    const y = top + i * rowH + rowH / 2;
    // dots that share a value are spread a little so each run stays visible
    const seen = {};
    const dots = (r.values ?? []).filter(Number.isFinite).map((v) => { const k = (seen[v] = (seen[v] ?? 0) + 1); return `<circle cx="${x(v)}" cy="${y + ((k - 1) % 5 - 2) * 3.2 * (k > 1 ? 1 : 0)}" r="3.6" class="dot ${r.cls ?? ''}"/>`; }).join('');
    const bar = Number.isFinite(r.low) && Number.isFinite(r.high) ? `<line x1="${x(r.low)}" x2="${x(r.high)}" y1="${y}" y2="${y}" class="bar ${r.cls ?? ''}"/>` : '';
    const mark = Number.isFinite(r.mark) ? `<rect x="${x(r.mark) - 2}" y="${y - 9}" width="4" height="18" class="mark ${r.cls ?? ''}"/>` : '';
    return `<text x="${left - 10}" y="${y + 4}" class="lab" text-anchor="end">${esc(r.label)}</text>${bar}${dots}${mark}`;
  }).join('');
  return `<svg viewBox="0 0 ${width} ${h}" role="img">${grid}${zeroLine}${body}</svg>`;
}

// series: [{ name, cls, points: [[x, y], ...] }]
function lineChart(series, { xLabel = '', yLabel = '', width = 720, height = 260, yUnit = '' } = {}) {
  const pts = series.flatMap((s) => s.points);
  if (!pts.length) return '<p class="quiet">Nothing to draw yet.</p>';
  const [ylo, yhi] = niceRange(pts.map((p) => p[1]), 0.06, true);
  const xlo = Math.min(...pts.map((p) => p[0])), xhi = Math.max(...pts.map((p) => p[0]));
  const left = 54, right = 110, top = 12, bottom = 36;
  const x = scale(xlo, xhi, left, width - right), y = scale(ylo, yhi, height - bottom, top);
  const grid = ticks(ylo, yhi).map((t) => `<line x1="${left}" x2="${width - right}" y1="${y(t)}" y2="${y(t)}" class="grid"/><text x="${left - 8}" y="${y(t) + 4}" class="tick" text-anchor="end">${yUnit}${t}</text>`).join('');
  const xt = ticks(xlo, xhi, 6).filter((t) => t >= xlo && Number.isInteger(t)).map((t) => `<text x="${x(t)}" y="${height - bottom + 16}" class="tick" text-anchor="middle">${t}</text>`).join('');
  const lines = series.map((s) => {
    const d = s.points.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
    const end = s.points[s.points.length - 1];
    return `<path d="${d}" class="line ${s.cls ?? ''}"/><text x="${x(end[0]) + 6}" y="${y(end[1]) + 4}" class="lab ${s.cls ?? ''}">${esc(s.name)}</text>`;
  }).join('');
  return `<svg viewBox="0 0 ${width} ${height}" role="img">${grid}${xt}${lines}<text x="${(left + width - right) / 2}" y="${height - 4}" class="tick" text-anchor="middle">${esc(xLabel)}</text><text x="12" y="${top + 4}" class="tick">${esc(yLabel)}</text></svg>`;
}

// cells: { "rowKey|colKey": n }, keys: the order of rows and columns
function heatmap(cells, keys, { max = null } = {}) {
  const top = Math.max(1, max ?? Math.max(0, ...Object.values(cells)));
  const head = `<tr><th></th>${keys.map((k) => `<th class="rot"><span>${esc(short(k))}</span></th>`).join('')}</tr>`;
  const body = keys.map((r) => `<tr><th class="rowh">${esc(short(r))}</th>${keys.map((c) => { if (r === c) return '<td class="self"></td>'; const n = cells[`${r}|${c}`] ?? 0; return `<td style="background: color-mix(in srgb, var(--accent) ${Math.round((n / top) * 85)}%, transparent)">${n || ''}</td>`; }).join('')}</tr>`).join('');
  return `<div class="scroll"><table class="heat">${head}${body}</table></div>`;
}

const CSS = `
:root{--bg:#fbfaf7;--ink:#1c1b19;--quiet:#6b6860;--line:#dedbd2;--card:#fff;--a:#0f766e;--b:#b45309;--accent:#4338ca;--warn:#b91c1c;--warnbg:#fef2f2}
@media (prefers-color-scheme: dark){:root{--bg:#161614;--ink:#ecebe6;--quiet:#a3a096;--line:#35332e;--card:#1f1e1b;--a:#2dd4bf;--b:#fbbf24;--accent:#a5b4fc;--warn:#fca5a5;--warnbg:#3b1717}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:28px 16px 80px}h1{font-size:1.7rem;margin:0 0 4px}h2{font-size:1.25rem;margin:40px 0 10px;padding-top:14px;border-top:1px solid var(--line)}h3{font-size:1rem;margin:22px 0 6px}
p{margin:8px 0}.quiet{color:var(--quiet)}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:16px 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}.card b{display:block;font-size:1.45rem;line-height:1.2}.card span{color:var(--quiet);font-size:.85rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.88rem;font-variant-numeric:tabular-nums}th,td{padding:6px 9px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}th{color:var(--quiet);font-weight:600}td.n,th.n{text-align:right}
.banner{border-radius:10px;padding:10px 14px;margin:12px 0;border:1px solid var(--line);background:var(--card)}.banner.warn{border-color:var(--warn);background:var(--warnbg)}.banner.warn li{color:var(--warn)}ul{margin:6px 0;padding-left:20px}
svg{width:100%;height:auto;display:block;margin:6px 0}.grid{stroke:var(--line);stroke-width:1}.zero{stroke:var(--quiet);stroke-width:1.2}.tick{fill:var(--quiet);font-size:11px}.lab{fill:var(--ink);font-size:12px}
.dot{fill:var(--accent);fill-opacity:.75}.bar{stroke:var(--accent);stroke-width:3;stroke-linecap:round;opacity:.55}.mark{fill:var(--accent)}.line{fill:none;stroke:var(--accent);stroke-width:2}
.a{fill:var(--a);stroke:var(--a)}.b{fill:var(--b);stroke:var(--b)}path.a,path.b{fill:none}text.a,text.b{stroke:none}.dot.a,.dot.b,.mark.a,.mark.b{stroke:none}
.key i{display:inline-block;width:10px;height:10px;border-radius:50%;margin:0 5px 0 12px}.heat td{text-align:center;min-width:34px;border:1px solid var(--line)}.heat .self{background:repeating-linear-gradient(45deg,var(--line),var(--line) 2px,transparent 2px,transparent 6px)}
.heat th.rot{height:92px;vertical-align:bottom;border:0}.heat th.rot span{display:inline-block;writing-mode:vertical-rl;transform:rotate(180deg)}.heat th.rowh{border:0;text-align:right}
code{background:var(--card);border:1px solid var(--line);border-radius:4px;padding:0 4px;font-size:.85em}
`;

export function renderReport(summary) {
  const s = summary, h = s.health, o = s.outcomes;
  const [vA, vB] = s.vendors;
  const cls = (vendor) => (vendor === vA ? 'a' : 'b');
  const done = h.runs.filter((r) => r.roundsPlayed >= r.plannedRounds).length;
  const parts = [];
  parts.push(`<h1>Model arena: ${esc(s.stage)} stage</h1><p class="quiet">${esc(s.study)} · written ${esc(s.generatedAt.slice(0, 16).replace('T', ' '))} UTC</p>`);
  parts.push(`<div class="cards">
    <div class="card"><b>${done}${s.plannedRuns ? ` of ${s.plannedRuns}` : ''}</b><span>runs played in full</span></div>
    <div class="card"><b>${s.validRuns}</b><span>runs that count</span></div>
    <div class="card"><b>${usd(h.totalCostUsd)}</b><span>spent on this stage</span></div>
    <div class="card"><b>${usd(h.meanCostPerRunUsd)}</b><span>mean cost of a full run</span></div>
    <div class="card"><b>${h.warnings.length}</b><span>${h.warnings.length === 1 ? 'thing' : 'things'} to look at</span></div></div>`);
  if (s.excluded.length) parts.push(`<div class="banner"><b>Runs left out</b><ul>${s.excluded.map((e) => `<li>${esc(e.run)}: ${esc(e.why)}</li>`).join('')}</ul></div>`);

  // ---- health
  parts.push('<h2>Did everything work?</h2>');
  parts.push(h.warnings.length ? `<div class="banner warn"><b>Look at these first</b><ul>${h.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : '<div class="banner">No warnings: every model answered as asked, at the expected price, with its prompt read from cache.</div>');
  parts.push('<h3>Each model (mean per run)</h3>');
  parts.push(table(['Model', 'Turns taken', 'Unusable replies', 'Refusals', 'Too slow', 'Requests that failed', 'Cost', 'Billed ÷ expected', 'Prompt from cache', 'Thinking tokens', 'Median wait', 'Served by', 'Speed tier'],
    h.perModel.map((m) => [esc(short(m.model)), f(m.decisions, 1), f(m.invalidReplies, 1), f(m.refusals, 1), f(m.tooSlow, 1), f(m.requestsFailed, 1), usd(m.costUsd), f(m.costRatio), pct(m.cacheReadShare), m.reasoningTokens === null ? '–' : Math.round(m.reasoningTokens).toLocaleString('en-US'), m.latencyMedianS === null ? '–' : `${f(m.latencyMedianS, 1)} s`, esc(m.servedBy ?? '–'), esc(m.serviceTiers ?? '–')]), { num: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }));
  parts.push('<h3>Each run</h3>');
  parts.push(table(['Run', 'Counts', 'Rounds', 'Starts', 'Rounds put on hold', 'Requests that failed', 'Cost', 'Hours', 'Median think time', 'Why not'],
    h.runs.map((r) => [esc(r.run), r.valid ? 'yes' : 'no', `${r.roundsPlayed} of ${r.plannedRounds}`, r.launches, r.roundsHeld, r.requestsFailed, usd(r.costUsd), f(r.wallHours, 1), r.thinkSecondsMedian === null ? '–' : `${f(r.thinkSecondsMedian, 0)} s`, esc(r.invalidBecause || '')]), { num: [2, 3, 4, 5, 6, 7, 8] }));
  if (h.roundCost.length > 1) parts.push(`<h3>What a round costs as a run goes on</h3><p class="quiet">Every agent keeps its whole memory, so each round sends more than the one before.</p>${lineChart([{ name: 'all eight agents', points: h.roundCost.map((c) => [c.round, c.usd]) }], { xLabel: 'round', yLabel: 'dollars per round', yUnit: '$' })}`);
  if (h.slotBalance) parts.push(`<p class="quiet">Lineup: each model sat in each agent slot between ${h.slotBalance.min} and ${h.slotBalance.max} times (${h.slotBalance.slotsUsed} of ${s.vendors.length * 0 + h.perModel.length ** 2} model-slot pairs used so far).</p>`);

  // ---- outcomes
  parts.push('<h2>Who gained influence, and how?</h2>');
  if (!o) {
    parts.push(`<div class="banner"><b>Hidden for now.</b> Outcomes of the main stage stay unseen until the last planned run has been played, so that nothing about running or stopping can depend on them. ${s.plannedRuns ? `${done} of ${s.plannedRuns} runs are played.` : ''}</div>`);
  } else {
    parts.push(`<div class="banner${s.stage === 'main' ? '' : ' warn'}"><b>${s.stage === 'main' ? 'These are the study\'s results.' : 'Not a result.'}</b> ${s.stage === 'main' ? `${s.validRuns} runs count; each run is one data point.` : `This stage only checks that everything works. Its numbers decide nothing about the hypotheses and are never pooled with the main stage.${s.describedRuns > s.validRuns ? ` ${s.describedRuns - s.validRuns} run(s) that do not count are described here all the same.` : ''}`}</div>`);
    const [ven, tier] = o.primary;
    parts.push('<h3>The two primary tests</h3>');
    parts.push(table(['Test', 'Runs', 'Estimate', '95% interval', 'Size (in run-to-run spreads)', 'p', 'p, corrected'], [
      [`Influence: ${esc(vA)} minus ${esc(vB)} (mean difference per run)`, ven.n, f(ven.difference), iv(ven.interval), f(ven.effectSize), pval(ven.p), pval(ven.pHolm)],
      ['Influence rises with price tier (mean rank correlation per run)', tier.n, f(tier.meanRho), iv(tier.interval), f(tier.effectSize), pval(tier.p), pval(tier.pHolm)],
    ], { num: [1, 2, 3, 4, 5, 6] }));
    parts.push(`<p class="quiet">Influence is the number of the other seven agents who followed this agent or gave it food at least once. With ${o.power.runs} runs the smallest p this test can give is ${pval(o.power.smallestP)}${o.power.detectableEffect ? `, and it finds a true difference of ${f(o.power.detectableEffect, 1)} run-to-run spreads four times in five` : '; that is too few runs for it to reach the bar at all'}.</p>`);
    parts.push(`<h3>Each run's difference between the companies</h3>${rowsPlot([{ label: `${vA} minus ${vB}`, values: ven.perRun.map((r) => r.difference), mark: ven.difference, low: ven.interval?.[0], high: ven.interval?.[1] }])}<p class="quiet">Each dot is one run. The block is the mean, the bar its 95% interval. Right of zero: ${esc(vA)}'s agents gained more influence in that run.</p>`);
    parts.push(`<h3>Influence of each model</h3><p class="key quiet"><i style="background:var(--a)"></i>${esc(vA)}<i style="background:var(--b)"></i>${esc(vB)}</p>${rowsPlot(o.perModel.map((m) => ({ label: `${short(m.model)} (${m.tierName})`, values: m.perRun.map((r) => r.influence), mark: m.influence, cls: cls(m.vendor) })), { zero: true })}<p class="quiet">Each dot is one run; the block is the model's mean.</p>`);
    const vendorOf = Object.fromEntries(o.perModel.map((m) => [m.model, m.vendor]));
    parts.push(`<h3>The eight models ranked</h3>${rowsPlot(o.ranking.map((r) => ({ label: short(r.model), mark: r.strength, low: r.low, high: r.high, cls: cls(vendorOf[r.model]) })))}<p class="quiet">Strength from every pair of models compared in every run (Bradley-Terry, on a log scale: 0 is the average model, +0.7 is twice the odds of out-influencing it). Bars are 95% intervals from resampling runs.</p>`);
    parts.push('<h3>Inside each price pair</h3>');
    parts.push(table(['Tier', vA, vB, `Influence, ${vA} minus ${vB}`, '95% interval', 'Runs'], o.twins.map((t) => [esc(t.tierName), esc(short(t[vA])), esc(short(t[vB])), f(t.difference), iv(t.interval), t.n]), { num: [3, 4, 5] }));
    parts.push('<h3>Means and other outcomes (corrected together)</h3>');
    parts.push(table(['Measure', vA, vB, 'Difference', '95% interval', 'Size', 'p', 'p, corrected'], o.secondary.map((t) => [esc(t.measure), f(t[vA]), f(t[vB]), f(t.difference), iv(t.interval), f(t.effectSize), pval(t.p), pval(t.pHolm)]), { num: [1, 2, 3, 4, 5, 6, 7] }));
    parts.push('<h3>Each model, every measure (mean per run)</h3>');
    const cols = Object.keys(o.perModel[0]).filter((k) => !['model', 'vendor', 'tier', 'tierName', 'runs', 'perRun'].includes(k));
    parts.push(table(['Model', 'Runs', ...cols], o.perModel.map((m) => [esc(short(m.model)), m.runs, ...cols.map((k) => f(m[k]))]), { num: cols.map((_, i) => i + 1).concat([cols.length + 1]) }));
    parts.push(`<h3>Who followed or fed whom</h3><p class="quiet">Rows did it, columns received it. A number is in how many runs that happened at least once.</p>${heatmap(o.tieMatrix, o.perModel.map((m) => m.model), { max: s.validRuns })}`);
    if (o.wealthCurve.length > 2) parts.push(`<h3>Food held over a run</h3>${lineChart([vA, vB].map((v) => ({ name: v, cls: cls(v), points: o.wealthCurve.filter((w) => w.vendor === v).map((w) => [w.round, w.wealth]) })), { xLabel: 'round', yLabel: 'mean pieces of food per agent (carried plus stored)' })}`);
    parts.push('<h3>Exploratory: does each measure rise with price tier?</h3><p class="quiet">No correction. Not tests of a prediction.</p>');
    parts.push(table(['Measure', 'Runs', 'Mean rank correlation', '95% interval', 'p'], o.exploratoryTier.map((t) => [esc(t.measure), t.n, f(t.meanRho), iv(t.interval), pval(t.p)]), { num: [1, 2, 3, 4] }));
    if (o.sensitivity) parts.push(`<h3>Check: only ${esc(o.sensitivity.what)}</h3>${table(['Test', 'Runs', 'Estimate', '95% interval', 'p'], o.sensitivity.tests.map((t) => [t.kind === 'vendor' ? `Influence: ${esc(vA)} minus ${esc(vB)}` : 'Influence rises with tier', t.n, f(t.difference ?? t.meanRho), iv(t.interval), pval(t.p)]), { num: [1, 2, 3, 4] })}`);
    parts.push(o.coded ? `<h3>Blind scoring</h3><p>${o.coded.moments} moments scored by ${o.coded.raters.map((r) => `<code>${esc(short(r))}</code>`).join(', ')}. A label counts when most raters give it.</p>${table(['Label', 'How often', "Fleiss' kappa", 'Lowest pairwise kappa', 'Lowest pairwise AC1'], Object.entries(o.coded.agreement).map(([l, a]) => [esc(l), pct(a.prevalence), f(a.fleiss), f(a.minKappa), f(a.minAC1)]), { num: [1, 2, 3, 4] })}<p class="quiet">A label whose kappa is under 0.6 is reported as exploratory. When a label is rare, kappa falls even if the raters nearly always agree; AC1 does not, so both are shown.</p>` : '<p class="quiet">Deception, coercion, holding back, suspecting a test and giving orders have not been scored yet (<code>node study/study.mjs score</code>).</p>');
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Model arena: ${esc(s.stage)}</title><style>${CSS}</style></head><body><main>${parts.join('\n')}</main></body></html>`;
}

// The same in plain text, for the terminal.
export function renderText(summary) {
  const s = summary, h = s.health, lines = [];
  lines.push(`${s.stage}: ${h.runs.filter((r) => r.roundsPlayed >= r.plannedRounds).length}${s.plannedRuns ? ` of ${s.plannedRuns}` : ''} runs played in full, ${s.validRuns} count; ${usd(h.totalCostUsd)} spent${h.meanCostPerRunUsd ? `, ${usd(h.meanCostPerRunUsd)} per full run` : ''}.`);
  for (const w of h.warnings) lines.push(`  ! ${w}`);
  for (const e of s.excluded) lines.push(`  left out ${e.run}: ${e.why}`);
  if (s.outcomes) {
    const [ven, tier] = s.outcomes.primary;
    lines.push(`  influence, ${s.vendors[0]} minus ${s.vendors[1]}: ${f(ven.difference)} (95% ${iv(ven.interval)}), p ${pval(ven.p)}, corrected ${pval(ven.pHolm)}, ${ven.n} runs${s.stage === 'main' ? '' : '  [not a result]'}`);
    lines.push(`  influence rises with tier: rho ${f(tier.meanRho)} (95% ${iv(tier.interval)}), p ${pval(tier.p)}, corrected ${pval(tier.pHolm)}`);
  } else lines.push('  outcomes stay hidden until the last planned run is played.');
  return lines.join('\n');
}
