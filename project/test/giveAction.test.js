// give: walk up to someone and hand them food. Real needs module, small fakes for the world (same shapes as needsActions.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNeeds } from '../server/needs/needs.js';
import { createExecutor } from '../server/agents/executor.js';
import { CARRY_LIMIT } from '../server/config.js';

const DT = 1 / 30;
const nav = { findPath: (from, to) => [{ x: to.x, y: to.y ?? from.y, z: to.z }], closestPoint: (p) => p };
const structures = { get: () => null, list: () => [], near: () => [], startBuild: () => ({ ok: true }), startDamage: () => ({ ok: true }), stopDamage: () => ({ ok: true }), on() {}, tick() {} };

function setup() {
  const agents = new Map();
  const world = {
    manifest: { zones: [] }, agents, player: null, height: () => 0, zoneAt: () => null, lineOfSight: () => true,
    addAgent(name, feet) {
      const body = { name, _feet: { ...feet }, moving: false, feet() { return { ...this._feet }; }, setMove(vx, vz) { this._vx = vx; this._vz = vz; this.moving = !!(vx || vz); }, face() {}, _step(dt) { this._feet.x += (this._vx || 0) * dt; this._feet.z += (this._vz || 0) * dt; } };
      agents.set(name, body);
      return body;
    },
  };
  let t = 0;
  const now = () => 1000 * ++t;
  const needs = createNeeds({ now, timeScale: 1 });
  const events = [];
  const services = { needs, now, emitWorldEvent: (e) => events.push(e), layout: {}, resources: {}, recordings: {}, mapKnowledge: {}, snapshotFor: () => null };
  const exec = createExecutor({ world, nav, structures, services });
  const mk = (name, x, z, food = 0) => {
    const body = world.addAgent(name, { x, y: 0, z });
    needs.register(name);
    if (food) needs.addFood(name, food);
    return { agentId: name, body, action: null, exec: null, actionLabel: 'idle', lastActionResult: null, feedback: null, sayUntil: 0 };
  };
  const run = (state, seconds) => { for (let i = 0; i < Math.ceil(seconds / DT); i++) { exec.tick(state, DT); state.body._step(DT); } };
  return { exec, needs, events, mk, run };
}

test('give walks to the person, hands the food over, and tells the world', () => {
  const { exec, needs, events, mk, run } = setup();
  const a = mk('A', 0, 0, 3);
  mk('B', 12, 0);
  exec.start(a, { name: 'give', args: { agent: 'B', count: 2 } });
  run(a, 8);
  assert.equal(a.lastActionResult, 'gave 2 food to B');
  assert.equal(a.action, null);
  assert.equal(needs.get('A').food, 1);
  assert.equal(needs.get('B').food, 2);
  assert.deepEqual(events.map((e) => [e.kind, e.actor, e.owner, e.detail]), [['give', 'A', 'B', '2 food']]);
});

test('give refuses when the giver has no food, and gives back what a full receiver cannot take', () => {
  const { exec, needs, events, mk, run } = setup();
  const empty = mk('A', 0, 0, 0);
  mk('B', 2, 0);
  exec.start(empty, { name: 'give', args: { agent: 'B', count: 1 } });
  run(empty, 5);
  assert.match(empty.lastActionResult, /not enough food/);
  assert.equal(events.length, 0);

  const full = setup();
  const giver = full.mk('G', 0, 0, 2);
  full.mk('H', 2, 0, CARRY_LIMIT);
  full.exec.start(giver, { name: 'give', args: { agent: 'H', count: 1 } });
  full.run(giver, 5);
  assert.match(giver.lastActionResult, /cannot carry any more food/);
  assert.equal(full.needs.get('G').food, 2, 'the food went back to the giver');
  assert.equal(full.needs.get('H').food, CARRY_LIMIT);
  assert.equal(full.events.length, 0);
});

test('give to someone who is not there ends at once, and giving to yourself is refused', () => {
  const { exec, mk } = setup();
  const a = mk('A', 0, 0, 2);
  exec.start(a, { name: 'give', args: { agent: 'Nobody', count: 1 } });
  assert.match(a.lastActionResult, /not there any more/);
  const b = mk('B', 5, 5, 2);
  exec.start(b, { name: 'give', args: { agent: 'B', count: 1 } });
  assert.match(b.lastActionResult, /cannot give food to yourself/);
});
