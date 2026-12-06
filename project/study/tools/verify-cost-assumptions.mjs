#!/usr/bin/env node
// Checks the assumptions behind the cost model against what run 1 of the first version really paid. Free: reads logs only.
// Usage: node study/tools/verify-cost-assumptions.mjs [run folder]
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT } from '../lib/basics.js';

const root = process.argv[2] ?? path.join(PROJECT, 'archive/experiment-v1/runs/main/run-01-arena');
const meta = JSON.parse(fs.readFileSync(`${root}/run-meta.json`, 'utf8'));
const D = fs.readFileSync(`${root}/decisions.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((d) => d.brain === 'llm' && d.usage);
const model = Object.fromEntries(meta.lineup.map((l) => [l.agent, l.model]));
const HAIKU = { p: [0.1, 0.5, 0.01, 0.125], long: [0.5, 2.5, 0.05, 0.625] };
const bill = (u, p) => ((u.inputTokens - u.cacheWriteTokens) * p[0] + u.cacheWriteTokens * p[3] + u.cacheReadTokens * p[2] + u.outputTokens * p[1]) / 1e6;
const P = (d) => d.usage.inputTokens + d.usage.cacheReadTokens;
const sum = (rows, f) => rows.reduce((s, d) => s + f(d), 0);

console.log('1. Does the 5x long-prompt price for Haiku show up on the bill?  (calls whose prompt passed 100,000 tokens)');
const z = D.filter((d) => model[d.agent] === 'anthropic/claude-haiku-5.5');
const over = z.filter((d) => P(d) > 100000), under = z.filter((d) => P(d) <= 100000);
console.log(`   ${over.length} of ${z.length} Haiku calls were over 100k tokens`);
console.log(`   over 100k:  billed $${sum(over, (d) => d.costUsd).toFixed(4)}   normal price would be $${sum(over, (d) => bill(d.usage, HAIKU.p)).toFixed(4)}   5x price would be $${sum(over, (d) => bill(d.usage, HAIKU.long)).toFixed(4)}`);
console.log(`   under 100k: billed $${sum(under, (d) => d.costUsd).toFixed(4)}   normal price would be $${sum(under, (d) => bill(d.usage, HAIKU.p)).toFixed(4)}`);

console.log('\n2. The largest prompt each model really sent in run 1 (anything beyond is extrapolated from the price list, never seen):');
for (const a of Object.keys(model)) { const r = D.filter((d) => d.agent === a); console.log(`   ${model[a].padEnd(30)} ${Math.max(...r.map(P)).toLocaleString('en-US').padStart(8)} tokens, at turn ${Math.max(...r.map((d) => d.contextTurns))}`); }

console.log('\n3. Is the prompt\'s growth a straight line?  (tokens added per turn, by stretch of the run)');
for (const a of Object.keys(model)) {
  const rows = D.filter((d) => d.agent === a);
  const slope = (lo, hi) => { const r = rows.filter((d) => d.contextTurns >= lo && d.contextTurns < hi); if (r.length < 5) return NaN; const k = r.map((d) => d.contextTurns), p = r.map(P), mk = sum(k, (x) => x) / k.length, mp = sum(p, (x) => x) / p.length; return k.reduce((s, x, i) => s + (x - mk) * (p[i] - mp), 0) / k.reduce((s, x) => s + (x - mk) ** 2, 0); };
  console.log(`   ${model[a].padEnd(30)} turns 0-80: ${slope(0, 80).toFixed(0).padStart(4)}   80-160: ${slope(80, 160).toFixed(0).padStart(4)}   160-245: ${slope(160, 245).toFixed(0).padStart(4)}`);
}

console.log('\n4. Claude calls that were warm (did not re-write their memory) against cold ones (re-wrote it all):');
for (const a of Object.keys(model).filter((a) => model[a].startsWith('anthropic'))) {
  const rows = D.filter((d) => d.agent === a && d.contextTurns > 5);
  const cold = rows.filter((d) => d.usage.cacheWriteTokens >= 3000), warm = rows.filter((d) => d.usage.cacheWriteTokens < 3000);
  console.log(`   ${model[a].padEnd(30)} warm ${String(warm.length).padStart(3)} calls avg $${(sum(warm, (d) => d.costUsd) / warm.length).toFixed(4)}   cold ${String(cold.length).padStart(2)} calls avg $${(cold.length ? sum(cold, (d) => d.costUsd) / cold.length : 0).toFixed(4)}   cold calls = ${(sum(cold, (d) => d.costUsd) / sum(D.filter((d) => d.agent === a), (d) => d.costUsd) * 100).toFixed(0)}% of this model's bill`);
}

console.log('\n5. Calls asked twice because the first reply could not be used (both are billed):');
for (const a of Object.keys(model)) { const r = D.filter((d) => d.agent === a); console.log(`   ${model[a].padEnd(30)} ${(r.filter((d) => d.rawRetry != null).length / r.length * 100).toFixed(1)}% of calls`); }
