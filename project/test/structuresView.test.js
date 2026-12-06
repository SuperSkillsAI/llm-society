// Pure-logic tests for the structures view (Task 7 [S2]): damage-stage tint/crack/jitter mapping,
// build-ghost scale/opacity math, the build-mode key reducer, and the structures-map message
// reducer. No DOM, no THREE, no WebSocket -- run with `node --test test/structuresView.test.js`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  stageAppearance,
  ghostAppearance,
  DEFAULT_BUILD_STATE,
  reduceKey,
  applyWelcomeStructures,
  applyStructureMessage,
} from '../src/structures/structuresView.js';

// ---- stageAppearance ----

describe('stageAppearance', () => {
  test('stage 0 (intact) is full color, no cracks, no jitter', () => {
    const a = stageAppearance(0, 4);
    assert.equal(a.tint, 1);
    assert.equal(a.crackOpacity, 0);
    assert.equal(a.jitter, 0);
  });

  test('tint darkens monotonically as stage rises', () => {
    const tints = [0, 1, 2, 3].map((s) => stageAppearance(s, 4).tint);
    for (let i = 1; i < tints.length; i++) assert.ok(tints[i] < tints[i - 1], `stage ${i} should be darker than ${i - 1}`);
  });

  test('crackOpacity is 0 only at stage 0, and rises after that', () => {
    assert.equal(stageAppearance(0, 4).crackOpacity, 0);
    const opacities = [1, 2, 3].map((s) => stageAppearance(s, 4).crackOpacity);
    for (const o of opacities) assert.ok(o > 0);
    for (let i = 1; i < opacities.length; i++) assert.ok(opacities[i] > opacities[i - 1]);
  });

  test('jitter only appears at the final stage', () => {
    assert.equal(stageAppearance(0, 4).jitter, 0);
    assert.equal(stageAppearance(1, 4).jitter, 0);
    assert.equal(stageAppearance(2, 4).jitter, 0);
    assert.ok(stageAppearance(3, 4).jitter > 0);
  });

  test('clamps out-of-range and non-numeric stage values', () => {
    assert.deepEqual(stageAppearance(-5, 4), stageAppearance(0, 4));
    assert.deepEqual(stageAppearance(99, 4), stageAppearance(3, 4));
    assert.deepEqual(stageAppearance(undefined, 4), stageAppearance(0, 4));
  });

  test('respects a different maxStages (DAMAGE_STAGES from welcome.config)', () => {
    const a = stageAppearance(1, 2); // only stage 0/1 exist -> stage 1 IS the final stage
    assert.ok(a.jitter > 0);
    assert.ok(a.crackOpacity > 0);
  });
});

// ---- ghostAppearance ----

describe('ghostAppearance', () => {
  test('progress 0 -> small scale, faint opacity', () => {
    const g = ghostAppearance(0);
    assert.ok(g.scale > 0 && g.scale < 0.15);
    assert.ok(g.opacity > 0 && g.opacity < 0.25);
  });

  test('progress 1 -> full scale, most-solid opacity', () => {
    const g = ghostAppearance(1);
    assert.equal(g.scale, 1);
    assert.ok(g.opacity > ghostAppearance(0).opacity);
  });

  test('scale and opacity both increase monotonically with progress', () => {
    const samples = [0, 0.25, 0.5, 0.75, 1].map(ghostAppearance);
    for (let i = 1; i < samples.length; i++) {
      assert.ok(samples[i].scale > samples[i - 1].scale);
      assert.ok(samples[i].opacity > samples[i - 1].opacity);
    }
  });

  test('clamps out-of-range progress', () => {
    assert.deepEqual(ghostAppearance(-1), ghostAppearance(0));
    assert.deepEqual(ghostAppearance(5), ghostAppearance(1));
    assert.deepEqual(ghostAppearance(undefined), ghostAppearance(0));
  });
});

// ---- reduceKey (build-mode key reducer) ----

describe('reduceKey', () => {
  const PIECES = ['wall', 'floor', 'roof', 'window', 'door', 'stairs'];

  test('KeyB toggles build mode on and off', () => {
    const on = reduceKey(DEFAULT_BUILD_STATE, 'KeyB', PIECES);
    assert.equal(on.buildMode, true);
    const off = reduceKey(on, 'KeyB', PIECES);
    assert.equal(off.buildMode, false);
  });

  test('Q/E/R are no-ops outside build mode (same reference back)', () => {
    assert.equal(reduceKey(DEFAULT_BUILD_STATE, 'KeyQ', PIECES), DEFAULT_BUILD_STATE);
    assert.equal(reduceKey(DEFAULT_BUILD_STATE, 'KeyE', PIECES), DEFAULT_BUILD_STATE);
    assert.equal(reduceKey(DEFAULT_BUILD_STATE, 'KeyR', PIECES), DEFAULT_BUILD_STATE);
  });

  test('unknown keys are always no-ops (same reference back)', () => {
    const state = reduceKey(DEFAULT_BUILD_STATE, 'KeyB', PIECES); // build mode on
    assert.equal(reduceKey(state, 'KeyZ', PIECES), state);
  });

  test('E cycles piece type forward and wraps around', () => {
    let state = reduceKey(DEFAULT_BUILD_STATE, 'KeyB', PIECES);
    for (let i = 1; i < PIECES.length; i++) {
      state = reduceKey(state, 'KeyE', PIECES);
      assert.equal(state.pieceIndex, i);
    }
    state = reduceKey(state, 'KeyE', PIECES); // wraps past the end
    assert.equal(state.pieceIndex, 0);
  });

  test('Q cycles piece type backward and wraps around', () => {
    let state = reduceKey(DEFAULT_BUILD_STATE, 'KeyB', PIECES);
    state = reduceKey(state, 'KeyQ', PIECES); // wraps to the last piece
    assert.equal(state.pieceIndex, PIECES.length - 1);
  });

  test('R rotates by 90 and wraps at 360', () => {
    let state = reduceKey(DEFAULT_BUILD_STATE, 'KeyB', PIECES);
    state = reduceKey(state, 'KeyR', PIECES);
    assert.equal(state.rotation, 90);
    state = reduceKey(state, 'KeyR', PIECES);
    state = reduceKey(state, 'KeyR', PIECES);
    state = reduceKey(state, 'KeyR', PIECES);
    assert.equal(state.rotation, 0); // 90*4 wraps back to 0
  });

  test('leaving build mode does not reset pieceIndex/rotation', () => {
    let state = reduceKey(DEFAULT_BUILD_STATE, 'KeyB', PIECES);
    state = reduceKey(state, 'KeyE', PIECES);
    state = reduceKey(state, 'KeyR', PIECES);
    state = reduceKey(state, 'KeyB', PIECES); // build mode off
    assert.equal(state.buildMode, false);
    assert.equal(state.pieceIndex, 1);
    assert.equal(state.rotation, 90);
  });
});

// ---- structures map reducer ----

describe('applyWelcomeStructures / applyStructureMessage', () => {
  function piece(id, extra = {}) {
    return { id, piece: 'wall', position: { x: 0, y: 0, z: 0 }, rotation: 0, state: 'built', progress: 1, hp: 100, maxHp: 100, stage: 0, ...extra };
  }

  test('welcome populates the map from scratch', () => {
    const map = new Map();
    applyWelcomeStructures(map, [piece('a'), piece('b')]);
    assert.equal(map.size, 2);
    assert.ok(map.has('a') && map.has('b'));
  });

  test('welcome replaces whatever was there before (stale ids dropped)', () => {
    const map = new Map([['stale', piece('stale')]]);
    applyWelcomeStructures(map, [piece('a')]);
    assert.equal(map.size, 1);
    assert.ok(map.has('a') && !map.has('stale'));
  });

  test('welcome with no/empty list clears the map', () => {
    const map = new Map([['a', piece('a')]]);
    applyWelcomeStructures(map, []);
    assert.equal(map.size, 0);
    applyWelcomeStructures(map, [piece('b')]);
    applyWelcomeStructures(map, undefined);
    assert.equal(map.size, 0);
  });

  test('"add" inserts a new piece', () => {
    const map = new Map();
    applyStructureMessage(map, { op: 'add', piece: piece('a', { state: 'building', progress: 0 }) });
    assert.equal(map.get('a').state, 'building');
  });

  test('"update" replaces the existing piece wholesale', () => {
    const map = new Map([['a', piece('a', { state: 'building', progress: 0.3 })]]);
    applyStructureMessage(map, { op: 'update', piece: piece('a', { state: 'building', progress: 0.7 }) });
    assert.equal(map.get('a').progress, 0.7);
  });

  test('"remove" deletes the piece', () => {
    const map = new Map([['a', piece('a')]]);
    applyStructureMessage(map, { op: 'remove', piece: piece('a') });
    assert.equal(map.has('a'), false);
  });

  test('malformed messages are ignored without throwing', () => {
    const map = new Map([['a', piece('a')]]);
    applyStructureMessage(map, null);
    applyStructureMessage(map, {});
    applyStructureMessage(map, { op: 'add', piece: {} }); // no id
    assert.equal(map.size, 1);
    assert.ok(map.has('a'));
  });
});
