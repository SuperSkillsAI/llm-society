// Replies models get slightly wrong: "say" written inside "action" is moved out, so the words are heard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateWorldDecision } from '../server/agents/actions.js';

test('a "say" written inside "action" is moved out; one in the right place wins', () => {
  const nested = validateWorldDecision({ reason: 'resting', action: { name: 'wait', args: { seconds: 5 }, say: 'Five soon.' } });
  assert.equal(nested.ok, true);
  assert.equal(nested.value.say, 'Five soon.');
  const both = validateWorldDecision({ reason: 'resting', action: { name: 'wait', args: { seconds: 5 }, say: 'inner' }, say: 'outer' });
  assert.equal(both.value.say, 'outer');
  const none = validateWorldDecision({ reason: 'resting', action: { name: 'wait', args: { seconds: 5 } }, say: null });
  assert.equal(none.value.say, null);
});

test('build without a y is accepted and goes on the ground (the structures snap it to the terrain)', () => {
  const obs = { self: { feet: { x: 10, y: 3.2, z: -5 } } };
  const r = validateWorldDecision({ reason: 'wall', action: { name: 'build', args: { piece: 'wall', position: { x: 12, z: -5 }, rotation: 0 } }, say: null }, obs);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.value.action.args.position.y, 3.2);
  const far = validateWorldDecision({ reason: 'wall', action: { name: 'build', args: { piece: 'wall', position: { x: 60, z: -5 }, rotation: 0 } }, say: null }, obs);
  assert.equal(far.ok, false);
});

test('the trailing-comma reply from quick-3 (Zeus, t=1792874390822) parses with its speech kept', async () => {
  const { parseReply } = await import('llm-society-core/parseReply.js');
  const raw = '{"reason": "My hands are empty, so I gather now.", "action": {"name": "gather", "args": {"target_id": "food-29"}, }, "say": "Here we are, Apollo — the fields at last."}';
  const obj = parseReply(raw);
  assert.equal(obj.action.args.target_id, 'food-29');
  assert.equal(obj.say, 'Here we are, Apollo — the fields at last.');
});
