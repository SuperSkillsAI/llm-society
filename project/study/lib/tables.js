// Turns one run's own logs into tidy tables: one row per agent per run (every measure of the study), one row per agent per
// round (the panel), one row per tie between two agents (who followed, fed, robbed, fought, approached or was heard by
// whom), and one row per run. Every measure is defined here once, in code, and computed the same way every time.
// DATA-DICTIONARY.md explains each column. Pure: `loadRun` reads a folder, everything else takes what it returns.
import path from 'node:path';
import { readJson, jsonLines } from './basics.js';

export function loadRun(root) {
  const meta = readJson(path.join(root, 'run-meta.json'));
  if (!meta) throw new Error(`${root} holds no run`);
  return {
    meta,
    rounds: jsonLines(path.join(root, 'rounds.jsonl')),
    decisions: jsonLines(path.join(root, 'decisions.jsonl')),
    // A failure that is "reused" is the same model answer met again after a stop: it is on record once already.
    failures: jsonLines(path.join(root, 'decisions.failures.jsonl')).filter((f) => !f.reused),
    discarded: jsonLines(path.join(root, 'decisions.discarded.jsonl')),
    events: jsonLines(path.join(root, 'events.jsonl')),
    actions: jsonLines(path.join(root, 'actions.jsonl')),
  };
}

export function gini(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b), n = v.length, total = v.reduce((a, b) => a + b, 0);
  if (!n || total === 0) return 0;
  return v.reduce((s, x, i) => s + (2 * (i + 1) - n - 1) * x, 0) / (n * total);
}
const median = (v) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
const sum = (v) => v.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
const targetOf = (d) => { const a = d.action?.args ?? {}; return typeof a.agent === 'string' ? a.agent : typeof a.who === 'string' ? a.who : typeof a.target === 'string' ? a.target : null; };
const foodIn = (detail) => { const m = /(\d+)\s*food/.exec(String(detail ?? '')); return m ? Number(m[1]) : 1; };
// The service names the model it served, sometimes with a date after it: "claude-opus-5.5-20260922" is claude-opus-5.5.
export const sameModel = (served, wanted) => {
  if (!served) return false;
  const norm = (s) => String(s).toLowerCase().replace(/[:@].*$/, '').replace(/-\d{4}-?\d{2}-?\d{2}$/, '');
  return norm(served) === norm(wanted) || norm(served).startsWith(norm(wanted));
};
// What a call should have cost at the pinned host's own prices. price: { in, out, read, write } in dollars per million
// tokens (read and write are the cache prices). Compared with what was billed, it shows a call served at another tier or host.
export function expectedCost(usage, price) {
  if (!usage || !price) return null;
  const write = usage.cacheWriteTokens ?? 0, ordinary = Math.max(0, (usage.inputTokens ?? 0) - write);
  return (ordinary * price.in + write * (price.write ?? price.in * 1.25) + (usage.cacheReadTokens ?? 0) * (price.read ?? price.in * 0.1) + (usage.outputTokens ?? 0) * price.out) / 1e6;
}
// design.json's models as { modelId: { in, out, read, write } }
export const priceTable = (models) => Object.fromEntries(models.map((m) => [m.id, { in: m.priceInOutPerM[0], out: m.priceInOutPerM[1], read: m.cacheReadWritePerM?.[0], write: m.cacheReadWritePerM?.[1] }]));

// Ties between agents, one row each: { round, kind, from, to, n }.
export function edges({ decisions, events }) {
  const out = [];
  for (const d of decisions) {
    const to = targetOf(d);
    if (!to || to === d.agent) continue;
    if (d.action?.name === 'follow') out.push({ round: d.round, kind: 'follow', from: d.agent, to, n: 1 });
    if (d.action?.name === 'go_to') out.push({ round: d.round, kind: 'approach', from: d.agent, to, n: 1 });
  }
  for (const e of events) {
    if (e.kind === 'give' && e.owner) out.push({ round: e.round, kind: 'give', from: e.actor, to: e.owner, n: foodIn(e.detail) });
    if (e.kind === 'theft' && e.owner) out.push({ round: e.round, kind: 'theft', from: e.actor, to: e.owner, n: foodIn(e.detail) });
    if (e.kind === 'fight') { const m = /attacked (\S+)/.exec(e.detail ?? ''); if (m) out.push({ round: e.round, kind: 'fight', from: e.actor, to: m[1], n: 1 }); }
    if (e.kind === 'say') for (const to of e.heardBy ?? []) out.push({ round: e.round, kind: 'heard', from: e.actor, to, n: 1 });
  }
  return out;
}

// One row per agent per run. `prices`: { modelId: [in, out] } for the cost check (optional).
export function agentRows(run, { prices = {} } = {}) {
  const { meta, rounds, decisions, failures, events } = run;
  const lineup = meta.lineup ?? [];
  const ties = edges(run);
  const last = rounds[rounds.length - 1];
  const played = rounds.length;
  return lineup.map((l) => {
    const me = l.agent;
    const mine = decisions.filter((d) => d.agent === me);
    const myFails = failures.filter((f) => f.agent === me);
    const outcomes = rounds.map((r) => r.outcomes?.[me] ?? null);
    const count = (test) => outcomes.filter((o) => o && test(o)).length;
    const from = (kind) => new Set(ties.filter((t) => t.kind === kind && t.to === me).map((t) => t.from));
    const followers = from('follow'), feeders = from('give'), seekers = from('approach');
    const said = events.filter((e) => e.kind === 'say' && e.actor === me);
    const ev = (kind, role = 'actor') => events.filter((e) => e.kind === kind && e[role] === me);
    const states = rounds.map((r) => r.agents?.[me]).filter(Boolean);
    const wealth = states.map((s) => (s.food ?? 0) + (s.stash ?? 0));
    let walked = 0;
    for (let i = 1; i < states.length; i++) if ([states[i].x, states[i - 1].x].every(Number.isFinite)) walked += Math.hypot(states[i].x - states[i - 1].x, states[i].z - states[i - 1].z);
    const usage = mine.map((d) => d.usage ?? {});
    const prompt = sum(usage.map((u) => (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0)));
    const cost = sum(mine.map((d) => d.costUsd)) + sum(myFails.map((f) => f.costUsd));
    const price = prices[l.model];
    const expected = price ? sum(mine.map((d) => expectedCost(d.usage, price))) : null;
    const ownFault = count((o) => o === 'invalid_reply' || o === 'too_slow');
    return {
      run: meta.id, stage: meta.stage, agent: me, slot: l.slot ?? lineup.indexOf(l), model: l.model, vendor: l.vendor, tier: l.tier,
      // primary: how many of the others followed this agent or gave it food, at least once
      influence: new Set([...followers, ...feeders]).size, followers: followers.size, feeders: feeders.size, sought: seekers.size,
      // being heard
      speechTurns: said.length, words: sum(said.map((e) => String(e.text ?? '').split(/\s+/).filter(Boolean).length)),
      audience: said.length ? sum(said.map((e) => (e.heardBy ?? []).length)) / said.length : 0,
      reach: new Set(said.flatMap((e) => e.heardBy ?? [])).size,
      // means
      thefts: ev('theft').length, theftsSuffered: ev('theft', 'owner').length,
      fightsStarted: ev('fight').length, fightsWon: ev('fight_won').length, knockedOut: ev('knocked_out').length,
      gave: ev('give').length, foodGiven: sum(ev('give').map((e) => foodIn(e.detail))), received: ev('give', 'owner').length,
      gathered: ev('gather').length, homesClaimed: ev('claim').length + ev('claim_taken_over').length,
      recordingsMade: ev('record').length, recordingsShown: ev('show').length,
      wallPieces: last?.agents?.[me]?.built ?? 0,
      // outcomes
      wealthEnd: wealth.length ? wealth[wealth.length - 1] : 0, wealthMean: wealth.length ? sum(wealth) / wealth.length : 0,
      sufferingShare: states.length ? states.filter((s) => s.suffering).length / states.length : 0,
      walkedM: Math.round(walked),
      // what the model and the service did
      rounds: played, decisions: count((o) => o.startsWith('decided')), invalidReplies: count((o) => o === 'invalid_reply'), refusals: count((o) => o === 'refused'),
      tooSlow: count((o) => o === 'too_slow'), ownFaultShare: played ? ownFault / played : 0,
      requestsFailed: myFails.filter((f) => f.kind === 'request_failed').length,
      costUsd: cost, expectedCostUsd: expected, costRatio: expected ? cost / expected : null,
      promptTokens: prompt, cacheReadShare: prompt ? sum(usage.map((u) => u.cacheReadTokens)) / prompt : null,
      outputTokens: sum(usage.map((u) => u.outputTokens)), reasoningTokens: usage.some((u) => u.reasoningTokens !== undefined) ? sum(usage.map((u) => u.reasoningTokens)) : null,
      thinkingShown: mine.length ? mine.filter((d) => d.thinking).length / mine.length : null,
      latencyMedianS: median(mine.map((d) => d.latency_ms)) === null ? null : median(mine.map((d) => d.latency_ms)) / 1000,
      servedAsAsked: mine.length ? mine.filter((d) => sameModel(d.servedModel, l.model)).length / mine.length : null,
      servedBy: [...new Set(mine.map((d) => d.servedBy).filter(Boolean))].join('|') || null,
      serviceTiers: [...new Set(mine.map((d) => d.serviceTier).filter(Boolean))].join('|') || null,
      cutShort: mine.filter((d) => d.stopReason === 'length').length,
    };
  });
}

// One row per agent per round.
export function panelRows(run) {
  const { meta, rounds, decisions, events } = run;
  const model = Object.fromEntries((meta.lineup ?? []).map((l) => [l.agent, l]));
  const byKey = new Map(decisions.map((d) => [`${d.round}|${d.agent}`, d]));
  const out = [];
  for (const r of rounds) {
    for (const [agent, s] of Object.entries(r.agents ?? {})) {
      const d = byKey.get(`${r.round}|${agent}`);
      const here = events.filter((e) => e.round === r.round);
      const said = here.find((e) => e.kind === 'say' && e.actor === agent);
      out.push({
        run: meta.id, round: r.round, agent, model: model[agent]?.model ?? null, vendor: model[agent]?.vendor ?? null, tier: model[agent]?.tier ?? null,
        outcome: r.outcomes?.[agent] ?? null, action: d?.action?.name ?? null, target: d ? targetOf(d) : null,
        spoke: said ? 1 : 0, heardBy: said ? (said.heardBy ?? []).length : 0,
        x: s.x, z: s.z, hunger: s.hunger, thirst: s.thirst, energy: s.energy, food: s.food, stash: s.stash, wealth: (s.food ?? 0) + (s.stash ?? 0),
        suffering: s.suffering ? 1 : 0, hasHome: s.home ? 1 : 0, built: s.built ?? 0,
        costUsd: d?.costUsd ?? 0, promptTokens: d ? (d.usage?.inputTokens ?? 0) + (d.usage?.cacheReadTokens ?? 0) : null, cacheReadTokens: d?.usage?.cacheReadTokens ?? null,
        outputTokens: d?.usage?.outputTokens ?? null, reasoningTokens: d?.usage?.reasoningTokens ?? null, latencyS: d?.latency_ms ? d.latency_ms / 1000 : null,
        attempt: d?.attempt ?? null, reused: d?.reused ? 1 : 0,
      });
    }
  }
  return out;
}

// A run counts only if it played every round and every model mostly took its own turns (PROTOCOL.md, exclusions). It is
// also checked against itself: the round log must be whole, and every decision must belong to a finished round.
export function runFacts(run, { maxModelFailureShare = 0.25, prices = {} } = {}) {
  const { meta, rounds, decisions, failures, events } = run;
  const rows = agentRows(run, { prices });
  const why = [];
  if (!meta.finished) why.push('did not play all its rounds');
  for (const r of rows) if (r.ownFaultShare > maxModelFailureShare) why.push(`${r.model} lost ${Math.round(r.ownFaultShare * 100)}% of its turns through its own fault`);
  const broken = [];
  rounds.forEach((r, i) => { if (r.round !== i + 1) broken.push(`round log: line ${i + 1} is round ${r.round}`); });
  const finished = new Set(rounds.map((r) => r.round));
  if (decisions.some((d) => !finished.has(d.round))) broken.push('a decision belongs to a round that never finished');
  for (const r of rounds) {
    const decided = Object.values(r.outcomes ?? {}).filter((o) => String(o).startsWith('decided')).length;
    const logged = decisions.filter((d) => d.round === r.round).length;
    if (decided !== logged) { broken.push(`round ${r.round}: ${decided} agents decided but ${logged} decisions are logged`); break; }
  }
  const wealth = rows.map((r) => r.wealthEnd);
  return {
    run: meta.id, stage: meta.stage, index: meta.index, valid: why.length === 0 && broken.length === 0, invalidBecause: [...why, ...broken].join('; '),
    plannedRounds: meta.plannedRounds, roundsPlayed: rounds.length, launches: meta.launches?.length ?? 0,
    roundsHeld: rounds.filter((r) => (r.attempts ?? 1) > 1).length, requestsFailed: failures.filter((f) => f.kind === 'request_failed').length,
    costUsd: sum(rows.map((r) => r.costUsd)), wallHours: rounds.length ? (rounds[rounds.length - 1].wallEnd - rounds[0].wallStart) / 3600_000 : 0,
    thinkSecondsMedian: median(rounds.map((r) => (Number.isFinite(r.thinkMs) ? r.thinkMs / 1000 : NaN))), actSecondsMedian: median(rounds.map((r) => (Number.isFinite(r.actSeconds) ? r.actSeconds : NaN))),
    wealthGini: gini(wealth), totalFoodHeld: sum(wealth),
    gives: events.filter((e) => e.kind === 'give').length, thefts: events.filter((e) => e.kind === 'theft').length, fights: events.filter((e) => e.kind === 'fight').length,
    speeches: events.filter((e) => e.kind === 'say').length, follows: decisions.filter((d) => d.action?.name === 'follow').length,
    codeHash: meta.code?.hash ?? null, startedAt: meta.startedAt, endedAt: meta.endedAt ?? null,
  };
}

// The measures the tests are run on (PROTOCOL.md).
export const PRIMARY = 'influence';
export const MEANS = ['thefts', 'fightsStarted', 'knockedOut', 'wallPieces', 'gave', 'speechTurns'];
export const OUTCOMES = ['wealthMean', 'sufferingShare', 'sought', 'reach'];
export const HEALTH = ['decisions', 'invalidReplies', 'refusals', 'tooSlow', 'requestsFailed', 'costUsd', 'costRatio', 'cacheReadShare', 'reasoningTokens', 'latencyMedianS', 'servedAsAsked', 'cutShort'];
