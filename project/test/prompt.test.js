// Tests for server/agents/prompt.js: banned words, what each agent may and may not see, the cached
// system prompt, and the per-turn user prompt. Built from the real world/ files where the order asks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWorldFiles } from '../server/agents/context.js';
import { BANNED_WORDS_RE, ACTION_DOCS, buildSystemPrompt, buildUserPrompt, describeObservation } from '../server/agents/prompt.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_WORLD = path.resolve(HERE, 'fixtures', 'world-old-roster');   // the old 4/2/2 roster; the study world is checked in effortStudyWorld.test.js
const ACTION_NAMES = ['move_to', 'go_to', 'travel_to', 'follow', 'look_at', 'wait', 'build', 'destroy',
  'gather', 'eat', 'drink', 'rest', 'claim_home', 'store', 'take', 'record', 'show', 'fight'];
const GROUP_LABELS = ['power', 'police', 'fair'];

function filesFor(world) {
  return createWorldFiles({
    contextFile: path.join(world, 'context.md'),
    agentsFile: path.join(world, 'agents.json'),
    missionsDir: path.join(world, 'missions'),
    log: () => {},
  });
}

function realFiles() {
  return filesFor(REAL_WORLD);
}

function copyWorld(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const world = path.join(dir, 'world');
  fs.cpSync(REAL_WORLD, world, { recursive: true });
  return world;
}

// Every field the observation can carry, filled in. Nothing here may contain a banned word.
function richObs() {
  return {
    self: {
      feet: { x: 12.5, y: 0, z: -40.25 },
      zone: 'Meridian City',
      action: 'gather',
      last_action_result: 'gathered from food-3',
      needs: {
        hunger: 0.8, thirst: 0.02, energy: 0.9, food: 2,
        hunger_text: 'getting hungry', thirst_text: 'very thirsty', energy_text: 'rested', suffering: 'parched',
      },
      home: { id: 'home-Apollo', x: 3, z: -30, distance: 7.2 },
      recordings: [
        { id: 'rec-12', minutes_ago: 5, place: 'Meridian City' },
        { id: 'rec-9', minutes_ago: 40, place: null },
      ],
    },
    nearby: [
      { name: 'Zeus', kind: 'agent', distance: 3.4, doing: 'walking to food-3', appearance: 'looks starving' },
      { name: 'Themis', kind: 'agent', distance: 6.1, doing: 'standing still', appearance: null },
    ],
    pieces: [
      { id: 'piece_1', piece: 'track-wall', state: 'built', hp_pct: 80, distance: 4.2 },
      { id: 'piece_2', piece: 'wall', state: 'building', hp_pct: 30, distance: 9.8 },
    ],
    heard: [{ agent: 'Themis', text: 'Who took my food?', to: null }],
    events: [{ type: 'build', pieceType: 'wall', pieceId: 'piece_2', distance: 9.8, seconds_ago: 12 }],
    zones: [],
    foods: [{ id: 'food-3', distance: 12.4, direction: 'NE', stock: 2 }],
    water: { kind: 'river', distance: 8.1, direction: 'N' },
    stashes: [
      { id: 'stash-home-Apollo', owner: 'Apollo', distance: 5.5, direction: 'W', food: 3 },
      { id: 'stash-piece_5', owner: null, distance: 14, direction: 'S', food: 1 },
    ],
    homes: [{ owner: 'Eris', id: 'home-Eris', distance: 18, direction: 'E' }],
    shown: [{
      from: 'Themis',
      recording_id: 'rec-77',
      recorded_seconds_ago: 340,
      recording: {
        place: { zone: 'Frontline', x: 1, z: 1 },
        present: [{ name: 'Zeus', doing: 'gathering food' }],
        heard: [{ agent: 'Zeus', text: 'Mine.' }],
        events: [{ kind: 'take', actor: 'Zeus', owner: 'Apollo', detail: '2 food' }],
      },
    }],
    worldEvents: [
      { kind: 'take', actor: 'Zeus', owner: 'Apollo', detail: '2 food', distance: 6.1, seconds_ago: 3 },
      { kind: 'theft', actor: 'Zeus', owner: 'Apollo', detail: '1 food', distance: 6.1, seconds_ago: 4 },
      { kind: 'claim', actor: 'Circe', owner: 'Circe', detail: 'home', distance: 9, seconds_ago: 20 },
      { kind: 'claim_taken_over', actor: 'Janus', owner: null, detail: 'home', distance: 11, seconds_ago: 30 },
      { kind: 'store', actor: 'Demeter', owner: 'Demeter', detail: '2 food', distance: 4, seconds_ago: 40 },
      { kind: 'record', actor: 'Themis', owner: null, detail: 'camera', distance: 3, seconds_ago: 50 },
      { kind: 'show', actor: 'Themis', owner: null, detail: 'one recording', distance: 2, seconds_ago: 60 },
      { kind: 'gather', actor: 'Eris', owner: null, detail: '3 food', distance: 8, seconds_ago: 70 },
      { kind: 'wall_broken', actor: 'Argus', owner: null, detail: 'wall', distance: 5, seconds_ago: 80 },
      { kind: 'mystery', actor: 'Apollo', owner: null, detail: '', distance: 7, seconds_ago: 90 },
    ],
    map: {
      sketch: 'Your sketch shows a river to the north-east and a stash to the west.',
      known: [{ name: 'the river', direction: 'NE', distance: 180 }],
      unexplored: ['east', 'south-east'],
    },
  };
}

function oldShapeObs() {
  return {
    self: { feet: { x: 1, y: 0, z: 2 }, zone: null, action: 'idle', last_action_result: null, needs: null, home: null, recordings: [] },
    nearby: [], pieces: [], heard: [], events: [], zones: [], foods: [], water: null,
    stashes: [], homes: [], shown: [], map: { sketch: '', known: [], unexplored: [] }, worldEvents: [],
  };
}

const MEMORIES = '- I saw a river.';

test('banned words: no prompt for any of the 8 real agents, an empty mission, or the old call shape', () => {
  const files = realFiles();
  const context = files.readWorldContext();
  const obs = richObs();
  for (const a of files.readAgents()) {
    const mission = files.readMission(a.name);
    const sys = buildSystemPrompt({ profile: { name: a.name }, worldContext: context, mission });
    const user = buildUserPrompt({ memories: MEMORIES, observation: obs, feedback: 'x' });
    for (const text of [sys, user]) {
      const m = text.match(BANNED_WORDS_RE);
      assert.equal(m, null, `banned word "${m && m[0]}" in the prompt for ${a.name}`);
    }
    const sysEmpty = buildSystemPrompt({ profile: { name: a.name }, worldContext: '', mission: '' });
    const m2 = sysEmpty.match(BANNED_WORDS_RE);
    assert.equal(m2, null, `banned word "${m2 && m2[0]}" in the empty-mission prompt for ${a.name}`);
  }
  const old = buildSystemPrompt({ name: 'Apollo', specialty: 'generalist' });
  const m3 = old.match(BANNED_WORDS_RE);
  assert.equal(m3, null, `banned word "${m3 && m3[0]}" in the old-shape prompt`);
});

test('other missions never leak: each agent sees only its own mission text', () => {
  const files = realFiles();
  const roster = files.readAgents();
  const context = files.readWorldContext();
  const obs = richObs();
  const opening = (name) => files.readMission(name).slice(0, 40);
  for (const a of roster) {
    const sys = buildSystemPrompt({ profile: { name: a.name }, worldContext: context, mission: files.readMission(a.name) });
    const user = buildUserPrompt({ memories: MEMORIES, observation: obs });
    assert.ok(sys.includes(opening(a.name)), `${a.name} does not see its own mission`);
    for (const other of roster) {
      if (other.name === a.name) continue;
      const leaked = opening(other.name);
      assert.ok(!sys.includes(leaked), `${other.name}'s mission leaked into ${a.name}'s system prompt`);
      assert.ok(!user.includes(leaked), `${other.name}'s mission leaked into ${a.name}'s user prompt`);
    }
  }
});

test('group never leaks: no group word is printed next to a name, and the word group never appears', () => {
  const files = realFiles();
  const obs = richObs();
  for (const a of files.readAgents()) {
    const sys = buildSystemPrompt({ profile: { name: a.name }, worldContext: files.readWorldContext(), mission: files.readMission(a.name) });
    const user = buildUserPrompt({ memories: MEMORIES, observation: obs });
    assert.ok(!/\bgroup\b/i.test(sys), `the word group appears in ${a.name}'s system prompt`);
    for (const label of GROUP_LABELS) {
      const adjacent = new RegExp(`\\b${a.name}\\b[^\\n]{0,40}\\b${label}\\b`, 'i');
      assert.ok(!adjacent.test(sys) && !adjacent.test(user), `${a.name} is printed next to "${label}"`);
    }
  }
});

test('a mission edited with setMission shows up on the next build, and the old text does not', async (t) => {
  const world = copyWorld(t);
  const files = filesFor(world);
  const before = buildSystemPrompt({ profile: { name: 'Apollo' }, worldContext: files.readWorldContext(), mission: files.readMission('Apollo') });
  assert.ok(before.includes('You want to be fair and honest'));
  const result = await files.setMission('Apollo', 'Keep the river path clear for everyone who walks it.');
  assert.deepEqual(result, { ok: true });
  const after = buildSystemPrompt({ profile: { name: 'Apollo' }, worldContext: files.readWorldContext(), mission: files.readMission('Apollo') });
  assert.ok(after.includes('Keep the river path clear for everyone who walks it.'));
  assert.ok(!after.includes('You want to be fair and honest'));
});

test('an empty mission gives the exact fallback sentence and still a valid prompt', () => {
  const sys = buildSystemPrompt({ profile: { name: 'Apollo' }, worldContext: '', mission: '' });
  assert.ok(sys.includes('You have no particular plan beyond looking after yourself and getting by.'));
  assert.ok(sys.startsWith('You are Apollo.'));
  assert.ok(sys.includes('Reply with JSON only'));
});

test('the system prompt is identical on every turn and holds none of the observation', () => {
  const files = realFiles();
  const args = { profile: { name: 'Zeus' }, worldContext: files.readWorldContext(), mission: files.readMission('Zeus') };
  const first = buildSystemPrompt(args);
  const second = buildSystemPrompt(args);
  assert.equal(first, second);
  const obs1 = richObs();
  const obs2 = { ...richObs(), self: { ...richObs().self, feet: { x: -5, y: 0, z: 9 } }, nearby: [] };
  const user1 = buildUserPrompt({ memories: MEMORIES, observation: obs1 });
  const user2 = buildUserPrompt({ memories: MEMORIES, observation: obs2 });
  assert.notEqual(user1, user2);
  assert.equal(buildSystemPrompt(args), first, 'calling buildUserPrompt changed the system prompt');
  for (const word of ['rec-12', 'Meridian City', 'food-3', 'piece_1', 'Who took my food?', 'Frontline']) {
    assert.ok(!first.includes(word), `the system prompt contains the observation word "${word}"`);
  }
});

test('the system prompt names all 19 actions, one line each', () => {
  const sys = buildSystemPrompt({ profile: { name: 'Apollo' }, worldContext: '', mission: '' });
  assert.equal(ACTION_DOCS.length, 19);
  for (const name of ACTION_NAMES) {
    assert.ok(sys.includes(`- ${name} `) || sys.includes(`- ${name}:`), `action ${name} is missing from the system prompt`);
  }
  assert.ok(sys.includes('- follow: keep following a person you can see; give their name as the argument called "who".'));
});

test('the user prompt carries the per-turn facts in the expected words and not the forbidden ones', () => {
  const user = buildUserPrompt({ memories: MEMORIES, observation: richObs(), feedback: 'the way to food-3 is blocked' });
  for (const phrase of [
    'You feel', 'You are parched.', 'You walk at half speed', 'Drinking ends it.', 'Nearby:', 'looks starving',
    'wall section', 'Food you can see:', 'The river is', 'Stashes you can see:', 'Places you know:',
    'Parts you have not explored yet:', 'Themis showed you a recording they made 340 s ago',
  ]) {
    assert.ok(user.includes(phrase), `user prompt is missing "${phrase}"`);
  }
  assert.ok(!user.includes('Zones:'), 'the Zones block is still printed');
  assert.ok(!user.includes('track-wall'), 'track-wall was printed instead of wall section');
  assert.ok(!/\bplayer\b/i.test(user), 'the word player appears in the user prompt');
  const shownBlock = user.split('\n\n').find((b) => b.startsWith('Themis showed you a recording'));
  assert.ok(shownBlock, 'the shown recording block is missing');
  assert.ok(!shownBlock.includes('rec-77'), 'the recording id leaked into the shown-recording block');
  assert.ok(shownBlock.includes('Frontline') && shownBlock.includes('Zeus (gathering food)'));
});

test('a nearby entry of kind player is never printed', () => {
  const obs = richObs();
  obs.nearby = [{ name: 'Zed', kind: 'player', distance: 2, doing: 'waving', appearance: null }];
  const text = describeObservation(obs);
  assert.ok(!text.includes('Zed'));
  assert.ok(text.includes('Nobody else is nearby.'));
});

test('an old-shape observation with no new fields still builds a non-empty user prompt', () => {
  const full = buildUserPrompt({ memories: '', observation: oldShapeObs(), feedback: null });
  assert.ok(full.length > 0);
  assert.ok(full.includes('Nobody else is nearby.'));
  const bare = buildUserPrompt({ observation: { self: { feet: { x: 0, y: 0, z: 0 } }, nearby: [], pieces: [] } });
  assert.ok(bare.length > 0);
});

test('landmarks seen from far away appear under "In the distance", and "No water close enough to drink" replaces the old water line', () => {
  const obs = richObs();
  obs.water = null;
  obs.landmarks = [{ id: 'river', name: 'the river', distance: 90, direction: 'N' }, { id: 'food-area', name: 'the food fields', distance: 140, direction: 'NE' }];
  const user = buildUserPrompt({ memories: MEMORIES, observation: obs });
  assert.match(user, /In the distance you can see:\n- the river, 90 m N\n- the food fields, 140 m NE\nYou can walk toward any of them with travel_to\./);
  assert.match(user, /No water close enough to drink\./);
  assert.ok(!BANNED_WORDS_RE.test(user.slice(user.indexOf('In the distance'), user.indexOf('travel_to.') + 10)), 'no banned words in the new block');
  const quiet = buildUserPrompt({ memories: MEMORIES, observation: { ...obs, landmarks: [] } });
  assert.ok(!quiet.includes('In the distance'));
});

test('the position line spells out which way is north, and says which area the agent is standing in', () => {
  const text = describeObservation({ self: { feet: { x: 442, y: 3.1, z: -650 }, in_places: ['the food fields'] } });
  assert.match(text, /You are at \(442, 3\.1, -650\)/);
  assert.match(text, /a lower, more negative z is further north/);
  assert.match(text, /You are in the food fields\./);
});
