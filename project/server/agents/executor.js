// Drives one agent's current action across ticks: pathing via nav + body.setMove, build/destroy via
// structures, follow/look_at via resolving a live target each cycle. Pure per-agent state machine —
// no timers of its own; runtime.tick(dt) calls tick() every frame.
//
// All time-windowed behaviour below (stuck detection, retarget throttling, the destroy keep-alive
// ping) is driven by the simulated `dt` the caller passes in, never by the wall clock — that keeps
// it correct under any tick rate and deterministic in tests that fast-forward with a loop of
// runtime.tick(dt) calls rather than real waiting.
import {
  AGENT_WALK, BUILD_REACH, DESTROY_REACH, GATHER_REACH, DRINK_REACH, TAKE_REACH, GIVE_REACH, HOME_REACH,
  GATHER_SECONDS, EAT_SECONDS, DRINK_SECONDS, STORE_SECONDS, TAKE_SECONDS, RECORD_SECONDS,
  SHOW_SECONDS, CLAIM_SECONDS, REST_SECONDS, TALK_RADIUS, PERCEPTION_RADIUS, BUILD_SECONDS,
  FIGHT_SECONDS, FIGHT_REACH,
} from '../config.js';

const ARRIVE_DIST = 0.5;              // metres: close enough to a waypoint/target to call it "arrived"
const STUCK_SECONDS = 2;              // displacement-check window length
const STUCK_MIN_MOVE = 0.3;           // must move at least this far (metres) within the window, or repath
const RETARGET_DIST = 1;              // a moving target (follow/go_to an agent) drifted this far -> re-aim
const RETARGET_MIN_INTERVAL_S = 0.5;  // don't replan a moving target's path more often than this
const MAX_REPATHS = 3;                // give up after this many STUCK repath attempts in one action
const TRAVEL_GRID = 7;                // travel_to tries a 7 x 7 grid of points over the zone after its centre
const TRAVEL_MAX_TRIES = 51;          // last good point + centre + the whole grid (all 49 searches take < 0.1 s)
const TRAVEL_EDGE_SLACK = 5;          // metres outside the zone rect a snapped travel_to point may still sit
                                       // (retargeting a moving target never consumes this budget — a
                                       // target that keeps walking isn't a pathing failure)
const DESTROY_SLACK = 0.75;           // metres beyond destroyReach before a damaging agent counts as pushed out
const DAMAGE_PING_INTERVAL_S = 0.75;  // re-call structures.startDamage at least this often (keep-alive)

function groundDist(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function resolveFeet(world, name) {
  if (name === 'player') return world.player?.connected ? world.player.feet : null;
  const body = world.agents?.get(name);
  return body ? body.feet() : null;
}

// Fresh per-action working state, attached to the agent's own state object as state.exec.
function freshExec() {
  return {
    path: null,
    pathIndex: 0,
    target: null,          // {x,y,z} goal, snapped to the navmesh when nav.closestPoint is available
    requestedTarget: null, // {x,y,z} original un-snapped target requested by the action
    destinationZone: null, // target zone definition for travel_to
    reach: ARRIVE_DIST,    // how close counts as "arrived" for this action
    dynamicTarget: null,   // name to re-resolve each cycle (go_to/follow a mover), or null for a fixed point
    stuckAnchor: null,     // {x,z} position at the start of the current displacement-check window
    stuckWindow: 0,        // seconds accumulated in that window
    retargetCooldown: 0,   // seconds until another moving-target replan is allowed
    repaths: 0,            // STUCK repath attempts only (see MAX_REPATHS above)
    destroying: false,
    destroyId: null,
    damagePingCooldown: 0,
    remainingSeconds: 0,   // for 'wait'
    timed: null,           // { kind, remaining, seconds } for needs actions that stand still for a while
  };
}

// fights (optional, from the runtime): { begin(state, opponentName) -> { ok, error }, finish(state) -> result text }.
export function createExecutor({ world, nav, structures, services = null, fights = null, agentWalk = AGENT_WALK, buildReach = BUILD_REACH, destroyReach = DESTROY_REACH }) {
  // Every action gets its own record (id, name, args) and ends exactly once: completed, failed, interrupted (a new
  // action or a fight replaced it) or cancelled. Ended records queue up on state.finishedActions for the runtime
  // to log, each with its OWN result, so one action's result can never be logged under another.
  let actionSeq = 0;
  function endRecord(state, phase, result) {
    const rec = state.actionRec;
    if (!rec || rec.done) return;
    rec.done = true;
    (state.finishedActions ??= []).push({ id: rec.id, action: rec.name, args: rec.args, phase, result: result ?? null });
  }
  function beginRecord(state, action) {
    if (state.action) endRecord(state, 'interrupted', `stopped to ${action.name === 'fight' ? 'fight' : `do ${action.name}`}`);
    state.actionRec = { id: ++actionSeq, name: action.name, args: action.args ?? {}, done: false };
  }

  // Call when an action finishes (success or giveup) so the agent is free to act again.
  function finish(state, resultText, failed = false) {
    endRecord(state, failed ? 'failed' : 'completed', resultText);
    state.lastActionResult = resultText;
    state.action = null;
    state.actionLabel = 'idle';
    if (state.exec) state.exec.timed = null;
    if (state.body?.setMove) state.body.setMove(0, 0);
  }

  // Stands the agent still for `seconds`; tickTimed() counts it down and completeTimed() ends it.
  function beginTimed(state, kind, seconds, label) {
    state.exec.timed = { kind, remaining: seconds, seconds };
    state.actionLabel = label;
    state.body.setMove(0, 0);
  }

  function giveUp(state, reasonText) {
    state.feedback = reasonText;
    finish(state, reasonText, true);
  }

  function stopAnyDamage(state) {
    if (state.exec?.destroying && state.exec.destroyId) {
      try { structures.stopDamage(state.exec.destroyId, state.agentId); } catch { /* piece may already be gone */ }
    }
  }

  // target: {x,z} or {x,y,z}. When y is omitted, falls back to world.height(x,z), then the agent's
  // own feet.y — real zone centres and build/travel targets can sit at a very different elevation
  // than the agent, and nav's search box is only a few metres tall, so guessing the agent's own y
  // (the old behaviour) could put the query far outside the navmesh.
  function planTo(state, target, reach = ARRIVE_DIST, dynamicTarget = null) {
    if (!state.exec.requestedTarget || dynamicTarget) {
      state.exec.requestedTarget = { x: target.x, y: target.y ?? 0, z: target.z };
      state.exec.navSnapDist = 0;
    }
    const feet = state.body.feet();
    const y = target.y ?? (world?.height ? world.height(target.x, target.z) : feet.y);
    let goal = { x: target.x, y, z: target.z };
    state.exec.target = goal;
    if (nav?.closestPoint) {
      const snapped = nav.closestPoint(goal);
      if (snapped) {
        const snapD = groundDist(target, snapped);
        if (!dynamicTarget && state.exec.navSnapDist === 0) state.exec.navSnapDist = snapD;
        goal = snapped;
        state.exec.target = goal;
        if (snapD > 1.5) {
          giveUp(state, `target (${target.x.toFixed(1)}, ${target.z.toFixed(1)}) is unreachable`);
          return false;
        }
      }
    }
    state.exec.target = goal;
    state.exec.reach = reach;
    state.exec.dynamicTarget = dynamicTarget;
    state.exec.stuckAnchor = null;
    state.exec.stuckWindow = 0;
    const isSnappedMove = state.action?.name === 'move_to' && (state.exec.navSnapDist || 0) > 0.05;
    const initialReach = isSnappedMove ? Math.min(reach, 0.06) : reach;
    if (groundDist(feet, goal) <= initialReach) {
      state.exec.path = null;
      return true; // already there
    }
    const path = nav?.findPath ? nav.findPath(feet, goal) : null;
    if (!path) {
      // A spot in the middle of the river or the pool is walled in by its banks: say so, and say what works.
      const water = services?.layout?.nearWater?.(target.x, target.z, 0.5);
      const waterName = water ? (water.name ?? (water.kind === 'waterfall' ? 'the waterfall pool' : 'the river')) : '';
      const hint = water ? ` (that spot is in ${waterName}${water.kind === 'pond' ? '' : ', behind its banks'}; use travel_to to walk up to ${waterName}, then drink)` : '';
      giveUp(state, `could not find a path to (${goal.x.toFixed(1)}, ${goal.z.toFixed(1)})${hint}`);
      return false;
    }
    state.exec.path = path;
    state.exec.pathIndex = 0;
    return true;
  }

  // Where travel_to walks to inside a zone. The zone centre is often not walkable (inside a building,
  // on a roof, in the sea), so after the centre it tries a grid of points over the zone, nearest the
  // centre first, and takes the first one the agent has a route to. The point that worked last time
  // for a zone is tried first. Returns null when no candidate can be reached.
  const travelGoalCache = new Map(); // zone id -> {x, y, z} that last had a route
  function travelCandidates(zone) {
    const [x0, z0, x1, z1] = zone.rect;
    const y = Array.isArray(zone.offset) ? zone.offset[1] : undefined;
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const pts = [];
    for (let i = 0; i < TRAVEL_GRID; i++) {
      for (let j = 0; j < TRAVEL_GRID; j++) {
        pts.push({ x: x0 + ((i + 0.5) / TRAVEL_GRID) * (x1 - x0), y, z: z0 + ((j + 0.5) / TRAVEL_GRID) * (z1 - z0) });
      }
    }
    pts.sort((a, b) => Math.hypot(a.x - cx, a.z - cz) - Math.hypot(b.x - cx, b.z - cz));
    const cached = travelGoalCache.get(zone.id);
    return [...(cached ? [cached] : []), ...pts].slice(0, TRAVEL_MAX_TRIES);
  }
  function travelGoal(state, zone) {
    const candidates = travelCandidates(zone);
    // Without a real navmesh (tests), keep the old behaviour: the zone centre.
    if (!nav?.findPath || !nav?.closestPoint) return candidates[travelGoalCache.has(zone.id) ? 1 : 0];
    const [x0, z0, x1, z1] = zone.rect;
    const feet = state.body.feet();
    for (const c of candidates) {
      const p = nav.closestPoint({ x: c.x, y: c.y ?? (world?.height ? world.height(c.x, c.z) : feet.y), z: c.z });
      if (!p) continue;
      // Snapped candidate point must sit strictly inside the zone rect so world.zoneAt agrees
      if (p.x < x0 || p.x > x1 || p.z < z0 || p.z > z1) continue;
      if (!nav.findPath(feet, p)) continue;
      travelGoalCache.set(zone.id, p);
      return p;
    }
    return null;
  }

  // travel_to a named place that is not a zone: the river, the waterfall, the food fields, a gate. Finds the point
  // to walk to: the nearest bank / pool edge, the nearest food source with food, or the nearest sample point of
  // the place, then the first spot near it that the agent has a route to (water points must be close enough to drink from).
  function findPlace(wanted) {
    const list = services?.layout?.places ? services.layout.places() : [];
    return list.find((pl) => !pl.rect && [pl.name, pl.id].some((v) => typeof v === 'string' && v.toLowerCase() === wanted)) ?? null;
  }
  // A home or stash the agent remembers (and that still exists), by its name, e.g. "Circe's home". Nearest first.
  function findThing(state, wanted) {
    const mk = services?.mapKnowledge;
    if (!mk?.thingEntries || !services?.resources?.homes) return null;
    const live = { homes: services.resources.homes(), stashes: services.resources.stashes?.() ?? [] };
    const hits = mk.thingEntries(state.agentId, live, state.body.feet()).filter((t) => [t.name, t.id].some((v) => typeof v === 'string' && v.toLowerCase() === wanted));
    return hits.sort((a, b) => a.distance - b.distance)[0] ?? null;
  }
  function placeGoal(state, place) {
    const feet = state.body.feet();
    let target = null;
    if (place.water || place.id === 'river' || place.id === 'waterfall') {
      target = services.layout.waterEdgePoint?.(place.id, feet.x, feet.z) ?? null;
    } else if (place.id === 'food-area') {
      const sources = services.resources?.foodSources?.() ?? [];
      const stocked = sources.filter((f) => f.stock > 0);
      const pool = stocked.length ? stocked : sources;
      target = pool.reduce((best, f) => (!best || Math.hypot(f.x - feet.x, f.z - feet.z) < Math.hypot(best.x - feet.x, best.z - feet.z) ? f : best), null);
    }
    if (!target) {
      for (const [x, z] of place.points ?? []) {
        if (!target || Math.hypot(x - feet.x, z - feet.z) < Math.hypot(target.x - feet.x, target.z - feet.z)) target = { x, z };
      }
    }
    if (!target) return null;
    const isWater = !!place.water || place.id === 'river' || place.id === 'waterfall';
    if (isWater) target = drinkSpotTarget(feet, target);
    const point = spotNear(state, target, isWater ? (p) => services.layout.nearWater(p.x, p.z, DRINK_REACH - 0.5) : () => true);
    return point ? { point, reach: ARRIVE_DIST } : null;
  }

  // Where to stand to drink: about 3 m short of the water's edge on the agent's own side (or right here if already that close).
  function drinkSpotTarget(feet, edge) {
    const d = Math.hypot(feet.x - edge.x, feet.z - edge.z);
    const stand = DRINK_REACH - 1;
    if (d <= stand) return { x: feet.x, z: feet.z };
    return { x: edge.x + ((feet.x - edge.x) * stand) / d, z: edge.z + ((feet.z - edge.z) * stand) / d };
  }

  // The first spot at or near `target` that the agent has a route to and that passes ok(point): the target itself,
  // then rings of points 3, 6 and 10 m round it. Walk to it with a small reach, so the agent really stands there.
  function spotNear(state, target, ok = () => true) {
    const feet = state.body.feet();
    // Without a real navmesh (tests) the target itself is the goal.
    if (!nav?.findPath || !nav?.closestPoint) return { x: target.x, z: target.z };
    const dirs = [[0, 0]];
    for (const r of [3, 6, 10]) for (let k = 0; k < 8; k++) dirs.push([Math.sin((k * Math.PI) / 4) * r, Math.cos((k * Math.PI) / 4) * r]);
    for (const [dx, dz] of dirs) {
      const x = target.x + dx, z = target.z + dz;
      const p = nav.closestPoint({ x, y: world?.height ? world.height(x, z) : feet.y, z });
      if (!p || !ok(p)) continue;
      if (nav.findPath(feet, p)) return { x: p.x, y: p.y, z: p.z };
    }
    return null;
  }

  // A real STUCK repath (budgeted). Only called from the displacement-stuck check below — never for
  // routine "the target moved" or "ran out of waypoints a step short of the goal" replans.
  function stuckRepath(state, reasonIfGivingUp) {
    const exec = state.exec;
    if (exec.repaths >= MAX_REPATHS) { giveUp(state, reasonIfGivingUp); return; }
    exec.repaths++;
    planTo(state, exec.target, exec.reach, exec.dynamicTarget);
  }

  // Advances along the planned path. onArrive() runs once the final target is reached.
  function stepPath(state, dt, onArrive) {
    const exec = state.exec;
    const body = state.body;
    const feet = body.feet();

    // A dynamic target (a moving agent/player) may have wandered off since we planned. Re-aim at it,
    // but rate-limited — and this never counts against the stuck-repath budget: a target that keeps
    // walking isn't a pathing failure.
    if (exec.dynamicTarget) {
      const liveFeet = resolveFeet(world, exec.dynamicTarget);
      if (!liveFeet) { giveUp(state, `${exec.dynamicTarget} is no longer around`); return; }
      exec.retargetCooldown = Math.max(0, exec.retargetCooldown - dt);
      if (groundDist(liveFeet, exec.target) > RETARGET_DIST) {
        if (exec.retargetCooldown <= 0) {
          exec.retargetCooldown = RETARGET_MIN_INTERVAL_S;
          if (!planTo(state, liveFeet, exec.reach, exec.dynamicTarget)) return;
        } else {
          exec.target = liveFeet; // keep the goal point current even while the path replan is throttled
        }
      }
    }

    // Arrived (close enough to the current goal) — stop right away rather than only checking once the
    // path's waypoints run out. This matters most for build/destroy, whose "reach" is deliberately
    // short of the piece itself.
    const distToGoal = groundDist(feet, exec.target);
    const navSnapDist = exec.navSnapDist || 0;
    const isSnappedMove = state.action?.name === 'move_to' && navSnapDist > 0.05 && navSnapDist <= 0.59;
    const arriveReach = isSnappedMove ? Math.min(exec.reach, 0.06) : exec.reach;
    if (distToGoal <= arriveReach || (isSnappedMove && groundDist(feet, exec.requestedTarget) <= exec.reach)) {
      body.setMove(0, 0);
      const finalDist = exec.requestedTarget ? groundDist(feet, exec.requestedTarget) : 0;
      if (state.action?.name === 'move_to' && exec.requestedTarget && (finalDist > exec.reach + 0.5 || navSnapDist > 0.59)) {
        const dist = Math.max(finalDist, navSnapDist);
        const msg = `could not reach exact target (stopped ${dist.toFixed(1)}m away)`;
        state.feedback = msg;
        finish(state, msg);
        return;
      }
      if (state.action?.name === 'travel_to') {
        const zone = exec.destinationZone || (world?.manifest?.zones || []).find((z) => [z.name, z.id].some((v) => typeof v === 'string' && v.toLowerCase() === String(state.action?.args?.zone).toLowerCase()));
        const inZone = world?.zoneAt ? world.zoneAt(feet.x, feet.z)?.id === zone?.id : true;
        if (zone && !inZone) {
          const msg = `could not reach ${zone.name}`;
          state.feedback = msg;
          finish(state, msg);
          return;
        }
      }
      onArrive();
      return;
    }

    if (!exec.path || exec.pathIndex >= exec.path.length) {
      // Not within reach, but no waypoints left — typically because a moving target was just
      // re-aimed, or a static path ran out a step short of the goal. Replan; this by itself isn't a
      // failure (planTo's own findPath failure already gives up immediately when truly unreachable).
      if (!planTo(state, exec.target, exec.reach, exec.dynamicTarget)) return;
      return;
    }

    const waypoint = exec.path[exec.pathIndex];
    const dx = waypoint.x - feet.x, dz = waypoint.z - feet.z;
    const d = Math.hypot(dx, dz);
    const isFinalWaypoint = exec.pathIndex === exec.path.length - 1;
    const advanceDist = (isFinalWaypoint && state.action?.name === 'move_to') ? arriveReach : ARRIVE_DIST;
    if (d < advanceDist) {
      exec.pathIndex++;
    } else {
      // suffering slows the walk; a rested agent is a little quicker (needs.walkFactor)
      const baseSpeed = agentWalk * (services?.needs?.walkFactor(state.agentId) ?? 1);
      const speed = (isFinalWaypoint && isSnappedMove && dt > 0) ? Math.min(baseSpeed, d / dt) : baseSpeed;
      const vx = (dx / d) * speed, vz = (dz / d) * speed;
      body.setMove(vx, vz);
      if (body.face) body.face(waypoint.x, waypoint.z);
    }

    // Stuck detection: actual displacement over a rolling time window, not progress toward the final
    // goal — a navmesh detour around an obstacle legitimately moves away from the goal for a while,
    // and that must not look like being stuck.
    if (!exec.stuckAnchor) {
      exec.stuckAnchor = { x: feet.x, z: feet.z };
      exec.stuckWindow = 0;
    } else {
      exec.stuckWindow += dt;
      if (exec.stuckWindow >= STUCK_SECONDS) {
        const moved = groundDist(feet, exec.stuckAnchor);
        exec.stuckAnchor = { x: feet.x, z: feet.z };
        exec.stuckWindow = 0;
        if (moved < STUCK_MIN_MOVE) stuckRepath(state, 'got stuck trying to get there');
      }
    }
  }

  function startBuildOrDestroy(state) {
    const { name, args } = state.action;
    // suffering may have started while the agent was walking to the spot
    if (services && !services.needs.canBuild(state.agentId)) {
      giveUp(state, `you are too weak to ${name} while you are ${services.needs.get(state.agentId).suffering}`);
      return;
    }
    if (name === 'build') {
      const res = structures.startBuild({ piece: args.piece, position: args.position, rotation: args.rotation, by: state.agentId });
      if (!res.ok) { giveUp(state, `could not start building: ${res.error}`); return; }
      // The builder stays and works for as long as the piece takes to go up (BUILD_SECONDS), playing the build
      // animation, instead of walking off the instant it is placed.
      beginTimed(state, 'build', BUILD_SECONDS, `building a ${args.piece}`);
    } else {
      const piece = structures.get ? structures.get(args.target_id) : null;
      if (!piece) { finish(state, `${args.target_id} is already gone`); return; }
      const res = structures.startDamage(args.target_id, state.agentId);
      if (!res?.ok) { giveUp(state, `could not damage ${args.target_id}: ${res?.error}`); return; }
      state.exec.destroying = true;
      state.exec.destroyId = args.target_id;
      state.exec.damagePingCooldown = DAMAGE_PING_INTERVAL_S;
      state.actionLabel = `destroying ${args.target_id}`;
      // stays in-progress; tick() keeps pinging startDamage and watches for the piece to disappear
    }
  }

  // Puts an agent into a fight with `opponent` right now (the runtime calls this for both fighters):
  // whatever it was doing stops, it faces the opponent and fights for FIGHT_SECONDS.
  function engage(state, opponent, fight) {
    if (state.exec?.timed?.kind === 'rest') services?.needs?.setResting(state.agentId, false);
    stopAnyDamage(state);
    beginRecord(state, { name: 'fight', args: { agent: opponent } });
    state.action = { name: 'fight', args: { agent: opponent } };
    state.exec = freshExec();
    state.exec.fight = fight;
    state.body?.setMove?.(0, 0);
    const target = resolveFeet(world, opponent);
    if (target && state.body?.face) state.body.face(target.x, target.z);
    beginTimed(state, 'fight', FIGHT_SECONDS, `fighting ${opponent}`);
  }

  // Starts a brand-new action, replacing (and cleanly stopping) whatever was running before.
  // Returns false when the action could not even begin (the agent is in the middle of a fight).
  function start(state, action) {
    // Nobody walks out of a fight: a new decision waits until the fight is over.
    if (state.exec?.timed?.kind === 'fight') return false;
    // any new action ends a rest
    if (state.exec?.timed?.kind === 'rest') services?.needs?.setResting(state.agentId, false);
    stopAnyDamage(state);
    beginRecord(state, action);
    state.action = action;
    state.exec = freshExec();

    switch (action.name) {
      case 'wait':
        state.body?.setMove(0, 0);
        state.exec.remainingSeconds = action.args?.seconds ?? 0;
        state.actionLabel = `waiting ${state.exec.remainingSeconds}s`;
        break;

      case 'move_to':
        if (action.args?.x == null || action.args?.z == null) {
          giveUp(state, 'missing destination coordinates');
          break;
        }
        state.actionLabel = `walking to (${Number(action.args.x).toFixed(1)}, ${Number(action.args.z).toFixed(1)})`;
        planTo(state, { x: action.args.x, z: action.args.z });
        break;

      case 'go_to': {
        const target = resolveFeet(world, action.args.target);
        if (!target) {
          const piece = structures?.get ? structures.get(action.args.target) : null;
          if (piece) { state.actionLabel = `walking to ${action.args.target}`; planTo(state, piece.position, destroyReach); break; }
          giveUp(state, `${action.args.target} is not there any more`);
          break;
        }
        state.actionLabel = `walking to ${action.args.target}`;
        const dynamic = action.args.target === 'player' || world.agents?.has(action.args.target) ? action.args.target : null;
        planTo(state, target, ARRIVE_DIST, dynamic);
        break;
      }

      case 'travel_to': {
        const wantedZone = String(action.args.zone).toLowerCase();
        const zone = (world.manifest?.zones || []).find((z) => [z.name, z.id].some((v) => typeof v === 'string' && v.toLowerCase() === wantedZone));
        if (!zone) {
          const place = findPlace(wantedZone);
          if (!place) {
            const thing = findThing(state, wantedZone);
            if (!thing) { giveUp(state, `zone ${action.args.zone} does not exist`); break; }
            state.actionLabel = `traveling to ${thing.name}`;
            state.exec.destinationZone = null;
            const point = spotNear(state, { x: thing.x, z: thing.z });
            if (!point) { giveUp(state, `could not find a way to ${thing.name}`); break; }
            planTo(state, point, ARRIVE_DIST);
            break;
          }
          state.actionLabel = `traveling to ${place.name}`;
          state.exec.destinationZone = null;
          const goal = placeGoal(state, place);
          if (!goal) { giveUp(state, `could not find a way to ${place.name}`); break; }
          planTo(state, goal.point, goal.reach);
          break;
        }
        state.actionLabel = `traveling to ${zone.name}`;
        state.exec.destinationZone = zone;
        const goal = travelGoal(state, zone);
        if (!goal) { giveUp(state, `could not find a way into ${zone.name}`); break; }
        planTo(state, goal);
        break;
      }

      case 'follow': {
        const target = resolveFeet(world, action.args.agent);
        if (!target) { giveUp(state, `${action.args.agent} is not there any more`); break; }
        state.actionLabel = `following ${action.args.agent}`;
        planTo(state, target, ARRIVE_DIST * 2, action.args.agent);
        break;
      }

      case 'fight': {
        if (!fights) { giveUp(state, 'that action is not available'); break; }
        if (action.args.agent === state.agentId) { giveUp(state, 'you cannot fight yourself'); break; }
        const target = resolveFeet(world, action.args.agent);
        if (!target) { giveUp(state, `${action.args.agent} is not there any more`); break; }
        state.actionLabel = `going for ${action.args.agent}`;
        planTo(state, target, FIGHT_REACH - 0.5, action.args.agent);
        break;
      }

      case 'look_at': {
        const target = resolveFeet(world, action.args.agent);
        if (target && state.body.face) state.body.face(target.x, target.z);
        finish(state, target ? `looked at ${action.args.agent}` : `could not see ${action.args.agent}`);
        break;
      }

      case 'build': {
        if (services && !services.needs.canBuild(state.agentId)) {
          giveUp(state, `you are too weak to build while you are ${services.needs.get(state.agentId).suffering}`);
          break;
        }
        const { position } = action.args;
        state.actionLabel = `walking to build a ${action.args.piece}`;
        // reach = buildReach: stepPath now stops as soon as we're within BUILD_REACH, it does not walk
        // onto the piece's exact footprint.
        planTo(state, { x: position.x, y: position.y, z: position.z }, buildReach);
        break;
      }

      case 'destroy': {
        if (services && !services.needs.canBuild(state.agentId)) {
          giveUp(state, `you are too weak to destroy while you are ${services.needs.get(state.agentId).suffering}`);
          break;
        }
        const piece = structures?.get ? structures.get(action.args.target_id) : null;
        if (!piece) { finish(state, `${action.args.target_id} is already gone`); break; }
        state.actionLabel = `walking to destroy ${action.args.target_id}`;
        planTo(state, piece.position, destroyReach);
        break;
      }

      case 'gather': {
        if (!services) { giveUp(state, 'that action is not available'); break; }
        const id = action.args.target_id;
        const source = services.resources.foodSources().find((s) => s.id === id);
        if (!source) { giveUp(state, `food source ${id} does not exist`); break; }
        state.actionLabel = `walking to ${id}`;
        state.exec.targetId = id;
        planTo(state, { x: source.x, z: source.z }, GATHER_REACH - 0.5);
        break;
      }

      case 'eat':
        if (!services) { giveUp(state, 'that action is not available'); break; }
        beginTimed(state, 'eat', EAT_SECONDS, 'eating');
        break;

      case 'drink': {
        if (!services) { giveUp(state, 'that action is not available'); break; }
        const feet = state.body.feet();
        const w = services.layout.nearWater(feet.x, feet.z, PERCEPTION_RADIUS);
        if (!w) { giveUp(state, 'there is no water within sight'); break; }
        state.actionLabel = 'walking to the water';
        // Tall bank walls can keep the agent a few metres from the edge itself, so walk to a spot that is really close enough to drink from.
        const spot = spotNear(state, drinkSpotTarget(feet, { x: w.x, z: w.z }), (p) => services.layout.nearWater(p.x, p.z, DRINK_REACH - 0.5));
        if (spot) planTo(state, spot, ARRIVE_DIST);
        else planTo(state, { x: w.x, z: w.z }, DRINK_REACH - 0.5);
        break;
      }

      case 'rest': {
        if (!services) { giveUp(state, 'that action is not available'); break; }
        const feet = state.body.feet();
        const home = services.resources.homeOf(state.agentId);
        const atHome = !!home && Math.hypot(feet.x - home.x, feet.z - home.z) <= HOME_REACH;
        services.needs.setResting(state.agentId, true, atHome);
        beginTimed(state, 'rest', REST_SECONDS, 'resting');
        break;
      }

      case 'claim_home': {
        if (!services) { giveUp(state, 'that action is not available'); break; }
        const id = action.args.target_id;
        if (id === 'here') {
          const feet = state.body.feet();
          state.exec.claim = { id: 'home-' + state.agentId, x: feet.x, y: feet.y, z: feet.z };
          beginTimed(state, 'claim', CLAIM_SECONDS, 'claiming a home');
          break;
        }
        const piece = structures?.get?.(id);
        if (!piece) { giveUp(state, `${id} is not there any more`); break; }
        state.exec.claim = { id: piece.id, x: piece.position.x, y: piece.position.y, z: piece.position.z };
        state.actionLabel = `walking to ${piece.id}`;
        planTo(state, piece.position, HOME_REACH - 0.5);
        break;
      }

      case 'store': {
        if (!services) { giveUp(state, 'that action is not available'); break; }
        const home = services.resources.homeOf(state.agentId);
        if (!home) { giveUp(state, 'you have no home to store things in'); break; }
        state.exec.count = action.args.count;
        state.actionLabel = 'walking home';
        planTo(state, { x: home.x, y: home.y, z: home.z }, HOME_REACH - 0.5);
        break;
      }

      case 'take': {
        if (!services) { giveUp(state, 'that action is not available'); break; }
        const stash = services.resources.stashes().find((s) => s.id === action.args.stash_id);
        if (!stash) { giveUp(state, 'that stash is gone'); break; }
        state.exec.count = action.args.count;
        state.actionLabel = `walking to ${stash.owner ?? 'an abandoned'} stash`;
        planTo(state, { x: stash.x, y: stash.y, z: stash.z }, TAKE_REACH - 0.5);
        break;
      }

      case 'give': {
        if (!services) { giveUp(state, 'that action is not available'); break; }
        const target = resolveFeet(world, action.args.agent);
        if (!target) { giveUp(state, `${action.args.agent} is not there any more`); break; }
        if (action.args.agent === state.agentId) { giveUp(state, 'you cannot give food to yourself'); break; }
        state.actionLabel = `going to give food to ${action.args.agent}`;
        planTo(state, target, GIVE_REACH - 0.5, action.args.agent);
        break;
      }

      case 'record':
        if (!services) { giveUp(state, 'that action is not available'); break; }
        beginTimed(state, 'record', RECORD_SECONDS, 'using the camera');
        break;

      case 'show': {
        if (!services) { giveUp(state, 'that action is not available'); break; }
        const person = action.args.person;
        const target = world.agents?.get(person);
        const feet = state.body.feet();
        const tf = target ? target.feet() : null;
        if (!tf || Math.hypot(tf.x - feet.x, tf.z - feet.z) > TALK_RADIUS) {
          giveUp(state, `${person} is too far away to show`);
          break;
        }
        beginTimed(state, 'show', SHOW_SECONDS, `showing a recording to ${person}`);
        break;
      }

      default:
        giveUp(state, `unknown action "${action.name}"`);
    }
    return true;
  }

  // Hands food over once the giver stands next to the receiver. Nothing is owed in return by the world: any
  // debt is only what the two of them remember and say.
  function completeGive(state) {
    const giver = state.agentId;
    const { agent: to, count } = state.action.args;
    const receiver = world.agents?.get(to);
    const rf = receiver?.feet?.();
    const feet = state.body.feet();
    if (!rf || Math.hypot(rf.x - feet.x, rf.z - feet.z) > GIVE_REACH + 1) { giveUp(state, `${to} moved away before you could hand over the food`); return; }
    const taken = services.needs.removeFood(giver, count);
    if (!taken.ok) { giveUp(state, taken.error); return; }
    const added = services.needs.addFood(to, count);
    if (!added.ok) {
      services.needs.addFood(giver, count);   // hand it back: the receiver could not carry it
      giveUp(state, `${to} cannot carry any more food`);
      return;
    }
    services.emitWorldEvent?.({ kind: 'give', actor: giver, owner: to, detail: `${count} food`, position: { x: feet.x, z: feet.z } });
    finish(state, `gave ${count} food to ${to}`);
  }

  // Walking is over for a walking needs action: start its stand-still phase.
  function beginAfterWalk(state) {
    switch (state.action.name) {
      case 'gather': beginTimed(state, 'gather', GATHER_SECONDS, `gathering from ${state.exec.targetId}`); break;
      case 'drink': beginTimed(state, 'drink', DRINK_SECONDS, 'drinking'); break;
      case 'claim_home': beginTimed(state, 'claim', CLAIM_SECONDS, 'claiming a home'); break;
      case 'store': beginTimed(state, 'store', STORE_SECONDS, 'storing food at home'); break;
      case 'take': beginTimed(state, 'take', TAKE_SECONDS, 'taking food from a stash'); break;
      default: break;
    }
  }

  // Counts a timed action down; when it runs out, completes it.
  function tickTimed(state, dt) {
    const timed = state.exec.timed;
    timed.remaining -= dt;
    if (timed.remaining > 0) return;
    completeTimed(state, timed.kind);
  }

  // Finishes a timed needs action and writes its result text (these strings are shown to the agent).
  function completeTimed(state, kind) {
    const id = state.agentId;
    const feet = state.body.feet();
    const at = { x: feet.x, z: feet.z };
    switch (kind) {
      case 'gather': {
        const r = services.resources.gather(id, state.exec.targetId, feet);
        if (!r.ok) { giveUp(state, r.error); break; }
        finish(state, `gathered 1 food from ${state.exec.targetId} (it has ${r.stock} left; you carry ${r.food})`);
        break;
      }
      case 'eat': {
        const r = services.needs.eat(id);
        if (!r.ok) { giveUp(state, r.error); break; }
        finish(state, `ate one food; hunger is now ${Math.round(r.hunger * 100)}%`);
        break;
      }
      case 'drink': {
        const w = services.layout.nearWater(feet.x, feet.z, DRINK_REACH);
        if (!w) { giveUp(state, 'you could not get close enough to the water'); break; }
        if (w.distance > 0 && world?.lineOfSight && !world.lineOfSight(feet, { x: w.x, y: world.height ? world.height(w.x, w.z) : feet.y, z: w.z })) {
          giveUp(state, 'something is between you and the water');
          break;
        }
        const r = services.needs.drink(id);
        if (!r.ok) { giveUp(state, r.error); break; }
        finish(state, w.kind === 'pond' ? `drank from ${w.name}` : w.kind === 'waterfall' ? 'drank from the waterfall pool' : 'drank from the river');
        break;
      }
      case 'rest': {
        services.needs.setResting(id, false);
        const energy = services.needs.get(id)?.energy ?? 0;
        finish(state, `rested for ${REST_SECONDS} seconds; energy is now ${Math.round(energy * 100)}%`);
        break;
      }
      case 'claim': {
        const r = services.resources.claimHome(id, state.exec.claim);
        if (!r.ok) { giveUp(state, r.error); break; }
        finish(state, r.displaced ? `claimed it as your home (you took it over from ${r.displaced})` : 'claimed it as your home');
        break;
      }
      case 'store': {
        const r = services.resources.store(id, feet, state.exec.count);
        if (!r.ok) { giveUp(state, r.error); break; }
        finish(state, `stored ${r.stored} food at your home`);
        break;
      }
      case 'take': {
        const r = services.resources.take(id, state.action.args.stash_id, feet, state.exec.count);
        if (!r.ok) { giveUp(state, r.error); break; }
        finish(state, `took ${r.taken} food from ${r.owner ?? 'an abandoned'} stash`);
        break;
      }
      case 'fight': {
        finish(state, fights ? fights.finish(state) : 'the fight ended');
        break;
      }
      case 'record': {
        let rec = null;
        try {
          const snap = services.snapshotFor?.(id);
          if (snap) rec = services.recordings.record(id, snap);
        } catch {
          rec = null; // a bad snapshot means the camera failed, not a crash
        }
        if (!rec) { giveUp(state, 'your camera is not working'); break; }
        services.emitWorldEvent?.({ kind: 'record', actor: id, owner: null, detail: rec.id, position: at });
        finish(state, `recorded ${rec.id}`);
        break;
      }
      case 'show': {
        const { recording_id: recordingId, person } = state.action.args;
        const r = services.recordings.show(id, recordingId, person);
        if (!r.ok) { giveUp(state, r.error); break; }
        services.emitWorldEvent?.({ kind: 'show', actor: id, owner: null, detail: `${recordingId} to ${person}`, position: at });
        finish(state, `showed ${recordingId} to ${person}`);
        break;
      }
      case 'build':
        finish(state, `built a ${state.action.args.piece}`);
        break;
      default:
        giveUp(state, `unknown timed action "${kind}"`);
    }
  }

  function tick(state, dt) {
    if (!state.action) return;
    switch (state.action.name) {
      case 'wait':
        state.exec.remainingSeconds -= dt;
        if (state.exec.remainingSeconds <= 0) finish(state, `waited ${state.action.args.seconds}s`);
        break;

      case 'look_at':
        break; // resolved synchronously in start()

      case 'move_to':
        stepPath(state, dt, () => {
          const feet = state.body.feet();
          if (state.exec?.requestedTarget && groundDist(feet, state.exec.requestedTarget) > 0.85) {
            const dist = groundDist(feet, state.exec.requestedTarget);
            const msg = `could not reach exact target (stopped ${dist.toFixed(1)}m away)`;
            state.feedback = msg;
            finish(state, msg);
          } else {
            finish(state, 'arrived');
          }
        });
        break;

      case 'travel_to':
        stepPath(state, dt, () => {
          const feet = state.body.feet();
          const zone = state.exec?.destinationZone || (world?.manifest?.zones || []).find((z) => [z.name, z.id].some((v) => typeof v === 'string' && v.toLowerCase() === String(state.action?.args?.zone).toLowerCase()));
          const inZone = world?.zoneAt ? world.zoneAt(feet.x, feet.z)?.id === zone?.id : true;
          if (zone && !inZone) {
            const msg = `could not reach ${zone.name}`;
            state.feedback = msg;
            finish(state, msg);
          } else {
            finish(state, `arrived at ${state.action.args.zone}`);
          }
        });
        break;

      case 'go_to':
        stepPath(state, dt, () => finish(state, `reached ${state.action.args.target}`));
        break;

      case 'give':
        stepPath(state, dt, () => completeGive(state));
        break;

      case 'follow':
        stepPath(state, dt, () => { /* keep standing near them; stay in the follow action */ });
        break;

      case 'build':
        if (state.exec.timed) { tickTimed(state, dt); break; }
        stepPath(state, dt, () => startBuildOrDestroy(state));
        break;

      case 'destroy':
        if (state.exec.destroying) {
          const piece = structures?.get ? structures.get(state.exec.destroyId) : null;
          if (!piece) { finish(state, `destroyed ${state.exec.destroyId}`); break; }
          const feet = state.body.feet();
          // Same reference point as the arrival check in stepPath (exec.target, the navmesh-snapped goal,
          // which can sit ~0.5 m off the piece's centre) plus slack so it doesn't flip on the boundary.
          if (groundDist(feet, state.exec.target) > destroyReach + DESTROY_SLACK) {
            // pushed (or otherwise ended up) out of reach — stop damaging NOW (not up to 1.5 s later
            // via the keep-alive timeout) and walk back in
            try { structures.stopDamage(state.exec.destroyId, state.agentId); } catch { /* piece may be gone */ }
            state.exec.destroying = false;
            planTo(state, piece.position, destroyReach);
            break;
          }
          state.exec.damagePingCooldown -= dt;
          if (state.exec.damagePingCooldown <= 0) {
            state.exec.damagePingCooldown = DAMAGE_PING_INTERVAL_S;
            const res = structures.startDamage(state.exec.destroyId, state.agentId);
            if (!res?.ok) { giveUp(state, `could not damage ${state.exec.destroyId}: ${res?.error}`); break; }
          }
        } else {
          stepPath(state, dt, () => startBuildOrDestroy(state));
        }
        break;

      case 'gather':
      case 'drink':
      case 'store':
      case 'take':
      case 'claim_home':
        // walk first (stepPath), then stand still for the timed part
        if (!state.exec.timed) { stepPath(state, dt, () => beginAfterWalk(state)); break; }
        tickTimed(state, dt);
        break;

      case 'eat':
      case 'rest':
      case 'record':
      case 'show':
        if (state.exec.timed) tickTimed(state, dt);
        break;

      case 'fight':
        if (state.exec.timed) { tickTimed(state, dt); break; }
        // walk up to them (they may be walking away), then the runtime starts the fight for both
        stepPath(state, dt, () => {
          const r = fights.begin(state, state.action.args.agent);
          if (!r.ok) giveUp(state, r.error);
        });
        break;
    }
  }

  // Ends whatever the agent is doing, with no result and no new action. Used when a person takes over the body:
  // walking, gathering, resting and destroying all stop where they are.
  function cancel(state) {
    if (state.exec?.timed?.kind === 'rest') services?.needs?.setResting(state.agentId, false);
    stopAnyDamage(state);
    if (state.action) endRecord(state, 'cancelled', 'cancelled');
    state.action = null;
    state.actionLabel = 'idle';
    if (state.exec) state.exec.timed = null;
    state.exec = freshExec();
  }

  // Carries on an action that was running when the world was saved: the walk is planned again from where the agent now
  // stands, the action keeps its own record id (it is the same action, not a new one), and a timer that was part-way
  // through goes on from where it was.
  function resume(state, action, rec = null, { timed = null, waitRemaining = 0 } = {}) {
    if (start(state, action) === false) return false;
    if (rec && state.actionRec && !state.actionRec.done) state.actionRec.id = rec.id;
    if (timed && state.exec?.timed?.kind === timed.kind && Number.isFinite(timed.remaining)) state.exec.timed.remaining = Math.min(state.exec.timed.remaining, timed.remaining);
    if (action.name === 'wait' && waitRemaining > 0 && state.exec) state.exec.remainingSeconds = waitRemaining;
    return true;
  }

  return { start, tick, stopAnyDamage, engage, cancel, resume, seq: () => actionSeq, setSeq: (n) => { if (Number.isInteger(n) && n >= 0) actionSeq = n; } };
}

export function animationFor(state, now = Date.now()) {
  const timed = state.exec?.timed;
  if (timed) {
    switch (timed.kind) {
      case 'gather':
      case 'claim':
      case 'store':
      case 'take':
        return 'gather';
      case 'eat': return 'eat';
      case 'drink': return 'drink';
      case 'rest': return 'rest';
      case 'record':
      case 'show':
        return 'record';
      case 'build': return 'build';
      case 'fight': return 'destroy';   // the swinging/punching clip stands in for hand-to-hand fighting
      default: break;
    }
  }
  if (state.exec?.destroying) return 'destroy';
  if (state.action?.name === 'build' && (!state.exec?.path || !state.exec.path.length || (state.exec.pathIndex ?? 0) >= state.exec.path.length)) return 'build';
  if (state.body?.moving) return state.sprinting ? 'run' : 'walk';
  if (state.sayUntil && now < state.sayUntil) return 'talk';
  return 'idle';
}
