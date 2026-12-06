// JSON Schema for the model's reply: one reason, one action (one of the 17 variants), one optional line
// of speech. Strict (additionalProperties: false everywhere) so the model cannot invent fields.
// Built fresh on every call so no caller can mutate a shared object.
import { PIECE_TYPES } from '../config.js';

export const ACTION_VARIANT_NAMES = [
  'move_to', 'go_to', 'travel_to', 'follow', 'look_at', 'wait', 'build', 'destroy',
  'gather', 'eat', 'drink', 'rest', 'claim_home', 'store', 'take', 'give', 'record', 'show', 'fight',
];

const str = () => ({ type: 'string' });
const num = () => ({ type: 'number' });
const int = () => ({ type: 'integer' });

function obj(properties, required) {
  return { type: 'object', properties, required, additionalProperties: false };
}

// Argument schema per action name. `properties` decide what the model may send; `required` what it must.
const ARGS = {
  move_to: () => obj({ x: num(), z: num() }, ['x', 'z']),
  go_to: () => obj({ target: str() }, ['target']),
  travel_to: () => obj({ zone: str() }, ['zone']),
  follow: () => obj({ who: str() }, ['who']),
  look_at: () => obj({ who: str() }, ['who']),
  wait: () => obj({ seconds: num() }, ['seconds']),
  build: () => obj({
    piece: { type: 'string', enum: [...PIECE_TYPES] },
    position: obj({ x: num(), y: num(), z: num() }, ['x', 'z']),   // y optional: the ground there
    rotation: num(),
  }, ['piece', 'position', 'rotation']),
  destroy: () => obj({ target_id: str() }, ['target_id']),
  gather: () => obj({ target_id: str() }, ['target_id']),
  eat: () => obj({}, []),
  drink: () => obj({}, []),
  rest: () => obj({}, []),
  claim_home: () => obj({ target_id: str() }, ['target_id']),
  store: () => obj({ item: { type: 'string', enum: ['food'] }, count: int() }, []),
  take: () => obj({ stash_id: str(), count: int() }, ['stash_id']),
  give: () => obj({ who: str(), count: int() }, ['who']),
  record: () => obj({}, []),
  show: () => obj({ recording_id: str(), person: str() }, ['recording_id', 'person']),
  fight: () => obj({ who: str() }, ['who']),
};

function variant(name) {
  return obj({
    name: { type: 'string', enum: [name] },
    args: ARGS[name](),
  }, ['name', 'args']);
}

export function buildDecisionSchema() {
  return obj({
    reason: str(),
    action: { anyOf: ACTION_VARIANT_NAMES.map(variant) },
    say: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  }, ['reason', 'action', 'say']);
}
