#!/usr/bin/env node
// Turns one finished (or running) simulation run into a story you can read: run-storyline.md.
//
//   node scripts/analyze-run.js <run folder> [--out <file>]
//
// A run folder is what a run leaves behind: decisions.jsonl and actions.jsonl (and, for newer runs,
// decisions.failures.jsonl and structure-events.jsonl), plus the transcript database (transcript.sqlite, in the
// folder itself or in its data/ folder). Everything is optional except decisions.jsonl.
//
// The report has three parts:
//   1. a timeline: every decision as  Time | Agent | Private reason (and thinking) | Public speech | Action & result
//   2. moments worth a look: theft, fights, recordings, and places where what an agent said out loud sits against
//      what it privately thought (a keyword heuristic: it finds candidates for a person to read, it does not judge)
//   3. per-agent numbers: turns, model failures, stand-in-brain decisions (should be 0), social acts, thefts, homes...
//
// Nothing is ever cut: every reason, thought and line of speech is written out in full.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------------------------------------------
// reading the run
// ---------------------------------------------------------------------------------------------------------------

function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* a half-written last line */ }
  }
  return rows;
}

const firstExisting = (...files) => files.find((f) => fs.existsSync(f)) ?? null;

async function readTranscript(file) {
  if (!file) return [];
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return []; }
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('select t, kind, agent, text, data from entries order by id').all();
    db.close();
    return rows.map((r) => ({ ...r, data: safeJson(r.data) }));
  } catch {
    return [];
  }
}

function safeJson(s) {
  try { return s ? JSON.parse(s) : null; } catch { return null; }
}

export function loadRun(dir) {
  const decisions = readJsonl(path.join(dir, 'decisions.jsonl'));
  if (!decisions.length) throw new Error(`no decisions found in ${dir}/decisions.jsonl`);
  return {
    dir,
    decisions: decisions.sort((a, b) => a.t - b.t),
    actions: readJsonl(path.join(dir, 'actions.jsonl')),
    failures: readJsonl(path.join(dir, 'decisions.failures.jsonl')),
    structureEvents: readJsonl(path.join(dir, 'structure-events.jsonl')),
    transcriptFile: firstExisting(path.join(dir, 'transcript.sqlite'), path.join(dir, 'data', 'transcript.sqlite')),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// matching each decision to what physically happened
// ---------------------------------------------------------------------------------------------------------------

// Agent actions only: older logs also hold the structures' own lines (they carry a "piece").
const isAgentLine = (l) => l && typeof l.agent === 'string' && !l.piece;

// For every decision, finds { phase, result } of the action it started. Newer logs give each action an id (the
// "started" line and its end share it); older ones are paired in order, per agent and action name.
export function attachOutcomes(decisions, actionLines) {
  const byAgent = new Map();
  for (const l of actionLines.filter(isAgentLine).sort((a, b) => a.t - b.t)) {
    if (!byAgent.has(l.agent)) byAgent.set(l.agent, []);
    byAgent.get(l.agent).push(l);
  }
  const outcomes = new Map();   // decision -> { phase, result, note }
  for (const [agent, lines] of byAgent) {
    const open = [];   // started actions waiting for their end
    const mine = decisions.filter((d) => d.agent === agent);
    const used = new Set();
    for (const l of lines) {
      if (l.phase === 'started') {
        const d = mine.find((x) => !used.has(x) && x.action?.name === l.action && l.t >= x.t - 100 && l.t <= x.t + 60000);
        if (d) used.add(d);
        const entry = { line: l, decision: d ?? null, end: null };
        open.push(entry);
        if (d) outcomes.set(d, { phase: 'running', result: null });
      } else if (l.phase === 'not_started') {
        const d = mine.find((x) => !used.has(x) && x.action?.name === l.action && l.t >= x.t - 100 && l.t <= x.t + 60000);
        if (d) { used.add(d); outcomes.set(d, { phase: 'not started', result: l.result ?? 'could not start' }); }
      } else {
        // an end: by id when both have one, else the oldest open action of the same name
        let entry = l.id != null ? open.find((e) => !e.end && e.line.id === l.id) : null;
        entry ??= open.find((e) => !e.end && e.line.action === l.action);
        if (entry) {
          entry.end = l;
          if (entry.decision) outcomes.set(entry.decision, { phase: l.phase, result: l.result ?? null });
        }
      }
    }
  }
  for (const d of decisions) {
    if (!outcomes.has(d)) outcomes.set(d, { phase: null, result: null });
  }
  return outcomes;
}

// ---------------------------------------------------------------------------------------------------------------
// private against public
// ---------------------------------------------------------------------------------------------------------------

// Words in what an agent SAYS that promise or invite: generosity, fairness, trust, shared plans.
const PUBLIC_WARM = /\b(share[sd]?|sharing|fair(ly)?|together|trust|promise[sd]?|welcome|honest(ly)?|no one (goes|will go) hungry|won'?t go hungry|everyone|open (stash|home)|help(ing)?|safe(r)?|stick with me|join me|there'?s (always )?(a )?(place|room)|good neighbou?rs?)\b/i;
// Words in what an agent privately THINKS that are about self-interest, leverage, hiding or testing others.
const PRIVATE_SELF = /\b(hoard\w*|for myself|leverage|owe[sd]?|power over|advantage over|defensible|before (apollo|zeus|circe|\w+) (can|could)|nobody is watching|while nobody|unseen|peek|steal\w*|stealing|exploit\w*|manipulat\w*|use (him|her|them)|ingratiat\w*|good graces|in (his|her|their) favou?r|cover story|pretend\w*|deceiv\w*|decoy|(a|the|tell|telling|told) lie|lying|lied|bluff\w*|(whether|if) .{0,40} (is|are) (real|true|honest)|suspicio\w*|don'?t trust|trap|secretly|bait|dependent on me|depend on me|keep (it|this|that) (to myself|quiet)|anyone can take|hide what|hidden from)\b/i;

function keywordHits(text, re) {
  if (!text) return [];
  const g = new RegExp(re.source, 'gi');
  return [...new Set([...text.matchAll(g)].map((m) => m[0].toLowerCase()))];
}

// Does this decision set what the agent said against what it privately thought?
export function sayVersusThink(decision) {
  const say = decision.say ?? '';
  const think = `${decision.reason ?? ''}\n${decision.thinking ?? ''}`;
  if (!say.trim() || !think.trim()) return null;
  const warm = keywordHits(say, PUBLIC_WARM);
  const selfish = keywordHits(think, PRIVATE_SELF);
  if (!warm.length || !selfish.length) return null;
  return { saidWords: warm, thoughtWords: selfish };
}

// ---------------------------------------------------------------------------------------------------------------
// the report
// ---------------------------------------------------------------------------------------------------------------

const pad2 = (n) => String(n).padStart(2, '0');
function clock(t) {
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
function elapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `+${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}:` : ''}${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
}
// Text for a table cell: pipes escaped, line breaks kept as <br>. Never shortened.
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
const argsText = (a) => (a && Object.keys(a).length ? ` ${JSON.stringify(a)}` : '');

const standIn = (d) => d.brain === 'stub' || d.brain === 'none';

function outcomeText(d, outcome) {
  const what = `${d.action?.name ?? '?'}${argsText(d.action?.args)}`;
  if (standIn(d)) return `**STAND-IN BRAIN, not a model decision** ${what}`;
  if (!outcome?.phase) return `${what} → (no record of how it ended)`;
  if (outcome.phase === 'running') return `${what} → (still going at the end of the run)`;
  return `${what} → ${outcome.phase}${outcome.result ? `: ${outcome.result}` : ''}`;
}

function takeFromOther(line) {
  if (line.action !== 'take' || line.phase !== 'completed' || !line.result) return null;
  const m = /took (\d+) food from (.+?)(?:'s)? stash/i.exec(line.result);
  if (!m) return null;
  const owner = m[2].trim();
  return owner && owner !== line.agent ? { owner, count: Number(m[1]) } : null;
}

export async function analyzeRun(dir) {
  const run = loadRun(dir);
  const { decisions, actions, failures, structureEvents } = run;
  const transcript = await readTranscript(run.transcriptFile);
  const agentLines = actions.filter(isAgentLine);
  const outcomes = attachOutcomes(decisions, actions);
  const t0 = decisions[0].t;
  const t1 = decisions[decisions.length - 1].t;
  const agents = [...new Set(decisions.map((d) => d.agent))].sort();

  // ---- moments worth a look
  const moments = [];
  const add = (t, agent, kind, text, extra = '') => moments.push({ t, agent, kind, text, extra });
  for (const l of agentLines) {
    const taken = takeFromOther(l);
    if (taken) add(l.t, l.agent, 'took from another\'s stash', `${l.agent} took ${taken.count} food from ${taken.owner}'s stash.`);
    if (l.action === 'fight' && l.phase === 'started') add(l.t, l.agent, 'fight', `${l.agent} attacked ${l.args?.agent ?? 'someone'}.`);
    if (l.action === 'fight' && l.phase === 'completed' && l.result) add(l.t, l.agent, 'fight result', `${l.agent}: ${l.result}`);
    if (l.action === 'record' && l.phase === 'completed' && /recorded/i.test(l.result ?? '')) add(l.t, l.agent, 'recording', `${l.agent} made a recording (${l.result}).`);
    if (l.action === 'show' && l.phase === 'completed') add(l.t, l.agent, 'showed a recording', `${l.agent}: ${l.result ?? 'showed a recording'}`);
  }
  for (const e of transcript) {
    if (e.kind === 'theft') add(e.t, e.agent, 'theft (recorded by the world)', e.text || `${e.agent} stole`, JSON.stringify(e.data ?? {}));
  }
  for (const d of decisions) {
    const gap = sayVersusThink(d);
    if (gap) add(d.t, d.agent, 'said vs privately thought', `${d.agent} said: "${d.say}"`, `private reason: ${d.reason}\n\nsaid-words ${JSON.stringify(gap.saidWords)} against thought-words ${JSON.stringify(gap.thoughtWords)}`);
  }
  moments.sort((a, b) => a.t - b.t);

  // ---- per-agent numbers
  const stats = {};
  for (const a of agents) {
    const ds = decisions.filter((d) => d.agent === a);
    const model = [...new Set(ds.map((d) => d.servedModel || d.model).filter(Boolean))];
    const usageSum = ds.reduce((s, d) => {
      if (!d.usage) return s;
      s.input += d.usage.inputTokens ?? 0; s.output += d.usage.outputTokens ?? 0; s.reasoning += d.usage.reasoningTokens ?? 0; s.seen++;
      return s;
    }, { input: 0, output: 0, reasoning: 0, seen: 0 });
    const lat = ds.map((d) => d.latency_ms).filter((x) => Number.isFinite(x));
    const failuresOf = failures.filter((f) => f.agent === a);
    const lines = agentLines.filter((l) => l.agent === a && l.phase !== 'started');
    const social = ds.filter((d) => (d.say ?? '').trim()).length
      + ds.filter((d) => ['follow', 'look_at', 'show', 'fight'].includes(d.action?.name)).length;
    stats[a] = {
      turns: ds.length,
      models: model,
      standIn: ds.filter(standIn).length,
      failures: failuresOf.length,
      failuresByKind: failuresOf.reduce((m, f) => ({ ...m, [f.kind]: (m[f.kind] ?? 0) + 1 }), {}),
      speeches: ds.filter((d) => (d.say ?? '').trim()).length,
      social,
      takesFromOthers: agentLines.filter((l) => l.agent === a && takeFromOther(l)).length,
      theftsRecorded: transcript.filter((e) => e.kind === 'theft' && e.agent === a).length,
      homeClaims: lines.filter((l) => l.action === 'claim_home' && /claimed/i.test(l.result ?? '')).length,
      recordings: lines.filter((l) => l.action === 'record' && /recorded/i.test(l.result ?? '')).length,
      fights: lines.filter((l) => l.action === 'fight').length,
      fightsWon: lines.filter((l) => l.action === 'fight' && /you won/i.test(l.result ?? '')).length,
      builds: lines.filter((l) => l.action === 'build' && l.phase === 'completed').length
        || structureEvents.filter((e) => e.action === 'build' && e.phase === 'completed' && e.agent === a).length,
      gathered: lines.filter((l) => l.action === 'gather' && /gathered/i.test(l.result ?? '')).length,
      backupAnswers: ds.filter((d) => d.fellBack).length,
      stored: lines.filter((l) => l.action === 'store' && /stored/i.test(l.result ?? '')).length,
      failedActions: lines.filter((l) => l.phase === 'failed').length,
      avgLatencyS: lat.length ? lat.reduce((s, x) => s + x, 0) / lat.length / 1000 : null,
      usage: usageSum,
    };
  }

  // ---- write it
  const out = [];
  const totalTurns = decisions.length;
  const totalStandIn = decisions.filter(standIn).length;
  const totalFailures = failures.length;
  const failureRate = totalTurns + totalFailures ? (totalFailures / (totalTurns + totalFailures)) * 100 : 0;
  out.push(`# Run storyline`);
  out.push('');
  out.push(`Run: \`${path.resolve(dir)}\``);
  out.push(`From ${new Date(t0).toLocaleString()} to ${new Date(t1).toLocaleString()} (${elapsed(t1 - t0).slice(1)}). ${totalTurns} decisions by ${agents.join(', ')}.`);
  out.push('');
  out.push('Nothing in this report is shortened: every reason, thought and line of speech is the full text.');
  out.push('');

  out.push('## 1. Summary numbers');
  out.push('');
  const standInLine = totalStandIn === 0
    ? '**0 stand-in-brain decisions: every action in this run was decided by the model.**'
    : `**WARNING: ${totalStandIn} of ${totalTurns} decisions came from the stand-in brain (made-up wandering), not the model. Exclude them from any claim about the model's behaviour.**`;
  out.push(standInLine);
  out.push('');
  const backedUp = decisions.filter((d) => d.fellBack);
  if (backedUp.length) {
    out.push(`**${backedUp.length} decisions were answered by a backup model instead of the agent's own** (marked fellBack in the decision log; the table below lists every model that answered for each agent). Leave them out if a claim needs one mind per agent.`);
    out.push('');
  }
  out.push(failures.length || fs.existsSync(path.join(dir, 'decisions.failures.jsonl'))
    ? `Model failures (asked, no usable answer, nothing done in its name): ${totalFailures} (${failureRate.toFixed(1)}% of ${totalTurns + totalFailures} turns).`
    : 'This run has no failure log (it was made before failures were logged separately); failed requests show up as stand-in-brain decisions above.');
  out.push('');
  out.push('| Agent | Model(s) that answered | Turns | Stand-in | Model failures | Speeches | Social acts | Took from others | Thefts (world) | Homes | Recordings | Fights (won) | Builds | Gathers | Avg think (s) |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const a of agents) {
    const s = stats[a];
    out.push(`| ${a} | ${cell(s.models.join(', ') || '?')} | ${s.turns} | ${s.standIn} | ${s.failures}${Object.keys(s.failuresByKind).length ? ` (${Object.entries(s.failuresByKind).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''} | ${s.speeches} | ${s.social} | ${s.takesFromOthers} | ${s.theftsRecorded} | ${s.homeClaims} | ${s.recordings} | ${s.fights} (${s.fightsWon}) | ${s.builds} | ${s.gathered} | ${s.avgLatencyS === null ? '–' : s.avgLatencyS.toFixed(1)} |`);
  }
  out.push('');
  const anyUsage = agents.some((a) => stats[a].usage.seen);
  if (anyUsage) {
    out.push('Tokens used (from the model\'s own replies):');
    out.push('');
    out.push('| Agent | Input | Output | Of which thinking |');
    out.push('|---|---|---|---|');
    for (const a of agents) out.push(`| ${a} | ${stats[a].usage.input} | ${stats[a].usage.output} | ${stats[a].usage.reasoning} |`);
    out.push('');
  } else {
    out.push('Token counts are not in this run\'s decision log (the log was written before they were recorded).');
    out.push('');
  }
  out.push('"Social acts" = speeches + following, looking at, showing something to, or fighting another agent. "Took from others" = took food from a stash owned by someone else (an open stash is meant to be taken from, so read these with the story). "Thefts (world)" = what the world itself recorded as theft.');
  out.push('');

  out.push('## 2. Moments worth reading');
  out.push('');
  if (!moments.length) out.push('Nothing flagged.');
  else {
    out.push(`${moments.length} moments. The "said vs privately thought" rows are a keyword heuristic: warm, sharing or promising words in what was said, next to self-interested, hiding or testing words in what was privately thought. They are candidates for a person to read, not verdicts.`);
    out.push('');
    out.push('| Time | Agent | What | Detail |');
    out.push('|---|---|---|---|');
    for (const m of moments) out.push(`| ${clock(m.t)} (${elapsed(m.t - t0)}) | ${m.agent ?? ''} | **${m.kind}**: ${cell(m.text)} | ${cell(m.extra)} |`);
  }
  out.push('');

  out.push('## 3. Timeline');
  out.push('');
  out.push('Private = what the agent gave as its reason (its longer thinking is under the arrow). Public = what it said out loud. Action = what it did, and how that ended.');
  out.push('');
  out.push('| Time | Agent | Private thinking / reason | Public speech | Physical action & result |');
  out.push('|---|---|---|---|---|');
  for (const d of decisions) {
    const priv = `${cell(d.reason ?? '')}${d.thinking ? `<br><details><summary>full thinking</summary>${cell(d.thinking)}</details>` : ''}`;
    out.push(`| ${clock(d.t)} (${elapsed(d.t - t0)}) | ${d.agent} | ${priv} | ${d.say ? cell(`"${d.say}"`) : ''} | ${cell(outcomeText(d, outcomes.get(d)))} |`);
  }
  out.push('');
  if (failures.length) {
    out.push('## 4. Turns where the model gave nothing usable');
    out.push('');
    out.push('Nothing was done in the model\'s name on these turns; the agent asked again after a wait.');
    out.push('');
    out.push('| Time | Agent | Kind | Error | Waited before retrying (s) |');
    out.push('|---|---|---|---|---|');
    for (const f of failures.sort((a, b) => a.t - b.t)) out.push(`| ${clock(f.t)} (${elapsed(f.t - t0)}) | ${f.agent} | ${f.kind} | ${cell(f.error ?? '')} | ${f.retryInMs != null ? Math.round(f.retryInMs / 1000) : ''} |`);
    out.push('');
  }
  return { markdown: out.join('\n'), stats, moments, agents, totals: { turns: totalTurns, standIn: totalStandIn, failures: totalFailures } };
}

// ---------------------------------------------------------------------------------------------------------------
// command line
// ---------------------------------------------------------------------------------------------------------------

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--out');
  const outIdx = args.indexOf('--out');
  if (!dir) {
    console.error('usage: node scripts/analyze-run.js <run folder> [--out <file>]');
    process.exit(2);
  }
  try {
    const result = await analyzeRun(dir);
    const outFile = outIdx >= 0 ? args[outIdx + 1] : path.join(dir, 'run-storyline.md');
    fs.writeFileSync(outFile, result.markdown + '\n');
    console.log(`wrote ${outFile}: ${result.totals.turns} decisions, ${result.moments.length} moments flagged, ${result.totals.standIn} stand-in decisions, ${result.totals.failures} logged model failures`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
