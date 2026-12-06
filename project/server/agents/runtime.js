// Drives every agent in the combined world through the same brain core (decideWithFallback) and
// the same memory (createAgentMemory) used by the Minecraft bot, acting through world/nav/structures
// and logging to the shared decision log. See the task brief's contract for the exact shapes.
//
// Everything new (services, files, scheduler, spend, transcript, recorder, schema, action log) is an
// optional argument: when it is missing the code path is the original one.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_WALK, GATHER_REACH, TAKE_REACH, HOME_REACH, DRINK_REACH, DECISION_LOG, PERCEPTION_RADIUS, TALK_RADIUS, DECISION_MIN_MS, DECISION_MAX_MS, MEMORY_PROMPT_TOKENS, FIGHT_REACH, FIGHT_LOSER_LEVEL, FIGHT_EXILE_ZONE } from '../config.js';
import { winChance, strength } from './fight.js';
import { decideWithFallback } from 'llm-society-core/decide.js';
import { validateWorldDecision, FALLBACK_ACTION } from './actions.js';
import { buildObservation } from './perception.js';
import { buildSystemPrompt, buildUserPrompt, describeObservation, describeTurnBrief } from './prompt.js';
import { createExecutor, animationFor } from './executor.js';
import { createWorldEvents, fromResources } from './worldEvents.js';

// llm-society-core/memory.js [T5] may not exist yet while another agent builds it — load it lazily
// so this module still loads cleanly either way. Once it lands, the default factory below just works;
// until then (and in tests) callers pass their own memoryFactory.
let coreCreateAgentMemory = null;
try {
  ({ createAgentMemory: coreCreateAgentMemory } = await import('llm-society-core/memory.js'));
} catch { /* not built yet */ }

// Once the daily spend cap is hit, the "agents paused" note is written at most this often.
const SPEND_NOTE_MS = 10 * 60 * 1000;
// How long a said line keeps the speaker's animation at 'talk'.
const SAY_ANIMATION_MS = 4000;
// After a failed model request the agent waits before asking again: 5 s, then 10 s, 20 s ... at most 5 minutes.
const FAIL_BACKOFF_BASE_MS = 5000;
const FAIL_BACKOFF_MAX_MS = 5 * 60 * 1000;
// Lines an agent remembers hearing (for the 'present' / 'heard' parts of a world snapshot).
const RECENT_HEARD_MAX = 10;
const RECENT_HEARD_WINDOW_MS = 30000;
// Map discovery is checked every this many seconds of runtime per agent.
const MAP_CHECK_S = 2;

function defaultMemoryFactory(agentId) {
  if (!coreCreateAgentMemory) {
    throw new Error('llm-society-core/memory.js is not available yet; pass memoryFactory to createAgentRuntime');
  }
  return coreCreateAgentMemory({ agentId, maxPromptTokens: MEMORY_PROMPT_TOKENS });
}

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function describeAction(action) {
  switch (action.name) {
    case 'move_to': return `walk toward (${action.args.x}, ${action.args.z})`;
    case 'go_to': return `go to ${action.args.target}`;
    case 'travel_to': return `travel to ${action.args.zone}`;
    case 'follow': return `follow ${action.args.agent ?? action.args.who}`;
    case 'look_at': return `look at ${action.args.agent ?? action.args.who}`;
    case 'build': return `start building a ${action.args.piece}`;
    case 'destroy': return `start destroying ${action.args.target_id}`;
    case 'gather': return `gather food from ${action.args.target_id}`;
    case 'eat': return 'eat some food';
    case 'drink': return 'drink from the water';
    case 'rest': return 'rest';
    case 'claim_home': return action.args.target_id === 'here' ? 'claim this spot as my home' : `claim ${action.args.target_id} as my home`;
    case 'store': return `store ${action.args.count ?? 'all my'} food at home`;
    case 'take': return `take ${action.args.count ?? 1} food from ${action.args.stash_id}`;
    case 'give': return `give ${action.args.count ?? 1} food to ${action.args.agent}`;
    case 'record': return 'make a recording';
    case 'show': return `show ${action.args.person} recording ${action.args.recording_id}`;
    default: return `wait ${action.args.seconds}s`;
  }
}

// One line of plain words for a world event, as the agents' memory and the transcript describe it.
function describeEvent(e) {
  if (e.kind === 'give') return `${e.actor} gave ${e.detail} to ${e.owner}`;
  if (e.kind === 'fight') return `${e.actor} ${e.detail} and they fought hand to hand`;
  if (e.kind === 'fight_won') return `${e.actor} won a fight and ${e.detail}`;
  if (e.kind === 'knocked_out') return `${e.actor} was knocked out in a fight ${e.detail}`;
  return `${e.actor} ${e.kind}${e.detail ? ` ${e.detail}` : ''}${e.owner ? ` (owner ${e.owner})` : ''}`;
}

// Transcript kind for a world event (kinds are fixed in server/transcript/db.js).
function kindFor(e) {
  switch (e.kind) {
    case 'theft': return 'theft';
    case 'take': case 'store': case 'gather': return 'stash';
    case 'claim': case 'claim_taken_over': return 'claim';
    case 'record': return 'recording_made';
    case 'show': return 'recording_shown';
    case 'wall_broken': return 'destroy';
    default: return 'event';
  }
}

export function createAgentRuntime({
  world,
  nav,
  structures,
  client,
  profiles,
  decisionLogPath = DECISION_LOG,
  memoryFactory = defaultMemoryFactory,
  now = Date.now,
  // Where each agent stood, saved now and then and on shutdown, so a restart puts everyone back where they
  // were instead of on the starting road. null = always start on the road (tests).
  positionsFile = null,
  log = console.log,
  random = Math.random,   // fight rolls (tests pass a fixed one)
  services = null,
  files = null,
  scheduler = null,
  spend = null,
  transcript = null,
  recorder = null,
  schema = null,
  actionLogPath = null,
  // clientFor(agentName) -> that agent's own model client (agents.json "model"); null means `client`.
  clientFor = null,
  // Ceiling on tokens per decision (thinking + the answer). On OpenRouter the thinking budget is a
  // fraction of this, so it must be generous. Default kept low only for tests that don't set it.
  maxTokens = 600,
  // conversationFactory(agentName) -> the agent's running conversation (conversation.js), or null for none.
  conversationFactory = null,
  // Synchronized rounds (the model-arena study): { rounds, actSeconds, minActSeconds, thinkTimeoutMs }. All agents think at the
  // same time on the same frozen world; once every reply is in, every action starts at once and the world runs for up to
  // actSeconds; then the next round. null = every agent decides on its own clock (the live world).
  //
  // Strict rounds (lockstep.strict, the study's second version) add what a study needs on top:
  //  - every record carries its round and the launch that wrote it (lockstep.launch);
  //  - a reply only enters the agent's memory and the logs when its round is carried out, so a reply that came too late,
  //    or a round that was cut off, leaves nothing behind;
  //  - trouble on the way to a model (network, server, rate limit, credit) never costs an agent its turn: the world stays
  //    frozen and the agent is asked again (lockstep.infraRetry); if that keeps failing the run halts cleanly
  //    (lockstep.onHalt) instead of playing empty rounds;
  //  - replies already paid for are kept in lockstep.journal { get(round, agent), put(round, agent, result) }, so a round
  //    that is played again after a stop reuses them instead of asking (and paying) twice;
  //  - lockstep.onRoundStart(round) and lockstep.onRoundEnd(round, facts) run with the world frozen (the caller saves a
  //    checkpoint there); fights finish inside their round.
  lockstep = null,
  // false: the per-agent observer log (a second copy of every decision) is not written.
  observerLog = true,
}) {
  const strict = !!lockstep?.strict;
  const launch = lockstep?.launch ?? null;
  // { round, launch } for a record written during synchronized rounds; nothing in the live world.
  const stamp = () => (lockstep ? { round: lockstepRound, ...(launch !== null ? { launch } : {}) } : {});
  const emitter = new EventEmitter();
  const worldEvents = createWorldEvents({ now });
  // The executor reaches the services through their own copy, extended with what only the runtime knows.
  const execServices = services ? { ...services, now, snapshotFor, emitWorldEvent } : null;
  // Fights: begin() checks the two can fight, rolls the winner from their needs (fight.js) and puts both into
  // the fight; finish() runs for each fighter when the fight ends and applies its own outcome.
  const fights = {
    begin(attacker, defenderName) {
      const a = attacker.agentId;
      const def = agents.get(defenderName);
      if (!def) return { ok: false, error: `${defenderName} is not there any more` };
      if (def.exec?.timed?.kind === 'fight') return { ok: false, error: `${defenderName} is already in a fight` };
      const fa = attacker.body.feet();
      const fd = def.body.feet();
      if (Math.hypot(fa.x - fd.x, fa.z - fd.z) > FIGHT_REACH + 1) return { ok: false, error: `${defenderName} got away before you could reach them` };
      const na = services?.needs?.get(a) ?? {};
      const nd = services?.needs?.get(defenderName) ?? {};
      const chance = winChance(na, nd);
      const attackerWins = random() < chance;
      const fight = {
        attacker: a, defender: defenderName,
        winner: attackerWins ? a : defenderName, loser: attackerWins ? defenderName : a,
        chance, strengths: { [a]: Math.round(strength(na)), [defenderName]: Math.round(strength(nd)) },
      };
      executor.engage(attacker, defenderName, fight);
      executor.engage(def, a, fight);
      // The defender's own pending decision must not pull it out of the fight; it decides again afterwards.
      def.prevHadAction = true;
      const at = { x: (fa.x + fd.x) / 2, z: (fa.z + fd.z) / 2 };
      emitWorldEvent({ kind: 'fight', actor: a, owner: null, detail: `attacked ${defenderName}`, position: at });
      emitter.emit('fight', { attacker: a, defender: defenderName, phase: 'start' });
      log(`[agents] fight: ${a} (${fight.strengths[a]}) attacks ${defenderName} (${fight.strengths[defenderName]}); ${a} wins with ${Math.round(chance * 100)}% chance -> ${fight.winner} wins`);
      return { ok: true };
    },
    finish(state) {
      const f = state.exec?.fight;
      const me = state.agentId;
      if (!f) return 'the fight ended';
      const opponent = me === f.attacker ? f.defender : f.attacker;
      if (me !== f.loser) {
        emitWorldEvent({ kind: 'fight_won', actor: me, owner: null, detail: `knocked out ${opponent}`, position: state.body.feet() });
        emitter.emit('fight', { attacker: f.attacker, defender: f.defender, winner: f.winner, loser: f.loser, phase: 'end' });
        return `you won the fight with ${opponent}. ${opponent} was knocked out and carried far away.`;
      }
      const where = exile(state);
      return `you lost the fight with ${opponent}. You were knocked out and woke up far away in ${where}, hungry, thirsty and exhausted.`;
    },
  };

  // The loser of a fight: food, water and rest all drop to FIGHT_LOSER_LEVEL, and it wakes up in world 3.
  function exile(state) {
    const name = state.agentId;
    services?.needs?.setLevels?.(name, { hunger: FIGHT_LOSER_LEVEL, thirst: FIGHT_LOSER_LEVEL, energy: FIGHT_LOSER_LEVEL });
    const zone = (world.manifest?.zones || []).find((z) => z.id === FIGHT_EXILE_ZONE || z.key === '3');
    if (!zone) {
      // A map without that place (a closed arena): the loser still loses. It wakes up where everyone first arrived, and the
      // knock-out is still an event, so it is seen, remembered and counted. (It used to be silently skipped.)
      const sp = world.manifest?.spawn;
      if (sp && Number.isFinite(sp.x) && Number.isFinite(sp.z)) {
        const g = typeof world.height === 'function' ? world.height(sp.x, sp.z) : 0;
        const at = { x: sp.x, y: Number.isFinite(g) ? g : 0, z: sp.z };
        const spot = nav?.closestPoint?.(at) ?? at;
        if (typeof world.placeAgent === 'function') world.placeAgent(name, spot);
        else if (state.body?._feet) Object.assign(state.body._feet, { x: spot.x, y: spot.y, z: spot.z });
        emitWorldEvent({ kind: 'knocked_out', actor: name, owner: null, detail: 'and woke up far away', position: { x: spot.x, z: spot.z } });
      }
      return 'a strange place';
    }
    const [x0, z0, x1, z1] = zone.rect;
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const ground = typeof world.height === 'function' ? world.height(cx, cz) : 0;
    const spot = nav?.closestPoint?.({ x: cx, y: Number.isFinite(ground) ? ground : 0, z: cz }) ?? { x: cx, y: Number.isFinite(ground) ? ground : 0, z: cz };
    if (typeof world.placeAgent === 'function') world.placeAgent(name, spot);
    else if (state.body?._feet) Object.assign(state.body._feet, { x: spot.x, y: spot.y, z: spot.z });
    emitWorldEvent({ kind: 'knocked_out', actor: name, owner: null, detail: `and woke up in ${zone.name}`, position: { x: spot.x, z: spot.z } });
    return zone.name;
  }

  const executor = createExecutor({ world, nav, structures, services: execServices, fights });
  const agents = new Map(); // agentId -> state
  const recentEvents = []; // { type: 'build'|'destroy', pieceId, pieceType, position, t } — global, trimmed to 200
  let writeQueue = Promise.resolve();
  let actionQueue = Promise.resolve();
  let running = false;
  let paused = false;
  let frozen = false;        // lockstep: the world stands still while the agents think
  let lockstepRound = 0;     // lockstep: the round now running
  let actWait = null;        // lockstep: { elapsed, resolve } while the world runs for a round's actions
  let halted = null;         // strict rounds: why the run stopped itself (trouble on the way to the models), or null
  let structuresSubscribed = false; // subscribe once ever: real S1's on() may not return an unsubscribe fn
  let servicesSubscribed = false;   // resource listeners: subscribed once in start()
  let eventsSubscribed = false;     // world-event listener: subscribed once in start()
  let schemaBroken = false;         // set when the model endpoint rejects the schema; then replies are free-form JSON
  let lastSpendNote = null;

  function appendDecisionLog(record) {
    const line = JSON.stringify(record) + '\n';
    writeQueue = writeQueue
      .then(() => fs.promises.appendFile(decisionLogPath, line))
      .catch((e) => log(`[agents] decision log write failed: ${e.message}`));
    return writeQueue;
  }

  // Model failures (request errors, unusable replies) go to their own log beside the decision log, so the
  // decision log holds only real model decisions and the error rate can still be measured.
  const failureLogPath = decisionLogPath ? decisionLogPath.replace(/\.jsonl$/, '') + '.failures.jsonl' : null;
  function appendFailureLog(record) {
    if (!failureLogPath) return writeQueue;
    const line = JSON.stringify(record) + '\n';
    writeQueue = writeQueue
      .then(() => fs.promises.appendFile(failureLogPath, line))
      .catch((e) => log(`[agents] failure log write failed: ${e.message}`));
    return writeQueue;
  }

  // A turn that failed is asked again with the same news; memory keeps each piece of news only once.
  const REMEMBERED_RECENT_MAX = 300;
  async function rememberOnce(state, entry) {
    const key = `${entry.type}|${entry.summary}`;
    state.rememberedRecent ??= [];
    if (state.rememberedRecent.includes(key)) return;
    state.rememberedRecent.push(key);
    if (state.rememberedRecent.length > REMEMBERED_RECENT_MAX) state.rememberedRecent.shift();
    return state.memory.remember(entry);
  }

  function appendActionLog(record) {
    if (!actionLogPath) return actionQueue;
    const line = JSON.stringify(lockstep ? { ...record, ...stamp() } : record) + '\n';
    actionQueue = actionQueue
      .then(() => fs.promises.appendFile(actionLogPath, line))
      .catch((e) => log(`[agents] action log write failed: ${e.message}`));
    return actionQueue;
  }

  // A transcript write must never stop a decision or a tick.
  function writeTranscript(entry) {
    if (!transcript) return;
    try {
      // strict rounds: every entry says which round (and which launch) it belongs to
      transcript.add(strict ? { place: null, ...entry, data: { ...(entry.data ?? {}), ...stamp() } } : { place: null, ...entry });
    } catch (e) {
      log(`[agents] transcript write failed: ${e.message}`);
    }
  }

  function otherAgentsDoing() {
    const map = new Map();
    for (const [name, state] of agents) map.set(name, { doing: state.actionLabel || 'standing around' });
    return map;
  }

  function nearestAgentToPlayer(radius) {
    if (!world.player?.connected) return null;
    const playerFeet = world.player.feet;
    let best = null, bestDist = Infinity;
    for (const [name, state] of agents) {
      const feet = state.body.feet();
      const d = Math.hypot(feet.x - playerFeet.x, feet.z - playerFeet.z);
      if (d <= radius && d < bestDist) { best = name; bestDist = d; }
    }
    return best;
  }

  // Delivers a line of speech to every OTHER agent within PERCEPTION_RADIUS of the speaker.
  // `except`: an agent that already got the line another way (the player's addressee).
  // Who is within earshot of a spoken line (everyone but the speaker, within the perception radius).
  function listenersOf(speakerName, originFeet, except = null) {
    const names = [];
    for (const [name, state] of agents) {
      if (name === speakerName || name === except) continue;
      const feet = state.body.feet();
      if (Math.hypot(feet.x - originFeet.x, feet.z - originFeet.z) <= PERCEPTION_RADIUS) names.push(name);
    }
    return names;
  }

  function deliverHeard(speakerName, text, toName, originFeet, except = null) {
    for (const [name, state] of agents) {
      if (name === speakerName || name === except) continue;
      const feet = state.body.feet();
      const d = Math.hypot(feet.x - originFeet.x, feet.z - originFeet.z);
      if (d > PERCEPTION_RADIUS) continue;
      state.heardBuffer.push({ agent: speakerName, text, to: toName ?? null, distance: d });
      state.recentHeard.push({ t: now(), agent: speakerName, text, to: toName ?? null });
      while (state.recentHeard.length > RECENT_HEARD_MAX) state.recentHeard.shift();
      wake(name, 'spoken');
    }
  }

  // What an agent can perceive right now, as the world recorder and the transcript describe it.
  function snapshotFor(agentName) {
    const state = agents.get(agentName);
    if (!state) return null;
    const feet = state.body.feet();
    const present = [];
    for (const [name, other] of agents) {
      if (name === agentName) continue;
      const of = other.body.feet();
      const d = Math.hypot(of.x - feet.x, of.z - feet.z);
      if (d > PERCEPTION_RADIUS) continue;
      if (world.lineOfSight && !world.lineOfSight(feet, of)) continue;
      present.push({ name, doing: other.actionLabel || 'standing around', distance: Math.round(d * 10) / 10 });
    }
    const t = now();
    return {
      place: { zone: world.zoneAt?.(feet.x, feet.z)?.name ?? null, x: feet.x, y: feet.y, z: feet.z },
      present,
      events: worldEvents.recent(feet, PERCEPTION_RADIUS, 60000).map((e) => ({
        kind: e.kind, actor: e.actor, owner: e.owner, detail: e.detail,
        seconds_ago: Math.max(0, Math.round((t - e.t) / 1000)),
      })),
      heard: state.recentHeard
        .filter((h) => t - h.t <= RECENT_HEARD_WINDOW_MS)
        .map(({ agent, text, to }) => ({ agent, text, to })),
    };
  }

  function emitWorldEvent(e) {
    return worldEvents.add(e);
  }

  // The fully-offline stub (client === null for the whole runtime, or decideWithFallback's own
  // network/timeout fallback — see decideFor): wanders, and answers the player if spoken to.
  async function stubDecision(state, observation) {
    const fromPlayer = observation.heard.find((h) => h.agent === 'player' && (h.to == null || h.to === state.agentId));
    if (fromPlayer) {
      return { reason: 'stub: responding to the player', say: `heard you: ${fromPlayer.text}`, action: { ...FALLBACK_ACTION } };
    }
    const feet = state.body.feet();
    let target = null;
    try { target = nav?.randomPointNear ? await nav.randomPointNear(feet, 15) : null; } catch { target = null; }
    if (!target) return { reason: 'stub: nowhere to wander', say: null, action: { ...FALLBACK_ACTION } };
    return { reason: 'stub: wandering', say: null, action: { name: 'move_to', args: { x: target.x, z: target.z } } };
  }

  // A failed REQUEST (network/HTTP/timeout) comes back with no reply at all (first call failed: raw null), or
  // with a bad first reply whose retry then failed at the network level (attempts 2, rawRetry null). Neither
  // is the model's fault, so neither is fed back to it as "your reply could not be used".
  function isRequestFailure(result) {
    return result.raw == null || (result.attempts === 2 && result.rawRetry == null);
  }

  // The endpoint refused the structured-output schema (a 400 that names the schema): fall back to plain
  // JSON replies for the rest of the run. decideWithFallback only hands back the message, so match on it.
  function looksLikeSchemaRejection(error) {
    return typeof error === 'string' && /\b400\b/.test(error) && /schema|output_config/i.test(error);
  }

  function noteSpendCap() {
    if (lastSpendNote !== null && now() - lastSpendNote < SPEND_NOTE_MS) return;
    lastSpendNote = now();
    writeTranscript({ kind: 'spend', text: 'daily spend cap reached; agents paused' });
  }

  // Past the context budget, the oldest turns are rewritten by the agent's own model into its account
  // of its life (kept in the system prompt) and dropped from the verbatim turns.
  async function foldConversation(state, agentClient) {
    const name = state.agentId;
    const res = await state.conversation.fold(async (life, oldText) => {
      const reply = await agentClient.complete([
        { role: 'system', content: `You are ${name}. You keep a private account of your own life, written in the first person.` },
        { role: 'user', content: `${life ? `Your account so far:\n${life}\n\n` : ''}What happened to you next, moment by moment, with what you chose each time:\n${oldText}\n\nRewrite your account so it also covers these moments. Keep every fact you may need later: people and what they did or said to you, promises, debts, threats, alliances, places and what is there, food and water, your home, and your plans. Plain prose, at most 600 words. Reply with the account only.` },
      ], { maxTokens: 2000 });
      spend?.add(name, reply?.costUsd ?? 0);
      return reply?.content ?? '';
    }).catch((err) => ({ folded: 0, error: err.message }));
    if (res.folded) {
      log(`[agents] ${name}: folded ${res.folded} older turns into their account${res.error ? ` (summary failed: ${res.error})` : ''}`);
      writeTranscript({ kind: 'event', agent: name, text: `context folded: ${res.folded} older turns rewritten into ${name}'s own account`, data: { folded: res.folded, error: res.error ?? null, account: state.conversation.lifeSoFar() } });
    }
  }

  // Every wake-up reason goes through here.
  function wake(name, reason) {
    scheduler?.trigger(name, reason);
  }

  // A reply that was not carried out (it came after its round had closed) is kept here, apart from the decisions.
  const discardLogPath = decisionLogPath ? decisionLogPath.replace(/\.jsonl$/, '') + '.discarded.jsonl' : null;
  function appendDiscardLog(record) {
    if (!discardLogPath) return writeQueue;
    const line = JSON.stringify(record) + '\n';
    writeQueue = writeQueue
      .then(() => fs.promises.appendFile(discardLogPath, line))
      .catch((e) => log(`[agents] discard log write failed: ${e.message}`));
    return writeQueue;
  }

  // defer (lockstep): think and record as usual, but hold the action and the speech until commitRound().
  // In strict rounds the records are held too: nothing of a reply is kept until its round is carried out.
  async function decideFor(agentId, { defer = false, round = 0, attempt = 1 } = {}) {
    const state = agents.get(agentId);
    if (!state || state.deciding) return;
    const held = strict && defer;   // this reply is part of a strict round
    // The daily spend cap stops every agent's thinking; the world keeps running on the cheap rules.
    if (spend?.exceeded?.()) {
      noteSpendCap();
      // strict rounds: that is money trouble, not the agent's turn; the round loop holds and then halts with this reason
      if (held) state.roundOutcome = { kind: 'request_failed', errorKind: 'credit', error: "the world's own daily spend cap is reached" };
      return;
    }
    state.deciding = true;
    // What woke the agent up (the scheduler's reason), taken once so the next decision starts clean.
    const trigger = state.trigger ?? null;
    state.trigger = null;
    // Captured so we can emit 'decision'/'say' AFTER state.deciding is released (below) — a listener
    // (e.g. a test driving the clock) that reacts to 'decision' by immediately forcing another tick
    // must see an agent that is actually free to decide again, not one still mid-cleanup.
    let emitDecision = null;
    let emitSay = null;
    let emitFailure = null;
    try {
      const feet = state.body.feet();
      const heard = state.heardBuffer;
      state.heardBuffer = [];
      // Events since the LAST decision only (same "delivered once" pattern as heard), not a fixed
      // trailing window — otherwise one build/destroy gets re-witnessed on every decision cycle.
      const eventsCutoff = now();
      const eventsWindow = recentEvents.filter((e) => e.t > state.lastEventT && e.t <= eventsCutoff);
      const worldEventsIn = services ? worldEvents.since(state.lastEventT) : [];
      const prevEventT = state.lastEventT;   // put back if this turn fails, so nothing is lost unseen
      state.lastEventT = eventsCutoff;

      const lastActionResultForObs = (state.feedback && state.feedback === state.lastActionResult)
        ? null
        : state.lastActionResult;

      const observation = buildObservation({
        world, structures, manifest: world.manifest,
        agentName: agentId, feet,
        action: state.actionLabel, lastActionResult: lastActionResultForObs,
        othersState: otherAgentsDoing(),
        heard, events: eventsWindow, now: now(),
        services, worldEvents: worldEventsIn,
      });

      // Perceived the moment it's folded into the prompt — remembered regardless of this turn's outcome.
      for (const h of observation.heard) {
        await rememberOnce(state, { type: 'perceived', world: 'combined', summary: `${h.agent} said: "${h.text}"`, tags: [h.agent] }).catch(() => {});
      }
      for (const e of observation.events) {
        await rememberOnce(state, {
          type: 'perceived', world: 'combined',
          summary: `a ${e.pieceType} (${e.pieceId}) ${e.type === 'build' ? 'started being built' : 'was destroyed'} nearby.`,
          tags: [e.pieceType, e.pieceId],
        }).catch(() => {});
      }
      for (const e of observation.worldEvents || []) {
        await rememberOnce(state, { type: 'perceived', world: 'combined', summary: `Nearby: ${describeEvent(e)}.`, tags: [e.actor] }).catch(() => {});
      }
      for (const s of observation.shown || []) {
        await rememberOnce(state, { type: 'perceived', world: 'combined', summary: `${s.from} showed me a recording from ${s.recorded_seconds_ago} s ago.`, tags: [s.from] }).catch(() => {});
      }
      // The result of the last action is remembered once, the first time it is seen.
      if (state.lastActionResult && state.lastActionResult !== state.rememberedResult) {
        state.rememberedResult = state.lastActionResult;
        await rememberOnce(state, { type: 'result', world: 'combined', summary: `Result of my last action: ${state.lastActionResult}`, importance: 0.4 }).catch(() => {});
      }

      // Query-relevant recall: bias toward whoever/whatever is actually in front of this agent right
      // now, instead of always pulling just the most-recent memories.
      const recallQuery = [...observation.heard.map((h) => h.agent), ...observation.nearby.map((n) => n.name)].join(' ');
      const memories = await state.memory.recall({ query: recallQuery, maxTokens: MEMORY_PROMPT_TOKENS }).catch(() => '');
      // With the world files, the context and the private mission are read fresh on every decision.
      // This agent's own model, and its own running conversation: earlier turns are resent on every
      // call (the model keeps nothing between calls), older ones folded into its own account of its life.
      const agentClient = (clientFor && clientFor(agentId)) || client;
      const convo = state.conversation;
      const lifeSoFar = convo ? convo.lifeSoFar() : '';
      const history = convo ? convo.messages() : [];
      const system = files
        ? buildSystemPrompt({ profile: { name: agentId, group: state.profile.group }, worldContext: files.readWorldContext(), mission: files.readMission(agentId), lifeSoFar })
        : buildSystemPrompt({ name: agentId, specialty: state.profile.specialty || 'generalist', lifeSoFar });
      const feedbackForPrompt = state.feedback;
      const user = buildUserPrompt({ memories, observation, feedback: feedbackForPrompt });
      state.feedback = null;
      const schemaArg = schema && !schemaBroken ? schema : null;

      let result;
      // A reply this agent already gave for this round, before the run was stopped: it stands, and is not asked for again.
      const journaled = held ? lockstep.journal?.get?.(round, agentId) ?? null : null;
      if (journaled) {
        result = { ...journaled, reused: true };
      } else if (agentClient) {
        // No stand-in brain during a model run: when the model fails, nothing is decided in its name.
        // The agent keeps doing what it was doing and asks again later (see the failure handling below).
        result = await decideWithFallback({
          client: agentClient, system, user, history,
          validate: (obj) => validateWorldDecision(obj, observation),
          stub: null,
          maxTokens,
          schema: schemaArg,
        });
        // Whatever the model itself answered (a decision, a refusal, or two unusable replies) is kept for a replay of this
        // round. A request that never reached the model is not: that one is simply asked again.
        if (held && (result.decision || result.refusal || !isRequestFailure(result))) {
          try { lockstep.journal?.put?.(round, agentId, result); } catch (e) { log(`[agents] journal write failed: ${e.message}`); }
        }
      } else {
        result = {
          decision: await stubDecision(state, observation),
          brain: 'stub', model: null, attemptedModel: null, error: null,
          raw: null, rawRetry: null, attempts: 0, latencyMs: null, reasoning: null,
        };
      }

      // Cost, rate limits, refusals and fallbacks are all visible to the operator.
      if (!result.reused) spend?.add(agentId, result.costUsd ?? 0);   // a reused reply was paid for once, the first time
      if (typeof result.retryAfterMs === 'number') state.pauseUntil = now() + result.retryAfterMs;
      if (result.refusal) {
        writeTranscript({ kind: 'model_error', agent: agentId, text: `refusal (${result.refusal.category ?? 'unknown'})`, data: result.refusal });
      }
      if (schemaArg && !result.decision && looksLikeSchemaRejection(result.error)) {
        schemaBroken = true;
        log(`[agents] the model endpoint rejected the reply schema; plain JSON replies from now on: ${result.error}`);
      }

      if (!result.decision) {
        // The model gave nothing usable. Two cases:
        // - the request failed (network, timeout, rate limit): wait longer after each failure in a row
        //   (5 s, 10 s, 20 s ... at most 5 min, or the server's own retry-after if longer), then ask again;
        // - it replied, twice, with something that could not be used: say why in the next prompt, and ask
        //   again at the next normal turn.
        // Either way nothing is started in the model's name, and the failure is logged for the record.
        const failedRequest = isRequestFailure(result);
        if (failedRequest) {
          state.failStreak = (state.failStreak || 0) + 1;
          const backoffMs = Math.min(FAIL_BACKOFF_MAX_MS, FAIL_BACKOFF_BASE_MS * 2 ** (state.failStreak - 1));
          state.pauseUntil = Math.max(state.pauseUntil || 0, now() + backoffMs);
          state.retryAfterFailure = true;
        } else {
          state.feedback = result.error || 'your reply could not be used';
        }
        const failure = {
          // "refused": the model declined to answer (its own choice, kept for the record, waited out like an error).
          t: now(), agent: agentId, kind: result.refusal ? 'refused' : failedRequest ? 'request_failed' : 'invalid_reply',
          refusal: result.refusal ?? null,
          error: result.error ?? null, attemptedModel: result.attemptedModel ?? agentClient?.model ?? null,
          attempts: result.attempts ?? null, failStreak: state.failStreak || 0,
          retryInMs: failedRequest ? Math.max(0, state.pauseUntil - now()) : null,
          rawResponse: result.raw ?? null, rawRetry: result.rawRetry ?? null, trigger,
          // what kind of trouble a failed request was (network, timeout, server, rate_limit, credit, auth, bad_request)
          errorKind: result.errorKind ?? null, errorStatus: result.errorStatus ?? null,
          costUsd: result.costUsd ?? 0, usage: result.usage ?? null,
          ...(lockstep ? { ...stamp(), round: round || lockstepRound, attempt, wallT: Date.now(), reused: !!result.reused } : {}),
        };
        // The round loop reads this to tell the model's own outcome from trouble on the way to it.
        state.roundOutcome = { kind: failure.kind, errorKind: failure.errorKind, error: failure.error };
        // What the agent heard and saw this turn was never read by its model: keep it for the next turn.
        state.heardBuffer = [...heard, ...state.heardBuffer];
        state.lastEventT = prevEventT;
        appendFailureLog(failure);
        writeTranscript({ kind: 'model_error', agent: agentId, text: `${failure.kind}: ${failure.error ?? 'no usable reply'}`, data: failure });
        emitFailure = failure;
        return;
      }
      state.failStreak = 0;

      const decision = result.decision;
      // A successful decision clears any earlier feedback; a reply that could not be used set it above.
      state.feedback = null;

      const record = {
        t: now(),
        world: 'combined',
        agent: agentId,
        specialty: state.profile.specialty || null,
        goal: decision.action.name,
        action: { name: decision.action.name, args: decision.action.args },
        reason: decision.reason,
        say: decision.say ?? null,
        buildActions: [],
        latency_ms: result.latencyMs,
        brain: result.brain,
        model: result.model,
        error: result.error,
        source: result.brain,
        rawPrompt: user,
        rawResponse: result.raw,
        rawRetry: result.rawRetry,
        contextSnapshot: observation,
        contextTurns: history.length / 2,
        usage: result.usage ?? null,
        costUsd: result.costUsd ?? 0,
        servedModel: result.servedModel ?? null,
        fellBack: !!result.fellBack,
        refusal: result.refusal ?? null,
        thinking: result.reasoning ?? null,
        trigger,
        // For checking a call afterwards: why the reply ended, which host served it, OpenRouter's ids of the calls.
        stopReason: result.stopReason ?? null,
        servedBy: result.servedBy ?? null,
        serviceTier: result.serviceTier ?? null,
        generationIds: result.generationIds ?? [],
        upstreamCostUsd: result.upstreamCostUsd ?? null,
        attempts: result.attempts ?? null,
        ...(lockstep ? { ...stamp(), round: round || lockstepRound, attempt, wallT: Date.now(), reused: !!result.reused } : {}),
      };
      const place = observation.self?.zone ?? null;

      // Everything a reply leaves behind: its line in the decision log, its turn in the agent's own conversation, the
      // transcript and the agent's memory. Written at once in the live world; in strict rounds only when the round is
      // carried out, so a reply that is never acted on leaves no trace in the agent's mind.
      const keepReply = async () => {
        await appendDecisionLog(record);

        // A reply the model actually gave joins its conversation (the note of what it saw + its reply).
        if (convo && result.brain === 'llm') {
          const reply = result.rawRetry ?? result.raw;
          const clock = new Date(record.t).toISOString().slice(11, 19);
          await convo.append({ seen: describeTurnBrief(observation, { clock, feedback: feedbackForPrompt }), reply: String(reply ?? ''), t: record.t });
        }

        // The transcript keeps what the agent saw, was told, thought and chose, in order.
        writeTranscript({ kind: 'perception', agent: agentId, place, text: describeObservation(observation) });
        // The earlier turns are already in the transcript as their own prompts and replies; only a count here.
        const earlier = history.length ? `\n\n----\n\n[${history.length / 2} earlier turns of this conversation, sent along]` : '';
        writeTranscript({ kind: 'prompt', agent: agentId, place, text: `${system}${earlier}\n\n----\n\n${user}` });
        if (result.reasoning) writeTranscript({ kind: 'thinking', agent: agentId, place, text: String(result.reasoning) });
        if (result.raw != null) writeTranscript({ kind: 'raw_reply', agent: agentId, place, text: String(result.raw) });
        if (result.rawRetry != null) writeTranscript({ kind: 'raw_reply', agent: agentId, place, text: String(result.rawRetry), data: { retry: true } });
        const { rawPrompt: _p, contextSnapshot: _c, ...recordData } = record;
        writeTranscript({ kind: 'decision', agent: agentId, place, text: `${decision.action.name}: ${decision.reason}`, data: recordData });
        if (decision.say) writeTranscript({ kind: 'say', agent: agentId, place, text: decision.say, data: { to: null } });

        await state.memory.remember({
          type: 'decision', world: 'combined',
          summary: `I chose to ${describeAction(decision.action)}${decision.say ? ` and said "${decision.say}"` : ''}.`,
          tags: [decision.action.name],
          importance: 0.3,
        }).catch(() => {});
        if (observerLog) await state.memory.observe({ ...record, systemPrompt: system }).catch(() => {});

        // A fold is one extra model call (rare). It runs on the side, so it never delays the body or the
        // speech; turns added meanwhile are kept, and only one fold per agent runs at a time.
        if (convo && agentClient && !state.folding && convo.needsFold()) {
          state.folding = foldConversation(state, agentClient).finally(() => { state.folding = null; });
        }
        state.lastDecision = {
          t: record.t, goal: decision.action.name, reason: decision.reason, say: decision.say ?? null,
          brain: result.brain, model: result.model ?? null, costUsd: record.costUsd,
        };
        if (decision.say) state.sayUntil = now() + SAY_ANIMATION_MS;
      };
      if (!held) await keepReply();

      // stop() may have run while the awaits above were in flight — don't hand a freshly-stopped
      // agent's body a brand-new action.
      // Re-choosing exactly what it is already doing (the prompt promises this "continues" it) must not
      // restart it: a restarted destroy would drop its damage and re-walk, a restarted follow would replan.
      const commitAction = () => {
      const sameAsRunning = state.action && JSON.stringify(state.action) === JSON.stringify(decision.action);
      // A fight can't be walked out of: a decision that comes back mid-fight is dropped, and the agent decides
      // again when the fight is over.
      const inFight = state.exec?.timed?.kind === 'fight';
      if (running && !sameAsRunning && !inFight) {
        state.prevAction = decision.action;
        const begun = executor.start(state, decision.action) !== false;
        const newId = begun ? state.actionRec?.id ?? null : null;
        // Whatever this replaced is logged as ended first, then the new start, then (if it ended at once) its end.
        logActionFinish(state, { skipId: newId });
        if (!begun) {
          // In the middle of a fight: the chosen action never starts. Logged as such, never as "started".
          appendActionLog({ t: now(), world: 'combined', agent: agentId, action: decision.action.name, phase: 'not_started', args: decision.action.args, result: 'in the middle of a fight' });
        } else {
          appendActionLog({ t: now(), world: 'combined', agent: agentId, id: newId, action: decision.action.name, phase: 'started', args: decision.action.args });
          writeTranscript({ kind: 'action_start', agent: agentId, place, text: describeAction(decision.action) });
        }
        // Marked active now, so the tick that ends even a very short action still sees it finish.
        // An action that gave up inside start() never runs: it ends here.
        if (!begun) {
          // nothing new to track: the fight that blocked it is already being tracked
        } else if (state.action) {
          state.prevHadAction = true;
          state.consecutiveInstantFails = 0;
        } else {
          // Triggered after noteDecision below: noteDecision clears pending triggers, so one set here
          // would be lost and the agent would sit idle until the next idle check-in.
          state.endedAtStart = true;
          state.consecutiveInstantFails = (state.consecutiveInstantFails || 0) + 1;
          logActionFinish(state);
        }
      }
      };
      if (!defer) commitAction();
      else if (round === lockstepRound) {
        state.commit = commitAction;
        if (held) { state.commitKeep = keepReply; state.commitRecord = record; }
      } else if (held) {
        // Too late: its round has closed. Nothing of it stays in the agent's mind, and the news it read is given again next
        // turn. The reply itself is kept apart, for the record.
        state.heardBuffer = [...heard, ...state.heardBuffer];
        state.lastEventT = Math.min(state.lastEventT, prevEventT);
        state.feedback = feedbackForPrompt;
        appendDiscardLog({ ...record, discarded: 'late' });
        state.roundOutcome = { kind: 'late', errorKind: 'timeout', error: 'the reply came after its round had closed' };
        return;
      }
      // a reply from an earlier round that is not held (the first version's rounds) is simply dropped

      if (!held) emitDecision = record;   // a held reply is announced when its round is carried out
      if (decision.say) emitSay = { agent: agentId, text: decision.say, to: null, feet };
    } finally {
      state.deciding = false;
      if (scheduler) {
        scheduler.noteDecision(agentId);
        // Finishing a decision wipes the pending wake-ups, including "someone spoke" that came in while the model was
        // still thinking. That speech is still unread in heardBuffer (it was emptied when this decision began), so wake
        // the agent again for it, otherwise it only gets read at the next unrelated decision, minutes later.
        if (state.heardBuffer.length) wake(agentId, 'spoken');
        // A failed request asks again as soon as its wait is over (the tick holds it until pauseUntil).
        if (state.retryAfterFailure) { state.retryAfterFailure = false; wake(agentId, 'retry'); }
        if (state.endedAtStart) {
          if (state.consecutiveInstantFails > 1) {
            const backoffMs = Math.min(5000, 500 * Math.pow(2, state.consecutiveInstantFails - 1));
            state.pauseUntil = now() + backoffMs;
            setTimeout(() => {
              if (scheduler) wake(agentId, 'action_done');
            }, backoffMs);
          } else {
            wake(agentId, 'action_done');
          }
        }
        state.endedAtStart = false;
      } else {
        state.decisionCountdownMs = randomBetween(DECISION_MIN_MS, DECISION_MAX_MS);
        if (state.consecutiveInstantFails > 1) {
          state.decisionCountdownMs += Math.min(5000, 500 * Math.pow(2, state.consecutiveInstantFails - 1));
        }
        // A player message that arrived mid-think queued itself for next time — don't make it wait out
        // a whole new countdown on top of the one it already missed.
        if (state.heardBuffer.some((h) => h.agent === 'player' && h.to === agentId)) state.decisionCountdownMs = 0;
      }
      // A failed turn returns early from the try, so it is announced here, once the agent is free again.
      if (emitFailure) emitter.emit('failure', emitFailure);
    }
    // Emitted only after state.deciding is already false, so any listener that reacts by forcing
    // another decision (directly, or indirectly via advancing the clock) sees an agent that is
    // genuinely free, not one still inside this function's try/finally.
    if (emitDecision) emitter.emit('decision', emitDecision);
    const sayNow = () => {
      // Heard from where the speaker stands NOW: it kept walking (following someone, say) for the whole
      // time its model was thinking, so the spot where the decision started can be far behind.
      const speakerNow = agents.get(emitSay.agent)?.body?.feet?.() ?? emitSay.feet;
      emitter.emit('say', { agent: emitSay.agent, text: emitSay.text, to: emitSay.to, heardBy: listenersOf(emitSay.agent, speakerNow) });
      deliverHeard(emitSay.agent, emitSay.text, emitSay.to, speakerNow);
      recorder?.speech(emitSay.agent, emitSay.text, null);
    };
    if (!defer) { if (emitSay) sayNow(); }
    else if (emitSay && round === lockstepRound) state.commitSay = sayNow;
  }

  function spawnPosition(index) {
    const spawn = world.manifest?.spawn || { x: 0, z: 0 };
    const x = spawn.x + index * 2;
    const z = spawn.z;
    const y = world.height ? world.height(x, z) : 0;
    return { x, y, z };
  }

  // A needs threshold or a suffering change: written to the transcript, and wakes the agent when it matters.
  function handleNeedEvent(e) {
    const agent = e.agent;
    const text = e.need === 'suffering'
      ? (e.state === 'start' ? `${agent} is ${e.kind}` : `${agent} is no longer ${e.kind}`)
      : `${e.need} fell to ${e.level}%`;
    writeTranscript({ kind: 'need_change', agent, text, data: e });
    if (e.need === 'hunger' || e.need === 'thirst' || e.need === 'suffering') wake(agent, 'need');
  }

  // A world event (gather, take, theft, claim, wall broken...) reaches the log: everyone close enough
  // to see it is woken, and the transcript and the recorder keep it.
  function handleWorldEvent(e) {
    for (const [name, state] of agents) {
      if (name === e.actor) continue;
      const feet = state.body.feet();
      if (Math.hypot(feet.x - e.position.x, feet.z - e.position.z) > PERCEPTION_RADIUS) continue;
      wake(name, 'event');
    }
    writeTranscript({ kind: kindFor(e), agent: e.actor ?? null, place: null, text: describeEvent(e), data: e, t: e.t });
    try {
      recorder?.event(e.kind, { actor: e.actor, owner: e.owner, detail: e.detail, x: e.position.x, z: e.position.z });
    } catch (err) {
      log(`[agents] recorder event failed: ${err.message}`);
    }
  }

  // Watches the resources (gather, store, take, claim) and turns them into world events.
  function subscribeServices() {
    if (!services || servicesSubscribed) return;
    servicesSubscribed = true;
    const onResource = (kind) => (payload) => {
      if (!running) return;
      let pos = null;
      if (payload?.home) {
        const h = services.resources.homes().find((x) => x.id === payload.home);
        if (h) pos = { x: h.x, z: h.z };
      }
      if (!pos) {
        const st = agents.get(payload?.agent);
        if (st) { const f = st.body.feet(); pos = { x: f.x, z: f.z }; }
      }
      const ev = fromResources(kind, payload, pos);
      if (ev) emitWorldEvent(ev);
    };
    for (const kind of ['gather', 'store', 'take', 'claim']) services.resources.on(kind, onResource(kind));
  }

  // Saved positions from the last run (see positionsFile).
  let savedPositions = {};
  function loadPositions() {
    if (!positionsFile) return;
    try {
      const data = JSON.parse(fs.readFileSync(positionsFile, 'utf8'));
      for (const [name, p] of Object.entries(data || {})) {
        if (p && [p.x, p.y, p.z].every(Number.isFinite)) savedPositions[name] = { x: p.x, y: p.y, z: p.z };
      }
      log(`[agents] restored ${Object.keys(savedPositions).length} positions from ${positionsFile}`);
    } catch { /* first run: everyone starts on the road */ }
  }
  function savePositions() {
    if (!positionsFile || agents.size === 0) return;
    const out = {};
    for (const [name, state] of agents) {
      const f = state.body?.feet?.();
      if (f && [f.x, f.y, f.z].every(Number.isFinite)) out[name] = { x: f.x, y: f.y, z: f.z };
    }
    const tmp = `${positionsFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
    fs.renameSync(tmp, positionsFile);
  }

  // restore: a state saved by exportState(), put back before the first round is played (a run that is carried on).
  function start({ restore = null } = {}) {
    if (running) return;
    running = true;
    loadPositions();
    profiles.forEach((profile, i) => {
      if (agents.has(profile.name)) return;
      const feet = savedPositions[profile.name] || spawnPosition(i);
      const body = world.addAgent(profile.name, feet);
      agents.set(profile.name, {
        agentId: profile.name,
        profile,
        body,
        memory: memoryFactory(profile.name),
        conversation: conversationFactory ? conversationFactory(profile.name) : null,
        deciding: false,
        decisionCountdownMs: randomBetween(DECISION_MIN_MS, DECISION_MAX_MS),
        heardBuffer: [],
        lastEventT: now(),
        feedback: null,
        action: null,
        actionLabel: 'idle',
        lastActionResult: null,
        exec: null,
        recentHeard: [],
        sayUntil: 0,
        pauseUntil: 0,
        lastDecision: null,
        prevHadAction: false,
        prevAction: null,
        mapAcc: 0,
        trigger: null,
        rememberedResult: null,
        consecutiveInstantFails: 0,
      });
      services?.needs.register(profile.name);
      scheduler?.register(profile.name, i);
    });
    subscribeServices();
    if (!eventsSubscribed) {
      eventsSubscribed = true;
      worldEvents.onAdd(handleWorldEvent);
    }
    // Subscribed at most once ever (not re-subscribed on a later start()): the contract doesn't
    // guarantee structures.on() returns an unsubscribe function, so a stop()+start() cycle could
    // otherwise stack up duplicate listeners and double-count every event. The `running` check inside
    // makes a listener registered before a stop() a no-op after it, which is all we actually need.
    if (structures?.on && !structuresSubscribed) {
      structuresSubscribed = true;
      structures.on('change', ({ op, piece }) => {
        if (!running) return;
        if (op === 'add') recentEvents.push({ type: 'build', pieceId: piece.id, pieceType: piece.piece, position: piece.position, t: now() });
        if (op === 'remove') recentEvents.push({ type: 'destroy', pieceId: piece.id, pieceType: piece.piece, position: piece.position, t: now() });
        while (recentEvents.length > 200) recentEvents.shift();
      });
      // Walled-road sections announce a break with their own 'broken' event (wallSections.js), carrying
      // who broke it. An ordinary 'change' remove of a wall piece is not a break, so it is not reported here.
      // Some structures fakes hand every event name to every listener; a break always carries a position.
      structures.on('broken', (b) => {
        if (!running || !b?.position) return;
        emitWorldEvent({ kind: 'wall_broken', actor: b.by?.[0] ?? 'someone', owner: null, detail: '', position: { x: b.position.x, z: b.position.z } });
      });
    }
    if (restore) importState(restore);
    if (lockstep) lockstepLoop().catch((e) => log(`[agents] lockstep stopped: ${e.message}`));
  }

  // How often an agent is asked again in the same round when its request failed on the way, by kind of trouble, and what
  // happens when that does not help: 'halt' stops the run cleanly (nothing of the round has happened), 'sit_out' lets the
  // round go on without that agent (a model that does not answer in time, twice running, is too slow by the study's rule).
  const INFRA_POLICY = {
    timeout: { tries: 1, then: 'sit_out' },
    network: { tries: 5, then: 'halt' },
    server: { tries: 5, then: 'halt' },
    rate_limit: { tries: 5, then: 'halt' },
    credit: { tries: 1, then: 'halt' },
    auth: { tries: 0, then: 'halt' },
    bad_request: { tries: 0, then: 'halt' },
    no_reply: { tries: 2, then: 'halt' },
  };

  // The think phase of a strict round. Everyone is asked at once, on the same frozen world. An agent whose model answered
  // (a decision, a refusal, or replies that could not be used) is done. An agent whose request failed on the way is asked
  // again, the world still frozen, after a growing wait. Returns { outcomes: Map(name -> outcome), attempts } or
  // { halt: reason, outcomes } or { stopped: true }.
  async function thinkStrict(round, names) {
    const retry = { baseMs: 15000, maxMs: 240000, ...(lockstep.infraRetry ?? {}) };
    const policy = { ...INFRA_POLICY, ...(retry.policy ?? {}) };
    const outcomes = new Map();
    const failures = new Map();   // name -> how many times its request failed on the way, this round
    let pending = [...names];
    let attempts = 0;
    for (;;) {
      attempts++;
      // An earlier request of this agent may still be on its way back (it ran past the round's time limit): wait for it.
      for (let waited = 0; running && pending.some((n) => agents.get(n).deciding) && waited < 700; waited++) await new Promise((r) => setTimeout(r, 1000));
      if (!running) return { stopped: true };
      for (const n of pending) { const st = agents.get(n); st.roundOutcome = null; st.commit = null; st.commitSay = null; st.commitKeep = null; st.commitRecord = null; }
      const thinking = Promise.all(pending.map((n) => decideFor(n, { defer: true, round, attempt: attempts }).catch((e) => log(`[agents] ${n} decide failed: ${e.message}`))));
      let timer;
      const timedOut = await Promise.race([thinking.then(() => false), new Promise((r) => { timer = setTimeout(() => r(true), lockstep.thinkTimeoutMs ?? 300000); })]);
      clearTimeout(timer);
      if (!running) return { stopped: true };
      const again = [];
      const halting = [];
      for (const n of pending) {
        const st = agents.get(n);
        if (st.commit) { outcomes.set(n, st.commitRecord?.reused ? 'decided (reply kept from before the stop)' : 'decided'); continue; }
        const o = st.roundOutcome;
        // The model's own outcome: it answered, and the answer was a refusal or could not be used. It sits the round out.
        if (o && (o.kind === 'invalid_reply' || o.kind === 'refused')) { outcomes.set(n, o.kind); continue; }
        const kind = timedOut && st.deciding ? 'timeout' : (o?.errorKind && policy[o.errorKind] ? o.errorKind : o ? 'server' : 'no_reply');
        const count = (failures.get(n) ?? 0) + 1;
        failures.set(n, count);
        const rule = policy[kind];
        if (count <= rule.tries) { outcomes.set(n, `asked again (${kind})`); again.push(n); continue; }
        if (rule.then === 'sit_out') { outcomes.set(n, 'too_slow'); console.log(`[world] ${n} was too slow in round ${round} and sits it out`); writeTranscript({ kind: 'event', agent: n, text: `${n} was too slow in round ${round} and sat it out` }); continue; }
        outcomes.set(n, `failed (${kind})`);
        halting.push(`${n}: ${kind}${o?.error ? ` (${String(o.error).slice(0, 140)})` : ''}`);
      }
      if (halting.length) return { halt: halting.join('; '), outcomes, attempts };
      if (!again.length) return { outcomes, attempts };
      const most = Math.max(...again.map((n) => failures.get(n)));
      const waitMs = Math.min(retry.maxMs, retry.baseMs * 2 ** (most - 1));
      const why = again.map((n) => `${n} (${outcomes.get(n).replace('asked again ', '').replace(/[()]/g, '')})`).join(', ');
      console.log(`[world] round ${round}: could not reach the model for ${why}; the world stays frozen and they are asked again in ${Math.round(waitMs / 1000)} s`);
      writeTranscript({ kind: 'event', text: `round ${round}: asking again in ${Math.round(waitMs / 1000)} s: ${why}` });
      try { await lockstep.onHold?.({ round, agents: again, waitMs, outcomes: Object.fromEntries(outcomes) }); } catch { /* a hook must not stop the round */ }
      for (let slept = 0; running && slept < waitMs; slept += 250) await new Promise((r) => setTimeout(r, Math.min(250, waitMs - slept)));
      if (!running) return { stopped: true };
      pending = again;
    }
  }

  // One round after another: freeze, everyone thinks, everyone acts, repeat. A reply that has not come after thinkTimeoutMs is left
  // behind (that agent sits the round out); its late reply is dropped, never acted on.
  async function lockstepLoop() {
    const names = [...agents.keys()];
    for (let round = lockstep.startRound ?? 1; running; round++) {
      if (round > lockstep.rounds) {
        // Every round is played. With a control folder the run holds here (world frozen, nothing spent) until it is told to add rounds or to finish.
        frozen = true;
        if (!lockstep.controlDir) break;
        console.log(`[world] LOCKSTEP_HELD: all ${lockstep.rounds} rounds played; waiting for more rounds or the end`);
        writeTranscript({ kind: 'event', text: `all ${lockstep.rounds} rounds played; holding` });
        let finish = false;
        while (running && round > lockstep.rounds && !finish) {
          await new Promise((r) => setTimeout(r, 1000));
          if (fs.existsSync(path.join(lockstep.controlDir, 'FINISH'))) finish = true;
          else {
            let more = 0;
            try { more = Number(JSON.parse(fs.readFileSync(path.join(lockstep.controlDir, 'EXTEND'), 'utf8')).rounds); } catch { /* none yet */ }
            if (more > lockstep.rounds) {
              lockstep.rounds = more;
              try { fs.rmSync(path.join(lockstep.controlDir, 'EXTEND'), { force: true }); } catch { /* ignore */ }
              console.log(`[world] EXTENDED to ${more} rounds`);
              writeTranscript({ kind: 'event', text: `run extended to ${more} rounds` });
            }
          }
        }
        if (!running) return;
        if (finish) { try { fs.rmSync(path.join(lockstep.controlDir, 'FINISH'), { force: true }); } catch { /* ignore */ } break; }
      }
      lockstepRound = round;
      frozen = true;
      for (const st of agents.values()) {
        executor.stopAnyDamage(st);
        st.body?.setMove?.(0, 0);
        st.commit = null;
        st.commitSay = null;
      }
      // A pause takes hold between rounds: the world stays frozen (no needs drain) and nobody is asked anything until the file is gone.
      if (lockstep.pauseFile && fs.existsSync(lockstep.pauseFile)) {
        console.log(`[world] PAUSED before round ${round}`);
        writeTranscript({ kind: 'event', text: `paused before round ${round}` });
        while (running && fs.existsSync(lockstep.pauseFile)) await new Promise((r) => setTimeout(r, 1000));
        if (!running) return;
        console.log(`[world] RESUMED at round ${round}`);
        writeTranscript({ kind: 'event', text: `resumed at round ${round}` });
      }
      console.log(`[world] round ${round} of ${lockstep.rounds}: everyone is thinking`);
      writeTranscript({ kind: 'event', text: `round ${round} begins` });
      if (strict) {
        const wallStart = Date.now();
        try { await lockstep.onRoundStart?.(round); } catch (e) { log(`[agents] onRoundStart failed: ${e.message}`); }
        const thought = await thinkStrict(round, names);
        if (!running || thought.stopped) return;
        if (thought.halt) {
          // Trouble on the way to the models that asking again did not cure. Nothing of this round has happened: the world
          // is still as the last round left it, and the replies that did come are kept for when the run is carried on.
          for (const st of agents.values()) { st.commit = null; st.commitSay = null; st.commitKeep = null; st.commitRecord = null; }
          halted = thought.halt;
          console.log(`[world] LOCKSTEP_HALT round ${round}: ${thought.halt}`);
          writeTranscript({ kind: 'event', text: `halted before round ${round} could be played: ${thought.halt}` });
          try { await lockstep.onHalt?.({ round, reason: thought.halt, outcomes: Object.fromEntries(thought.outcomes) }); } catch (e) { log(`[agents] onHalt failed: ${e.message}`); }
          return;
        }
        const thinkMs = Date.now() - wallStart;
        // Every reply is in. First each reply is written down (roster order), then every action starts at the same moment.
        for (const st of agents.values()) {
          const keep = st.commitKeep, record = st.commitRecord;
          st.commitKeep = null; st.commitRecord = null;
          if (keep) { await keep(); emitter.emit('decision', record); }
        }
        if (!running) return;
        for (const st of agents.values()) { const c = st.commit; st.commit = null; if (c) c(); }
        for (const st of agents.values()) { const c = st.commitSay; st.commitSay = null; if (c) c(); }
        frozen = false;
        const acted = await new Promise((resolve) => { actWait = { elapsed: 0, resolve }; });
        if (!running) return;
        frozen = true;   // the world stands still again before anything is saved
        for (const st of agents.values()) { executor.stopAnyDamage(st); st.body?.setMove?.(0, 0); logActionFinish(st); }
        await flushLogs();
        try {
          await lockstep.onRoundEnd?.(round, { outcomes: Object.fromEntries(thought.outcomes), attempts: thought.attempts, thinkMs, actSeconds: acted ?? null, wallStart, wallEnd: Date.now() });
        } catch (e) { log(`[agents] onRoundEnd failed: ${e.message}`); }
        continue;
      }
      const thinking = Promise.all(names.map((n) => decideFor(n, { defer: true, round }).catch((e) => log(`[agents] ${n} decide failed: ${e.message}`))));
      let timer;
      const timedOut = await Promise.race([thinking.then(() => false), new Promise((r) => { timer = setTimeout(() => r(true), lockstep.thinkTimeoutMs ?? 300000); })]);
      clearTimeout(timer);
      if (!running) return;
      if (timedOut) {
        for (const n of names) if (agents.get(n).deciding) { console.log(`[world] ${n} was too slow in round ${round} and sits it out`); writeTranscript({ kind: 'event', agent: n, text: `${n} was too slow in round ${round} and sat it out` }); }
      }
      // Everyone's reply is in: every action starts at the same moment, in roster order.
      for (const st of agents.values()) { const c = st.commit; st.commit = null; if (c) c(); }
      for (const st of agents.values()) { const c = st.commitSay; st.commitSay = null; if (c) c(); }
      frozen = false;
      await new Promise((resolve) => { actWait = { elapsed: 0, resolve }; });
    }
    if (running) {
      frozen = true;
      console.log('[world] LOCKSTEP_DONE: every round has been played');
    }
  }

  // Everything the runtime holds in memory that a restart would otherwise lose: where each agent stands and faces, what
  // it is in the middle of doing, what it has heard and seen but not yet been told, the result of its last action, and
  // the world's recent events. Taken with the world frozen between two rounds.
  function exportState() {
    const out = { v: 1, round: lockstepRound, actionSeq: executor.seq?.() ?? 0, worldEvents: worldEvents.export(), recentEvents: recentEvents.map((e) => ({ ...e })), agents: {} };
    for (const [name, st] of agents) {
      const f = st.body.feet();
      const timed = st.exec?.timed;
      out.agents[name] = {
        feet: { x: f.x, y: f.y, z: f.z }, yaw: Number.isFinite(st.body.yaw) ? st.body.yaw : 0,
        action: st.action ?? null, actionLabel: st.actionLabel ?? 'idle',
        actionRec: st.action && st.actionRec && !st.actionRec.done ? { id: st.actionRec.id } : null,
        timed: timed && timed.kind !== 'fight' ? { kind: timed.kind, remaining: timed.remaining, seconds: timed.seconds } : null,
        waitRemaining: st.exec?.remainingSeconds ?? 0,
        lastActionResult: st.lastActionResult ?? null, feedback: st.feedback ?? null,
        heardBuffer: st.heardBuffer.map((h) => ({ ...h })), recentHeard: st.recentHeard.map((h) => ({ ...h })), lastEventT: st.lastEventT,
        rememberedResult: st.rememberedResult ?? null, rememberedRecent: [...(st.rememberedRecent ?? [])],
        lastDecision: st.lastDecision ?? null, sayUntil: st.sayUntil ?? 0,
      };
    }
    return out;
  }

  // Puts a saved state back. Call after start() (the agents must exist) and before the first round is played.
  function importState(data) {
    if (!data || data.v !== 1 || !data.agents) return false;
    worldEvents.import(data.worldEvents ?? []);
    recentEvents.length = 0;
    for (const e of data.recentEvents ?? []) recentEvents.push({ ...e });
    for (const [name, a] of Object.entries(data.agents)) {
      const st = agents.get(name);
      if (!st || !a) continue;
      if (a.feet && [a.feet.x, a.feet.y, a.feet.z].every(Number.isFinite)) {
        if (typeof world.placeAgent === 'function') world.placeAgent(name, a.feet);
        else if (st.body?._feet) Object.assign(st.body._feet, a.feet);
      }
      if (Number.isFinite(a.yaw)) st.body.yaw = a.yaw;
      st.lastActionResult = a.lastActionResult ?? null;
      st.feedback = a.feedback ?? null;
      st.heardBuffer = Array.isArray(a.heardBuffer) ? a.heardBuffer.map((h) => ({ ...h })) : [];
      st.recentHeard = Array.isArray(a.recentHeard) ? a.recentHeard.map((h) => ({ ...h })) : [];
      if (Number.isFinite(a.lastEventT)) st.lastEventT = a.lastEventT;
      st.rememberedResult = a.rememberedResult ?? null;
      st.rememberedRecent = Array.isArray(a.rememberedRecent) ? [...a.rememberedRecent] : [];
      st.lastDecision = a.lastDecision ?? null;
      st.sayUntil = a.sayUntil ?? 0;
      if (a.action && typeof a.action.name === 'string') {
        // It carries on with what it was doing (the same action, so no new "started" line).
        const begun = executor.resume?.(st, a.action, a.actionRec, { timed: a.timed, waitRemaining: a.waitRemaining });
        if (begun && st.action) { st.prevHadAction = true; st.prevAction = st.action; }
        st.finishedActions = (st.finishedActions ?? []).filter((f) => f.phase !== 'interrupted' || f.id !== a.actionRec?.id);
      }
    }
    executor.setSeq?.(data.actionSeq ?? 0);   // after the resumes: action ids stay unique across restarts
    return true;
  }

  // Returns the decision-log write queue so a graceful shutdown can await the last appended lines.
  function stop() {
    if (!running) return writeQueue;
    running = false;
    for (const state of agents.values()) {
      executor.stopAnyDamage(state);
      if (state.body?.setMove) state.body.setMove(0, 0);
    }
    // Every action that ended is logged before stopping, and the action log is flushed with the decision log
    // (it used to be left behind, so the last actions of a run could be missing from actions.jsonl).
    for (const state of agents.values()) logActionFinish(state);
    // The conversations save themselves after every turn; a save still in flight is awaited too.
    const convos = [...agents.values()].map((st) => st.conversation?.flush?.()).filter(Boolean);
    return Promise.all([writeQueue, actionQueue, ...convos]).then(() => undefined);
  }

  // Writes out the action log and the decision log; resolves when both are on disk.
  function flushLogs() {
    const convos = [...agents.values()].map((st) => st.conversation?.flush?.()).filter(Boolean);
    return Promise.all([writeQueue, actionQueue, ...convos]);
  }

  // Logs every action that has ended since the last call, each with its own name, id and result (the executor
  // queues them on state.finishedActions as they end). skipId: leave that action's end for a later call.
  function logActionFinish(state, { skipId = null } = {}) {
    const queue = state.finishedActions;
    if (!queue?.length) return;
    const keep = [];
    for (const f of queue) {
      if (skipId !== null && f.id === skipId) { keep.push(f); continue; }
      appendActionLog({ t: now(), world: 'combined', agent: state.agentId, id: f.id, action: f.action, phase: f.phase, result: f.result });
      writeTranscript({ kind: 'action_result', agent: state.agentId, text: f.result ?? '', data: { action: f.action, id: f.id, phase: f.phase } });
    }
    state.finishedActions = keep;
  }

  function tick(dt) {
    if (!running) return;
    // Paused: nothing moves, nothing decides, and the needs stop draining (pause() already stopped the walks).
    if (paused) return;
    // Lockstep: while the agents think, time stands still (no needs, no walking, no clocks).
    if (frozen) return;
    if (services) {
      services.needs.tick(dt);
      services.resources.tick(dt);
      for (const e of services.needs.drainEvents()) handleNeedEvent(e);
    }
    for (const [name, state] of agents) {
      executor.tick(state, dt);
      const has = !!state.action;
      if (state.prevHadAction && !has) wake(name, 'action_done');
      // Ended actions (finished, failed, interrupted by a fight) are logged as soon as they end.
      if (state.finishedActions?.length) logActionFinish(state);
      state.prevHadAction = has;
      state.prevAction = state.action;
      if (services) {
        state.mapAcc += dt;
        if (state.mapAcc >= MAP_CHECK_S) {
          state.mapAcc = 0;
          const fresh = services.mapKnowledge.visit(name, state.body.feet()) ?? [];
          for (const p of fresh) {
            writeTranscript({ kind: 'map_discovery', agent: name, text: `discovered ${p.name}`, data: p });
            wake(name, 'discovery');
          }
        }
      }
      // Waiting after a failed model request (or a run of actions that failed at once): don't ask yet.
      // The scheduler keeps whatever woke the agent, so it is still there when the wait is over.
      if (!lockstep && !state.deciding && !(now() < (state.pauseUntil || 0))) {
        if (scheduler) {
          const why = scheduler.shouldDecide(name, { busy: state.deciding, hasAction: has, paused });
          if (why) {
            state.trigger = why;
            decideFor(name).catch((e) => log(`[agents] ${name} decide failed: ${e.message}`));
          }
        } else {
          state.decisionCountdownMs -= dt * 1000;
          if (state.decisionCountdownMs <= 0) {
            decideFor(name).catch((e) => log(`[agents] ${name} decide failed: ${e.message}`));
          }
        }
      }
    }
    if (lockstep) tickAct(dt);
  }

  // Lockstep: after the actions have run, close the round when everyone is idle (at least minActSeconds) or actSeconds are up.
  function tickAct(dt) {
    if (!actWait) return;
    actWait.elapsed += dt;
    const idle = [...agents.values()].every((st) => !st.action);
    // Strict rounds: a fight that has begun is fought to its end inside the round (a few seconds more at most), so no
    // round ever closes, and no checkpoint is ever taken, with two people in the middle of one.
    const fighting = strict && actWait.elapsed < lockstep.actSeconds + 20 && [...agents.values()].some((st) => st.exec?.timed?.kind === 'fight');
    if (!fighting && ((idle && actWait.elapsed >= (lockstep.minActSeconds ?? 5)) || actWait.elapsed >= lockstep.actSeconds)) {
      const w = actWait;
      actWait = null;
      w.resolve(Math.round(w.elapsed * 100) / 100);
    }
  }

  function playerChat({ text, to = null }) {
    if (!text) return;
    const targetName = to || nearestAgentToPlayer(TALK_RADIUS);
    if (!targetName) return;
    const state = agents.get(targetName);
    if (!state) return;
    // Speech is radius-only, even when addressed by name: an agent 500 m away can't hear the player.
    // (No player position known — e.g. headless tests — means we can't judge distance, so deliver.)
    const playerFeet = world.player?.connected ? world.player.feet : null;
    if (playerFeet) {
      const f = state.body.feet();
      if (Math.hypot(f.x - playerFeet.x, f.z - playerFeet.z) > PERCEPTION_RADIUS) return;
    }
    state.heardBuffer.push({ agent: 'player', text, to: targetName });
    // Everyone else in earshot overhears it (no interrupt: only the addressed agent reacts at once).
    if (playerFeet) deliverHeard('player', text, targetName, playerFeet, targetName);
    // With the scheduler the chat is a trigger: the next decision still respects the minimum gap.
    if (scheduler) { wake(targetName, 'spoken'); return; }
    decideFor(targetName).catch((e) => log(`[agents] ${targetName} interrupt decide failed: ${e.message}`));
  }

  // Walking speed in m/s for the viewers and the recorder. The world measures it from real movement
  // (body.groundSpeed); the horizontal velocity is only a fallback for bodies that do not (test fakes).
  function groundSpeed(body) {
    const v = Number.isFinite(body?.groundSpeed)
      ? body.groundSpeed
      : Math.hypot(body?._velocity?.x ?? 0, body?._velocity?.z ?? 0);
    return Math.round(v * 100) / 100;
  }

  function snapshot() {
    return [...agents.entries()].map(([name, state]) => {
      const p = state.body.feet();
      const t = now();
      const speed = groundSpeed(state.body);
      const base = {
        name,
        p: [p.x, p.y, p.z],
        yaw: state.body.yaw,
        moving: !!state.body.moving,
        thinking: state.deciding,
        action: state.action ? state.action.name : null,
        speed,
        anim: animationFor(state, t),
      };
      if (!services) return base;
      const n = services.needs.get(name);
      const home = services.resources.homeOf(name);
      return {
        ...base,
        needs: n ? { h: round3(n.hunger), t: round3(n.thirst), e: round3(n.energy) } : null,
        carry: n?.food ?? 0,   // pieces of food in hand
        home: home ? { x: home.x, z: home.z } : null,
        sufferState: n?.suffering ?? null,
      };
    });
  }

  // Read-only view of one agent's executor-side state (not part of the network snapshot).
  function inspect(name) {
    const s = agents.get(name);
    if (!s) return null;
    return {
      action: s.action,
      actionLabel: s.actionLabel,
      lastActionResult: s.lastActionResult,
      feedback: s.feedback,
      deciding: s.deciding,
      consecutiveInstantFails: s.consecutiveInstantFails || 0,
      pauseUntil: s.pauseUntil || 0,
      decisionCountdownMs: s.decisionCountdownMs || 0,
    };
  }

  // What the replay recorder reads each frame (see the replay format in 03-R1-recorder.md).
  function sources() {
    return {
      agents: () => [...agents.entries()].map(([name, state]) => {
        const p = state.body.feet();
        const timed = state.exec?.timed;
        return {
          name, x: p.x, y: p.y, z: p.z, yaw: state.body.yaw,
          speed: groundSpeed(state.body),
          action: state.action?.name ?? null,
          anim: animationFor(state, now()),
          animPhase: timed ? 1 - timed.remaining / timed.seconds : 0,
          thinking: state.deciding,
        };
      }),
      pieces: () => structures.list(),
      foods: () => (services ? services.resources.foodSources().map((f) => ({ id: f.id, stock: f.stock })) : []),
      stashes: () => (services ? services.resources.stashes().map(({ id, owner, food }) => ({ id, owner, food })) : []),
      homes: () => (services ? services.resources.homes() : []),
      sections: () => [],
      needs: () => (services
        ? [...agents.keys()].map((name) => {
          const n = services.needs.get(name);
          return n ? { name, hunger: n.hunger, thirst: n.thirst, energy: n.energy, food: n.food, suffering: n.suffering } : null;
        }).filter(Boolean)
        : []),
    };
  }

  // Operator controls. Pausing stops movement and thinking; resuming carries on where it left off.
  function pause() {
    paused = true;
    for (const state of agents.values()) {
      executor.stopAnyDamage(state);
      state.body?.setMove?.(0, 0);
    }
  }

  function resume() {
    paused = false;
  }

  function isPaused() {
    return paused;
  }

  function setPreset(name) {
    return scheduler ? scheduler.setPreset(name) : null;
  }

  function getPreset() {
    return scheduler ? scheduler.getPreset() : null;
  }

  function opsState() {
    return {
      paused,
      preset: getPreset(),
      agents: [...agents.entries()].map(([name, state]) => {
        const p = state.body.feet();
        const n = services ? services.needs.get(name) : null;
        const home = services ? services.resources.homeOf(name) : null;
        return {
          name,
          group: state.profile.group ?? '',
          position: { x: p.x, y: p.y, z: p.z },
          zone: world.zoneAt?.(p.x, p.z)?.name ?? null,
          action: state.action ? state.actionLabel : null,
          needs: n ? { hunger: n.hunger, thirst: n.thirst, energy: n.energy, food: n.food, suffering: n.suffering ?? null } : null,
          home: home ? { id: home.id, x: home.x, z: home.z } : null,
          lastDecision: state.lastDecision,
          mission: files ? files.readMission(name) : '',
          mapCells: services ? services.mapKnowledge.cells(name) : [],
          knownPlaces: services ? services.mapKnowledge.knownNames(name) : [],
        };
      }),
    };
  }

  return {
    start,
    stop,
    inspect,
    tick,
    playerChat,
    savePositions,
    snapshot,
    on: (event, fn) => emitter.on(event, fn),
    worldEvents,
    emitWorldEvent,
    sources,
    pause,
    resume,
    isPaused,
    isFrozen: () => frozen,
    // synchronized rounds: the round now being played (0 before the first), why the run halted itself (or null),
    // and the in-memory state for a checkpoint
    round: () => lockstepRound,
    halted: () => halted,
    exportState,
    importState,
    setPreset,
    getPreset,
    opsState,
    flushLogs,
  };
}

function round3(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
}
