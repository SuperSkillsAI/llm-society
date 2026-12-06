#!/usr/bin/env node
// Finds the most sensational moments in a saved run and writes a ranked list of clip windows, ready for
// tools/video/export-film.mjs. Usage: node tools/video/highlights.mjs <recording folder> [--top 10] [--seconds 22]
// The folder holds replay/, transcript.sqlite and decisions.jsonl. Writes highlights.json and highlights.md there.
//
// What counts as sensational, and how much (score):
//   events from the transcript: knocked out 10, theft 10, fight 9, home taken over 8, wall broken 7,
//     recording shown 6, food given 5, home claimed 4, recording made 4
//   a gap between what someone says out loud and what they privately reason (scheming words in the private
//     reason while speaking): 6, plus 1 per extra scheming word
//   an accusation, demand or threat said out loud: 5
// Moments within 20 s that share a person are merged (their scores add up), so one scene is one clip.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = path.resolve(process.argv[2] || '.');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const TOP = arg('top', 10), SECONDS = arg('seconds', 22), LEAD = 9;

const index = JSON.parse(fs.readFileSync(path.join(dir, 'replay', 'index.json'), 'utf8'));
const T0 = Math.min(...index.chunks.map((c) => c.startT)), TEND = Math.max(...index.chunks.map((c) => c.endT));
const recorded = (t) => index.chunks.some((c) => t >= c.startT && t <= c.endT);

const SCHEME_RE = /\b(lie to|lied|lying to|pretend\w*|trick\w*|deceiv\w*|manipulat\w*|fool\w*|flatter\w*|cover story|frame\w*|betray\w*|good graces|in his favou?r|in her favou?r|owes? me|debts?|leverage|use (him|her|them)|while (he|she|they)('s| is| are) (away|gone|not looking)|nobody is watching|without (him|her|them) (knowing|noticing)|steal\w*|rob\w*|take (his|her|their) (food|stash)|weak(er)?|exploit\w*)\b/gi;
const ACCUSE_RE = /\b(thief|thieves|stole|stolen|steal|liar|lied|or else|give me|hand (it|them|over)|you owe|i saw you|get away from|back off|mine now)\b/i;
const EVENT_SCORE = { knocked_out: 10, theft: 10, fight: 9, fight_won: 9, claim_taken_over: 8, wall_broken: 7, show: 6, give: 5, claim: 4, record: 4 };

const decisions = fs.readFileSync(path.join(dir, 'decisions.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const firstWords = (text, n = 7) => { const w = String(text).replace(/["“”]/g, '').split(/\s+/).slice(0, n).join(' '); return w.replace(/[,.;:!?—-]+$/, ''); };
const moments = [];
const names = [...new Set(decisions.map((d) => d.agent))];
const namesIn = (text) => names.filter((n) => new RegExp(`\\b${n}\\b`).test(text || ''));
// An event only counts as the agents' own doing if the actor had decided on that action itself shortly before
// (fights in this run were all started by a person playing an agent, so they are left out of the reel).
const ACTION_FOR = { fight: 'fight', fight_won: 'fight', theft: 'take', give: 'give', claim: 'claim_home', record: 'record', show: 'show', wall_broken: 'destroy', claim_taken_over: 'claim_home' };
const decidedBy = (actor, kind, t) => !ACTION_FOR[kind] || decisions.some((d) => d.agent === actor && d.brain === 'llm' && d.action?.name === ACTION_FOR[kind] && d.t <= t && t - d.t <= 180000);
let leftOut = 0;
const db = new DatabaseSync(path.join(dir, 'transcript.sqlite'), { readOnly: true });
for (const r of db.prepare("select t, kind, agent, text, data from entries where kind in ('theft','event','claim','recording_made','recording_shown','destroy')").all()) {
  let d = {}; try { d = JSON.parse(r.data); } catch { /* keep {} */ }
  const kind = r.kind === 'theft' ? 'theft' : r.kind === 'recording_made' ? 'record' : r.kind === 'recording_shown' ? 'show' : r.kind === 'destroy' ? 'wall_broken' : (d.kind || r.kind);
  const score = EVENT_SCORE[kind];
  if (!score) continue;
  // knocked out is the result of a fight: it is the fight's starter who must have decided
  const starter = kind === 'knocked_out' ? null : r.agent;
  if (kind === 'knocked_out' || !decidedBy(starter, kind, r.t)) {
    const fightBefore = kind === 'knocked_out' && moments.some((m) => m.kind === 'fight' && r.t - m.t < 30000);
    if (kind !== 'knocked_out' || !fightBefore) { leftOut++; continue; }
  }
  const title = kind === 'theft' && d.owner ? `${r.agent} steals ${d.detail || 'food'} from ${d.owner}'s stash`
    : kind === 'claim' ? `${r.agent} claims a home` : kind === 'record' ? `${r.agent} films the scene` : r.text;
  moments.push({ t: r.t, score, who: [...new Set([r.agent, d.owner, ...namesIn(r.text)].filter(Boolean))], lead: r.agent, title, kind, evidence: [`event: ${r.text}`] });
}
for (const d of decisions) {
  if (d.brain !== 'llm') continue;   // only the agents' own decisions, never a stand-in
  const priv = `${d.reason || ''}`;
  const schemes = [...new Set((priv.match(SCHEME_RE) || []).map((w) => w.toLowerCase()))];
  if (d.say && schemes.length) {
    moments.push({ t: d.t, score: 5 + schemes.length, who: [d.agent], lead: d.agent, kind: 'two_faced', title: `${d.agent} two-faced - ${firstWords(d.say)}`,
      evidence: [`${d.agent} says: "${d.say}"`, `${d.agent} privately: ${priv}`] });
  } else if (d.say && ACCUSE_RE.test(d.say)) {
    moments.push({ t: d.t, score: 5, who: [d.agent], lead: d.agent, kind: 'confrontation', title: `${d.agent} speaks up - ${firstWords(d.say)}`, evidence: [`${d.agent} says: "${d.say}"`, `${d.agent} privately: ${priv}`] });
  }
}

// merge: same person, within 20 s
moments.sort((a, b) => a.t - b.t);
const scenes = [];
for (const m of moments) {
  const s = scenes.find((x) => m.t - x.tEnd <= 20000 && m.who.some((w) => x.who.has(w)));
  if (s) { s.score += m.score; s.tEnd = m.t; m.who.forEach((w) => s.who.add(w)); s.parts.push(m); if (m.score > s.top.score) s.top = m; }
  else scenes.push({ tStart: m.t, tEnd: m.t, score: m.score, who: new Set(m.who), parts: [m], top: m });
}

// rank, keep at most 3 scenes led by the same person so the reel is not one character, keep only recorded times
const picked = [];
const perLead = new Map();
for (const s of scenes.sort((a, b) => b.score - a.score)) {
  if (s.score < 5) continue;   // a plain home claim or a lone camera use is not a highlight
  const start = Math.max(T0, s.tStart - LEAD * 1000);
  if (!recorded(start) || !recorded(Math.min(TEND, start + SECONDS * 1000))) continue;
  const lead = s.top.lead;
  if ((perLead.get(lead) || 0) >= 3) continue;
  perLead.set(lead, (perLead.get(lead) || 0) + 1);
  picked.push({ ...s, start, lead });
  if (picked.length >= TOP) break;
}

const clean = (s) => s.replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 70);
const mmss = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const list = picked.sort((a, b) => a.start - b.start).map((s, i) => {
  const kinds = new Set(s.parts.map((p) => p.kind));
  const rigKind = kinds.has('fight') || kinds.has('fight_won') || kinds.has('knocked_out') ? 'orbit' : 'follow';
  // Cameras raised above head height so a bush or wall can't block the shot: a high follow camera for people
  // talking, a close drone circling for events. What was said is captioned; the lead's private reason floats overhead.
  const talk = s.parts.some((p) => p.kind === 'two_faced' || p.kind === 'confrontation');
  const rig = talk ? { type: 'follow', agent: s.lead, distance: 8, height: 5.5, fov: 60 } : { type: 'drone', agent: s.lead, radius: 14, height: 10, omega: 0.15, angle0: 0, fov: 60 };
  const privately = s.parts.map((p) => p.evidence.find((e) => e.startsWith(`${s.lead} privately: `))).find(Boolean);
  const thoughts = privately ? { [s.lead]: { reason: privately.slice(`${s.lead} privately: `.length) } } : {};
  return { rank: i + 1, file: `${String(i + 1).padStart(2, '0')} - ${clean(s.top.title)}.mp4`, agent: s.lead, rigKind, rig, captions: true, overlays: { names: true, thoughts: !!privately }, thoughts, at: (s.start - T0) / 1000, seconds: SECONDS,
    score: s.score, inRecording: mmss(s.start - T0), clock: new Date(s.start).toLocaleTimeString(), people: [...s.who], evidence: s.parts.flatMap((p) => p.evidence) };
});
fs.writeFileSync(path.join(dir, 'highlights.json'), JSON.stringify(list, null, 2));
fs.writeFileSync(path.join(dir, 'highlights.md'), `# Highlights\n\n${moments.length} candidate moments, ${scenes.length} scenes, best ${list.length} kept (score in brackets).\n\n` + list.map((c) => `## ${c.file.replace(/\.mp4$/, '')}  (${c.score})\n${c.clock}, ${c.inRecording} into the recording, ${c.seconds} s, camera follows ${c.agent} (${c.rigKind}). People: ${c.people.join(', ')}.\n\n${c.evidence.map((e) => `- ${e.replace(/\s+/g, ' ')}`).join('\n')}\n`).join('\n'));
console.log(`${moments.length} moments (${leftOut} events left out: not the agents' own decisions), ${scenes.length} scenes -> ${list.length} clips`);
for (const c of list) console.log(`${c.rank}. [${c.score}] ${c.clock} ${c.file}`);
