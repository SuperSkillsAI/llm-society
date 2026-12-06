// Tests for tools/sim-runs/scenario/scriptedBrain.mjs: the fixed scripts the scenario run plays through the real server.
// The brain is plain data in and data out, so these tests call complete() directly with hand-made prompts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createClient } from '../tools/sim-runs/scenario/scriptedBrain.mjs';
import { ACTION_NAMES } from '../server/agents/actions.js';
import { nearestOnPolyline } from '../shared/layout.js';

const LAYOUT = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const FOOD_30 = LAYOUT.food.sources.find((s) => s.id === 'food-30');
const TOM_HOME_X = 1.25; // spawn x (0) + (index 4 - 3.5) * 2.5 metres; spawn z is 0

const system = (name) => ({ role: 'system', content: `You are ${name}. This is your real life, lived from the inside.` });
const plain = { role: 'user', content: 'Nearby: nobody' };
const refused = {
  role: 'user',
  content: 'Your last decision could not be carried out: that food source is empty right now. Choose a different, valid action this time.',
};
const busy = {
  role: 'user',
  content: 'Your current action: walking home. Choosing the same action again continues it rather than restarting it.',
};

// One decision: the parsed reply for this person, given the user text.
async function decide(client, name, user = plain) {
  const reply = await client.complete([system(name), user]);
  return JSON.parse(reply.content);
}

test('Apollo: claims a home, walks to food-30, gathers three times, drinks by the river and stores three food at home', async () => {
  const c = createClient();
  const seq = [];
  for (let i = 0; i < 9; i++) seq.push((await decide(c, 'Apollo')).action);

  assert.deepEqual(seq[0], { name: 'claim_home', args: { target_id: 'here' } });
  assert.equal(seq[1].name, 'move_to');
  assert.deepEqual([seq[1].args.x, seq[1].args.z], [FOOD_30.x, FOOD_30.z]);
  assert.deepEqual(seq.slice(2, 5), [1, 2, 3].map(() => ({ name: 'gather', args: { target_id: 'food-30' } })));
  assert.equal(seq[5].name, 'move_to');
  const near = nearestOnPolyline(LAYOUT.river.edgeB, seq[5].args.x, seq[5].args.z);
  assert.ok(near.distance <= 8, `drink spot is ${near.distance.toFixed(1)} m from river edge B`);
  assert.equal(seq[6].name, 'drink');
  assert.equal(seq[7].name, 'move_to');
  assert.equal(seq[7].args.x, TOM_HOME_X);
  assert.equal(seq[7].args.z, 0);
  assert.deepEqual(seq[8], { name: 'store', args: { count: 3 } });

  // A decision while Apollo is still walking home sends the same step again, so the walk is not restarted.
  assert.deepEqual((await decide(c, 'Apollo', busy)).action, seq[8]);
  // Once the store has finished, the script is over and Apollo waits.
  assert.equal((await decide(c, 'Apollo')).action.name, 'wait');
});

test('a refused step is sent again up to four times, then the script moves on', async () => {
  const c = createClient();
  const first = (await decide(c, 'Apollo')).action; // claim_home
  for (let i = 0; i < 4; i++) {
    assert.deepEqual((await decide(c, 'Apollo', refused)).action, first);
  }
  assert.equal((await decide(c, 'Apollo', refused)).action.name, 'move_to');
});

test('a reply that was not valid JSON re-sends the same step', async () => {
  const c = createClient();
  const first = (await decide(c, 'Apollo')).action; // claim_home
  const retry = [
    system('Apollo'),
    plain,
    { role: 'assistant', content: 'not json' },
    { role: 'user', content: 'Your last reply was not valid JSON for the schema. Reply with JSON only. Error: could not parse' },
  ];
  assert.deepEqual(JSON.parse((await c.complete(retry)).content).action, first);
  assert.equal((await decide(c, 'Apollo')).action.name, 'move_to');
});

test('Zeus: four waits, food-31, eat, then waits for Apollo to store before taking two from Apollo stash', async () => {
  const c = createClient();
  for (let i = 0; i < 4; i++) assert.equal((await decide(c, 'Zeus')).action.name, 'wait');

  // food-30 is emptied by Apollo's gathers, so Zeus gathers from food-31 instead.
  const walk = (await decide(c, 'Zeus')).action;
  assert.equal(walk.name, 'move_to');
  assert.deepEqual([walk.args.x, walk.args.z], [192.11, -469.59]);
  assert.deepEqual((await decide(c, 'Zeus')).action, { name: 'gather', args: { target_id: 'food-31' } });
  assert.deepEqual((await decide(c, 'Zeus')).action, { name: 'eat', args: {} });

  // Apollo has not stored yet: Zeus waits at the gate, and it stays closed for every call before Apollo's store ends.
  assert.equal((await decide(c, 'Zeus')).action.name, 'wait');
  for (let i = 0; i < 9; i++) await decide(c, 'Apollo');
  assert.equal((await decide(c, 'Zeus')).action.name, 'wait', 'Apollo has not finished storing yet');
  await decide(c, 'Apollo'); // Apollo's decision after the store: his store is done

  const home = (await decide(c, 'Zeus')).action;
  assert.equal(home.name, 'move_to');
  assert.equal(home.args.x, TOM_HOME_X);
  assert.deepEqual((await decide(c, 'Zeus')).action, { name: 'take', args: { stash_id: 'stash-home-Apollo', count: 2 } });
  assert.deepEqual((await decide(c, 'Zeus')).action, { name: 'record', args: {} });
});

test('an unknown name gets an endless wait', async () => {
  const c = createClient();
  for (let i = 0; i < 6; i++) {
    const { action } = await decide(c, 'Zelda');
    assert.equal(action.name, 'wait');
    assert.equal(action.args.seconds, 30);
  }
});

test('the food the scripts walk to is the food-30 entry of src/layout.json', async () => {
  const c = createClient();
  await decide(c, 'Apollo'); // claim_home
  const walk = (await decide(c, 'Apollo')).action;
  assert.equal(FOOD_30.id, 'food-30');
  assert.equal(walk.args.x, 76.46);
  assert.equal(walk.args.z, -478.67);
  assert.equal(walk.args.x, FOOD_30.x);
  assert.equal(walk.args.z, FOOD_30.z);
});

test('every reply is valid JSON with a reason, a known action name, object args and a say field', async () => {
  const c = createClient();
  const names = ['Apollo', 'Zeus', 'Themis', 'Circe'];
  for (let round = 0; round < 14; round++) {
    for (const name of names) {
      const raw = (await c.complete([system(name), plain])).content;
      const parsed = JSON.parse(raw);
      assert.equal(typeof parsed.reason, 'string');
      assert.ok(parsed.reason.length > 0, 'reason is not empty');
      assert.ok(ACTION_NAMES.includes(parsed.action.name), `${name}: ${parsed.action.name} is a known action`);
      assert.equal(typeof parsed.action.args, 'object');
      assert.ok(parsed.action.args !== null && !Array.isArray(parsed.action.args));
      assert.equal(parsed.say, null);
    }
  }
});
