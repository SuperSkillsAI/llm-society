// The cost model: what one call and one round cost, from run 1's real token counts and OpenRouter's live prices.
// Used by tools/cost-model.mjs (the numbers) and tools/risk-model.mjs (what can make them wrong). Free: reads logs only.
import fs from 'node:fs';

// dollars per million tokens: [input, output, cache read, cache write]. `long`: the price once a prompt passes `above` tokens.
export const STD = {
  'anthropic/claude-fable-5.1': { p: [10, 50, 0.25, 12.5] },
  'openai/gpt-6-astra': { p: [10, 50, 1, 12.5], long: { above: 272000, p: [20, 75, 2, 25] } },
  'anthropic/claude-opus-5.5': { p: [4, 20, 0.2, 5] },
  'openai/gpt-5.6-sol': { p: [4, 20, 0.4, 5], long: { above: 272000, p: [8, 30, 0.8, 10] } },
  'anthropic/claude-sonnet-5.5': { p: [2, 10, 0.1, 2.5] },
  'openai/gpt-6.1-sol': { p: [2, 10, 0.1, 2.5], long: { above: 272000, p: [4, 15, 0.2, 5] } },
  'anthropic/claude-haiku-5.5': { p: [0.1, 0.5, 0.01, 0.125], long: { above: 100000, p: [0.5, 2.5, 0.05, 0.625] } },
  'openai/gpt-6-luna': { p: [0.1, 0.5, 0.01, 0.125], long: { above: 272000, p: [0.2, 0.75, 0.02, 0.25] } },
};
export const FLEX = {   // OpenAI's own half-price tier (live prices, 2026-11-13). Claude has none.
  'openai/gpt-6-astra': { p: [5, 25, 0.5, 6.25], long: { above: 272000, p: [10, 37.5, 1, 12.5] } },
  'openai/gpt-5.6-sol': { p: [2, 10, 0.2, 2.5], long: { above: 272000, p: [4, 15, 0.4, 5] } },
  'openai/gpt-6.1-sol': { p: [1, 5, 0.05, 1.25], long: { above: 272000, p: [2, 7.5, 0.1, 2.5] } },
  'openai/gpt-6-luna': { p: [0.05, 0.25, 0.005, 0.0625], long: { above: 272000, p: [0.1, 0.375, 0.01, 0.125] } },
};
export const BATCH = {  // ":batch" prices (asynchronous; caching inside a batch is not documented). Long-prompt rate assumed half of standard.
  'anthropic/claude-fable-5.1': { p: [5, 25, 0.125, 6.25] }, 'anthropic/claude-opus-5.5': { p: [2, 10, 0.1, 2.5] },
  'anthropic/claude-sonnet-5.5': { p: [1, 5, 0.05, 1.25] }, 'anthropic/claude-haiku-5.5': { p: [0.05, 0.25, 0.005, 0.0625], long: { above: 100000, p: [0.25, 1.25, 0.025, 0.3125] } },
};
export const isClaude = (m) => m.startsWith('anthropic/');
// how long each cache lasts without being read (seconds)
export const cacheLife = (m, { claude1h = false } = {}) => (isClaude(m) ? (claude1h ? 3600 : 300) : 1800);

export function createCostModel(root) {
  const meta = JSON.parse(fs.readFileSync(`${root}/run-meta.json`, 'utf8'));
  const D = fs.readFileSync(`${root}/decisions.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((d) => d.brain === 'llm' && d.usage);
  const model = Object.fromEntries(meta.lineup.map((l) => [l.agent, l.model]));
  const MODELS = Object.values(model);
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
    const gaps = rows.slice(1).map((d, i) => (d.t - rows[i].t) / 1000);
    fit[m] = {
      agent, a: f.a, b: f.b, bLate: late.b, sys, view: Math.round(tpc * chars[Math.floor(chars.length / 2)]),
      out: rows.reduce((s, d) => s + d.usage.outputTokens, 0) / rows.length, retry: rows.filter((d) => d.rawRetry != null).length / rows.length,
      cold5m: gaps.filter((g) => g > 300).length / gaps.length, cold30m: gaps.filter((g) => g > 1800).length / gaps.length, cold1h: gaps.filter((g) => g > 3600).length / gaps.length,
      maxTurn: Math.max(...rows.map((d) => d.contextTurns)), actual: rows.reduce((s, d) => s + d.costUsd, 0), rows,
    };
  }
  const choose = (table, m, prompt) => { const t = table[m]; return t.long && prompt > t.long.above ? t.long.p : t.p; };
  const promptAt = (m, k, { growth = 'avg', slopeMult = 1 } = {}) => { const f = fit[m]; if (growth === 'late' && k > f.maxTurn) return f.a + f.b * slopeMult * f.maxTurn + f.bLate * slopeMult * (k - f.maxTurn); return f.a + f.b * slopeMult * k; };

  // Cost of one call at turn k (k earlier turns in memory). Options:
  //  table     the price table; cache 'marks' (the cache works) or 'none' (how run 1 sent OpenAI calls: only the system prompt is read);
  //  cold      the cache had run out: the whole memory is written again;  ttl1h  Claude's 1-hour cache (its writes cost 2x input);
  //  outMult   thinking and answers that many times longer;  slopeMult  memory that grows that many times faster;
  //  claudeSurcharge  (hypothetical) Claude charges 2x input and 1.5x output once a prompt passes 200,000 tokens;
  //  billedTimeouts   share of extra calls that time out on our side but are billed anyway.
  function call(m, k, { table, cache = 'marks', cold = false, ttl1h = false, growth = 'avg', outMult = 1, slopeMult = 1, claudeSurcharge = false, billedTimeouts = 0 }) {
    const f = fit[m], P = promptAt(m, k, { growth, slopeMult });
    let pr = choose(table, m, P);
    if (claudeSurcharge && isClaude(m) && P > 200000) pr = [pr[0] * 2, pr[1] * 1.5, pr[2] * 2, pr[3] * 2];
    const write = ttl1h && isClaude(m) ? pr[0] * 2 : pr[3];
    const V = f.view, W = f.b * slopeMult, out = f.out * outMult;
    let usd;
    if (cache === 'none') usd = (f.sys * pr[2] + (P - f.sys) * pr[3] + out * pr[1]) / 1e6;
    else if (cold) usd = ((P - V) * write + V * pr[0] + out * pr[1]) / 1e6;
    else usd = (Math.max(0, P - V - W) * pr[2] + W * write + V * pr[0] + out * pr[1]) / 1e6;
    return usd * (1 + f.retry) * (1 + billedTimeouts);   // a reply that could not be used is asked again, and both are billed
  }
  return { meta, D, model, MODELS, fit, call, promptAt, choose };
}

// ---- the three setups the study could use
export const SETUPS = {
  standard: { name: 'Standard prices, Claude 5-minute cache (as built)', table: () => STD, ttl1h: false },
  flex5: { name: 'OpenAI flex, Claude 5-minute cache', table: (m) => (FLEX[m] ? FLEX : STD), ttl1h: false },
  flex1: { name: 'OpenAI flex, Claude 1-hour cache', table: (m) => (FLEX[m] ? FLEX : STD), ttl1h: true },
};

// Per-round cost series for a setup, over `rounds` rounds. `drops`: [{ round, seconds }]: an outage, pause or restart that lasted
// `seconds`, ending in that round. Every agent whose cache lasts less than that pays to write its memory again in that round.
// risk: the options of call() above (outMult, slopeMult, claudeSurcharge, billedTimeouts, cache).
export function roundSeries(cm, setup, rounds, { drops = [], risk = {}, openaiCache = true } = {}) {
  const at = new Map(drops.map((d) => [d.round, d.seconds]));
  const out = [];
  for (let k = 0; k < rounds; k++) {
    let sum = 0;
    for (const m of cm.MODELS) {
      const gap = at.get(k + 1) ?? 0;
      const cold = gap > cacheLife(m, { claude1h: setup.ttl1h });
      sum += cm.call(m, k, { table: setup.table(m), ttl1h: setup.ttl1h, cold, ...risk, ...(isClaude(m) || openaiCache ? {} : { cache: 'none' }) });
    }
    out.push(sum);
  }
  return out;
}
// n evenly spaced outages over a run
export const evenDrops = (n, rounds, seconds) => Array.from({ length: n }, (_, i) => ({ round: Math.max(1, Math.round(((i + 0.5) * rounds) / n)), seconds }));
export const sum = (v, upTo = v.length) => { let s = 0; for (let i = 0; i < upTo; i++) s += v[i]; return s; };
