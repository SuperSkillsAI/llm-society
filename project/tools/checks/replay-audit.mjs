#!/usr/bin/env node
// Replay audit: reads a recording and checks that what the world SAID happened matches what the 3D
// replay will DRAW. Catches the "agent slides instead of walking" family of bugs.
// Usage: node tools/checks/replay-audit.mjs <replay folder | recordings/<name>>   exit 1 when a check fails.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { applyFrame, emptyState, parseChunkText } from '../../shared/replayFormat.js';

const MOVE_M = 0.02;          // moved at least this far in one frame = "moving"
const FRAME_MAX_GAP_MS = 100; // only compare frames this close together
const TELEPORT_M = 5;         // one-frame jump counted as a teleport
const FACING_BAD_RAD = Math.PI / 4;
const LIMITS = { speedZeroWhileMoving: 0.01, movingNotWalking: 0.02, facingWrong: 0.05, teleports: 0, walkAnimStanding: 0 }; // fractions, except teleports and walkAnimStanding (count)

export function auditFrames(frames) {
  const state = emptyState();
  const prev = new Map(); // name -> {t,x,z,yaw}
  const stats = new Map();
  const get = (n) => { if (!stats.has(n)) stats.set(n, { frames: 0, moving: 0, speedZeroWhileMoving: 0, movingNotWalking: 0, walkAnimStanding: 0, facingChecked: 0, facingWrong: 0, teleports: 0, standingStreakMs: 0 }); return stats.get(n); };
  for (const f of frames) {
    applyFrame(state, f);
    for (const a of state.agents.values()) {
      const s = get(a.name);
      s.frames++;
      const p = prev.get(a.name);
      prev.set(a.name, { t: f.t, x: a.x, z: a.z, yaw: a.yaw });
      if (!p) continue;
      const gap = f.t - p.t;
      if (gap <= 0) continue;
      const dx = a.x - p.x, dz = a.z - p.z, d = Math.hypot(dx, dz);
      if (d > TELEPORT_M) { s.teleports++; continue; }
      if (gap > FRAME_MAX_GAP_MS) continue;
      const moving = d >= MOVE_M;
      if (moving) {
        s.moving++;
        if (!(a.speed > 0.05)) s.speedZeroWhileMoving++;
        if (a.anim !== 'walk' && a.anim !== 'run') s.movingNotWalking++;
        const heading = Math.atan2(-dx, -dz); // yaw 0 faces -z
        if (d >= 0.05) {
          s.facingChecked++;
          const diff = Math.abs(((a.yaw - heading + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI);
          if (diff > FACING_BAD_RAD) s.facingWrong++;
        }
        s.standingStreakMs = 0;
      } else if (a.anim === 'walk' || a.anim === 'run') {
        s.standingStreakMs += gap;
        if (s.standingStreakMs > 1000) s.walkAnimStanding++;
      } else {
        s.standingStreakMs = 0;
      }
    }
  }
  return stats;
}

export function readFrames(dir) {
  const files = fs.readdirSync(dir).filter((f) => /^chunk-\d+\.jsonl\.gz$/.test(f)).sort();
  const frames = [];
  for (const f of files) frames.push(...parseChunkText(zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString('utf8')).frames);
  return frames;
}

export function verdict(stats) {
  const failures = [];
  for (const [name, s] of stats) {
    const frac = (n, d) => (d ? n / d : 0);
    if (frac(s.speedZeroWhileMoving, s.moving) > LIMITS.speedZeroWhileMoving) failures.push(`${name}: speed is 0 in ${(100 * frac(s.speedZeroWhileMoving, s.moving)).toFixed(0)}% of moving frames`);
    if (frac(s.movingNotWalking, s.moving) > LIMITS.movingNotWalking) failures.push(`${name}: moving but not walking in ${(100 * frac(s.movingNotWalking, s.moving)).toFixed(0)}% of moving frames`);
    if (frac(s.facingWrong, s.facingChecked) > LIMITS.facingWrong) failures.push(`${name}: facing off the direction of travel in ${(100 * frac(s.facingWrong, s.facingChecked)).toFixed(0)}% of moving frames`);
    if (s.teleports > LIMITS.teleports) failures.push(`${name}: ${s.teleports} one-frame jumps over ${TELEPORT_M} m`);
    if (s.walkAnimStanding > LIMITS.walkAnimStanding) failures.push(`${name}: walk animation while standing still >1 s in ${s.walkAnimStanding} frames`);
  }
  return failures;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let dir = process.argv[2];
  if (!dir) { console.error('usage: node tools/checks/replay-audit.mjs <replay folder>'); process.exit(2); }
  if (fs.existsSync(path.join(dir, 'replay'))) dir = path.join(dir, 'replay');
  const stats = auditFrames(readFrames(dir));
  for (const [name, s] of stats) {
    console.log(`${name}: ${s.frames} frames, ${s.moving} moving | speed 0 while moving: ${s.speedZeroWhileMoving} | moving but not walk anim: ${s.movingNotWalking} | walk anim while standing >1 s: ${s.walkAnimStanding} | facing wrong: ${s.facingWrong}/${s.facingChecked} | jumps: ${s.teleports}`);
  }
  const failures = verdict(stats);
  for (const f of failures) console.log(`FAIL ${f}`);
  console.log(failures.length ? `${failures.length} problem(s)` : 'PASS replay matches the world');
  process.exit(failures.length ? 1 : 0);
}
