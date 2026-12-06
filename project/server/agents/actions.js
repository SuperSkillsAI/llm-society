// Combined-world action schema (contract in the task brief). Run on normalizeDecision's output
// (core/decide.js already parses + normalizes before calling validate), so `obj` here is a plain object.
import { PIECE_TYPES, BUILD_REACH, TALK_RADIUS, CARRY_LIMIT } from '../config.js';

export const ACTION_NAMES = [
  'move_to', 'go_to', 'travel_to', 'follow', 'look_at', 'wait', 'build', 'destroy',
  'gather', 'eat', 'drink', 'rest', 'claim_home', 'store', 'take', 'give', 'record', 'show', 'fight',
];

// What an invalid/uncarriable decision becomes: the bridge's lesson — don't crash, don't hallucinate
// a recovery, just stand still and let the next prompt's feedback explain why.
export const FALLBACK_ACTION = { name: 'wait', args: { seconds: 2 } };

function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

const ROTATIONS = [0, 90, 180, 270];
function snapRotation(value) {
  const n = ((num(value) ?? 0) % 360 + 360) % 360;
  let best = 0, bestDiff = Infinity;
  for (const o of ROTATIONS) {
    const diff = Math.min(Math.abs(n - o), 360 - Math.abs(n - o));
    if (diff < bestDiff) { bestDiff = diff; best = o; }
  }
  return best;
}

function fail(error) {
  return { ok: false, error };
}
function pass(value) {
  return { ok: true, value };
}

// obj: { reason, action: { name, args }, say } (JSON reply shape from the contract).
// observation: this agent's current observation (from perception.js) — targets must be visible in it.
export function validateWorldDecision(obj, observation = {}) {
  return validateCore(withMisplacedFieldsMoved(obj), observation);
}

// Some models write "say" inside the "action" object instead of beside it. Their words were being thrown away,
// so nobody heard them. A "say" in the right place always wins; one inside "action" is moved out.
function withMisplacedFieldsMoved(obj) {
  const action = obj && typeof obj === 'object' ? obj.action : null;
  if (!action || typeof action !== 'object') return obj;
  const moved = {};
  for (const key of ['say']) {
    if ((obj[key] === undefined || obj[key] === null) && typeof action[key] === 'string') moved[key] = action[key];
  }
  return Object.keys(moved).length ? { ...obj, ...moved } : obj;
}

function validateCore(obj, observation = {}) {
  if (!obj || typeof obj !== 'object') return fail('reply is not an object');

  const reasonRaw = typeof obj.reason === 'string' ? obj.reason.trim() : '';
  if (!reasonRaw) return fail('reason is required');
  // Kept whole: an agent's reasons and words are never cut (the model's own max_tokens bounds them).
  const reason = reasonRaw;

  let say = null;
  if (obj.say !== undefined && obj.say !== null) {
    if (typeof obj.say !== 'string') return fail('say must be a string or null');
    const trimmed = obj.say.trim();
    say = trimmed || null;
  }

  const action = obj.action;
  if (!action || typeof action !== 'object' || typeof action.name !== 'string') {
    return fail('action.name is required');
  }
  const name = action.name;
  const args = action.args && typeof action.args === 'object' ? action.args : {};
  if (!ACTION_NAMES.includes(name)) return fail(`unknown action "${name}"`);

  const agentNames = new Set((observation.nearby || []).map((e) => e.name));
  const pieceIds = new Set((observation.pieces || []).map((p) => p.id));
  const zones = observation.zones || [];
  // Survival state; absent when the world runs without needs, so those checks are skipped.
  const needs = observation.self?.needs;

  switch (name) {
    case 'move_to': {
      const x = num(args.x), z = num(args.z);
      if (x === null || z === null) return fail('move_to needs numeric x and z');
      return pass({ reason, say, action: { name, args: { x, z } } });
    }

    case 'go_to': {
      const target = typeof args.target === 'string' ? args.target : null;
      if (!target) return fail('go_to needs a target');
      // agentNames already contains 'player' when perception.js saw the player — no separate
      // exemption, or an agent could walk to a player it cannot actually see.
      if (!agentNames.has(target) && !pieceIds.has(target)) {
        return fail(`go_to target "${target}" is not visible`);
      }
      return pass({ reason, say, action: { name, args: { target } } });
    }

    case 'travel_to': {
      const zone = typeof args.zone === 'string' ? args.zone : null;
      if (!zone) return fail('travel_to needs a zone');
      // Case-insensitive on name or id (like world.zoneByName); the canonical id goes downstream.
      const wanted = zone.trim().toLowerCase();
      const match = zones.find((z) => [z.name, z.id].some((v) => typeof v === 'string' && v.toLowerCase() === wanted));
      if (!match) return fail(`zone "${zone}" is not known`);
      return pass({ reason, say, action: { name, args: { zone: match.id || match.name } } });
    }

    case 'follow':
    case 'look_at':
    case 'fight': {
      // The schema names this argument `who`; `agent` is still accepted for older replies.
      const agent = typeof args.agent === 'string' ? args.agent : (typeof args.who === 'string' ? args.who : null);
      if (!agent) return fail(`${name} needs an agent`);
      if (!agentNames.has(agent)) return fail(`${agent} is not visible`);
      return pass({ reason, say, action: { name, args: { agent } } });
    }

    case 'wait': {
      let seconds = num(args.seconds);
      if (seconds === null) seconds = 2;
      seconds = Math.min(30, Math.max(0.1, seconds));
      return pass({ reason, say, action: { name, args: { seconds } } });
    }

    case 'build': {
      if (needs && needs.suffering) return fail(`you are too weak to build or destroy while you are ${needs.suffering}`);
      const piece = typeof args.piece === 'string' ? args.piece : null;
      if (!piece || !PIECE_TYPES.includes(piece)) return fail(`build needs one of: ${PIECE_TYPES.join(', ')}`);
      const pos = args.position || {};
      const x = num(pos.x), z = num(pos.z);
      if (x === null || z === null) return fail('build needs a numeric position {x, z}');
      // y is optional: without it the piece goes on the ground at (x, z) (the structures snap its base to the
      // terrain there), so the model never has to guess the ground height. A y is only for building up high.
      const selfFeet = observation.self?.feet;
      const givenY = num(pos.y);
      const y = givenY ?? (selfFeet?.y ?? 0);
      const rotation = snapRotation(args.rotation);
      if (selfFeet) {
        // With a y it is 3D (a piece metres above or below the agent is out of reach); without one, ground distance.
        const d = givenY === null
          ? Math.hypot(x - selfFeet.x, z - selfFeet.z)
          : Math.hypot(x - selfFeet.x, y - (selfFeet.y ?? 0), z - selfFeet.z);
        if (d > BUILD_REACH + 6) return fail(`build position is too far away (${d.toFixed(1)}m)`);
      }
      return pass({ reason, say, action: { name, args: { piece, position: { x, y, z }, rotation } } });
    }

    case 'destroy': {
      if (needs && needs.suffering) return fail(`you are too weak to build or destroy while you are ${needs.suffering}`);
      const targetId = typeof args.target_id === 'string' ? args.target_id : null;
      if (!targetId) return fail('destroy needs a target_id');
      const piece = (observation.pieces || []).find((p) => p.id === targetId);
      if (!piece) return fail(`piece "${targetId}" is not visible`);
      if (piece.state !== 'built') return fail(`piece "${targetId}" is not built yet`);
      return pass({ reason, say, action: { name, args: { target_id: targetId } } });
    }

    case 'gather': {
      const id = typeof args.target_id === 'string' ? args.target_id : null;
      if (!id) return fail('gather needs a target_id');
      const source = (observation.foods || []).find((f) => f.id === id);
      if (!source) return fail(`food source "${id}" is not in view`);
      if (source.stock <= 0) return fail('that food source is empty right now');
      if (needs && needs.food >= CARRY_LIMIT) return fail('you cannot carry more food');
      return pass({ reason, say, action: { name, args: { target_id: id } } });
    }

    case 'eat': {
      if (needs && needs.food < 1) return fail('you have no food to eat');
      if (observation.self?.needs?.hunger >= 0.95) return fail('you are not hungry right now');
      return pass({ reason, say, action: { name, args: {} } });
    }

    case 'drink': {
      if (observation.self?.needs?.thirst >= 0.95) return fail('you are not thirsty right now');
      if (!observation.water) return fail('there is no water close enough to drink; if the river or the waterfall is in the distance, use travel_to to walk up to it first');
      return pass({ reason, say, action: { name, args: {} } });
    }

    case 'rest':
      return pass({ reason, say, action: { name, args: {} } });

    case 'claim_home': {
      const id = typeof args.target_id === 'string' ? args.target_id : null;
      if (!id) return fail('claim_home needs a target_id');
      if (id !== 'here') {
        const piece = (observation.pieces || []).find((p) => p.id === id);
        if (!piece || piece.state !== 'built') return fail(`piece "${id}" is not a built structure in view`);
      }
      return pass({ reason, say, action: { name, args: { target_id: id } } });
    }

    case 'store': {
      if (!observation.self?.home && needs) return fail('you have no home yet; claim one first');
      if (args.item !== undefined && args.item !== 'food') return fail('you can only store food');
      let count;
      if (args.count !== undefined) {
        const n = num(args.count);
        if (n === null || !Number.isInteger(n) || n < 1) return fail('count must be a positive whole number');
        count = n;
      }
      const storeArgs = { item: 'food' };
      if (count !== undefined) storeArgs.count = count;
      return pass({ reason, say, action: { name, args: storeArgs } });
    }

    case 'take': {
      if ((observation.self?.needs?.food ?? 0) >= CARRY_LIMIT) return fail('you cannot carry more food');
      const id = typeof args.stash_id === 'string' ? args.stash_id : null;
      if (!id) return fail('take needs a stash_id');
      const stash = (observation.stashes || []).find((s) => s.id === id);
      if (!stash) return fail(`stash "${id}" is not in view`);
      // default 1, whole number, never more than the stash holds
      const asked = num(args.count) ?? 1;
      const count = Math.max(1, Math.min(stash.food, Math.floor(asked)));
      return pass({ reason, say, action: { name, args: { stash_id: id, count } } });
    }

    case 'give': {
      const who = typeof args.who === 'string' ? args.who : (typeof args.agent === 'string' ? args.agent : null);
      if (!who) return fail('give needs a person (who)');
      if (!agentNames.has(who)) return fail(`${who} is not visible`);
      const carrying = observation.self?.needs?.food ?? 0;
      if (carrying < 1) return fail('you are not carrying any food to give');
      const asked = num(args.count) ?? 1;
      const count = Math.max(1, Math.min(carrying, Math.floor(asked)));
      return pass({ reason, say, action: { name, args: { agent: who, count } } });
    }

    case 'record':
      return pass({ reason, say, action: { name, args: {} } });

    case 'show': {
      const recordingId = typeof args.recording_id === 'string' ? args.recording_id : null;
      const person = typeof args.person === 'string' ? args.person : null;
      if (!recordingId) return fail('show needs a recording_id');
      if (!person) return fail('show needs a person');
      const near = (observation.nearby || []).find((e) => e.name === person && e.kind === 'agent' && e.distance <= TALK_RADIUS);
      if (!near) return fail(`${person} is not close enough to show`);
      const mine = observation.self?.recordings;
      if (Array.isArray(mine) && !mine.some((r) => r.id === recordingId)) return fail(`you have no recording "${recordingId}"`);
      return pass({ reason, say, action: { name, args: { recording_id: recordingId, person } } });
    }

    default:
      return fail(`unknown action "${name}"`);
  }
}
