// One avatar per agent in the combined world: a capsule body (matches
// src/physics/characterController.js's CAPSULE: radius 0.35, height 1.75, feet at y) in the
// agent's server-assigned colour, a small direction marker, a name label, a speech bubble for the
// latest `say` (~6s), and a "thinking…" indicator. Snapshots arrive over worldClient at
// SNAPSHOT_HZ (10Hz, server/config.js); render ~100ms behind "now" by interpolating between the
// two bracketing samples (interpolateHistory below).
//
// Math at the top is pure and DOM/THREE-free on purpose, so viewer.test.js can exercise it without
// a renderer. The manager below is DOM/THREE-dependent and is not unit-tested directly.
import * as THREE from 'three';
import { CSS2DRenderer, CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import {
  DEFAULT_OVERLAYS,
  mergeOverlays,
  needBars,
  nameLabel,
  captionFor,
  homeMarkers,
} from '../ghost/overlayModel.js';

const NEED_BAR_REFRESH_MS = 500; // need bars are repainted at most this often

export const CAPSULE_RADIUS = 0.35;
export const CAPSULE_HEIGHT = 1.75;
export const RENDER_DELAY_MS = 100; // render snapshots this far behind "now"
export const LABEL_MAX_DIST = 60; // metres: hide bubble/thinking/goal labels past this (names are never hidden by distance)
// Name labels are DOM overlays, so walls never hide them. They keep almost the same size at any distance:
// 12 px up close, shrinking only to 9 px far away, so every robot can be found from anywhere.
export const NAME_FONT_NEAR_PX = 12;
export const NAME_FONT_FAR_PX = 9;
export const NAME_SHRINK_START_M = 40;
export const NAME_SHRINK_END_M = 1500;
export function nameFontPx(dist) {
  const t = Math.min(1, Math.max(0, ((Number.isFinite(dist) ? dist : 0) - NAME_SHRINK_START_M) / (NAME_SHRINK_END_M - NAME_SHRINK_START_M)));
  return NAME_FONT_NEAR_PX + (NAME_FONT_FAR_PX - NAME_FONT_NEAR_PX) * t;
}
export const SAY_DURATION_MS = 6800;
const HISTORY_MAX = 8; // a few hundred ms of snapshots is plenty to always have a bracketing pair

// ---- pure math ----

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

// Shortest-path angle interpolation (radians) so an avatar never spins the long way around when
// yaw wraps past +-PI.
export function lerpAngle(a, b, t) {
  const diff = (((b - a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return a + diff * t;
}

// samples: [{ t (ms), p: [x,y,z], yaw }], any order. renderTime: ms. Returns the interpolated
// { x, y, z, yaw } at renderTime, clamping to the oldest/newest sample when renderTime falls
// outside the range the samples cover (e.g. right after connecting, or a stalled snapshot feed).
export function interpolateHistory(samples, renderTime) {
  if (!samples || samples.length === 0) return null;
  const sorted = samples.length > 1 ? [...samples].sort((a, b) => a.t - b.t) : samples;
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (sorted.length === 1 || renderTime <= first.t) {
    return { x: first.p[0], y: first.p[1], z: first.p[2], yaw: first.yaw };
  }
  if (renderTime >= last.t) {
    return { x: last.p[0], y: last.p[1], z: last.p[2], yaw: last.yaw };
  }
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1];
    const b = sorted[i];
    if (renderTime <= b.t) {
      const span = b.t - a.t;
      const t = span > 0 ? (renderTime - a.t) / span : 1;
      return {
        x: lerp(a.p[0], b.p[0], t),
        y: lerp(a.p[1], b.p[1], t),
        z: lerp(a.p[2], b.p[2], t),
        yaw: lerpAngle(a.yaw, b.yaw, t),
      };
    }
  }
  return { x: last.p[0], y: last.p[1], z: last.p[2], yaw: last.yaw }; // unreachable in practice
}

export function isBubbleActive(sayAt, now, duration = SAY_DURATION_MS) {
  return typeof sayAt === 'number' && sayAt > 0 && now - sayAt < duration;
}

// Same deterministic hash as server/net/wsServer.js's colorFor(), used as a fallback when an
// agent shows up before (or without) a welcome.agents color entry.
export function colorFor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}, 65%, 55%)`;
}

// ---- DOM/THREE avatar manager ----

function makeBodyGroup(color) {
  const group = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.CapsuleGeometry(CAPSULE_RADIUS, Math.max(0.01, CAPSULE_HEIGHT - CAPSULE_RADIUS * 2), 4, 8),
    new THREE.MeshStandardMaterial({ color }),
  );
  body.position.y = CAPSULE_HEIGHT / 2; // group origin is the feet
  group.add(body);

  // direction marker: a small cone on the front of the head, pointing the way the body's local
  // forward (-Z, matching main.js's yaw convention once rotation.y = yaw) faces.
  const marker = new THREE.Mesh(
    new THREE.ConeGeometry(0.1, 0.22, 8),
    new THREE.MeshStandardMaterial({ color: 0xffffff }),
  );
  marker.rotation.x = -Math.PI / 2;
  marker.position.set(0, CAPSULE_HEIGHT - 0.25, -(CAPSULE_RADIUS + 0.1));
  group.add(marker);
  return group;
}

function makeLabelEl(text, kind) {
  const el = document.createElement('div');
  // No transform here: CSS2DObject.center (set below, per-object) does the anchoring. three's
  // CSS2DRenderer overwrites element.style.transform every frame (it uses the transform for its
  // own positioning math), so anything set here would be clobbered anyway.
  const base = 'pointer-events:none;white-space:nowrap;text-align:center;';
  const byKind = {
    name: 'font:600 12px -apple-system,sans-serif;color:#fff;text-shadow:0 1px 4px rgba(0,0,0,.85);',
    bubble:
      'max-width:220px;white-space:normal;font:12px -apple-system,sans-serif;color:#1a2740;background:rgba(255,255,255,.92);border-radius:8px;padding:4px 8px;box-shadow:0 2px 8px rgba(0,0,0,.3);',
    thinking: 'font:700 16px -apple-system,sans-serif;color:#ffd76b;text-shadow:0 1px 4px rgba(0,0,0,.85);',
    fight: 'font:800 18px -apple-system,sans-serif;color:#fff;background:#d23b3b;border:2px solid #fff;border-radius:6px;padding:2px 10px;letter-spacing:.06em;box-shadow:0 2px 10px rgba(0,0,0,.5);',
    decision: 'font:11px -apple-system,sans-serif;color:#b9c6da;text-shadow:0 1px 4px rgba(0,0,0,.85);',
  };
  el.style.cssText = base + (byKind[kind] || '');
  el.textContent = text;
  return el;
}

// A speech bubble inside an invisible wrapper: the wrapper's bottom padding lifts the bubble over the info card
// without stretching the bubble's white box.
function makeBubbleEl() {
  const outer = document.createElement('div');
  outer.style.cssText = 'pointer-events:none;';
  const inner = makeLabelEl('', 'bubble');
  outer.appendChild(inner);
  outer.bubbleText = inner;
  return outer;
}

// The card above a robot's name: its goal or thought on top, its labeled need bars under that. One element,
// so the two never overlap however big they get. Bigger and higher-contrast than the old tiny bars.
const CARD_BG = 'rgba(12,18,28,.88)';
function makeInfoEl() {
  const el = document.createElement('div');
  el.style.cssText = 'pointer-events:none;display:flex;flex-direction:column;align-items:center;gap:4px;padding-bottom:22px;';
  const capEl = document.createElement('div');
  const barsEl = document.createElement('div');
  barsEl.style.cssText = 'display:none;flex-direction:column;gap:4px;padding:7px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.18);' +
    'background:' + CARD_BG + ';box-shadow:0 2px 8px rgba(0,0,0,.4);min-width:170px;';
  el.append(capEl, barsEl);
  return { el, capEl, barsEl };
}
// Thoughts get a readable card; the plain goal stays a light one-liner.
const CAP_GOAL_CSS = 'display:none;font:600 13px -apple-system,sans-serif;color:#e6edf7;text-shadow:0 1px 4px rgba(0,0,0,.9);text-align:center;white-space:nowrap;';
const CAP_THOUGHT_CSS = 'display:none;max-width:320px;white-space:normal;text-align:left;font:500 14px/1.4 -apple-system,sans-serif;color:#fff;' +
  'background:' + CARD_BG + ';border:1px solid rgba(255,255,255,.18);border-left:4px solid #ffd76b;border-radius:8px;padding:8px 12px;box-shadow:0 2px 10px rgba(0,0,0,.45);';

// Agent colours arrive as CSS strings (hsl(...)); a character body wants a 0xRRGGBB number.
function colorHex(css) {
  try {
    return new THREE.Color(css).getHex();
  } catch {
    return null;
  }
}

// Three labeled bars (Food, Water, Rest) with a percentage, inside the card above the name. Built once per agent,
// repainted by update().
function buildNeedBars(a) {
  a.needEls = needBars(null).map((b) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;';
    const label = document.createElement('span');
    label.textContent = b.label;
    label.style.cssText = 'font:700 13px -apple-system,sans-serif;color:#fff;width:42px;text-align:left;';
    const track = document.createElement('div');
    track.style.cssText = 'flex:1;height:12px;background:rgba(255,255,255,.16);border-radius:6px;overflow:hidden;';
    const fill = document.createElement('div');
    fill.style.cssText = 'height:100%;width:0%;background:#5fb86b;border-radius:6px;';
    track.appendChild(fill);
    const pct = document.createElement('span');
    pct.style.cssText = 'font:600 12px -apple-system,sans-serif;color:#cfd9e8;width:36px;text-align:right;';
    row.append(label, track, pct);
    a.barsEl.appendChild(row);
    return { fill, pct };
  });
}

function paintNeedBars(a) {
  needBars(a.needs).forEach((b, i) => {
    const { fill, pct } = a.needEls[i];
    const percent = Math.round(b.fraction * 100);
    fill.style.width = `${percent}%`;
    fill.style.background = b.color;
    pct.textContent = `${percent}%`;
  });
}

// createAvatarManager({ scene, createBody?, overlays? }) -> manager. See installWorldView [W4].
// createBody({ name, color }) (optional) supplies the real character body (src/avatars/body.js).
// Without it, each agent is the capsule drawn by makeBodyGroup(), exactly as before.
export function createAvatarManager({ scene, createBody = null, overlays: overlaysInit = DEFAULT_OVERLAYS } = {}) {
  const avatars = new Map(); // name -> state (see ensure())
  const homeMeshes = new Map(); // home id -> { mesh, owner }
  let overlays = mergeOverlays(DEFAULT_OVERLAYS, overlaysInit);
  const hasDom = typeof document !== 'undefined';
  let css2d = null;
  let onResize = null;
  // All avatar groups live under this single root, not directly under `scene`. Passing the whole
  // world scene to css2d.render() would make CSS2DRenderer walk every streamed zone/terrain node
  // each frame (its render() does scene.updateMatrixWorld() + a full traverseVisible for z-order)
  // on top of the WebGL pass -- needless per-frame cost on an 8GB machine already rendering heavy
  // zones. Rendering just this root keeps that walk limited to the avatars.
  const root = hasDom ? new THREE.Group() : null;
  if (root) scene.add(root);
  // Live avatars are hidden while the replay theatre shows the recorded ones (setVisible below).
  let shown = true;
  if (hasDom) {
    css2d = new CSS2DRenderer();
    css2d.domElement.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;';
    // Positioned elements paint in DOM order (z-index is auto here), so appending last would
    // float these 3D name/bubble/thinking labels on top of main.js's #start title overlay and
    // #hud. Insert ahead of whichever of those exists so labels still draw over the WebGL
    // canvas (main.js prepends that) but under the UI chrome.
    const before = document.getElementById('hud') || document.getElementById('start') || document.body.firstChild;
    document.body.insertBefore(css2d.domElement, before);
    css2d.setSize(innerWidth, innerHeight);
    onResize = () => css2d.setSize(innerWidth, innerHeight);
    addEventListener('resize', onResize);
  }

  function ensure(name, color) {
    let a = avatars.get(name);
    if (a) return a;
    const agentColor = color || colorFor(name);
    let group;
    let body = null;
    if (typeof createBody === 'function') {
      // The wrapper is what update() moves and turns; the body's own group sits inside it.
      body = createBody({ name, color: colorHex(agentColor) });
      group = new THREE.Group();
      group.add(body.group);
    } else {
      group = makeBodyGroup(agentColor);
    }
    group.userData.agentName = name;   // lets debug tools / __world find an agent's avatar
    group.visible = shown;
    (root || scene).add(group);
    let nameObj = null;
    let bubbleObj = null;
    let thinkingObj = null;
    let decisionObj = null;
    let fightObj = null;
    let info = null;
    if (css2d) {
      nameObj = new CSS2DObject(makeLabelEl(name, 'name'));
      bubbleObj = new CSS2DObject(makeBubbleEl());
      thinkingObj = new CSS2DObject(makeLabelEl('…', 'thinking'));
      // Shown over both fighters while they trade punches (the jab clip plays at the same time).
      const fightOuter = document.createElement('div');
      fightOuter.style.cssText = 'pointer-events:none;';
      fightOuter.appendChild(makeLabelEl('🥊 FIGHT!', 'fight'));
      fightObj = new CSS2DObject(fightOuter);
      fightObj.center.set(0.5, 1);
      fightObj.position.set(0, CAPSULE_HEIGHT + 0.55, 0);
      fightObj.visible = false;
      info = makeInfoEl();
      decisionObj = new CSS2DObject(info.el);
      decisionObj.userData = { capEl: info.capEl, barsEl: info.barsEl };
      // .center anchors the element on its own box (0.5,1 = bottom-center over the position),
      // replacing the translate(-50%,-100%) that used to live in the element's own CSS: three's
      // CSS2DRenderer rewrites style.transform every frame from this center value, so any
      // transform set on the element itself would just be overwritten.
      for (const obj of [nameObj, bubbleObj, thinkingObj, decisionObj]) obj.center.set(0.5, 1);
      nameObj.position.set(0, CAPSULE_HEIGHT + 0.28, 0);
      decisionObj.position.set(0, CAPSULE_HEIGHT + 0.28, 0);   // the card's own bottom padding clears the name label
      // bubble and "thinking…" are mutually exclusive (see update()) and share the same spot.
      bubbleObj.position.set(0, CAPSULE_HEIGHT + 0.55, 0);
      thinkingObj.position.set(0, CAPSULE_HEIGHT + 0.55, 0);
      // Driven by Object3D.visible in update(), not element.style.display: CSS2DRenderer.
      // renderObject() resets style.display = '' for every CSS2DObject it draws (it only skips
      // objects with .visible === false), so setting display here/below would just be clobbered.
      bubbleObj.visible = false;
      thinkingObj.visible = false;
      decisionObj.visible = false;
      group.add(nameObj, bubbleObj, thinkingObj, decisionObj, fightObj);
    }
    a = {
      name,
      color: agentColor,
      group,
      body,
      nameObj,
      bubbleObj,
      thinkingObj,
      decisionObj,
      fightObj,
      actionName: null,
      nameText: name,
      captionText: '',
      barsEl: decisionObj ? info.barsEl : null,
      capEl: decisionObj ? info.capEl : null,
      cardHeightPx: 0,
      needEls: null,
      needsAt: -Infinity,
      history: [],
      sayAt: 0,
      sayText: '',
      thinking: false,
      goal: '',
      decision: null,
      anim: 'idle',
      speed: 0,
      needs: null,
      home: null,
      sufferState: null,
    };
    avatars.set(name, a);
    return a;
  }

  function removeHomeMesh(id) {
    const m = homeMeshes.get(id);
    if (!m) return;
    if (m.labelObj) { m.labelObj.element.remove(); m.mesh.remove(m.labelObj); }
    m.mesh.parent?.remove(m.mesh);
    m.mesh.geometry.dispose();
    m.mesh.material.dispose();
    homeMeshes.delete(id);
  }

  // Colour of a home marker: the owner's agent colour, grey for an abandoned home.
  function homeColor(owner) {
    if (owner === null || owner === undefined) return '#888888';
    return avatars.get(owner)?.color || colorFor(owner);
  }

  function disposeAvatar(name) {
    const a = avatars.get(name);
    if (!a) return;
    a.body?.dispose?.();
    (root || scene).remove(a.group);
    a.group.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m.dispose());
      if (o.element?.remove) o.element.remove();
    });
    avatars.delete(name);
  }

  return {
    // welcome.agents: [{ name, color }]. Adds missing avatars, removes ones no longer in the roster.
    setRoster(list) {
      const names = new Set();
      for (const e of list || []) {
        names.add(e.name);
        ensure(e.name, e.color);
      }
      for (const name of [...avatars.keys()]) if (!names.has(name)) disposeAvatar(name);
    },

    // state message: { t, agents: [{ name, p, yaw, moving, thinking, action }] }. Timestamps the
    // sample with the LOCAL clock (performance.now()), not the server's msg.t: update() also
    // reads performance.now(), so interpolation never depends on the server and client clocks
    // agreeing. (They always do when the server is on this machine, but the ?world= override lets
    // it point elsewhere, where clock skew would otherwise make samples arrive "in the future" or
    // "in the past" relative to renderTime and break interpolation -- see interpolateHistory.)
    applySnapshot(msg) {
      const t = performance.now();
      for (const e of msg.agents || []) {
        if (typeof e?.name !== 'string' || !Array.isArray(e.p) || e.p.length !== 3 || !e.p.every(Number.isFinite)) {
          continue; // defensive: a malformed entry must not poison history and crash the frame loop
        }
        const a = ensure(e.name);
        const yaw = Number.isFinite(e.yaw) ? e.yaw : 0;
        a.history.push({ t, p: e.p, yaw });
        while (a.history.length > HISTORY_MAX) a.history.shift();
        a.thinking = !!e.thinking;
        // Per-agent fields for the character body and overlays (server snapshot, 00-INTERFACES J).
        a.anim = e.anim || (e.moving ? 'walk' : 'idle');
        a.actionName = typeof e.action === 'string' ? e.action : null;
        a.speed = Number.isFinite(e.speed) ? e.speed : 0;
        a.needs = e.needs || null;
        a.carry = Number.isFinite(e.carry) ? e.carry : null;
        a.home = e.home || null;
        a.sufferState = e.sufferState || null;
      }
    },

    // say message: { agent, text, to }. Written here, once per say, rather than every frame in
    // update(): a say/goal only changes a handful of times a minute, so replacing the text node
    // (and triggering a style recalc) 60x/second/agent in update() was pure DOM churn.
    applySay({ agent, text }) {
      const a = avatars.get(agent);
      if (!a) return;
      a.sayAt = Date.now();
      a.sayText = text || '';
      if (a.bubbleObj) a.bubbleObj.element.bubbleText.textContent = a.sayText;
    },

    // decision message: { agent, goal, reason, say, brain, model }. The whole message is kept; the
    // line under the name label (goal, or reason when the thoughts overlay is on) is drawn in update().
    applyDecision(msg = {}) {
      const a = avatars.get(msg?.agent);
      if (!a) return;
      a.decision = msg;
      a.goal = msg.goal || '';
    },

    // resources message: { homes:[{ owner, id, x, y, z }] }. One cone per home, coloured by its owner.
    applyResources(msg) {
      const seen = new Set();
      for (const h of homeMarkers(msg)) {
        seen.add(h.id);
        let m = homeMeshes.get(h.id);
        if (!m) {
          const mesh = new THREE.Mesh(
            new THREE.ConeGeometry(0.4, 1.0, 8),
            new THREE.MeshStandardMaterial({ color: 0x888888 }),
          );
          mesh.userData.homeId = h.id;
          (root || scene).add(mesh);
          // "Zeus's Home": drawn exactly like an agent's name label, so it shows through walls at any
          // distance and keeps almost the same size (see the label loop in update()).
          let labelObj = null;
          if (css2d) {
            labelObj = new CSS2DObject(makeLabelEl('', 'name'));
            labelObj.center.set(0.5, 1);
            labelObj.position.set(0, 0.75, 0);   // just above the cone's tip
            mesh.add(labelObj);
          }
          m = { mesh, owner: undefined, labelObj, labelText: '', labelPx: 0 };
          homeMeshes.set(h.id, m);
        }
        if (m.owner !== h.owner) {
          m.owner = h.owner;
          m.mesh.material.color.set(homeColor(h.owner));
        }
        if (m.labelObj && m.labelText !== h.label) {
          m.labelObj.element.textContent = h.label;
          m.labelText = h.label;
        }
        m.mesh.position.set(h.x, h.y + 0.5, h.z);
        m.mesh.visible = overlays.homes;
      }
      for (const id of [...homeMeshes.keys()]) if (!seen.has(id)) removeHomeMesh(id);
    },

    // Overlay switches: { names, bubbles, needBars, thoughts, homes }. Unknown keys are ignored.
    // Hidden items go away at once; shown items are placed by the next update().
    setOverlays(patch) {
      overlays = mergeOverlays(overlays, patch);
      for (const m of homeMeshes.values()) m.mesh.visible = overlays.homes;
      for (const a of avatars.values()) {
        if (a.nameObj && !overlays.names) a.nameObj.visible = false;
        if (a.bubbleObj && !overlays.bubbles) a.bubbleObj.visible = false;
        if (a.barsEl && !overlays.needBars) a.barsEl.style.display = 'none';
      }
      return { ...overlays };
    },

    getOverlays() {
      return { ...overlays };
    },

    // Hides or shows every live avatar and its labels. The root covers the DOM case; each group is
    // toggled too, so the same call works where there is no root (Node tests).
    setVisible(visible) {
      shown = !!visible;
      if (root) root.visible = shown;
      for (const a of avatars.values()) a.group.visible = shown;
      if (css2d) css2d.domElement.style.display = shown ? '' : 'none';
    },

    // Rendered (interpolated) positions, for the follow-cam and the ghost's click-to-follow.
    getAgentList() {
      return [...avatars.values()].map((a) => ({
        name: a.name,
        x: a.group.position.x,
        y: a.group.position.y,
        z: a.group.position.z,
        yaw: a.group.rotation.y,
        carry: a.carry ?? null,
      }));
    },

    positionOf(name) {
      const a = avatars.get(name);
      if (!a) return null;
      return { x: a.group.position.x, y: a.group.position.y, z: a.group.position.z };
    },

    update(dt, camera) {
      const now = Date.now();
      const renderNow = performance.now();
      const renderTime = renderNow - RENDER_DELAY_MS;
      for (const a of avatars.values()) {
        const s = interpolateHistory(a.history, renderTime);
        if (s) {
          a.group.position.set(s.x, s.y, s.z);
          a.group.rotation.y = s.yaw;
        }
        // Pose before the label code, so the body and its overlays agree within one frame.
        if (a.body) {
          a.body.setPose({ anim: a.anim, speed: a.speed, t: renderNow / 1000, phase: null });
          a.body.update?.(dt);
        }
        if (!css2d) continue;
        const dist = camera ? a.group.position.distanceTo(camera.position) : 0;
        const visible = !camera || dist <= LABEL_MAX_DIST;
        const bubbleActive = isBubbleActive(a.sayAt, now);
        // Visibility goes through Object3D.visible, not style.display: see the comment in
        // ensure() -- CSS2DRenderer overwrites style.display on every object it draws.
        const nameText = nameLabel(a.name, a.sufferState);
        if (a.nameText !== nameText) {
          a.nameObj.element.textContent = nameText;
          a.nameText = nameText;
        }
        a.nameObj.visible = overlays.names;
        // style.fontSize, not a transform: CSS2DRenderer rewrites the transform every frame.
        const px = Math.round(nameFontPx(dist) * 2) / 2;
        if (a.namePx !== px) {
          a.nameObj.element.style.fontSize = `${px}px`;
          a.namePx = px;
        }
        // A fight shows from any distance, like a name: it's the big event on the map.
        const fighting = a.actionName === 'fight' && a.anim === 'destroy';
        if (a.fightObj) a.fightObj.visible = fighting;
        a.bubbleObj.visible = visible && overlays.bubbles && bubbleActive && !fighting;
        a.thinkingObj.visible = visible && a.thinking && !bubbleActive;
        // The card: the goal (or the thought, in a readable box) over the labeled need bars.
        const caption = captionFor(a.decision, overlays);
        const mode = overlays.thoughts ? 'thought' : 'goal';
        if (a.captionText !== caption || a.captionMode !== mode) {
          a.capEl.textContent = caption;
          a.capEl.style.cssText = mode === 'thought' ? CAP_THOUGHT_CSS : CAP_GOAL_CSS;
          a.captionText = caption;
          a.captionMode = mode;
        }
        a.capEl.style.display = caption ? 'block' : 'none';
        const showBars = overlays.needBars && !!a.needs;
        if (showBars) {
          if (!a.needEls) buildNeedBars(a);
          if (renderNow - a.needsAt >= NEED_BAR_REFRESH_MS) {
            a.needsAt = renderNow;
            paintNeedBars(a);
          }
        }
        a.barsEl.style.display = showBars ? 'flex' : 'none';
        a.decisionObj.visible = visible && (!!caption || showBars);
      }
      // Home labels follow the name-label rules: never hidden by distance or walls, nearly constant size.
      if (css2d) {
        for (const m of homeMeshes.values()) {
          if (!m.labelObj) continue;
          m.labelObj.visible = overlays.homes;
          const dist = camera ? m.mesh.position.distanceTo(camera.position) : 0;
          const px = Math.round(nameFontPx(dist) * 2) / 2;
          if (m.labelPx !== px) {
            m.labelObj.element.style.fontSize = `${px}px`;
            m.labelPx = px;
          }
        }
      }
      if (shown && css2d && camera && root) {
        css2d.render(root, camera);
        // Speech bubbles and "thinking…" ride above the card, however tall it is right now.
        for (const a of avatars.values()) {
          if (!a.decisionObj) continue;
          const h = a.decisionObj.visible ? a.decisionObj.element.offsetHeight : 0;
          if (h !== a.cardHeightPx) {
            a.cardHeightPx = h;
            const pad = h ? `${h + 4}px` : '0px';
            a.bubbleObj.element.style.paddingBottom = pad;
            a.thinkingObj.element.style.paddingBottom = pad;
            if (a.fightObj) a.fightObj.element.style.paddingBottom = pad;
          }
        }
      }
    },

    // Called on a lost connection: avatars otherwise stay frozen at their last snapshot forever,
    // with "thinking…" / goal lines stuck on and interpolation later resuming from a sample that
    // may be tens of seconds stale. Clears per-agent transient state without removing the
    // avatars themselves; a later 'welcome' rebuilds/prunes the roster as usual.
    clearTransient() {
      for (const a of avatars.values()) {
        a.history = [];
        a.sayAt = 0;
        a.sayText = '';
        a.thinking = false;
        a.goal = '';
        a.decision = null;
        a.needs = null;
        if (a.bubbleObj) a.bubbleObj.visible = false;
        if (a.thinkingObj) a.thinkingObj.visible = false;
        if (a.decisionObj) a.decisionObj.visible = false;
        if (a.fightObj) a.fightObj.visible = false;
        if (a.barsEl) a.barsEl.style.display = 'none';
      }
    },

    dispose() {
      for (const name of [...avatars.keys()]) disposeAvatar(name);
      for (const id of [...homeMeshes.keys()]) removeHomeMesh(id);
      if (css2d) {
        if (onResize) removeEventListener('resize', onResize);
        css2d.domElement.remove();
      }
      if (root) scene.remove(root);
    },
  };
}
