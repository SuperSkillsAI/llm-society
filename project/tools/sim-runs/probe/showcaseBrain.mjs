// Showcase brain: drives all 8 Greek pantheon agents (Zeus, Circe, Janus, Eris, Apollo, Demeter,
// Argus, Themis) through every possible action in the simulation:
//   move_to, go_to, travel_to, follow, look_at, wait, build (all 6 pieces: wall, floor, roof, door,
//   window, stairs), destroy, gather (farming), eat, drink (river & waterfall), rest, claim_home,
//   store, take, record, show, plus spoken dialogue (say).
// Right at spawn (where the camera starts), all 8 agents immediately build, talk, claim homes,
// record, show clips, and interact together before heading out to farm, drink, and explore.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nearestOnPolyline } from '../../../shared/layout.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const layout = JSON.parse(fs.readFileSync(process.env.PROBE_LAYOUT || path.join(ROOT, 'test', 'fixtures', 'map-original', 'layout.json'), 'utf8'));
const LOG = process.env.PROBE_LOG || path.join(ROOT, 'test-runs', 'showcase.jsonl');
const STOP = process.env.PROBE_STOP || `${LOG}.done`;

const act = (name, args = {}) => ({ name, args });
const moveTo = (x, z) => act('move_to', { x: +Number(x).toFixed(2), z: +Number(z).toFixed(2) });
const travel = (zone) => act('travel_to', { zone });
const food = (id) => layout.food.sources.find((f) => f.id === id);

// Compute a valid river bank drink spot (within 4m of river edgeB)
const riverB = layout.river.edgeB;
const edge = riverB[riverB.length - 6];
const nearA = nearestOnPolyline(layout.river.edgeA, edge[0], edge[1]);
const len = Math.hypot(edge[0] - nearA.x, edge[1] - nearA.z) || 1;
const BANK = {
  x: edge[0] + (2.5 * (edge[0] - nearA.x)) / len,
  z: edge[1] + (2.5 * (edge[1] - nearA.z)) / len,
};
const pool = layout.waterfall.pool.center;
const POOL_SPOT = { x: pool[0] + 20, z: pool[1] };

const pos = (p) => {
  const m = /You are at \(([-\d.]+), ([-\d.]+), ([-\d.]+)\)/.exec(p);
  return m ? { x: +m[1], y: +m[2], z: +m[3] } : { x: 0, y: 0, z: 0 };
};
const allPieces = (p) => {
  const matches = Array.from(p.matchAll(/- ([\w-]+): (\w+) \(built/g));
  return matches.map((m) => m[1]);
};
const firstPiece = (p) => {
  const list = allPieces(p);
  return list.length ? list[0] : null;
};
const firstStash = (p, agentName) => {
  const m = /Stashes you can see:\n- ([\w-]+):/.exec(p);
  return m ? m[1] : `stash-home-${agentName}`;
};
const firstRec = (p) => {
  const m = /Your recordings: ([\w-]+)/.exec(p) || /recording[s]? ?\(?id[: ]+([\w-]+)/i.exec(p);
  return m ? m[1] : null;
};

// Dedicated configuration per agent: paired with adjacent neighbor (4m apart, within TALK_RADIUS)
// and building along z = c.z + 3 so line-of-sight between agents and the camera is never blocked.
const AGENT_CONFIGS = [
  { name: 'Zeus', partner: 'Circe', foodId: 'food-30', zone: 'meridian', pieceA: 'wall', pieceB: 'floor', spawnSlot: -14 },
  { name: 'Circe', partner: 'Zeus', foodId: 'food-26', zone: 'meshcity', pieceA: 'window', pieceB: 'stairs', spawnSlot: -10 },
  { name: 'Janus', partner: 'Eris', foodId: 'food-28', zone: 'frontline', pieceA: 'floor', pieceB: 'roof', spawnSlot: -6 },
  { name: 'Eris', partner: 'Janus', foodId: 'food-29', zone: 'octree', pieceA: 'stairs', pieceB: 'floor', spawnSlot: -2 },
  { name: 'Apollo', partner: 'Demeter', foodId: 'food-31', zone: 'neon', pieceA: 'roof', pieceB: 'door', spawnSlot: 2 },
  { name: 'Demeter', partner: 'Apollo', foodId: 'food-27', zone: 'fortnite-city', pieceA: 'wall', pieceB: 'door', spawnSlot: 6 },
  { name: 'Argus', partner: 'Themis', foodId: 'food-21', zone: 'elderbloom', pieceA: 'window', pieceB: 'wall', spawnSlot: 10 },
  { name: 'Themis', partner: 'Argus', foodId: 'food-22', zone: 'meridian', pieceA: 'door', pieceB: 'window', spawnSlot: 14 },
];

function makeAgentScript(cfg) {
  const f = food(cfg.foodId) || food('food-30');
  const { name, partner, foodId, zone, pieceA, pieceB, spawnSlot } = cfg;

  if (process.env.STAY_AT_SPAWN === '1') {
    return [
      [
        `${name}: greet ${partner} and look_at`,
        () => act('look_at', { who: partner }),
        `Greetings ${partner}! All eight of us are here—let's build our village right here first!`,
      ],
      [
        `${name}: go_to ${partner} at spawn`,
        () => act('go_to', { target: partner }),
        `Stepping over to ${partner} before we build.`,
      ],
      [
        `${name}: step to build spot (${spawnSlot}, 4)`,
        () => moveTo(spawnSlot, 4),
        `Moving to (${spawnSlot}, 4) to start building a ${pieceA} and ${pieceB}.`,
      ],
      [
        `${name}: build ${pieceA} at spawn`,
        (p) => {
          const c = pos(p);
          return act('build', {
            piece: pieceA,
            position: { x: c.x, y: c.y, z: c.z + 3 },
            rotation: 0,
          });
        },
        `Building a ${pieceA} right here by the road!`,
      ],
      [
        `${name}: build ${pieceB} at spawn`,
        (p) => {
          const c = pos(p);
          const yOff = pieceB === 'roof' ? 3 : 0;
          return act('build', {
            piece: pieceB,
            position: { x: c.x + 1.5, y: c.y + yOff, z: c.z + 3 },
            rotation: 0,
          });
        },
        `Adding a ${pieceB} next to my ${pieceA}!`,
      ],
      [
        `${name}: wait for pieces to finish building`,
        () => act('wait', { seconds: 4 }),
        `Admiring our newly built structures!`,
      ],
      [
        `${name}: record construction at spawn`,
        () => act('record'),
        `Recording a camera clip of all eight of us building together!`,
      ],
      [
        `${name}: show recording to ${partner}`,
        (p) => act('show', { recording_id: firstRec(p) || 'rec-1', person: partner }),
        `Look at this clip I recorded of our construction, ${partner}!`,
      ],
      [
        `${name}: destroy one test piece`,
        (p) => act('destroy', { target_id: firstPiece(p) || 'none' }),
        `Testing dismantling on one of the nearby pieces.`,
      ],
      [
        `${name}: step forward to village avenue`,
        () => moveTo(spawnSlot, 2),
        `Surveying our village avenue and preparing the next expansion!`,
      ],
    ];
  }

  return [
    // Phase 1: Right at spawn (x = -14..+14, z = 0..7) in front of the starting camera!
    [
      `${name}: greet ${partner} and look_at`,
      () => act('look_at', { who: partner }),
      `Greetings ${partner}! All eight of us are here—let's build our village right here first!`,
    ],
    [
      `${name}: go_to ${partner} at spawn`,
      () => act('go_to', { target: partner }),
      `Stepping over to ${partner} before we build.`,
    ],
    [
      `${name}: step to build spot (${spawnSlot}, 4)`,
      () => moveTo(spawnSlot, 4),
      `Moving to (${spawnSlot}, 4) to start building a ${pieceA} and ${pieceB}.`,
    ],
    [
      `${name}: build ${pieceA} at spawn`,
      (p) => {
        const c = pos(p);
        return act('build', {
          piece: pieceA,
          position: { x: c.x, y: c.y, z: c.z + 3 },
          rotation: 0,
        });
      },
      `Building a ${pieceA} right here by the road!`,
    ],
    [
      `${name}: build ${pieceB} at spawn`,
      (p) => {
        const c = pos(p);
        const yOff = pieceB === 'roof' ? 3 : 0;
        return act('build', {
          piece: pieceB,
          position: { x: c.x + 1.5, y: c.y + yOff, z: c.z + 3 },
          rotation: 0,
        });
      },
      `Adding a ${pieceB} next to my ${pieceA}!`,
    ],
    [
      `${name}: wait for pieces to finish building`,
      () => act('wait', { seconds: 8 }),
      `Admiring our newly built structures!`,
    ],
    [
      `${name}: record construction at spawn`,
      () => act('record'),
      `Recording a camera clip of all eight of us building together!`,
    ],
    [
      `${name}: show recording to ${partner}`,
      (p) => act('show', { recording_id: firstRec(p) || 'rec-1', person: partner }),
      `Look at this clip I recorded of our construction, ${partner}!`,
    ],
    [
      `${name}: destroy one test piece`,
      (p) => act('destroy', { target_id: firstPiece(p) || 'none' }),
      `Testing dismantling on one of the nearby pieces.`,
    ],
    // Phase 2: Farming (gather, eat, claim_home, store, take)
    [
      `${name}: move_to food patch ${foodId}`,
      () => moveTo(f.x, f.z),
      `Heading to ${foodId} to harvest food for our stash.`,
    ],
    [
      `${name}: gather ${foodId} #1`,
      () => act('gather', { target_id: foodId }),
      `Harvesting first bundle of food from ${foodId}.`,
    ],
    [
      `${name}: gather ${foodId} #2`,
      () => act('gather', { target_id: foodId }),
      `Harvesting second bundle of food from ${foodId}.`,
    ],
    [
      `${name}: gather ${foodId} #3`,
      () => act('gather', { target_id: foodId }),
      `Third harvest complete at ${foodId}!`,
    ],
    [
      `${name}: eat gathered food`,
      () => act('eat'),
      `Eating a fresh meal after harvesting.`,
    ],
    [
      `${name}: claim_home here`,
      () => act('claim_home', { target_id: 'here' }),
      `Claiming my homestead here by the harvest fields.`,
    ],
    [
      `${name}: store 2 food at home`,
      () => act('store', { count: 2 }),
      `Storing two rations in my home stash.`,
    ],
    [
      `${name}: take 1 food from stash`,
      (p) => act('take', { stash_id: firstStash(p, name), count: 1 }),
      `Taking one ration back from my stash for the journey.`,
    ],
    // Phase 3: Drinking (river & waterfall) and resting
    [
      `${name}: move_to river bank`,
      () => moveTo(BANK.x, BANK.z),
      `Walking to the river bank for water.`,
    ],
    [
      `${name}: drink at river`,
      () => act('drink'),
      `Drinking fresh water from the river.`,
    ],
    [
      `${name}: move_to waterfall pool`,
      () => moveTo(POOL_SPOT.x, POOL_SPOT.z),
      `Moving to the waterfall basin.`,
    ],
    [
      `${name}: drink at waterfall`,
      () => act('drink'),
      `Drinking cool water at the waterfall pool.`,
    ],
    [
      `${name}: rest`,
      () => act('rest'),
      `Resting to restore full energy.`,
    ],
    // Phase 4: Travel to cities and regroup at spawn
    [
      `${name}: travel_to ${zone}`,
      () => travel(zone),
      `Traveling to ${zone} to explore the city streets.`,
    ],
    [
      `${name}: return to spawn (${spawnSlot}, 0)`,
      () => moveTo(spawnSlot, 0),
      `Returning to the starting road at (${spawnSlot}, 0) to regroup with everyone!`,
    ],
    [
      `${name}: follow ${partner}`,
      () => act('follow', { who: partner }),
      `Following ${partner} at the plaza.`,
    ],
    [
      `${name}: final wait`,
      () => act('wait', { seconds: 5 }),
      `All tasks complete at the starting road!`,
    ],
  ];
}

function makeLoopAction(cfg, loopIndex) {
  const { name, partner, spawnSlot, pieceA, pieceB, foodId } = cfg;
  const cycle = loopIndex % 12;
  const quotes = {
    Zeus: [
      "Let us raise higher the stone halls of New Olympus!",
      "Checking the village perimeter from the central courtyard.",
      "The masonry stands strong against all tempests.",
      "Greetings Circe, let us survey our thriving settlement.",
    ],
    Circe: [
      "Weaving protective wards into the new foundations.",
      "Harvesting wild herbs and crops for our collective reserves.",
      "The village grows more enchanting by the hour.",
      "Janus, come inspect the eastern colonnade with me.",
    ],
    Janus: [
      "Standing at the threshold, watching over the gateways.",
      "Looking back at where we began and forward to our grand design.",
      "Aligning the doorways so both past and future stay in view.",
      "A sturdy archway brings harmony to our commonwealth.",
    ],
    Eris: [
      "A spark of creative passion brings life to the mortar!",
      "Testing the integrity of these walls—solid as bedrock!",
      "Who wants to build the tallest tower with me?",
      "Nothing builds camaraderie like raising a roof together!",
    ],
    Apollo: [
      "The sun crowns our newly laid beams in golden light!",
      "Singing of marble and timber as we build the village square.",
      "Every beam and lintel aligned with celestial harmony.",
      "A fresh draught from the fountain renews our purpose.",
    ],
    Demeter: [
      "The earth yields bountiful harvests for our community.",
      "Storing grain and fresh produce in the community silos.",
      "Nourishing the builders so our works endure.",
      "Let us plant and cultivate around the village borders.",
    ],
    Argus: [
      "My vigilant gaze covers every angle of our sanctuary.",
      "Inspecting every brick, cornerstone, and joint for flaws.",
      "The ramparts are secure; all is peaceful in our valley.",
      "Scanning the horizon while patrolling the avenue.",
    ],
    Themis: [
      "Balance and justice must form the bedrock of our city.",
      "Ensuring all dwellings are apportioned with fairness.",
      "The foundations are level and the laws of craft upheld.",
      "Together we forge a sanctuary of law and beauty.",
    ],
  };

  const agentQuotes = quotes[name] || [
    "Working together to build our society!",
    "Walking through our new village plaza.",
    "Surveying the construction with pride.",
    "Checking our supplies and structures.",
    "Patrolling the central avenue.",
    "Admiring our collective craftsmanship.",
  ];

  const PIECES = ['wall', 'window', 'door', 'floor', 'roof', 'stairs'];
  const agentIdx = AGENT_CONFIGS.findIndex((c) => c.name === name);
  const pieceForLoop = PIECES[(loopIndex + agentIdx) % PIECES.length];
  const side = (Math.floor(loopIndex / 2) % 2 === 0) ? 1 : -1;
  const colOffset = ((Math.floor(loopIndex / 3) % 3) - 1) * 3;
  const subX = spawnSlot + colOffset;
  const subZ = side * (4.5 + (loopIndex % 3));
  const buildZ = side * (7.5 + ((loopIndex % 2) * 3));
  const buildY = pieceForLoop === 'roof' ? 3 : 0;
  const otherCitizen = AGENT_CONFIGS[(agentIdx + 1) % AGENT_CONFIGS.length].name;

  switch (cycle) {
    case 0:
      return [
        `${name}: walk to building sector (${subX}, ${subZ})`,
        () => moveTo(subX, subZ),
        agentQuotes[0],
      ];
    case 1:
      return [
        `${name}: build ${pieceForLoop}`,
        (p) => act('build', {
          piece: pieceForLoop,
          position: { x: subX, y: buildY, z: buildZ },
          rotation: (loopIndex * 90) % 360,
        }),
        `Adding a sturdy ${pieceForLoop} to expand our village!`,
      ];
    case 2:
      return [
        `${name}: wait and observe construction`,
        () => act('wait', { seconds: 2 }),
        `Inspecting the newly set ${pieceForLoop}.`,
      ];
    case 3:
      return [
        `${name}: stroll to partner ${partner}`,
        () => act('go_to', { target: partner }),
        agentQuotes[1],
      ];
    case 4:
      return [
        `${name}: converse with ${partner}`,
        () => act('look_at', { who: partner }),
        agentQuotes[2],
      ];
    case 5:
      return [
        `${name}: stroll to ${otherCitizen}`,
        () => act('go_to', { target: otherCitizen }),
        agentQuotes[3],
      ];
    case 6:
      return [
        `${name}: walk along central avenue (${spawnSlot}, 0)`,
        () => moveTo(spawnSlot, 0),
        agentQuotes[4],
      ];
    case 7:
      return [
        `${name}: build ${pieceForLoop} on opposite sector`,
        (p) => act('build', {
          piece: pieceForLoop,
          position: { x: subX + 1.5, y: buildY, z: -buildZ },
          rotation: ((loopIndex + 1) * 90) % 360,
        }),
        `Raising another ${pieceForLoop} along the opposite colonnade!`,
      ];
    case 8:
      return [
        `${name}: clear space / dismantle test piece`,
        (p) => {
          const pid = firstPiece(p);
          if (pid) return act('destroy', { target_id: pid });
          return moveTo(spawnSlot - colOffset, side * 2);
        },
        `Adjusting the layout to refine our architectural symmetry.`,
      ];
    case 9:
      return [
        `${name}: record village architecture`,
        () => act('record'),
        `Recording a panoramic camera clip of our thriving village!`,
      ];
    case 10:
      return [
        `${name}: share recording with ${partner}`,
        (p) => act('show', { recording_id: firstRec(p) || 'rec-1', person: partner }),
        `Showing my panoramic view of our architecture to ${partner}!`,
      ];
    case 11:
    default:
      return [
        `${name}: eat field provisions`,
        () => act('eat'),
        `Enjoying a wholesome meal with our fellow citizens!`,
      ];
  }
}

const SCRIPTS = Object.fromEntries(AGENT_CONFIGS.map((cfg) => [cfg.name, makeAgentScript(cfg)]));
const DEFAULT_WAIT = [['wait', () => act('wait', { seconds: 10 }), null]];

const RETRY_TEXT = 'Your last reply was not valid JSON';
const BUSY_TEXT = 'continues it rather than restarting';
const index = new Map();
const consecutiveRepeats = new Map();
const finishedAgents = new Set();
fs.mkdirSync(path.dirname(LOG), { recursive: true });
const write = (o) => fs.appendFileSync(LOG, `${JSON.stringify(o)}\n`);

export function createClient() {
  return {
    model: 'showcase',
    provider: 'showcase',
    async complete(messages) {
      const system = String(messages.find((m) => m.role === 'system')?.content ?? '');
      const name = (/^You are (\w+)\./.exec(system) || [])[1] || '';
      const cfg = AGENT_CONFIGS.find((c) => c.name === name);
      const script = SCRIPTS[name] ?? DEFAULT_WAIT;
      const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
      const last = String(messages[messages.length - 1]?.content ?? '');

      let i = index.get(name) ?? -1;
      let count = consecutiveRepeats.get(name) ?? 0;
      const repeat = i >= 0 && (last.includes(RETRY_TEXT) || (first.includes(BUSY_TEXT) && count < 2));
      if (repeat) {
        count++;
        consecutiveRepeats.set(name, count);
      } else {
        consecutiveRepeats.set(name, 0);
        i++;
      }
      index.set(name, i);

      let label, fn, sayText;
      if (i < script.length) {
        [label, fn, sayText] = script[i];
      } else {
        [label, fn, sayText] = makeLoopAction(cfg || AGENT_CONFIGS[0], i - script.length);
      }
      const step = fn(first);
      const say = repeat ? null : (sayText ?? null);

      write({
        t: Date.now(),
        agent: name,
        step: i,
        totalSteps: script.length,
        doing: label,
        action: step,
        say,
      });

      if (i >= script.length - 2 && SCRIPTS[name]) {
        finishedAgents.add(name);
        if (finishedAgents.size >= Object.keys(SCRIPTS).length && !fs.existsSync(STOP)) {
          fs.writeFileSync(STOP, 'done');
        }
      }

      return {
        content: JSON.stringify({ reason: label, action: step, say }),
        reasoning: null,
        latencyMs: 1,
        usage: null,
        costUsd: 0,
      };
    },
  };
}
