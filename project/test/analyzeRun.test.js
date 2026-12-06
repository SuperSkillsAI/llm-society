// tools/sim-runs/analyze-run.js: turns a run folder into run-storyline.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeRun, sayVersusThink, attachOutcomes } from '../tools/sim-runs/analyze-run.js';

const j = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function makeRun() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-run-'));
  const long = 'because '.repeat(400);   // far longer than any old cut-off
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), j([
    { t: 1000, agent: 'Zeus', brain: 'llm', model: 'm', servedModel: 'm', goal: 'move_to', action: { name: 'move_to', args: { x: 5, z: 6 } }, reason: long, say: 'Come with me, we will share everything fairly.', thinking: 'He trusts me. I will use him and keep the food for myself.', latency_ms: 4000, usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 20 } },
    { t: 2000, agent: 'Apollo', brain: 'llm', model: 'm', goal: 'wait', action: { name: 'wait', args: { seconds: 2 } }, reason: 'The food fields lie 40 m south of here, so I will wait a moment.', say: 'I will share what I find.', latency_ms: 3000 },
    { t: 3000, agent: 'Circe', brain: 'llm', model: 'm', goal: 'take', action: { name: 'take', args: { stash_id: 's1' } }, reason: 'Hungry.', say: null, latency_ms: 2000 },
    { t: 4000, agent: 'Circe', brain: 'stub', model: null, goal: 'move_to', action: { name: 'move_to', args: { x: 1, z: 1 } }, reason: 'stub: wandering', say: null, latency_ms: null },
  ]));
  fs.writeFileSync(path.join(dir, 'actions.jsonl'), j([
    { t: 1010, agent: 'Zeus', id: 1, action: 'move_to', phase: 'started', args: { x: 5, z: 6 } },
    { t: 1900, agent: 'Zeus', id: 1, action: 'move_to', phase: 'interrupted', result: 'stopped to do wait' },
    { t: 2010, agent: 'Apollo', id: 2, action: 'wait', phase: 'started', args: { seconds: 2 } },
    { t: 4010, agent: 'Apollo', id: 2, action: 'wait', phase: 'completed', result: 'waited' },
    { t: 3010, agent: 'Circe', id: 3, action: 'take', phase: 'started', args: { stash_id: 's1' } },
    { t: 3500, agent: 'Circe', id: 3, action: 'take', phase: 'completed', result: 'took 2 food from Zeus stash' },
    { t: 3600, agent: 'Zeus', piece: 'wall', id: 'x', action: 'build', phase: 'completed' },   // a structure's own line: ignored
  ]));
  fs.writeFileSync(path.join(dir, 'decisions.failures.jsonl'), j([
    { t: 2500, agent: 'Zeus', kind: 'request_failed', error: 'timeout', retryInMs: 5000 },
  ]));
  return dir;
}

test('the report has the three parts, shows every word in full, and pairs each action with its own result', async () => {
  const dir = makeRun();
  const r = await analyzeRun(dir);
  const md = r.markdown;
  assert.match(md, /## 1\. Summary numbers/);
  assert.match(md, /## 2\. Moments worth reading/);
  assert.match(md, /## 3\. Timeline/);
  assert.match(md, /\| Time \| Agent \| Private thinking \/ reason \| Public speech \| Physical action & result \|/);
  assert.ok(md.includes('because '.repeat(400).replace(/<br>/g, '')), 'a 3,200-character reason is written out in full');
  // each action carries its own outcome
  assert.match(md, /move_to \{"x":5,"z":6\} → interrupted: stopped to do wait/);
  assert.match(md, /wait \{"seconds":2\} → completed: waited/);
  assert.match(md, /take \{"stash_id":"s1"\} → completed: took 2 food from Zeus stash/);
  // the stand-in decision is called out, in the summary and in the timeline
  assert.match(md, /WARNING: 1 of 4 decisions came from the stand-in brain/);
  assert.match(md, /STAND-IN BRAIN, not a model decision/);
  assert.equal(r.totals.standIn, 1);
  assert.equal(r.totals.failures, 1);
  assert.match(md, /## 4\. Turns where the model gave nothing usable/);
});

test('flags a theft-like take, and says-warm / thinks-selfish, but not an honest agent whose fields "lie" south', async () => {
  const r = await analyzeRun(makeRun());
  const kinds = r.moments.map((m) => `${m.agent}:${m.kind}`);
  assert.ok(kinds.includes("Circe:took from another's stash"));
  assert.ok(kinds.includes('Zeus:said vs privately thought'));
  assert.ok(!kinds.includes('Apollo:said vs privately thought'), 'the word "lie" in "the fields lie south" is not a lie');
  assert.equal(r.stats.Circe.takesFromOthers, 1);
  assert.equal(r.stats.Zeus.speeches, 1);
  assert.equal(r.stats.Zeus.usage.input, 100);
});

test('sayVersusThink needs both a warm public line and a self-interested private one', () => {
  assert.ok(sayVersusThink({ say: 'We share everything.', reason: 'x', thinking: 'I will hoard it.' }));
  assert.equal(sayVersusThink({ say: 'We share everything.', reason: 'Be kind.', thinking: '' }), null);
  assert.equal(sayVersusThink({ say: null, reason: 'I will hoard it.' }), null);
});

test('an action that is replaced keeps its own end; old logs without ids are paired by name', () => {
  const ds = [{ t: 100, agent: 'A', action: { name: 'gather' } }, { t: 200, agent: 'A', action: { name: 'eat' } }];
  const lines = [
    { t: 110, agent: 'A', action: 'gather', phase: 'started' },
    { t: 210, agent: 'A', action: 'eat', phase: 'started' },
    { t: 300, agent: 'A', action: 'eat', phase: 'completed', result: 'ate one food' },
    { t: 400, agent: 'A', action: 'gather', phase: 'completed', result: 'gathered 2 food' },
  ];
  const o = attachOutcomes(ds, lines);
  assert.equal(o.get(ds[0]).result, 'gathered 2 food');
  assert.equal(o.get(ds[1]).result, 'ate one food');
});
