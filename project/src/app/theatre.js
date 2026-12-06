// Replay theatre: plays the recorded world on the live page, with the replay bar, the clip editor and
// clip export. The replay and export code is imported the first time the theatre opens, so a page that
// never opens it loads none of it. The theatre draws the same features object as the live world, but
// the replay never frees it: closing the theatre leaves the live world's geometry alone.
import { createBody } from '../avatars/body.js';

const SPEECH_SCAN_MS = 60 * 1000; // export looks for spoken lines in steps of this much recorded time
const FALLBACK_FOV = 70;

// The features the replay draws with: same functions as the live features, bound to them, but dispose()
// does nothing. The replay scene calls dispose() on close, and that must not free the live world.
function shareFeatures(features) {
  const shared = {};
  for (const [key, value] of Object.entries(features)) {
    shared[key] = typeof value === 'function' ? value.bind(features) : value;
  }
  shared.dispose = () => {};
  return shared;
}

// localStorage can be blocked or full; a read that fails just gives the fallback.
function readStorage(key, fallback) {
  try {
    const v = globalThis.localStorage?.getItem(key);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function parseList(text) {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function downloadMp4(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name || 'clip'}.mp4`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Spoken lines between two recorded times, from the replay chunks. Each chunk is read once.
async function speechBetween(store, eventsMod, t0, t1) {
  const out = [];
  const seenChunks = new Set();
  const seenLines = new Set();
  for (let t = t0; t < t1 + SPEECH_SCAN_MS; t += SPEECH_SCAN_MS) {
    const got = await store.framesAround(Math.min(t, t1 - 1));
    if (!got || seenChunks.has(got.chunkIndex)) continue;
    seenChunks.add(got.chunkIndex);
    for (const e of eventsMod.buildEventIndex(got.frames)) {
      if (e.kind !== 'speech' || e.t < t0 || e.t >= t1) continue;
      const key = `${e.t}|${e.agent}|${e.text}`;
      if (seenLines.has(key)) continue;
      seenLines.add(key);
      out.push({ agent: e.agent, text: e.text, to: e.to, t: e.t });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

// createTheatre({ THREE, scene, camera, renderer, worldView, features, featureColliders, manifest, height,
//   mount, apiBase, params, ghost }) -> { open(params), close(), isActive(), cameraIsFree(), update(dtMs), dispose() }
// ghost (optional): the ghost camera. When the theatre switches to a free camera, the ghost takes over
// from wherever the camera was, so the view does not jump.
// liveFood (optional): Map of food source id -> live stock, put back on close after a replay moved it.
export function createTheatre({
  scene, camera, renderer, worldView, features, featureColliders, manifest, height,
  mount, apiBase = '', params = null, ghost = null, liveFood = null,
  zones = null, applyMood = null, structuresView = null,
}) {
  const liveFov = camera.fov || FALLBACK_FOV;
  let active = false;
  let parts = null; // the replay pieces, built on first open and torn down on close
  let partsPromise = null;
  let openPromise = null;
  let closeAsked = false;
  let savedClip = null; // the clip being edited survives a close and reopen
  let lastResult = null; // last { t, sample } from controller.update
  let pendingUpdate = null;
  let pendingMs = 0; // real time not yet given to the clock while an update is in flight
  let lastRig = null;
  let clipT0 = 0;
  let exporting = false;
  let cancelled = false;

  function showMount(on) {
    if (mount) mount.style.display = on ? '' : 'none';
  }

  function setLiveButton(on) {
    const b = document.getElementById('btnLiveBack');
    if (b) b.style.display = on ? '' : 'none';
  }

  function resyncBroken() {
    // The replay marks track walls broken and moves food stock as it plays; put the live world's
    // broken walls and food stock back.
    for (const id of featureColliders.sections.keys()) {
      if (featureColliders.isBroken(id)) features.markSectionBroken(id);
      else features.restoreBroken([id]);
    }
    if (liveFood) for (const [id, stock] of liveFood) features.setFoodStock(id, stock);
  }

  // Export resizes the renderer and camera; this puts the live size back.
  function restoreCanvas() {
    renderer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    if (!active) camera.fov = liveFov;
    camera.updateProjectionMatrix();
  }

  function syncGhostFromCamera() {
    if (!ghost) return;
    ghost.setPose({ position: camera.position.toArray(), yaw: camera.rotation.y, pitch: camera.rotation.x });
  }

  async function build() {
    const [storeMod, controllerMod, sceneMod, rendererMod, uiMod, editorMod, clipsMod, eventsMod, layoutMod] =
      await Promise.all([
        import('../replay/store.js'),
        import('../replay/replayController.js'),
        import('../replay/replayScene.js'),
        import('../replay/frameRenderer.js'),
        import('../replay/replayUI.js'),
        import('../replay/clipEditor.js'),
        import('../replay/clips.js'),
        import('../replay/events.js'),
        import('../../shared/layout.js'),
      ]);

    const base = typeof apiBase === 'function' ? apiBase() : apiBase;
    const store = storeMod.createReplayStore({ base });
    const controller = controllerMod.createReplayController({ store });
    const sharedFeatures = shareFeatures(features);
    const replayScene = sceneMod.createReplayScene({
      scene,
      layout: manifest.layout,
      height,
      featuresFactory: () => sharedFeatures,
      createBodyFn: (o) => createBody({ ...o, quality: 'cinema' }),
    });
    const frameRenderer = rendererMod.createFrameRenderer({
      renderer, scene, camera, replayScene, playback: controller.playback,
    });
    const clipStore = clipsMod.createLocalClipStore();

    // Status line and Cancel button under the editor. Built here, removed on teardown.
    const holder = document.createElement('div');
    holder.style.cssText = 'pointer-events:auto;margin:8px auto 0;max-width:900px;text-align:center;font:13px -apple-system,sans-serif;color:#fff;';
    const status = document.createElement('div');
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'tbtn';
    cancelBtn.textContent = 'Cancel export';
    cancelBtn.style.display = 'none';
    cancelBtn.addEventListener('click', () => { cancelled = true; });
    holder.append(status, cancelBtn);

    const replayUI = uiMod.createReplayUI({ root: mount, controller });
    const clipEditor = editorMod.createClipEditor({
      root: mount,
      controller,
      getSelectedAgent: () => controller.snapshot().followAgent,
      onExport: (clip) => exportTheRecording(clip),
    });
    if (savedClip) clipEditor.setClip(savedClip);
    mount.append(holder);

    return {
      store, controller, replayScene, frameRenderer, replayUI, clipEditor, clipStore,
      eventsMod, layoutMod, status, cancelBtn, nodes: [holder],
    };
  }

  function ensureParts() {
    if (parts) return Promise.resolve(parts);
    if (!partsPromise) {
      partsPromise = build()
        .then((p) => { parts = p; return p; })
        .finally(() => { partsPromise = null; });
    }
    return partsPromise;
  }

  // Frees the replay pieces and puts the live world back as it was (the features object is shared
  // and stays). The clip being edited is kept for the next open.
  function teardown() {
    if (!parts) return;
    const p = parts;
    parts = null;
    savedClip = p.clipEditor.getClip();
    p.controller.pause();
    p.clipEditor.dispose();
    p.replayUI.dispose();
    p.replayScene.dispose();
    for (const node of p.nodes) node.remove();
    resyncBroken();
  }

  async function doOpen(req) {
    closeAsked = false;
    showMount(true);
    worldView.avatarManager.setVisible(false);
    structuresView?.setVisible?.(false);
    try {
      const p = await ensureParts();
      lastResult = null;
      lastRig = null;
      pendingMs = 0;
      await p.controller.open({ t: req.t, agent: req.agent, speed: req.speed });
      if (req.clip) {
        const clip = p.clipStore.get(req.clip);
        if (clip && clip.shots.length) {
          p.clipEditor.setClip(clip);
          await p.controller.seek(clip.shots[0].startT);
        } else {
          p.status.textContent = `No saved clip called ${req.clip} in this browser.`;
        }
      }
      if (closeAsked) { teardown(); return; }
      active = true;
      setLiveButton(true);
      p.replayUI.update(p.controller.snapshot());
    } catch (err) {
      console.error('replay theatre could not start', err);
      if (parts) parts.status.textContent = `Replay could not start: ${err.message}`;
      if (!active) {
        showMount(false);
        worldView.avatarManager.setVisible(true);
        structuresView?.setVisible?.(true);
      }
    }
  }

  // Opens the replay at params.t (epoch ms) with the camera on params.agent. Empty params open at the
  // end of the recording. Loading the replay code happens here, not when the page loads.
  function open(req = params ?? {}) {
    const r = {
      t: req.t ?? null,
      agent: req.agent ?? null,
      speed: req.speed ?? null,
      clip: req.clip ?? null,
    };
    if (openPromise) return openPromise;
    openPromise = doOpen(r).finally(() => { openPromise = null; });
    return openPromise;
  }

  function close() {
    if (exporting) cancelled = true;
    if (openPromise) closeAsked = true;
    active = false;
    setLiveButton(false);
    showMount(false);
    worldView.avatarManager.setVisible(true);
    structuresView?.setVisible?.(true);
    if (!openPromise) teardown();
    camera.fov = liveFov;
    camera.updateProjectionMatrix();
  }

  // Export: renders the clip through the same frame renderer, then downloads the MP4. Audio uses the
  // voice provider chosen in the browser settings; "none" gives silence.
  async function exportTheRecording(clip) {
    if (!parts || exporting) return;
    const p = parts;
    exporting = true;
    cancelled = false;
    p.controller.pause();
    p.cancelBtn.style.display = '';
    p.status.textContent = 'Preparing export…';
    try {
      const [exporterMod, providerMod, settingsMod] = await Promise.all([
        import('../replay/export/exporter.js'),
        import('../replay/audio/providers.js'),
        import('../replay/audio/settings.js'),
      ]);
      const audioSettings = settingsMod.mergeAudioSettings(settingsMod.defaultAudioSettings(), {
        voiceProvider: readStorage('voiceProvider', 'none'),
      });
      const provider = providerMod.createProvider(audioSettings.voiceProvider, {
        apiKey: readStorage('elevenLabsKey', undefined) ?? undefined,
        voiceIds: parseList(readStorage('elevenLabsVoices', '[]')),
      });
      const { bytes, notes } = await exporterMod.exportClip({
        clip,
        frameRenderer: p.frameRenderer,
        getSpeechBetween: (t0, t1) => speechBetween(p.store, p.eventsMod, t0, t1),
        audioSettings,
        provider,
        roster: p.controller.agentNames(),
        layout: p.layoutMod.createLayout(manifest.layout),
        onProgress: (q) => { p.status.textContent = `Exporting frame ${q.frame} of ${q.of}`; },
        shouldCancel: () => cancelled,
        ensureLoaded: (t) => p.controller.ensureLoaded(t),
        zones,
        applyMood,
      });
      downloadMp4(bytes, clip.name);
      p.status.textContent = [`Saved ${clip.name || 'clip'}.mp4.`, ...(notes || [])].join(' ');
    } catch (err) {
      p.status.textContent = cancelled ? 'Export cancelled.' : `Export failed: ${err.message}`;
    } finally {
      exporting = false;
      cancelled = false;
      p.cancelBtn.style.display = 'none';
      restoreCanvas();
    }
  }

  // Called every frame while the theatre is up. The clock update runs as one promise at a time and the
  // frame draws the last result, so the render loop never waits for a chunk to load.
  function update(dtMs) {
    if (!active || !parts) return;
    pendingMs += dtMs;
    if (!pendingUpdate && !exporting) {
      const step = pendingMs;
      pendingMs = 0;
      pendingUpdate = parts.controller.update(step)
        .then((r) => { lastResult = r; })
        .catch(() => {}) // the controller keeps the error in its snapshot
        .finally(() => { pendingUpdate = null; });
    }
    const r = lastResult;
    if (!r || exporting) return;
    const { t, sample } = r;
    const rig = parts.controller.rig;
    if (rig !== lastRig) {
      if (rig.type === 'free' && lastRig && lastRig.type !== 'free') syncGhostFromCamera();
      lastRig = rig;
      clipT0 = t;
    }
    if (rig.type === 'free') {
      // the ghost camera (if any) moves the view; the replay only places the world
      parts.replayScene.apply(sample, t);
    } else {
      parts.frameRenderer.prepare({ t, shot: { rig }, clipT0 });
    }
    features.setTime(t / 1000);
    parts.replayUI.update(parts.controller.snapshot());
  }

  // Test hook for tools/checks/export-check.mjs: records a short follow shot from the recording and exports it.
  // Only in development builds or when the address has ?debug=1, so the production bundle does not expose it.
  const debugHook = import.meta.env?.DEV || new URLSearchParams(globalThis.location?.search ?? '').has('debug');
  if (debugHook) window.__replayDemo = {
    get frameRenderer() { return parts?.frameRenderer ?? null; },
    exportClip: (opts) => import('../replay/export/exporter.js').then((m) => m.exportClip(opts)),
    async makeAndExport({ seconds = 4, fps = 24, width = 640, height: outHeight = 360, startT: fromT = null, agent = null, rigKind = null, rig: customRig = null, asBase64 = false, captions = false, overlays = null, thoughts = {} } = {}) {
      const p = await ensureParts();
      await p.store.loadIndex();
      const rangeEndT = p.store.rangeEndT();
      const startT = fromT ?? (rangeEndT - seconds * 1000 - 5000);
      await p.controller.open({ t: startT, agent });
      await p.controller.ensureLoaded(startT);
      const snap = p.controller.snapshot();
      const agents = p.controller.agentNames();
      if (!agents.length) throw new Error('no agents in the recording window');
      const clipMod = await import('../replay/clips.js');
      const clip = clipMod.newClip({ id: 'demo', name: 'demo', fps, width, height: outHeight });
      const who = agent && agents.includes(agent) ? agent : agents[0];
      p.controller.follow(who);
      if (rigKind) p.controller.setRig((await import('../replay/cameras.js')).defaultRigFor(rigKind, who));
      // A full rig object (e.g. a wider, lower drone) overrides the default one for that kind.
      if (customRig) p.controller.setRig({ ...customRig, agent: customRig.agent ?? who });
      const shot = clipMod.newShot({ startT, endT: startT + seconds * 1000, rig: p.controller.rig });
      // Highlight reels: what was said as captions, and a private thought over a head ({ name: reason }).
      if (captions) shot.captions = true;
      if (overlays) shot.overlays = { ...shot.overlays, ...overlays };
      clip.shots.push(shot);
      const [exporterMod, providerMod, settingsMod] = await Promise.all([
        import('../replay/export/exporter.js'),
        import('../replay/audio/providers.js'),
        import('../replay/audio/settings.js'),
      ]);
      try {
        const { bytes } = await exporterMod.exportClip({
          clip,
          frameRenderer: p.frameRenderer,
          audioSettings: settingsMod.defaultAudioSettings(),
          provider: providerMod.createProvider('none'),
          roster: agents,
          layout: p.layoutMod.createLayout(manifest.layout),
          ensureLoaded: (t) => p.controller.ensureLoaded(t),
          zones,
          applyMood,
          thoughts,
        });
        if (asBase64) {
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          return { base64: btoa(bin), size: bytes.length, frames: clipMod.frameCount(clip) };
        }
        return { bytes: Array.from(bytes), frames: clipMod.frameCount(clip) };
      } finally {
        restoreCanvas();
      }
    },
  };

  return {
    open,
    close,
    update,
    isActive: () => active,
    // true while a free camera is up: the ghost controls then move the view
    cameraIsFree: () => active && !!parts && parts.controller.rig.type === 'free',
    freeCamera() {
      if (!active || !parts || exporting) return;
      if (parts.controller.rig.type !== 'free') {
        syncGhostFromCamera();
        parts.controller.follow(null);
        lastRig = parts.controller.rig;
        parts.replayUI.update(parts.controller.snapshot());
      }
    },
    dispose() {
      close();
    },
  };
}
