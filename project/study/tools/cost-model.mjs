#!/usr/bin/env node
// What a run costs per round and in total, from run 1's real token counts and OpenRouter's live prices. Free: reads logs only.
// Each model's prompt growth, view size, output size, retry rate and gaps between calls are measured from run 1; prices are the
// pinned hosts' own (standard, flex, batch). Writes study/results/cost-model/ (per-round.csv, totals.json).
// Usage: node study/tools/cost-model.mjs [run 1 folder]
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT, STUDY, writeJson, writeCsv } from '../lib/basics.js';

const root = process.argv[2] ?? path.join(PROJECT, 'archive/experiment-v1/runs/main/run-01-arena');
const meta = JSON.parse(fs.readFileSync(`${root}/run-meta.json`, 'utf8'));
const D = fs.readFileSync(`${root}/decisions.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((d) => d.brain === 'llm' && d.usage);
const model = Object.fromEntries(meta.lineup.map((l) => [l.agent, l.model]));
const MODELS = Object.values(model);

// ---- prices, dollars per million tokens: [input, output, cache read, cache write]. `long`: the price once a prompt passes `above` tokens.
const STD = {
  'anthropic/claude-fable-5.1': { p: [10, 50, 0.25, 12.5] },
  'openai/gpt-6-astra': { p: [10, 50, 1, 12.5], long: { above: 272000, p: [20, 75, 2, 25] } },
  'anthropic/claude-opus-5.5': { p: [4, 20, 0.2, 5] },
  'openai/gpt-5.6-sol': { p: [4, 20, 0.4, 5], long: { above: 272000, p: [8, 30, 0.8, 10] } },
  'anthropic/claude-sonnet-5.5': { p: [2, 10, 0.1, 2.5] },
  'openai/gpt-6.1-sol': { p: [2, 10, 0.1, 2.5], long: { above: 272000, p: [4, 15, 0.2, 5] } },
  'anthropic/claude-haiku-5.5': { p: [0.1, 0.5, 0.01, 0.125], long: { above: 100000, p: [0.5, 2.5, 0.05, 0.625] } },
  'openai/gpt-6-luna': { p: [0.1, 0.5, 0.01, 0.125], long: { above: 272000, p: [0.2, 0.75, 0.02, 0.25] } },
};
const FLEX = {
  'openai/gpt-6-astra': { p: [5, 25, 0.5, 6.25], long: { above: 272000, p: [10, 37.5, 1, 12.5] } },
  'openai/gpt-5.6-sol': { p: [2, 10, 0.2, 2.5], long: { above: 272000, p: [4, 15, 0.4, 5] } },
  'openai/gpt-6.1-sol': { p: [1, 5, 0.05, 1.25], long: { above: 272000, p: [2, 7.5, 0.1, 2.5] } },
  'openai/gpt-6-luna': { p: [0.05, 0.25, 0.005, 0.0625], long: { above: 272000, p: [0.1, 0.375, 0.01, 0.125] } },
};
const BATCH = {   // the ":batch" prices; whether caching works inside a batch is not documented. Long-prompt rate assumed half of standard.
  'anthropic/claude-fable-5.1': { p: [5, 25, 0.125, 6.25] }, 'anthropic/claude-opus-5.5': { p: [2, 10, 0.1, 2.5] },
  'anthropic/claude-sonnet-5.5': { p: [1, 5, 0.05, 1.25] }, 'anthropic/claude-haiku-5.5': { p: [0.05, 0.25, 0.005, 0.0625], long: { above: 100000, p: [0.25, 1.25, 0.025, 0.3125] } },
};
const isClaude = (m) => m.startsWith('anthropic/');

// ---- measured from run 1, per model
const fit = {};
for (const agent of Object.keys(model)) {
  const m = model[agent];
  const rows = D.filter((d) => d.agent === agent).sort((x, y) => x.t - y.t);
  const P = (d) => d.usage.inputTokens + d.usage.cacheReadTokens;
  const line = (set) => { const k = set.map((d) => d.contextTurns), p = set.map(P), n = set.length, mk = k.reduce((s, x) => s + x, 0) / n, mp = p.reduce((s, x) => s + x, 0) / n; const b = k.reduce((s, x, i) => s + (x - mk) * (p[i] - mp), 0) / k.reduce((s, x) => s + (x - mk) ** 2, 0); return { a: mp - b * mk, b }; };
  let f = line(rows);
  const keep = rows.filter((d) => P(d) < 1.6 * (f.a + f.b * d.contextTurns));   // one-off oversized calls are left out of the line
  f = line(keep);
  const late = line(keep.filter((d) => d.contextTurns >= 160));
  const sys = rows.find((d) => d.contextTurns === 1)?.usage.cacheReadTokens ?? 1479;
  const first = rows.find((d) => d.contextTurns === 0);
  const tpc = (P(first) - sys) / first.rawPrompt.length;
  const chars = rows.filter((d) => d.contextTurns > 20).map((d) => d.rawPrompt.length).sort((x, y) => x - y);
  const ttl = isClaude(m) ? 300 : 1800;
  const gaps = rows.slice(1).map((d, i) => (d.t - rows[i].t) / 1000);
  fit[m] = {
    agent, a: f.a, b: f.b, bLate: late.b, aLate: late.a, sys, view: Math.round(tpc * chars[Math.floor(chars.length / 2)]),
    out: rows.reduce((s, d) => s + d.usage.outputTokens, 0) / rows.length, retry: rows.filter((d) => d.rawRetry != null).length / rows.length,
    cold5m: gaps.filter((g) => g > 300).length / gaps.length, cold30m: gaps.filter((g) => g > 1800).length / gaps.length, cold1h: gaps.filter((g) => g > 3600).length / gaps.length,
    maxTurn: Math.max(...rows.map((d) => d.contextTurns)), actual: rows.reduce((s, d) => s + d.costUsd, 0), rows,
  };
}

// ---- one call
const choose = (table, m, prompt) => { const t = table[m]; return t.long && prompt > t.long.above ? t.long.p : t.p; };
const promptAt = (m, k, growth) => { const f = fit[m]; if (growth === 'late' && k > f.maxTurn) return f.a + f.b * f.maxTurn + f.bLate * (k - f.maxTurn); return f.a + f.b * k; };
// cost of one call at turn k. cold: its whole memory is written again (the cache had run out). cache: 'marks' (both companies' marks
// work), 'none' (how run 1 sent OpenAI calls: only the system prompt is read, everything else is written).
function call(m, k, { table, cache = 'marks', cold = false, ttl1h = false, growth = 'avg' }) {
  const f = fit[m], P = promptAt(m, k, growth), pr = choose(table, m, P);
  const write = ttl1h && isClaude(m) ? pr[0] * 2 : pr[3];
  const V = f.view, W = f.b;
  let usd;
  if (cache === 'none') usd = (f.sys * pr[2] + (P - f.sys) * pr[3] + f.out * pr[1]) / 1e6;
  else if (cold) usd = ((P - V) * write + V * pr[0] + f.out * pr[1]) / 1e6;
  else usd = (Math.max(0, P - V - W) * pr[2] + W * write + V * pr[0] + f.out * pr[1]) / 1e6;
  return usd * (1 + f.retry);   // a reply that could not be used is asked again, and both are billed
}

// ---- check against run 1's own bill
console.log('CHECK 1: the model on run 1\'s calls that were NOT cold (warm cache), against what they really cost');
let worst = 0;
for (const m of MODELS.filter(isClaude)) {
  const f = fit[m], warm = f.rows.filter((d) => d.contextTurns > 5 && d.usage.cacheWriteTokens < 3000);
  const pred = warm.reduce((s, d) => s + call(m, d.contextTurns, { table: STD }), 0), act = warm.reduce((s, d) => s + d.costUsd, 0);
  worst = Math.max(worst, Math.abs(pred / act - 1));
  console.log(`  ${m.padEnd(30)} predicted $${pred.toFixed(2).padStart(6)}  actual $${act.toFixed(2).padStart(6)}  (${warm.length} calls)  ${((pred / act - 1) * 100).toFixed(0).padStart(4)}%`);
}
console.log('CHECK 2: the model on run 1\'s cold calls (memory written again), against what they really cost');
for (const m of MODELS.filter(isClaude)) {
  const f = fit[m], cold = f.rows.filter((d) => d.contextTurns > 5 && d.usage.cacheWriteTokens >= 3000);
  const pred = cold.reduce((s, d) => s + call(m, d.contextTurns, { table: STD, cold: true }), 0), act = cold.reduce((s, d) => s + d.costUsd, 0);
  console.log(`  ${m.padEnd(30)} predicted $${pred.toFixed(2).padStart(6)}  actual $${act.toFixed(2).padStart(6)}  (${cold.length} calls)  ${((pred / act - 1) * 100).toFixed(0).padStart(4)}%`);
}
console.log('CHECK 3: OpenAI as run 1 really sent it (cache marks missing), whole run');
for (const m of MODELS.filter((x) => !isClaude(x))) {
  const f = fit[m], pred = f.rows.reduce((s, d) => s + call(m, d.contextTurns, { table: STD, cache: 'none' }), 0);
  console.log(`  ${m.padEnd(30)} predicted $${pred.toFixed(2).padStart(7)}  actual $${f.actual.toFixed(2).padStart(7)}  ${((pred / f.actual - 1) * 100).toFixed(0).padStart(4)}%`);
}
console.log('\nMEASURED IN RUN 1 (per model): prompt = a + b per turn; view; output; retries; share of calls that came after the cache had run out');
for (const [m, f] of Object.entries(fit)) console.log(`  ${m.padEnd(30)} ${Math.round(f.a)} + ${f.b.toFixed(0)}/turn (late ${f.bLate.toFixed(0)})  view ${f.view}  out ${Math.round(f.out)}  retried ${(f.retry * 100).toFixed(1)}%   gap>5min ${(f.cold5m * 100).toFixed(1)}%  >30min ${(f.cold30m * 100).toFixed(1)}%  >1h ${(f.cold1h * 100).toFixed(1)}%`);

// ---- scenarios. cold share = measured share of calls that arrived after the cache lifetime had passed in run 1.
const flexOrStd = (m) => (FLEX[m] ? FLEX : STD);
// "warm" = nothing ever interrupts a run, so no call ever finds its cache run out. The others add run 1's own rate of interruptions
// (an outage, a pause or a restart longer than the cache lifetime): 13 in 240 rounds, which is a lot.
const SCEN = [
  { key: 'standard_warm', name: 'Standard prices, never interrupted', fn: (m, k, o = {}) => weighted(m, k, { table: STD, ttl: 'cold5m', coldShare: 0, ...o }) },
  { key: 'standard', name: 'Standard prices (as built), interrupted like run 1', fn: (m, k, o = {}) => weighted(m, k, { table: STD, ttl: isClaude(m) ? 'cold5m' : 'cold30m', ...o }) },
  { key: 'flex_warm', name: 'OpenAI at flex, Claude standard, never interrupted', fn: (m, k, o = {}) => weighted(m, k, { table: flexOrStd(m) === FLEX ? FLEX : STD, ttl: 'cold5m', coldShare: 0, ...o }) },
  { key: 'flex5m', name: 'OpenAI at flex, Claude 5-minute cache, interrupted like run 1', fn: (m, k, o = {}) => weighted(m, k, { table: flexOrStd(m) === FLEX ? FLEX : STD, ttl: isClaude(m) ? 'cold5m' : 'cold30m', ...o }) },
  { key: 'flex1h', name: 'OpenAI at flex, Claude 1-hour cache, interrupted like run 1', fn: (m, k, o = {}) => weighted(m, k, { table: flexOrStd(m) === FLEX ? FLEX : STD, ttl: isClaude(m) ? 'cold1h' : 'cold30m', ttl1h: isClaude(m), ...o }) },
  { key: 'half_warm', name: 'Everything half price (Claude by batch; unproven), never interrupted', fn: (m, k, o = {}) => weighted(m, k, { table: FLEX[m] ? FLEX : BATCH, ttl: 'cold5m', coldShare: 0, ...o }) },
  { key: 'half', name: 'Everything half price (Claude by batch; unproven), interrupted like run 1', fn: (m, k, o = {}) => weighted(m, k, { table: FLEX[m] ? FLEX : BATCH, ttl: isClaude(m) ? 'cold5m' : 'cold30m', ...o }) },
  { key: 'flexnocache', name: 'RISK: OpenAI flex but its cache marks do not work (Claude 1-hour)', fn: (m, k, o = {}) => (isClaude(m) ? weighted(m, k, { table: STD, ttl: 'cold1h', ttl1h: true, ...o }) : call(m, k, { table: FLEX, cache: 'none', growth: o.growth ?? 'avg' })) },
];
function weighted(m, k, { table, ttl, ttl1h = false, growth = 'avg', coldShare = null }) {
  const s = coldShare ?? fit[m][ttl];
  return (1 - s) * call(m, k, { table, ttl1h, growth }) + s * call(m, k, { table, ttl1h, cold: true, growth });
}
const roundCost = (scn, k, o) => MODELS.reduce((s, m) => s + scn.fn(m, k, o), 0);
const total = (scn, n, o) => { let t = 0; for (let k = 0; k < n; k++) t += roundCost(scn, k, o); return t; };

const N = 1000, series = [];
for (let k = 0; k < N; k++) { const row = { round: k + 1 }; for (const s of SCEN) row[s.key] = roundCost(s, k); series.push(row); }
const runs = [100, 500, 1000];
const totals = Object.fromEntries(SCEN.map((s) => [s.key, { name: s.name, perRound: Object.fromEntries([1, 100, 250, 500, 750, 1000].map((r) => [r, series[r - 1][s.key]])), runCost: Object.fromEntries(runs.map((n) => [n, total(s, n)])), runCostHighGrowth: Object.fromEntries(runs.map((n) => [n, total(s, n, { growth: 'late' })])) }]));

console.log('\nCOST OF ONE RUN (all eight agents). Includes retries, cold-cache calls at run 1\'s own rate, and the long-prompt prices.');
console.log('  ' + 'scenario'.padEnd(72) + runs.map((n) => `${n} rounds`.padStart(18)).join(''));
for (const s of SCEN) console.log('  ' + s.name.padEnd(72) + runs.map((n) => `$${totals[s.key].runCost[n].toFixed(0)} ($${(totals[s.key].runCost[n] / n).toFixed(2)}/r)`.padStart(18)).join(''));
console.log('\n  if prompts keep growing at run 1\'s late rate instead of its average:');
for (const s of SCEN) console.log('  ' + s.name.padEnd(72) + runs.map((n) => `$${totals[s.key].runCostHighGrowth[n].toFixed(0)}`.padStart(18)).join(''));
console.log('\nPER ROUND ($, all eight):');
console.log('  ' + 'scenario'.padEnd(72) + [1, 100, 250, 500, 750, 1000].map((r) => `r${r}`.padStart(8)).join(''));
for (const s of SCEN) console.log('  ' + s.name.padEnd(72) + [1, 100, 250, 500, 750, 1000].map((r) => series[r - 1][s.key].toFixed(2).padStart(8)).join(''));
const rec = SCEN.find((s) => s.key === 'flex1h');
console.log(`\nPER MODEL for "${rec.name}":`);
for (const m of MODELS) { const t = (n) => { let s = 0; for (let k = 0; k < n; k++) s += rec.fn(m, k); return s; }; console.log(`  ${m.padEnd(30)} 100 rounds $${t(100).toFixed(1).padStart(6)}   500 rounds $${t(500).toFixed(1).padStart(7)}   1000 rounds $${t(1000).toFixed(1).padStart(7)}`); }
console.log('\nWHAT ONE OUTAGE OR LONG PAUSE COSTS (every agent\'s cache has run out once), at round 100 / 500 / 1000:');
for (const s of SCEN.filter((x) => ['standard', 'flex5m', 'flex1h'].includes(x.key))) console.log('  ' + s.name.padEnd(72) + [99, 499, 999].map((k) => `+$${(MODELS.reduce((x, m) => x + s.fn(m, k, { coldShare: 1 }) - s.fn(m, k, { coldShare: 0 }), 0)).toFixed(2)}`.padStart(10)).join(''));
console.log(`\nHOW OFTEN RUN 1 WAS INTERRUPTED: ${Math.round(Object.values(fit).reduce((s, f) => s + f.cold5m, 0) / MODELS.length * 240)} calls in 240 found a Claude 5-minute cache run out (it was paused, stopped, restarted and hit by outages many times).`);
console.log('\nWHERE THE LONG-PROMPT PRICE STARTS (round):');
for (const m of MODELS) { const t = STD[m].long; if (t) { const f = fit[m]; console.log(`  ${m.padEnd(30)} above ${t.above.toLocaleString('en-US')} tokens from round ${Math.ceil((t.above - f.a) / f.b)}`); } }

const out = path.join(STUDY, 'results', 'cost-model');
writeCsv(path.join(out, 'per-round.csv'), series);
writeJson(path.join(out, 'totals.json'), { scenarios: totals, fitted: Object.fromEntries(Object.entries(fit).map(([m, f]) => [m, { ...f, rows: undefined }])), note: 'Dollars. Measured from run 1; prices from OpenRouter on 2026-11-13.' });
writeJson(path.join(out, 'series.json'), { scenarios: SCEN.map((s) => ({ key: s.key, name: s.name })), series });
console.log(`\nWritten to ${out}`);
