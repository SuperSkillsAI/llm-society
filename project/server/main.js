// Entry point for `npm run world`: the headless, authoritative world server. Agents keep living
// here with no browser open; a browser is just a viewer + the human player's input.
//
// Only light, static imports at module scope here. ESM hoists static imports, so three,
// three-mesh-bvh, @gltf-transform, meshoptimizer, recast-navigation, and every module below that
// pulls them in (world.js, navigation.js, structures.js, runtime.js) would otherwise all resolve
// and evaluate BEFORE the env check runs -- failing with a confusing ERR_MODULE_NOT_FOUND or
// similar instead of the intended "missing MODEL_* env var" message. Everything heavy is loaded
// with a dynamic import() inside main(), after the check below has already passed.
import { loadEnv, loadModelConfig } from 'llm-society-core/env.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LOCKSTEP, MANIFEST_FILE, WORLD_PORT, TICK_HZ, SIM_ENV_FILE, DECISION_LOG, ACTION_LOG, STRUCTURE_LOG, DATA_DIR, DECISION_PRESETS, REPLAY_DIR, TRANSCRIPT_DB, CHUNK_S, CONTEXT_TOKENS, CONVERSATION_DIR, STUDY_RUN_DIR, STUDY_SEED, STUDY_SESSION, OBSERVER_LOG } from './config.js';
import { createConversation } from './agents/conversation.js';
import { createModelQueue } from './agents/modelQueue.js';

// Daily copies of the transcript database (and its WAL file) live here; the nightly archive uploads this folder.
const TRANSCRIPT_BACKUP_DIR = path.join(DATA_DIR, 'transcript-backup');
const TRANSCRIPT_BACKUP_KEEP = 3;

// RECORD_DISABLED=1: bypass recording chunks (e.g. when serving existing recordings)
const RECORD_DISABLED = process.env.RECORD_DISABLED === '1';

// BRAIN_MODULE=<file> (scenario tests only): the file's createClient() supplies the brain in place of the model.
// It overrides STUB_BRAIN, and the model env check is skipped, as for STUB_BRAIN.
const BRAIN_MODULE = process.env.BRAIN_MODULE || null;
// STUB_BRAIN=1 runs the world with no model at all: agents wander and nothing is paid for.
const STUB_BRAIN = !BRAIN_MODULE && process.env.STUB_BRAIN === '1';
// SIM_SPEED (scenario tests only): simulation steps run per 30 Hz interval, each with the same dt.
const SIM_SPEED = Math.round(Math.min(60, Math.max(1, Number(process.env.SIM_SPEED) || 1)));
// MIN_GAP_MS (scenario tests only): the shortest gap between two decisions of one agent. Unset keeps the default.
const MIN_GAP_MS = process.env.MIN_GAP_MS !== undefined && process.env.MIN_GAP_MS.trim() !== '' && Number.isFinite(Number(process.env.MIN_GAP_MS)) && Number(process.env.MIN_GAP_MS) >= 0
  ? Number(process.env.MIN_GAP_MS)
  : undefined;
// Roster size: the first BOT_COUNT entries of world/agents.json.
const BOT_COUNT_ENV = Number(process.env.BOT_COUNT) || 8;

// Fail loudly, before anything heavy (model client, world, navmesh) loads, if the model env is
// missing. This mirrors SIM/bot/src/main.js's own startup check.
let modelConfig = null;
if (BRAIN_MODULE) {
  console.log(`[world] BRAIN_MODULE=${path.basename(BRAIN_MODULE)}: scripted brain`);
} else if (STUB_BRAIN) {
  console.log('[world] STUB_BRAIN=1: no model, agents wander');
} else {
  // loadEnv does nothing when the file is missing; the model variables may come from the shell.
  if (fs.existsSync(SIM_ENV_FILE)) loadEnv(SIM_ENV_FILE);
  try {
    modelConfig = loadModelConfig();
  } catch (err) {
    console.error(`[world] ${err.message}`);
    process.exit(1);
  }
  // Provider and model name only: the API key never reaches the log.
  console.log(`[world] provider=${modelConfig.provider} model=${modelConfig.name} port=${WORLD_PORT}`);
}

async function main() {
  // Heavy imports deferred until after the env check above has already passed (see the comment
  // at the top of the file for why).
  const [
    { createModelClient },
    { createWorld },
    { startWorldServer },
    { createNavigation },
    { createStructures },
    { createAgentRuntime },
    { createWorldFiles },
    { createLayout },
    { buildFeatureColliders },
    { createWallSections },
    { createCombinedStructures },
    { createNeeds },
    { createResources },
    { createRecordings },
    { createMapKnowledge },
    { createStatePersistence },
    { createSpendTracker },
    { createTranscript },
    { createScheduler },
    { buildDecisionSchema },
    { createRecorder },
    { createReplayHandler },
    { createTranscriptHandler },
    { createHttpRouter },
    { createOpsHandler },
    { createNightlyArchive },
  ] = await Promise.all([
    import('llm-society-core/modelClient.js'),
    import('./world/world.js'),
    import('./net/wsServer.js'),
    import('./nav/navigation.js'),
    import('./structures/structures.js'),
    import('./agents/runtime.js'),
    import('./agents/context.js'),
    import('../shared/layout.js'),
    import('./world/features.js'),
    import('./world/wallSections.js'),
    import('./structures/combined.js'),
    import('./needs/needs.js'),
    import('./needs/resources.js'),
    import('./agents/recordings.js'),
    import('./agents/mapKnowledge.js'),
    import('./needs/persist.js'),
    import('llm-society-core/spend.js'),
    import('./transcript/db.js'),
    import('./agents/scheduler.js'),
    import('./agents/schema.js'),
    import('./replay/recorder.js'),
    import('./replay/serve.js'),
    import('./transcript/http.js'),
    import('./http.js'),
    import('./ops/handlers.js'),
    import('./archive/nightly.js'),
  ]);

  // Roster: the agents named in world/agents.json, the first BOT_COUNT of them.
  const files = createWorldFiles();
  const roster = files.readAgents().slice(0, BOT_COUNT_ENV);
  if (roster.length === 0) {
    console.error('[world] no agents in world/agents.json');
    process.exit(1);
  }
  const profiles = roster.map((a) => ({ name: a.name, group: a.group, model: a.model ?? null, effort: a.effort ?? null, provider: a.provider ?? null, providerOrder: Array.isArray(a.providerOrder) ? a.providerOrder : null, backup: a.backup ?? null, specialty: 'generalist', skills: [], startItems: [] }));
  console.log(`[world] bots=${profiles.length}`);

  // A study run in strict rounds: before anything reads the run's files, they are put back to how they were when the
  // last full round ended. The world clock and the dice carry on from there too.
  const study = LOCKSTEP?.strict ? await prepareStudyRun() : null;
  const worldNow = study ? study.clock.now : undefined;   // undefined: every part keeps its own real-time clock

  // The scripted brain (BRAIN_MODULE) replaces the model client; STUB_BRAIN leaves no client at all.
  let client = null;
  if (BRAIN_MODULE) client = (await import(pathToFileURL(path.resolve(BRAIN_MODULE)).href)).createClient();
  // Every model call, from every agent and model, waits its turn here: at most MODEL_MAX_CONCURRENCY in flight.
  const modelQueue = createModelQueue({ max: Number(process.env.MODEL_MAX_CONCURRENCY) || 4 });
  if (!BRAIN_MODULE && !STUB_BRAIN) console.log(`[world] at most ${modelQueue.stats().limit} model requests at once (MODEL_MAX_CONCURRENCY)`);
  if (!BRAIN_MODULE && !STUB_BRAIN) client = modelQueue.wrap(createModelClient(modelConfig));
  // One key, a model per agent: an agent with "model" in agents.json gets its own client for that model
  // (same key and settings, optionally its own "effort"). Every other agent uses the default MODEL_NAME
  // client. A per-agent model only makes sense through a gateway that fronts many models (OpenRouter):
  // the direct Anthropic API only serves Claude, so there we ignore the override and warn.
  const agentClients = new Map();
  if (client && modelConfig && !BRAIN_MODULE) {
    const canRouteManyModels = modelConfig.provider !== 'anthropic';
    const byKey = new Map();
    const once = (key, make) => { if (!byKey.has(key)) byKey.set(key, make()); return byKey.get(key); };
    const queued = (c) => modelQueue.wrap(c);
    // Thinking at a high effort takes longer than the default 60 s timeout allows.
    const timeoutFor = (effort) => (['high', 'xhigh', 'max'].includes(effort) ? Math.max(modelConfig.timeoutMs, 180000) : modelConfig.timeoutMs);
    // Z.ai directly (GLM; GLM-4.7-Flash is free there), with ZAI_API_KEY.
    const zaiClient = (name, effort) => once(`zai|${name}|${effort}`, () => queued(createModelClient({
      provider: 'openai', host: (process.env.ZAI_HOST || 'https://api.z.ai/api/paas/v4').replace(/\/+$/, ''),
      name, effort, apiKey: process.env.ZAI_API_KEY, timeoutMs: timeoutFor(effort), zai: true, openrouter: false, nvidia: false,
    })));
    for (const p of profiles) {
      let own = null;
      // "provider": "zai" — this agent talks to Z.ai directly instead of the default service.
      if (p.provider === 'zai') {
        if (!process.env.ZAI_API_KEY) {
          console.error(`[world] ${p.name} uses Z.ai but ZAI_API_KEY is not set (ADD-KEYS asks for it)`);
          process.exit(1);
        }
        own = zaiClient(p.model || 'glm-4.7-flash', p.effort || 'high');
      } else if (STUDY_SESSION || (p.model && p.model !== modelConfig.name) || (p.effort && p.effort !== modelConfig.effort)) {
        if (p.model && p.model !== modelConfig.name && !canRouteManyModels) {
          console.log(`[world] ${p.name}: ignoring model "${p.model}" — the direct Anthropic API serves only Claude; use an OpenRouter key to mix models`);
        } else {
          const name = p.model || modelConfig.name;
          const effort = p.effort || modelConfig.effort;
          // A study run: every agent's calls are grouped under its own name at the model service, the upstream host can
          // be pinned (agents.json "providerOrder"), and Claude's cache lifetime can be set (MODEL_CACHE_TTL).
          const extra = {
            ...(STUDY_SESSION ? { sessionId: `${STUDY_SESSION}/${p.name}` } : {}),
            ...(p.providerOrder ? { providerOrder: p.providerOrder } : {}),
            ...(process.env.MODEL_SERVICE_TIER ? { serviceTier: process.env.MODEL_SERVICE_TIER } : {}),
            ...(STUDY_SESSION ? { metadata: true } : {}),
            ...(process.env.MODEL_CACHE_TTL ? { cacheTtl: process.env.MODEL_CACHE_TTL } : {}),
            ...(process.env.MODEL_CACHE === 'off' ? { cache: 'off' } : {}),
          };
          own = once(`${name}|${effort ?? ''}|${STUDY_SESSION ? p.name : ''}`, () => queued(createModelClient({ ...modelConfig, name, effort, timeoutMs: timeoutFor(effort), ...extra })));
        }
      }
      // "backup": "zai" — when the agent's own model fails (daily limit reached, busy, down), the same
      // question goes to GLM-4.7-Flash on Z.ai instead, so the agent keeps thinking.
      if (p.backup === 'zai') {
        if (!process.env.ZAI_API_KEY) {
          console.log(`[world] ${p.name}: no ZAI_API_KEY, so no backup model`);
        } else {
          const primary = own ?? client;
          own = once(`backup|${primary.model}|${p.effort ?? ''}`, () => withBackup(primary, zaiClient('glm-4.7-flash', 'xhigh')));
        }
      }
      if (own) agentClients.set(p.name, own);
    }
    for (const p of profiles) {
      const c = agentClients.get(p.name);
      console.log(`[world] ${p.name} thinks with ${c?.model ?? modelConfig.name}${p.provider === 'zai' ? ' (Z.ai)' : ''}${c?.backupModel ? `, backup ${c.backupModel} (Z.ai)` : ''}`);
    }
  }
  // Each agent's running conversation with its model (only for a real model; CONTEXT_TOKENS=0 turns it off).
  const conversationFactory = modelConfig && !BRAIN_MODULE && CONTEXT_TOKENS > 0
    ? (name) => createConversation({ agentId: name, dir: CONVERSATION_DIR, maxTokens: CONTEXT_TOKENS })
    : null;
  if (conversationFactory) console.log(`[world] agents keep their conversation (up to ~${CONTEXT_TOKENS} tokens of earlier turns) in ${CONVERSATION_DIR}`);
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
  // The map (layout.json) is part of the manifest; the raw data feeds the colliders, the query object the services.
  const layoutData = manifest.layout;
  const layout = createLayout(layoutData);

  const world = createWorld({ manifest });
  // Static walls, banks and edges from the map: they stay in the navmesh for the whole run.
  const staticMeshes = new Set();
  // statics is [{ id, mesh }]: the collider and the navmesh set both need the THREE.Mesh, not the entry.
  for (const { mesh } of buildFeatureColliders({ layout: layoutData, height: world.height }).statics) {
    world.addCollider(mesh);
    staticMeshes.add(mesh);
  }
  // Wall sections rebuild the navmesh when they break, but the navmesh does not exist yet. The
  // proxy waits for it, so the sections can be made first.
  let navReady;
  const navPromise = new Promise((resolve) => {
    navReady = resolve;
  });
  const navProxy = {
    staticMeshes,
    rebuildArea: async (...args) => (await navPromise).rebuildArea(...args),
  };
  const wallSections = createWallSections({ world, nav: navProxy, layout: layoutData, height: world.height, now: worldNow });
  const nav = createNavigation({ manifest, terrain: world.terrain, staticMeshes });
  navReady(nav);
  await nav.ready();
  await wallSections.ready();

  // Spawn agents on/near the road at manifest.spawn, spread a few metres apart, snapped to the
  // navmesh when one is available.
  const SPACING = 2.5;
  const { x: sx, z: sz } = manifest.spawn;
  // Where each agent stood when the server last stopped (positions.json): a restart puts them back there.
  let savedPositions = {};
  try { savedPositions = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'positions.json'), 'utf8')) || {}; } catch { /* first run */ }
  for (let i = 0; i < profiles.length; i++) {
    const saved = savedPositions[profiles[i].name];
    if (saved && [saved.x, saved.y, saved.z].every(Number.isFinite)) {
      world.addAgent(profiles[i].name, { x: saved.x, y: saved.y, z: saved.z });
      continue;
    }
    const offset = i - (profiles.length - 1) / 2;
    let x = sx + offset * SPACING;
    let z = sz;
    let y = world.height(x, z);
    if (typeof nav.closestPoint === 'function') {
      // keep the navmesh's y too: terrain height means nothing on a zone floor or the ramp
      const snapped = nav.closestPoint({ x, y, z });
      if (snapped) ({ x, y, z } = snapped);
    }
    world.addAgent(profiles[i].name, { x, y, z });
  }

  await world.ready(); // load zone colliders near the agents we just spawned

  const structures = createStructures({ world, nav, now: worldNow });
  // Wait for the restore-from-disk (data/structures.json) to finish before anything can act on
  // structures: otherwise a player build/damage message or runtime.start() could run while
  // occupancy/colliders/navmesh for restored pieces are still being re-added, e.g. letting a new
  // piece pass the occupancy check for a cell a restored piece is about to claim.
  await structures.ready?.();
  const combined = createCombinedStructures(structures, wallSections);

  // Society state: needs, food and stashes, homes, recordings and what each agent has mapped.
  const needs = createNeeds({ now: worldNow });
  const resources = createResources({ layout, needs, now: worldNow });
  const recordings = createRecordings({ now: worldNow });
  const mapKnowledge = createMapKnowledge({ layout, manifest });
  const persistence = createStatePersistence({
    file: path.join(DATA_DIR, 'needs-state.json'),
    parts: { needs, resources, recordings, mapKnowledge },
  });
  // Restored before the runtime starts, so the first decisions already see the saved state.
  const restored = await persistence.load();
  console.log(restored ? '[world] restored needs, resources, recordings and maps from data/needs-state.json' : '[world] no saved needs state: starting fresh');
  persistence.start(30000);
  const services = { layout, needs, resources, recordings, mapKnowledge };

  // Brain-side objects: the daily spend cap, the transcript, the decision cadence and the output schema.
  const spendLimit = modelConfig?.spendLimitUsdPerDay ?? (Number(process.env.SPEND_LIMIT_USD_PER_DAY) || 40);
  const spend = createSpendTracker({ limitUsdPerDay: spendLimit, file: path.join(DATA_DIR, 'spend.json') });
  spend.load();
  const spendTimer = setInterval(() => { spend.save(); try { runtime?.savePositions?.(); } catch (e) { console.error(`[world] positions save failed: ${e.message}`); } }, 30000);
  const transcript = createTranscript({ now: worldNow });
  const presetName = Object.hasOwn(DECISION_PRESETS, process.env.DECISION_PRESET) ? process.env.DECISION_PRESET : 'normal';
  // minGapMs undefined keeps the scheduler's own default (MIN_GAP_MS is scenario-only).
  const scheduler = createScheduler({
    idleMs: DECISION_PRESETS[presetName] * 1000,
    minGapMs: MIN_GAP_MS,
    staggerMs: MIN_GAP_MS === 0 ? 0 : undefined,
    // Random spread on every wait, so agents never fall into step (SCHEDULER_JITTER=0 turns it off).
    jitter: Number.isFinite(Number(process.env.SCHEDULER_JITTER)) && process.env.SCHEDULER_JITTER !== '' ? Number(process.env.SCHEDULER_JITTER) : 0.5,
  });
  if (MIN_GAP_MS !== undefined) console.log(`[world] MIN_GAP_MS=${MIN_GAP_MS}`);
  const schema = modelConfig?.provider === 'anthropic' ? buildDecisionSchema() : null;

  // The recorder needs the runtime's sources, and the runtime needs the recorder to hear events and
  // speech. A holder breaks the cycle: the runtime gets the holder now, and it forwards once the recorder exists.
  const recorderHolder = { event() {}, speech() {} };
  const runtime = createAgentRuntime({
    positionsFile: path.join(DATA_DIR, 'positions.json'),
    world,
    nav,
    structures: combined,
    client,
    profiles,
    decisionLogPath: DECISION_LOG,
    services,
    files,
    scheduler,
    spend,
    transcript,
    recorder: recorderHolder,
    schema,
    actionLogPath: ACTION_LOG,
    clientFor: (name) => agentClients.get(name) ?? null,
    conversationFactory,
    maxTokens: modelConfig?.maxTokens,
    now: worldNow,
    random: study ? study.dice.next : undefined,
    observerLog: OBSERVER_LOG,
    lockstep: study
      ? {
        ...LOCKSTEP,
        journal: study.journal,
        onRoundEnd: (round, facts) => studyRoundEnd(round, facts),
        // Trouble on the way to the models that asking again did not cure: save and leave, so whoever started the run can
        // wait, fix it and carry on. Exit code 75 means "try again later".
        onHalt: () => { setTimeout(() => shutdown(75), 50); },
      }
      : LOCKSTEP,
  });
  // One line per finished round (what happened in it and how everyone stands), then the checkpoint. The world is frozen.
  async function studyRoundEnd(round, facts) {
    transcript.flush();
    await persistence.save();
    runtime.savePositions();
    await combined.save();
    const stashOf = Object.fromEntries(resources.stashes().filter((x) => x.owner).map((x) => [x.owner, x.food]));
    const builtBy = {};
    for (const piece of combined.list()) if (piece.state === 'built' && piece.builtBy) builtBy[piece.builtBy] = (builtBy[piece.builtBy] ?? 0) + 1;
    const r2 = (v) => Math.round(v * 100) / 100;
    const agentsNow = Object.fromEntries(runtime.snapshot().map((a) => [a.name, {
      x: r2(a.p[0]), z: r2(a.p[2]), hunger: a.needs?.h ?? null, thirst: a.needs?.t ?? null, energy: a.needs?.e ?? null,
      food: a.carry ?? 0, stash: stashOf[a.name] ?? 0, suffering: a.sufferState ?? null, home: !!a.home, built: builtBy[a.name] ?? 0, action: a.action ?? null,
    }]));
    fs.appendFileSync(study.files.rounds, JSON.stringify({
      round, launch: LOCKSTEP.launch, simT: study.clock.now(), ...facts, agents: agentsNow,
      food: Object.fromEntries(resources.foodSources().map((f) => [f.id, f.stock])),
      homes: resources.homes().map((h) => ({ owner: h.owner, id: h.id, x: r2(h.x), z: r2(h.z) })),
      pieces: combined.list().length,
    }) + '\n');
    study.checkpointer.save({ round, launch: LOCKSTEP.launch, simMs: study.clock.now(), dice: study.dice.state(), runtime: runtime.exportState() });
    console.log(`[world] ROUND_DONE ${round}`);
  }
  if (study) {
    // Everything that happens between people goes to one event log, each line with its round: world events (gathering,
    // taking, giving, fights, claims) and every spoken line with who was close enough to hear it.
    const r1 = (v) => Math.round(v * 10) / 10;
    const writeEvent = (e) => { try { fs.appendFileSync(study.files.events, JSON.stringify({ t: study.clock.now(), round: runtime.round(), launch: LOCKSTEP.launch, ...e }) + '\n'); } catch (err) { console.error(`[world] event log write failed: ${err.message}`); } };
    runtime.worldEvents.onAdd((e) => writeEvent({ kind: e.kind, actor: e.actor ?? null, owner: e.owner ?? null, detail: e.detail ?? '', x: r1(e.position.x), z: r1(e.position.z) }));
    runtime.on('say', (said) => writeEvent({ kind: 'say', actor: said.agent, text: said.text, heardBy: said.heardBy ?? [] }));
  }
  let recorder;
  if (RECORD_DISABLED) {
    console.log('[world] RECORD_DISABLED=1: replay recording is disabled');
    recorder = {
      tick: () => {},
      event: () => {},
      speech: () => {},
      start: async () => {},
      stop: async () => {},
      flushNow: async () => {},
      drain: async () => {},
      getIndex: () => {
        try {
          return JSON.parse(fs.readFileSync(path.join(REPLAY_DIR, 'index.json'), 'utf8'));
        } catch {
          return { v: 1, chunkSeconds: CHUNK_S, chunks: [] };
        }
      },
    };
  } else {
    recorder = createRecorder({
      sources: {
        ...runtime.sources(),
        sections: () => wallSections.listBroken().map((id) => ({ id, hp: 0, broken: true })),
      },
      now: worldNow,
    });
    await recorder.start();
  }
  recorderHolder.event = (...args) => recorder.event(...args);
  recorderHolder.speech = (...args) => recorder.speech(...args);

  // Once a day, before the nightly upload: copy the transcript database (and its WAL file, the database is in
  // WAL mode) into the backup folder, keeping the newest copies only. Never throws.
  async function backupTranscript() {
    try {
      transcript.flush();
      fs.mkdirSync(TRANSCRIPT_BACKUP_DIR, { recursive: true });
      const name = `transcript-${new Date().toISOString().slice(0, 10)}.sqlite`;
      const dest = path.join(TRANSCRIPT_BACKUP_DIR, name);
      fs.copyFileSync(TRANSCRIPT_DB, dest);
      fs.rmSync(dest + '-wal', { force: true });
      if (fs.existsSync(TRANSCRIPT_DB + '-wal')) fs.copyFileSync(TRANSCRIPT_DB + '-wal', dest + '-wal');
      const copies = fs.readdirSync(TRANSCRIPT_BACKUP_DIR).filter((n) => /^transcript-\d{4}-\d{2}-\d{2}\.sqlite$/.test(n)).sort();
      for (const old of copies.slice(0, -TRANSCRIPT_BACKUP_KEEP)) {
        fs.rmSync(path.join(TRANSCRIPT_BACKUP_DIR, old), { force: true });
        fs.rmSync(path.join(TRANSCRIPT_BACKUP_DIR, old + '-wal'), { force: true });
      }
    } catch (err) {
      console.error('[archive] transcript backup failed:', err.message);
    }
  }
  // Nightly copy to Tigris at 03:00 UTC; it stays off unless the four Tigris variables are set.
  const archive = createNightlyArchive({
    dirs: [
      { dir: REPLAY_DIR, prefix: 'replay/' },
      { dir: TRANSCRIPT_BACKUP_DIR, prefix: 'transcript/' },
    ],
    beforeRun: backupTranscript,
  });

  // One port for everything: the websocket (viewers, ghosts), the replay, the transcript and the operator API.
  const token = process.env.OPERATOR_TOKEN ?? '';
  if (!token) console.log('[world] OPERATOR_TOKEN is not set: /api/transcript and /api/ops are disabled');
  const handlers = [
    createReplayHandler({ recorder: RECORD_DISABLED ? null : recorder, dir: REPLAY_DIR, fallback: null }),
    createTranscriptHandler({ transcript, token }),
    createOpsHandler({ runtime, files, services, spend, scheduler, transcript, token }),
  ];
  const currentResources = () => ({
    foods: resources.foodSources().map((f) => ({ id: f.id, stock: f.stock })),
    stashes: resources.stashes().map(({ id, owner, food }) => ({ id, owner, food })),
    homes: resources.homes(),
  });
  const router = createHttpRouter({
    handlers,
    healthz: () => ({ agents: profiles.length, paused: runtime.isPaused(), uptimeS: Math.round(process.uptime()), preset: runtime.getPreset() }),
  });
  const server = http.createServer((req, res) => {
    router(req, res).catch((err) => {
      console.error('[world] http request failed:', err);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal error' }));
    });
  });
  const wsServer = startWorldServer({
    port: WORLD_PORT,
    world,
    runtime,
    structures: combined,
    server,
    resources: { get: currentResources },
    extraWelcome: () => ({ resources: currentResources() }),
  });
  const host = process.env.WORLD_HOST || '127.0.0.1'; // never bind every interface by default
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(WORLD_PORT, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  console.log(`[world] listening on http://${host}:${WORLD_PORT} (websocket on the same port)`);
  archive.start();

  runtime.start({ restore: study?.saved?.runtime ?? null });
  // START_PAUSED=1: come back up paused (same as the operator pause), so a restart spends no model calls
  // until someone resumes from the operator page.
  if (process.env.START_PAUSED === '1') {
    runtime.pause();
    console.log('[world] started paused (START_PAUSED=1): resume from the operator page');
  }

  const dt = 1 / TICK_HZ;
  if (SIM_SPEED !== 1) console.log(`[world] SIM_SPEED=${SIM_SPEED}: ${SIM_SPEED} simulation steps per tick`);
  const tick = setInterval(() => {
    // SIM_SPEED runs the same body several times per interval, each with the unchanged dt.
    for (let step = 0; step < SIM_SPEED; step++) {
      // Any throw in here (a bad world/structures/runtime tick) is otherwise an uncaught exception that
      // kills the whole authoritative server and skips the saves on the way out.
      try {
        runtime.tick(dt);
        // Synchronized rounds: while the agents think, no clock in the world runs (nothing moves, builds or is recorded).
        if (runtime.isFrozen?.()) continue;
        if (study && !runtime.isPaused()) study.clock.advance(dt);   // the world's own clock only runs while the world does
        world.step(dt);
        combined.tick(dt).catch((err) => console.error('[world] structures tick error:', err));
        recorder.tick(dt);
      } catch (err) {
        console.error('[world] tick error:', err);
      }
    }
  }, 1000 / TICK_HZ);

  let shuttingDown = false;
  async function shutdown(exitCode = 0) {
    const code = Number.isInteger(exitCode) ? exitCode : 0;   // a signal handler passes the signal's name
    // A second signal leaves at once, for the case where a save hangs.
    if (shuttingDown) process.exit(code);
    shuttingDown = true;
    console.log('[world] shutting down...');
    clearInterval(tick);
    clearInterval(spendTimer);
    // Each step has its own try/catch, so one failure never blocks the rest.
    const steps = [
      ['archive', () => archive.stop()],
      ['positions', () => runtime.savePositions()],   // before stop(), while the bodies still exist
      ['runtime', () => runtime.stop()], // flushes the decision log queue
      ['recorder', () => recorder.stop()],
      ['needs state', () => persistence.stop()],
      ['spend', () => spend.save()],
      ['structures', () => combined.save()],
      ['transcript', () => transcript.close()],
      ['websocket', () => wsServer.close()],
      ['http', () => server.close()],
    ];
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (err) {
        console.error(`[world] failed to shut down ${name}:`, err);
      }
    }
    process.exit(code);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // On Windows, closing the console window arrives as SIGHUP (and Ctrl+Break as SIGBREAK); without these the
  // server would be cut off without saving the last minutes of recording and the people's needs.
  process.on('SIGHUP', shutdown);
  if (process.platform === 'win32') process.on('SIGBREAK', shutdown);
}

main().catch((err) => {
  console.error('[world] fatal error during startup:', err);
  process.exit(1);
});

// A study run in strict rounds. If the run was played before, its folder is put back to exactly how it was when its last
// full round ended (state files restored, logs cut back to their length then), and it carries on with the next round.
async function prepareStudyRun() {
  const { createCheckpointer, createJournal } = await import('./study/checkpoint.js');
  const { createWorldClock, createDice } = await import('./study/clock.js');
  const runDir = STUDY_RUN_DIR ?? DATA_DIR;
  fs.mkdirSync(runDir, { recursive: true });
  const files = { rounds: path.join(runDir, 'rounds.jsonl'), events: path.join(runDir, 'events.jsonl') };
  const memoryDir = process.env.AGENT_MEMORY_DIR ? path.resolve(process.env.AGENT_MEMORY_DIR) : null;
  const checkpointer = createCheckpointer({
    file: path.join(runDir, 'checkpoint.json'),
    stateFiles: Object.fromEntries(['needs-state.json', 'structures.json', 'wallsections.json', 'positions.json'].map((f) => [f, path.join(DATA_DIR, f)])),
    // Failed requests and replies that came too late are facts about the run and are never cut; a reply that is used
    // again after a stop says so on its record, so nothing is counted twice.
    logs: [DECISION_LOG, ACTION_LOG, STRUCTURE_LOG, files.rounds, files.events],
    logDirs: memoryDir ? [memoryDir] : [],
    conversationsDir: CONVERSATION_DIR,
    transcriptFile: TRANSCRIPT_DB,
  });
  const saved = checkpointer.load();
  if (saved) {
    const undone = checkpointer.restore(saved);
    LOCKSTEP.startRound = saved.round + 1;
    console.log(`[world] carrying on after round ${saved.round}: the run folder is back to how that round left it (${undone.bytesCut} bytes of half-played logs, ${undone.turnsCut} conversation turns and ${undone.transcriptRowsCut} transcript rows removed)`);
  } else if (LOCKSTEP.startRound > 1) {
    console.log(`[world] no checkpoint in ${runDir}: starting at round ${LOCKSTEP.startRound} as asked, from whatever state the folder holds`);
  }
  const clock = createWorldClock(saved?.simMs ?? Date.now());
  // Everything else in the server that draws a random number (where in a place an agent walks to, timing jitter) draws
  // it from the run's seed too, so two runs with the same seed make the same draws. Its own stream, apart from the fight
  // dice; unlike the dice it is not saved in checkpoints, so after a restart its draws differ from an unbroken run.
  const shared = createDice((STUDY_SEED ^ 0x9e3779b9) >>> 0);
  Math.random = shared.next;
  const dice = createDice(STUDY_SEED);
  if (saved && Number.isFinite(saved.dice)) dice.setState(saved.dice);
  return { runDir, files, checkpointer, saved, clock, dice, journal: createJournal({ file: path.join(runDir, 'journal.json') }) };
}

// Asks `primary` first; when that request fails (limit reached, busy, down, timed out), asks `backup` the
// same question. After a rate limit the primary is skipped until its retry time, so every agent sharing
// it goes straight to the backup meanwhile instead of waiting on a refusal each time.
function withBackup(primary, backup) {
  let primaryDownUntil = 0;
  return {
    model: primary.model,
    backupModel: backup.model,
    async complete(messages, opts) {
      if (Date.now() >= primaryDownUntil) {
        try {
          return await primary.complete(messages, opts);
        } catch (err) {
          primaryDownUntil = Date.now() + (typeof err?.retryAfterMs === 'number' ? err.retryAfterMs : 0);
          console.log(`[agents] ${primary.model} failed (${String(err?.message ?? err).slice(0, 120)}); asking ${backup.model} instead`);
        }
      }
      const reply = await backup.complete(messages, opts);
      return { ...reply, servedModel: backup.model, fellBack: true };
    },
  };
}
