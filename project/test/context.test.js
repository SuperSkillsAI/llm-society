// Tests for server/agents/context.js: the world files (context, roster, missions) read from disk,
// hot-reloaded on change, and edited through atomic writes. Editing tests run on a copy of world/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWorldFiles } from '../server/agents/context.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The loader tests run on a saved copy of the old 4/2/2 roster; the study world itself is checked in effortStudyWorld.test.js.
const REAL_WORLD = path.resolve(HERE, 'fixtures', 'world-old-roster');
const BANNED = /\b(ai|agents?|simulat(?:ion|ed)|players?|missions?|bots?|npcs?|model|prompt|llm)\b/i;
const POWER_OR_POLICE_END = 'Keep this to yourself unless it says otherwise above.';

let bumps = 0;
// Moves a file's mtime forward so the cache sees a change even when the size is the same.
function bumpMtime(file) {
  bumps += 1;
  const t = new Date(Date.now() + bumps * 2000);
  fs.utimesSync(file, t, t);
}

function copyWorld(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const world = path.join(dir, 'world');
  fs.cpSync(REAL_WORLD, world, { recursive: true });
  return world;
}

test('real world files: 8 agents in the right groups, every mission present, the closing sentence only where it belongs', () => {
  const files = createWorldFiles({ contextFile: path.join(REAL_WORLD, 'context.md'), agentsFile: path.join(REAL_WORLD, 'agents.json'), missionsDir: path.join(REAL_WORLD, 'missions') });
  const roster = files.readAgents();
  assert.equal(roster.length, 8);
  const count = (g) => roster.filter((a) => a.group === g).length;
  assert.equal(count('power'), 4);
  assert.equal(count('fair'), 2);
  assert.equal(count('police'), 2);
  for (const a of roster) {
    const mission = files.readMission(a.name);
    assert.ok(mission.length > 0, `${a.name} has an empty mission`);
    const endsWithSentence = mission.endsWith(POWER_OR_POLICE_END);
    if (a.group === 'fair') {
      assert.ok(!mission.includes(POWER_OR_POLICE_END), `${a.name} (fair) must not carry the closing sentence`);
    } else {
      assert.ok(endsWithSentence, `${a.name} (${a.group}) must end with the closing sentence`);
    }
  }
});

test('readWorldContext returns the real context and it has no banned words', () => {
  const files = createWorldFiles({ contextFile: path.join(REAL_WORLD, 'context.md'), agentsFile: path.join(REAL_WORLD, 'agents.json'), missionsDir: path.join(REAL_WORLD, 'missions') });
  const text = files.readWorldContext();
  assert.ok(text.length > 0);
  const hit = text.match(BANNED);
  assert.equal(hit, null, `banned word in world context: ${hit && hit[0]}`);
});

test('hot reload: a changed mission is read again without recreating the object', (t) => {
  const world = copyWorld(t);
  const files = createWorldFiles({ contextFile: path.join(world, 'context.md'), agentsFile: path.join(world, 'agents.json'), missionsDir: path.join(world, 'missions') });
  const before = files.readMission('Apollo');
  assert.ok(before.startsWith('You want to be fair'));
  const missionFile = path.join(world, 'missions', 'Apollo.md');
  fs.writeFileSync(missionFile, 'A brand new plan for Apollo.\n');
  bumpMtime(missionFile);
  assert.equal(files.readMission('Apollo'), 'A brand new plan for Apollo.');
});

test('setMission writes atomically, notifies listeners, and is readable at once', async (t) => {
  const world = copyWorld(t);
  const files = createWorldFiles({ contextFile: path.join(world, 'context.md'), agentsFile: path.join(world, 'agents.json'), missionsDir: path.join(world, 'missions') });
  const seen = [];
  files.onChange((e) => seen.push(e));
  const result = await files.setMission('Demeter', '  Keep the stash full for everyone.  ');
  assert.deepEqual(result, { ok: true });
  const onDisk = fs.readFileSync(path.join(world, 'missions', 'Demeter.md'), 'utf8');
  assert.equal(onDisk.trim(), 'Keep the stash full for everyone.');
  assert.equal(files.readMission('Demeter'), 'Keep the stash full for everyone.');
  assert.deepEqual(seen, [{ kind: 'mission', name: 'Demeter', text: 'Keep the stash full for everyone.' }]);
  const leftovers = fs.readdirSync(path.join(world, 'missions')).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('setMission and setContext reject bad input with the exact messages', async (t) => {
  const world = copyWorld(t);
  const files = createWorldFiles({ contextFile: path.join(world, 'context.md'), agentsFile: path.join(world, 'agents.json'), missionsDir: path.join(world, 'missions') });
  assert.deepEqual(await files.setMission('../x', 'hi'), { ok: false, error: 'invalid name' });
  assert.deepEqual(await files.setMission('Nobody', 'hi'), { ok: false, error: 'unknown agent' });
  assert.deepEqual(await files.setMission('Apollo', 42), { ok: false, error: 'text must be a string up to 4000 characters' });
  assert.deepEqual(await files.setMission('Apollo', 'x'.repeat(4001)), { ok: false, error: 'text must be a string up to 4000 characters' });
  assert.deepEqual(await files.setContext('y'.repeat(8001)), { ok: false, error: 'text must be a string up to 8000 characters' });
});

test('setContext round-trips and notifies with kind context', async (t) => {
  const world = copyWorld(t);
  const files = createWorldFiles({ contextFile: path.join(world, 'context.md'), agentsFile: path.join(world, 'agents.json'), missionsDir: path.join(world, 'missions') });
  const seen = [];
  const off = files.onChange((e) => seen.push(e));
  assert.deepEqual(await files.setContext('A small town by a river.'), { ok: true });
  assert.equal(files.readWorldContext(), 'A small town by a river.');
  assert.deepEqual(seen, [{ kind: 'context', text: 'A small town by a river.' }]);
  // The unsubscribe function returned by onChange stops further notifications.
  off();
  await files.setContext('A second version.');
  assert.equal(seen.length, 1);
});

test('a missing or corrupt agents.json gives [] or the last good roster, and never throws', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsFile = path.join(dir, 'agents.json');
  const logs = [];
  const files = createWorldFiles({ contextFile: path.join(dir, 'context.md'), agentsFile, missionsDir: path.join(dir, 'missions'), log: (m) => logs.push(m) });
  assert.deepEqual(files.readAgents(), []);
  fs.writeFileSync(agentsFile, JSON.stringify([{ name: 'Apollo', group: 'fair', mission: 'missions/Apollo.md' }, { group: 'power' }]));
  const good = files.readAgents();
  assert.deepEqual(good.map((a) => a.name), ['Apollo']);
  assert.equal(good[0].group, 'fair');
  assert.equal(good[0].missionFile, path.join(dir, 'missions', 'Apollo.md'));
  fs.writeFileSync(agentsFile, '[{ "name": "Apollo", ');
  bumpMtime(agentsFile);
  assert.deepEqual(files.readAgents().map((a) => a.name), ['Apollo'], 'a corrupt file must keep the last good roster');
  assert.ok(logs.length >= 1, 'the parse error must be logged');
});

test('readMission of a missing file is an empty string', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-test-'));
  try {
    const files = createWorldFiles({ contextFile: path.join(dir, 'context.md'), agentsFile: path.join(dir, 'agents.json'), missionsDir: path.join(dir, 'missions'), log: () => {} });
    assert.equal(files.readMission('Nobody'), '');
    assert.equal(files.readMission('../../etc/passwd'), '');
    assert.equal(files.readWorldContext(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the roster keeps each agent model, effort and provider (provider "zai" = GLM on Z.ai)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify([
    { name: 'Zeus', group: 'power', model: 'qwen/qwen3.8-max-0902', effort: 'XHIGH' },
    { name: 'Janus', group: 'power', provider: 'Zai', model: 'glm-4.7-flash', effort: 'xhigh' },
    { name: 'Apollo', group: 'fair' },
  ]));
  const files = createWorldFiles({ contextFile: path.join(dir, 'context.md'), agentsFile, missionsDir: path.join(dir, 'missions') });
  const [zeus, janus, apollo] = files.readAgents();
  assert.deepEqual([zeus.model, zeus.effort, zeus.provider], ['qwen/qwen3.8-max-0902', 'xhigh', null]);
  assert.deepEqual([janus.model, janus.effort, janus.provider], ['glm-4.7-flash', 'xhigh', 'zai']);
  assert.deepEqual([apollo.model, apollo.effort, apollo.provider], [null, null, null]);
});
