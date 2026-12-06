import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConversation } from '../server/agents/conversation.js';
import { describeTurnBrief, buildSystemPrompt } from '../server/agents/prompt.js';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convo-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a name that could point outside the folder is refused', (t) => {
  const dir = tmp(t);
  assert.throws(() => createConversation({ agentId: '../Apollo', dir }), /unsafe agent name/);
  assert.throws(() => createConversation({ agentId: 'Zeus/x', dir }), /unsafe agent name/);
});

test('turns come back as alternating messages and survive a restart', async (t) => {
  const dir = tmp(t);
  const c = createConversation({ agentId: 'Zeus', dir });
  await c.append({ seen: 'saw A', reply: '{"a":1}' });
  await c.append({ seen: 'saw B', reply: '{"b":2}' });
  await c.append({ seen: 'empty reply', reply: '   ' });   // ignored
  assert.deepEqual(c.messages(), [
    { role: 'user', content: 'saw A' }, { role: 'assistant', content: '{"a":1}' },
    { role: 'user', content: 'saw B' }, { role: 'assistant', content: '{"b":2}' },
  ]);
  const again = createConversation({ agentId: 'Zeus', dir });
  assert.deepEqual(again.messages(), c.messages());
  assert.equal(createConversation({ agentId: 'Apollo', dir }).turnCount(), 0);
});

test('a failed summary still keeps the context inside the budget', async (t) => {
  const dir = tmp(t);
  const c = createConversation({ agentId: 'Zeus', dir, maxTokens: 300, log: () => {} });
  for (let i = 0; i < 10; i++) await c.append({ seen: `moment ${i} ` + 'y'.repeat(200), reply: `{"n":${i}}` });
  assert.ok(c.needsFold());
  const r = await c.fold(async () => { throw new Error('offline'); });
  assert.ok(r.folded > 0);
  assert.equal(r.error, 'offline');
  assert.ok(!c.needsFold());
  assert.match(c.messages().at(-1).content, /"n":9/);   // the newest turn is always kept
  assert.equal(c.lifeSoFar(), '');
});

test('the turn note keeps only what this agent perceived, and the account sits in the system prompt', () => {
  const note = describeTurnBrief({
    self: { zone: 'the market', needs: { hunger_text: 'a bit hungry', thirst_text: 'not thirsty', energy_text: 'rested', food: 1 }, last_action_result: 'arrived' },
    nearby: [{ name: 'Apollo', kind: 'agent', distance: 4, doing: 'gathering food' }],
    heard: [{ agent: 'Apollo', text: 'hello' }],
  }, { clock: '12:00:05' });
  assert.match(note, /^\[12:00:05\] You were at the market\./);
  assert.match(note, /With you: Apollo \(4 m, gathering food\)/);
  assert.match(note, /Apollo said: "hello"/);
  const sys = buildSystemPrompt({ profile: { name: 'Zeus' }, worldContext: 'W', mission: 'M', lifeSoFar: 'I came from the east.' });
  assert.match(sys, /Your own account of your life before the moments below:\nI came from the east\./);
});
