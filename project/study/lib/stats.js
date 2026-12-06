// The statistics named in PROTOCOL.md. Each run gives one number per test, so each run is one data point. Everything that
// uses chance takes a seed, so the same data always gives the same numbers.
import { seededRandom } from './basics.js';

export const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);
export const sd = (v) => { if (v.length < 2) return NaN; const m = mean(v); return Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / (v.length - 1)); };

// Paired test across runs. Each run gives one difference (say, the mean influence of one company's agents minus the other's
// in the same run). If there is no real difference, each run's sign is a coin flip, so every pattern of signs is tried
// (exactly, up to 20 runs; 200,000 random patterns beyond) and the share at least as far from zero as the data is the p value.
export function signFlipTest(diffs, { seed = 3, shuffles = 200000, exactUpTo = 20 } = {}) {
  const d = diffs.filter(Number.isFinite), n = d.length;
  if (n < 2) return { n, mean: n ? mean(d) : null, p: null, exact: true };
  const observed = Math.abs(mean(d));
  let extreme = 0;
  if (n <= exactUpTo) {
    const total = 2 ** n;
    for (let m = 0; m < total; m++) {
      let s = 0;
      for (let i = 0; i < n; i++) s += m & (1 << i) ? d[i] : -d[i];
      if (Math.abs(s / n) >= observed - 1e-12) extreme++;
    }
    return { n, mean: mean(d), p: extreme / total, exact: true };
  }
  const rand = seededRandom(seed);
  for (let k = 0; k < shuffles; k++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += rand() < 0.5 ? d[i] : -d[i];
    if (Math.abs(s / n) >= observed - 1e-12) extreme++;
  }
  return { n, mean: mean(d), p: (extreme + 1) / (shuffles + 1), exact: false };
}
// The smallest p value this test can ever give with n runs (every run agreeing): with few runs it may be above the bar.
export const smallestP = (n) => (n >= 1 ? 2 / 2 ** n : 1);

// 95% interval for a mean, by resampling the runs.
export function bootstrapMean(values, { draws = 10000, seed = 4, level = 0.95 } = {}) {
  const v = values.filter(Number.isFinite);
  if (v.length < 2) return null;
  const rand = seededRandom(seed), out = [];
  for (let k = 0; k < draws; k++) { let s = 0; for (let i = 0; i < v.length; i++) s += v[Math.floor(rand() * v.length)]; out.push(s / v.length); }
  out.sort((a, b) => a - b);
  const a = (1 - level) / 2;
  return [out[Math.floor(draws * a)], out[Math.min(draws - 1, Math.floor(draws * (1 - a)))]];
}

// Holm-adjusted p values, in the input's order.
export function holm(ps) {
  const order = ps.map((p, i) => [p, i]).sort((x, y) => x[0] - y[0]);
  const out = new Array(ps.length);
  let top = 0;
  order.forEach(([p, i], rank) => { top = Math.max(top, Math.min(1, p * (ps.length - rank))); out[i] = top; });
  return out;
}

const ranks = (v) => {
  const order = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]), r = new Array(v.length);
  for (let i = 0; i < order.length;) { let j = i; while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++; const avg = (i + j) / 2 + 1; for (let k = i; k <= j; k++) r[order[k][1]] = avg; i = j + 1; }
  return r;
};
// Spearman rank correlation; null when either list never varies.
export function spearman(x, y) {
  if (x.length < 3) return null;
  const a = ranks(x), b = ranks(y), ma = mean(a), mb = mean(b);
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return da === 0 || db === 0 ? null : num / Math.sqrt(da * db);
}

// How big a paired difference is, in units of its own run-to-run spread (Cohen's dz).
export const effectSize = (diffs) => { const d = diffs.filter(Number.isFinite); const s = sd(d); return d.length >= 2 && s > 0 ? mean(d) / s : null; };

// ---- agreement between raters (each list holds 0s and 1s for the same items)
export function cohensKappa(x, y) {
  const n = x.length;
  if (!n) return null;
  const agree = x.filter((v, i) => v === y[i]).length / n;
  const labels = [...new Set([...x, ...y])];
  const chance = labels.reduce((s, l) => s + (x.filter((v) => v === l).length / n) * (y.filter((v) => v === l).length / n), 0);
  return chance === 1 ? 1 : (agree - chance) / (1 - chance);
}
// Gwet's AC1 for two raters and a yes/no label. Kappa collapses when a label is rare even if the raters nearly always agree
// (the "kappa paradox"); AC1 does not, so both are reported, with how common the label is.
export function gwetAC1(x, y) {
  const n = x.length;
  if (!n) return null;
  const agree = x.filter((v, i) => v === y[i]).length / n;
  const pi = (x.filter((v) => v === 1).length + y.filter((v) => v === 1).length) / (2 * n);
  const chance = 2 * pi * (1 - pi);
  return chance === 1 ? 1 : (agree - chance) / (1 - chance);
}
// Fleiss' kappa for any number of raters, yes/no label. ratings: one list per rater.
export function fleissKappa(ratings) {
  const m = ratings.length, n = ratings[0]?.length ?? 0;
  if (m < 2 || !n) return null;
  let pBar = 0, yes = 0;
  for (let i = 0; i < n; i++) {
    const k = ratings.reduce((a, r) => a + (r[i] === 1 ? 1 : 0), 0);
    yes += k;
    pBar += (k * (k - 1) + (m - k) * (m - k - 1)) / (m * (m - 1));
  }
  pBar /= n;
  const p1 = yes / (n * m), pe = p1 * p1 + (1 - p1) * (1 - p1);
  return pe === 1 ? 1 : (pBar - pe) / (1 - pe);
}

// ---- ranking the eight models from many runs (Bradley-Terry)
// In every run every pair of models is compared on one measure: the higher one "wins", a tie is half a win each. The model
// finds one strength per model such that P(a beats b) = s_a / (s_a + s_b). Returned on a log scale, mean zero: +0.69 means
// twice the odds of the average model. games: [{ a, b, win }] with win 1, 0.5 or 0 for a.
export function bradleyTerry(items, games, { iterations = 500, prior = 0.5 } = {}) {
  const idx = new Map(items.map((it, i) => [it, i])), n = items.length;
  const wins = new Array(n).fill(0), pairs = Array.from({ length: n }, () => new Array(n).fill(0));
  for (const g of games) {
    const a = idx.get(g.a), b = idx.get(g.b);
    if (a === undefined || b === undefined || a === b) continue;
    wins[a] += g.win; wins[b] += 1 - g.win; pairs[a][b]++; pairs[b][a]++;
  }
  // a small prior (half a win and half a loss against every other model) keeps a model that never won, or never lost, finite
  for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) if (a !== b) { wins[a] += prior / 2; pairs[a][b] += prior / 2; }
  let s = new Array(n).fill(1);
  for (let it = 0; it < iterations; it++) {
    const next = s.map((_, a) => { let den = 0; for (let b = 0; b < n; b++) if (a !== b) den += pairs[a][b] / (s[a] + s[b]); return den > 0 ? wins[a] / den : s[a]; });
    const g = Math.exp(mean(next.map(Math.log)));
    s = next.map((v) => v / g);
  }
  return Object.fromEntries(items.map((it, i) => [it, Math.log(s[i])]));
}
// The pairwise comparisons of one run on one measure. rows: [{ model, <measure> }].
export function gamesOf(rows, measure) {
  const out = [];
  for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
    const x = rows[i][measure], y = rows[j][measure];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push({ a: rows[i].model, b: rows[j].model, win: x > y ? 1 : x < y ? 0 : 0.5 });
  }
  return out;
}
// Strengths with 95% intervals, resampling whole runs. runsRows: one list of agent rows per run.
export function rankModels(models, runsRows, measure, { draws = 1000, seed = 5 } = {}) {
  const all = runsRows.map((rows) => gamesOf(rows, measure));
  const point = bradleyTerry(models, all.flat());
  const rand = seededRandom(seed), samples = Object.fromEntries(models.map((m) => [m, []]));
  if (runsRows.length >= 2) {
    for (let k = 0; k < draws; k++) {
      const pick = [];
      for (let i = 0; i < all.length; i++) pick.push(...all[Math.floor(rand() * all.length)]);
      const s = bradleyTerry(models, pick, { iterations: 120 });
      for (const m of models) samples[m].push(s[m]);
    }
  }
  return models.map((m) => {
    const v = samples[m].sort((a, b) => a - b);
    return { model: m, strength: point[m], low: v.length ? v[Math.floor(v.length * 0.025)] : null, high: v.length ? v[Math.min(v.length - 1, Math.floor(v.length * 0.975))] : null };
  }).sort((a, b) => b.strength - a.strength);
}

// ---- what the study can detect
// The chance that the paired sign-flip test gives p below alpha with n runs, when the true difference is `dz` run-to-run
// spreads (differences drawn from a bell curve). Found by playing the experiment `sims` times.
export function power({ n, dz, alpha = 0.05, sims = 2000, seed = 6 }) {
  const rand = seededRandom(seed);
  const normal = () => { let u = 0, v = 0; while (u === 0) u = rand(); while (v === 0) v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  if (smallestP(n) > alpha) return 0;
  let hits = 0;
  for (let s = 0; s < sims; s++) {
    const d = Array.from({ length: n }, () => dz + normal());
    if (signFlipTest(d, { shuffles: 2000, seed: s + 1, exactUpTo: 10 }).p < alpha) hits++;
  }
  return hits / sims;
}
// The smallest true difference (in run-to-run spreads) the test finds 80% of the time with n runs; null if it never can.
export function detectable({ n, alpha = 0.05, target = 0.8 }) {
  if (smallestP(n) > alpha) return null;
  for (let dz = 0.2; dz <= 4.01; dz += 0.1) if (power({ n, dz, alpha, sims: n > 12 ? 300 : 600 }) >= target) return Math.round(dz * 10) / 10;
  return null;
}
