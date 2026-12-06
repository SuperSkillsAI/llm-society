import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDecisionSchema, ACTION_VARIANT_NAMES } from '../server/agents/schema.js';
import { ACTION_NAMES } from '../server/agents/actions.js';

// The action variants live under action.anyOf; each is an object with a single-name enum.
function variantsOf(schema) {
  return schema.properties.action.anyOf;
}

function argsOf(schema, name) {
  const v = variantsOf(schema).find((x) => x.properties.name.enum[0] === name);
  assert.ok(v, `no variant for ${name}`);
  return v.properties.args;
}

function walk(node, visit) {
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
  if (node && typeof node === 'object') {
    visit(node);
    for (const value of Object.values(node)) walk(value, visit);
  }
}

test('one variant per action, with the same names as the action validator', () => {
  const schema = buildDecisionSchema();
  const names = variantsOf(schema).map((v) => v.properties.name.enum[0]);
  assert.equal(names.length, 19);
  assert.deepEqual(new Set(names), new Set(ACTION_VARIANT_NAMES));
  assert.deepEqual(new Set(names), new Set(ACTION_NAMES));
});

test('every object in the schema is closed (additionalProperties false)', () => {
  let objects = 0;
  walk(buildDecisionSchema(), (node) => {
    if (node.type === 'object') {
      objects++;
      assert.equal(node.additionalProperties, false);
    }
  });
  assert.ok(objects > 17);
});

test('required lists only name declared properties, and the schema is plain JSON', () => {
  const schema = buildDecisionSchema();
  walk(schema, (node) => {
    if (node.type === 'object' && Array.isArray(node.required)) {
      for (const key of node.required) assert.ok(key in node.properties, `${key} is required but not declared`);
    }
  });
  const text = JSON.stringify(schema);
  assert.ok(!text.includes('undefined'));
  assert.deepEqual(JSON.parse(text), schema);
});

test('build requires position and rotation; store.count and take.count are optional', () => {
  const schema = buildDecisionSchema();
  const build = argsOf(schema, 'build');
  assert.ok(build.required.includes('position'));
  assert.ok(build.required.includes('rotation'));
  assert.equal(argsOf(schema, 'store').required.includes('count'), false);
  assert.equal(argsOf(schema, 'take').required.includes('count'), false);
});

test('the top level asks for reason, action and say, and nothing else', () => {
  const schema = buildDecisionSchema();
  assert.deepEqual(schema.required, ['reason', 'action', 'say']);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['action', 'reason', 'say']);
  assert.equal(schema.additionalProperties, false);
});
