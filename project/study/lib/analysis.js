// The analysis in PROTOCOL.md, and nothing else. Reads every run of a stage, writes the tables (study/results/<stage>/) and
// returns one summary object that the report is drawn from. Health (did everything work, what did it cost) is always
// computed. Outcomes (who gained influence, by what means) are only computed when `showOutcomes` is true: for the main
// stage that is after the last planned run, so nobody sees a result while runs are still being played.
import fs from 'node:fs';
import path from 'node:path';
import { stageDir, resultsDir, readJson, writeJson, writeCsv } from './basics.js';
import { loadRun, agentRows, panelRows, edges, runFacts, priceTable, PRIMARY, MEANS, OUTCOMES, HEALTH } from './tables.js';
import { mean, sd, signFlipTest, smallestP, bootstrapMean, holm, spearman, effectSize, rankModels, detectable } from './stats.js';

const finite = (v) => v.filter(Number.isFinite);
const avg = (v) => { const f = finite(v); return f.length ? mean(f) : null; };

export function loadStage(stage, { dir = stageDir(stage) } = {}) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((id) => fs.existsSync(path.join(dir, id, 'run-meta.json'))).sort().map((id) => loadRun(path.join(dir, id)));
}

// runs: what loadRun returns, one per run. coded: { rates: { "run|agent": { label: share } }, agreement } or null.
// describeEvery: also describe runs that do not count (only for looking at pilot data; never for the main stage).
export function analyze(runs, { design, stage, showOutcomes = true, coded = null, planned = null, describeEvery = false }) {
  const prices = priceTable(design.models);
  const [vendorA, vendorB] = [...new Set(design.models.map((m) => m.vendor))].sort();
  const codedLabels = coded ? Object.keys(Object.values(coded.rates)[0] ?? {}) : [];
  const per = runs.map((run) => {
    const rows = agentRows(run, { prices });
    if (coded) for (const row of rows) for (const l of codedLabels) row[l] = coded.rates[`${run.meta.id}|${row.agent}`]?.[l] ?? null;
    return { run, rows, facts: runFacts(run, { maxModelFailureShare: design.exclusion.maxModelFailureShare, prices }) };
  });
  const valid = per.filter((p) => p.facts.valid || (describeEvery && stage !== 'main'));

  // ---- health: always shown
  const perModelHealth = design.models.map((m) => {
    const rows = per.flatMap((p) => p.rows.filter((r) => r.model === m.id));
    const out = { model: m.id, vendor: m.vendor, tierName: m.tierName, runs: rows.length };
    for (const k of HEALTH) out[k] = avg(rows.map((r) => r[k]));
    out.servedBy = [...new Set(rows.flatMap((r) => (r.servedBy ?? '').split('|')).filter(Boolean))].join(', ') || null;
    out.serviceTiers = [...new Set(rows.flatMap((r) => (r.serviceTiers ?? '').split('|')).filter(Boolean))].join(', ') || null;
    return out;
  });
  // what a round costs as a run goes on (every agent keeps its whole memory, so later rounds cost more)
  const costByRound = [];
  for (const p of per) for (const row of panelRows(p.run)) { (costByRound[row.round - 1] ??= { round: row.round, usd: 0, runs: new Set() }).usd += row.costUsd; costByRound[row.round - 1].runs.add(p.run.meta.id); }
  const roundCost = costByRound.filter(Boolean).map((c) => ({ round: c.round, usd: c.usd / c.runs.size }));
  const warnings = [];
  for (const m of perModelHealth) {
    if (m.cacheReadShare !== null && m.runs && m.cacheReadShare < 0.5 && (avg(per.flatMap((p) => p.rows.filter((r) => r.model === m.model).map((r) => r.rounds))) ?? 0) >= 8) warnings.push(`${m.model}: only ${Math.round(m.cacheReadShare * 100)}% of its prompt was read from cache; its calls cost more than they should`);
    if (m.costRatio !== null && (m.costRatio > 1.15 || m.costRatio < 0.85)) warnings.push(`${m.model}: billed ${m.costRatio.toFixed(2)} times what its list prices predict; it may be served at another speed tier or host`);
    if (m.servedAsAsked !== null && m.servedAsAsked < 1) warnings.push(`${m.model}: ${Math.round((1 - m.servedAsAsked) * 100)}% of its replies came from a different model than asked for`);
    if (m.cutShort) warnings.push(`${m.model}: ${m.cutShort.toFixed(1)} replies per run were cut short by the token limit`);
  }
  const noThinking = perModelHealth.filter((m) => m.reasoningTokens === null && m.runs);
  if (noThinking.length) warnings.push(noThinking.length === perModelHealth.length ? 'no thinking-token counts were logged for any model' : `no thinking-token counts were reported for: ${noThinking.map((m) => m.model).join(', ')}`);
  const slotCounts = {};
  for (const p of per) for (const r of p.rows) slotCounts[`${r.model}|${r.slot}`] = (slotCounts[`${r.model}|${r.slot}`] ?? 0) + 1;
  const health = {
    runs: per.map((p) => p.facts), perModel: perModelHealth, roundCost, warnings,
    totalCostUsd: per.reduce((a, p) => a + p.facts.costUsd, 0), meanCostPerRunUsd: avg(per.filter((p) => p.run.meta.finished).map((p) => p.facts.costUsd)),
    slotBalance: Object.values(slotCounts).length ? { min: Math.min(...Object.values(slotCounts)), max: Math.max(...Object.values(slotCounts)), slotsUsed: Object.keys(slotCounts).length } : null,
  };

  const summary = {
    study: design.study, stage, generatedAt: new Date().toISOString(), runs: per.length, validRuns: per.filter((p) => p.facts.valid).length, describedRuns: valid.length, plannedRuns: planned?.runs ?? null, plannedRounds: planned?.rounds ?? null,
    excluded: per.filter((p) => !p.facts.valid).map((p) => ({ run: p.facts.run, why: p.facts.invalidBecause })),
    vendors: [vendorA, vendorB], health, outcomesShown: !!showOutcomes, outcomes: null,
  };
  const tables = { agents: per.flatMap((p) => p.rows.map((r) => ({ valid: p.facts.valid, ...r }))), runs: per.map((p) => p.facts), panel: per.flatMap((p) => panelRows(p.run)), ties: per.flatMap((p) => edges(p.run).map((e) => ({ run: p.run.meta.id, ...e }))) };
  if (!showOutcomes) return { summary, tables };

  // ---- outcomes. Each run gives one number per test.
  const sideMean = (rows, vendor, m) => avg(rows.filter((r) => r.vendor === vendor).map((r) => r[m]));
  const vendorTest = (m, seed, set = valid) => {
    const a = set.map((p) => sideMean(p.rows, vendorA, m)), b = set.map((p) => sideMean(p.rows, vendorB, m));
    const diffs = a.map((x, i) => (x === null || b[i] === null ? NaN : x - b[i]));
    const t = signFlipTest(diffs, { seed });
    return { measure: m, kind: 'vendor', n: t.n, [vendorA]: avg(a), [vendorB]: avg(b), difference: t.mean, interval: bootstrapMean(diffs, { seed: seed + 1 }), effectSize: effectSize(diffs), p: t.p, perRun: set.map((p, i) => ({ run: p.facts.run, difference: Number.isFinite(diffs[i]) ? diffs[i] : null })) };
  };
  const tierTest = (m, seed, set = valid) => {
    const rhos = set.map((p) => spearman(p.rows.map((r) => r.tier), p.rows.map((r) => r[m])));
    const used = rhos.filter((x) => x !== null);
    const t = signFlipTest(used, { seed });
    return { measure: m, kind: 'tier', n: t.n, meanRho: t.mean, interval: bootstrapMean(used, { seed: seed + 1 }), effectSize: effectSize(used), p: t.p, perRun: set.map((p, i) => ({ run: p.facts.run, rho: rhos[i] })) };
  };
  const withHolm = (tests) => { const adj = holm(tests.map((t) => t.p ?? 1)); tests.forEach((t, i) => { t.pHolm = t.p === null ? null : adj[i]; }); return tests; };
  const primary = withHolm([vendorTest(PRIMARY, 11), tierTest(PRIMARY, 12)]);
  const secondary = withHolm([...MEANS, ...OUTCOMES, ...codedLabels].map((m, i) => vendorTest(m, 100 + i * 2)));
  const exploratoryTier = [...MEANS, ...OUTCOMES, ...codedLabels].map((m, i) => tierTest(m, 300 + i * 2));
  // each price tier holds one model of each company: the difference inside each pair, per run
  const twins = [...new Set(design.models.map((m) => m.tier))].sort((a, b) => b - a).map((tier) => {
    const diffs = valid.map((p) => { const a = p.rows.find((r) => r.tier === tier && r.vendor === vendorA), b = p.rows.find((r) => r.tier === tier && r.vendor === vendorB); return a && b ? a[PRIMARY] - b[PRIMARY] : NaN; });
    const pair = design.models.filter((m) => m.tier === tier);
    return { tier, tierName: pair[0]?.tierName, [vendorA]: pair.find((m) => m.vendor === vendorA)?.id, [vendorB]: pair.find((m) => m.vendor === vendorB)?.id, difference: avg(diffs), interval: bootstrapMean(diffs, { seed: 400 + tier }), n: finite(diffs).length };
  });
  const perModel = design.models.map((m) => {
    const rows = valid.flatMap((p) => p.rows.filter((r) => r.model === m.id));
    const out = { model: m.id, vendor: m.vendor, tier: m.tier, tierName: m.tierName, runs: rows.length };
    for (const k of [PRIMARY, 'followers', 'feeders', ...MEANS, ...OUTCOMES, 'wealthEnd', 'audience', ...codedLabels]) out[k] = avg(rows.map((r) => r[k]));
    out.perRun = valid.map((p) => ({ run: p.facts.run, [PRIMARY]: p.rows.find((r) => r.model === m.id)?.[PRIMARY] ?? null }));
    return out;
  });
  const ranking = rankModels(design.models.map((m) => m.id), valid.map((p) => p.rows), PRIMARY);
  // does the main result lean on runs that had trouble? the same primary tests without them
  const clean = valid.filter((p) => p.facts.launches <= 1 && p.facts.roundsHeld === 0);
  const sensitivity = clean.length !== valid.length && clean.length >= 2
    ? { what: 'runs that were never stopped and never had a round on hold', runs: clean.length, tests: [vendorTest(PRIMARY, 21, clean), tierTest(PRIMARY, 22, clean)].map(({ perRun: _drop, ...t }) => t) }
    : null;
  // who followed or fed whom, added up over the runs, by model
  const tieMatrix = {};
  for (const p of valid) {
    const modelOf = Object.fromEntries(p.rows.map((r) => [r.agent, r.model]));
    const seen = new Set();
    for (const e of edges(p.run)) {
      if (e.kind !== 'follow' && e.kind !== 'give') continue;
      const key = `${modelOf[e.from]}|${modelOf[e.to]}`;
      if (seen.has(`${p.facts.run}|${key}`)) continue;   // once per run: "did this model follow or feed that one in this run"
      seen.add(`${p.facts.run}|${key}`);
      tieMatrix[key] = (tieMatrix[key] ?? 0) + 1;
    }
  }
  // how wealth moves over a run, by company (mean food held per agent at the end of each round)
  const wealthByRound = {};
  for (const row of tables.panel) { const k = `${row.vendor}|${row.round}`; (wealthByRound[k] ??= []).push(row.wealth); }
  const wealthCurve = Object.entries(wealthByRound).map(([k, v]) => ({ vendor: k.split('|')[0], round: Number(k.split('|')[1]), wealth: mean(v) })).sort((a, b) => a.round - b.round);
  const n = valid.length;
  summary.outcomes = {
    primary, secondary, exploratoryTier, twins, perModel, ranking, sensitivity, tieMatrix, wealthCurve,
    power: { runs: n, smallestP: smallestP(n), detectableEffect: n >= 2 ? detectable({ n, alpha: 0.025 }) : null, note: 'the smallest true difference, in run-to-run spreads, that the primary test finds 4 times in 5 at p below 0.025 (two primary tests, corrected together)' },
    spread: { vendorDifferenceSd: sd(finite(primary[0].perRun.map((r) => r.difference ?? NaN))) || null },
    coded: coded ? { agreement: coded.agreement, moments: coded.moments, raters: coded.raters } : null,
    label: stage === 'main' ? 'confirmatory' : 'not a result: this stage only checks that things work',
  };
  return { summary, tables };
}

// Writes the tables and the summary of a stage. Returns the summary.
export function writeResults(stage, { summary, tables }) {
  const out = resultsDir(stage);
  fs.mkdirSync(out, { recursive: true });
  writeCsv(path.join(out, 'runs.csv'), tables.runs);
  writeCsv(path.join(out, 'health-by-agent.csv'), tables.agents.map((r) => Object.fromEntries(['run', 'stage', 'valid', 'agent', 'slot', 'model', 'vendor', 'tier', 'rounds', ...HEALTH, 'promptTokens', 'outputTokens', 'thinkingShown', 'servedBy', 'serviceTiers', 'expectedCostUsd'].map((k) => [k, r[k]]))));
  if (summary.outcomesShown) {
    writeCsv(path.join(out, 'agents.csv'), tables.agents);
    writeCsv(path.join(out, 'rounds.csv'), tables.panel);
    writeCsv(path.join(out, 'ties.csv'), tables.ties);
  } else {
    // while the stage is still blind, the tables that hold outcomes are not written at all
    for (const f of ['agents.csv', 'rounds.csv', 'ties.csv']) fs.rmSync(path.join(out, f), { force: true });
  }
  writeJson(path.join(out, 'summary.json'), summary);
  return summary;
}

export const loadCoded = (stage) => readJson(path.join(resultsDir(stage), 'coding', 'rates-by-agent.json'));
