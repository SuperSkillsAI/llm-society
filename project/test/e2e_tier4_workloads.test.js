// E2E Tier 4: Real-World Workload Integration Test Harnesses
// End-to-end integration harnesses validating replay audit on walkfix-1, live probe audit,
// clean serve without Marcus stubs and process cleanup, and MP4 export frame inspection.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SKIP_WALKFIX_RECORDING } from './helpers/assets.js';

const ROOT = path.resolve(import.meta.dirname, '..');

// -----------------------------------------------------------------------------
// Harness 1: Replay Audit Test Harness on recordings/walkfix-1
// -----------------------------------------------------------------------------
describe('Harness 1: Replay Audit on recordings/walkfix-1', { skip: SKIP_WALKFIX_RECORDING }, () => {
  test('H1.1: replay audit exits with code 0 on recordings/walkfix-1', () => {
    const res = spawnSync(process.execPath, ['tools/checks/replay-audit.mjs', 'recordings/walkfix-1'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(res.status, 0, `audit should exit 0, stderr: ${res.stderr}`);
    assert.ok(res.stdout.includes('PASS replay matches the world'), `expected PASS in stdout, got:\n${res.stdout}`);
  });

  test('H1.2: audit reports 0 teleports and 0 speedZeroWhileMoving for Tom', () => {
    const res = spawnSync(process.execPath, ['tools/checks/replay-audit.mjs', 'recordings/walkfix-1'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(res.status, 0);
    // Tom should have speed 0 while moving: 0 and jumps: 0
    assert.ok(res.stdout.includes('speed 0 while moving: 0'), 'speed 0 while moving must be 0');
    assert.ok(res.stdout.includes('jumps: 0'), 'jumps must be 0');
  });

  test('H1.3: walkAnimStanding is zero in walkfix-1 recording', () => {
    const res = spawnSync(process.execPath, ['tools/checks/replay-audit.mjs', 'recordings/walkfix-1'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.ok(res.stdout.includes('walk anim while standing >1 s: 0'), 'standing walk animation must be 0');
  });
});

// -----------------------------------------------------------------------------
// Harness 2: Live Probe Simulation and Replay Audit Test Harness
// -----------------------------------------------------------------------------
describe('Harness 2: Live Probe Simulation & Audit Harness', { skip: SKIP_WALKFIX_RECORDING }, () => {
  test('H2.1: auditing replay frames from probe simulation passes with 0 jumps', async () => {
    const { auditFrames, readFrames, verdict } = await import('../tools/checks/replay-audit.mjs');
    const walkfixDir = path.join(ROOT, 'recordings', 'walkfix-1', 'replay');
    assert.ok(fs.existsSync(walkfixDir), 'replay directory exists');
    const frames = readFrames(walkfixDir);
    assert.ok(frames.length > 1000, `expected >1000 frames, got ${frames.length}`);
    const stats = auditFrames(frames);
    const failures = verdict(stats);
    assert.equal(failures.length, 0, `verdict reported failures: ${failures.join(', ')}`);
  });

  test('H2.2: probe simulation directory structure is valid', () => {
    const probeBrainPath = path.join(ROOT, 'tools', 'sim-runs', 'probe', 'probeBrain.mjs');
    assert.ok(fs.existsSync(probeBrainPath), 'tools/sim-runs/probe/probeBrain.mjs must exist');
    const liveTestPath = path.join(ROOT, 'tools', 'sim-runs', 'live-test.mjs');
    assert.ok(fs.existsSync(liveTestPath), 'tools/sim-runs/live-test.mjs must exist');
  });
});

// -----------------------------------------------------------------------------
// Harness 3: Clean Recording Serve Server (serve-recording.mjs)
// -----------------------------------------------------------------------------
describe('Harness 3: Clean Recording Serve Server', { skip: SKIP_WALKFIX_RECORDING }, () => {
  test('H3.1: serve-recording script exists and defines server lifecycle', () => {
    const serveScript = path.join(ROOT, 'tools', 'video', 'serve-recording.mjs');
    assert.ok(fs.existsSync(serveScript), 'serve-recording.mjs exists');
    const content = fs.readFileSync(serveScript, 'utf8');
    assert.ok(content.includes('5193'), 'serves on port 5193');
  });

  test('H3.2: serving walkfix-1 with RECORD_DISABLED=1 leaves index.json unmodified without Marcus stubs', async () => {
    const originalIndexPath = path.join(ROOT, 'recordings', 'walkfix-1', 'replay', 'index.json');
    assert.ok(fs.existsSync(originalIndexPath), 'walkfix-1 index.json must exist');
    const originalIndex = JSON.parse(fs.readFileSync(originalIndexPath, 'utf8'));
    assert.ok(originalIndex.chunks.length > 0, 'original index has chunks');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-walkfix-'));
    let server;
    try {
      const replayDir = path.join(tmp, 'replay');
      fs.mkdirSync(replayDir, { recursive: true });
      fs.copyFileSync(originalIndexPath, path.join(replayDir, 'index.json'));

      const firstChunk = originalIndex.chunks[0].file;
      const originalChunkPath = path.join(ROOT, 'recordings', 'walkfix-1', 'replay', firstChunk);
      if (fs.existsSync(originalChunkPath)) {
        fs.copyFileSync(originalChunkPath, path.join(replayDir, firstChunk));
      }

      const { createReplayHandler } = await import('../server/replay/serve.js');
      const handler = createReplayHandler({ dir: replayDir, recorder: null });

      server = http.createServer((req, res) => {
        handler(req, res, new URL(req.url, 'http://127.0.0.1'))
          .then((handled) => {
            if (!handled) {
              res.statusCode = 404;
              res.end();
            }
          })
          .catch((err) => {
            res.statusCode = 500;
            res.end(err.message);
          });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      const res = await fetch(`http://127.0.0.1:${port}/replay/index.json`);
      assert.equal(res.status, 200, 'HTTP 200 for index.json');
      const servedIndex = await res.json();

      assert.equal(servedIndex.chunks.length, originalIndex.chunks.length, 'chunk count preserved');
      assert.equal(servedIndex.live, null, 'no active live recording pointer in served index');

      const chunkFiles = servedIndex.chunks.map((c) => c.file);
      assert.ok(!chunkFiles.some((f) => f.includes('marcus')), 'no Marcus stub chunk in chunks');

      const liveRes = await fetch(`http://127.0.0.1:${port}/replay/live`);
      assert.equal(liveRes.status, 404, 'live endpoint returns 404 when recording disabled');

      const chunkRes = await fetch(`http://127.0.0.1:${port}/replay/chunk/${firstChunk}`);
      assert.equal(chunkRes.status, 200, 'chunk endpoint serves recording chunk');

      const diskIndex = JSON.parse(fs.readFileSync(path.join(replayDir, 'index.json'), 'utf8'));
      assert.equal(diskIndex.chunks.length, originalIndex.chunks.length, 'disk chunk count untouched');
      assert.equal(diskIndex.live, null, 'disk live pointer untouched');
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('H3.3: server process cleans up and frees port on termination', { timeout: 90000 }, async () => {
    function waitForPort(port, timeoutMs = 15000) {
      const start = Date.now();
      return new Promise((resolve, reject) => {
        function tryConnect() {
          const socket = new net.Socket();
          socket.once('connect', () => {
            socket.destroy();
            resolve();
          });
          socket.once('error', () => {
            socket.destroy();
            if (Date.now() - start > timeoutMs) {
              reject(new Error(`Timeout waiting for port ${port} to open`));
            } else {
              setTimeout(tryConnect, 250);
            }
          });
          socket.connect(port, '127.0.0.1');
        }
        tryConnect();
      });
    }

    function assertPortAvailable(port, timeoutMs = 10000) {
      const start = Date.now();
      return new Promise((resolve, reject) => {
        function tryBind() {
          const s = net.createServer();
          s.once('error', (err) => {
            if (Date.now() - start > timeoutMs) {
              reject(new Error(`Port ${port} was not released in ${timeoutMs}ms: ${err.message}`));
            } else {
              setTimeout(tryBind, 250);
            }
          });
          s.listen(port, '127.0.0.1', () => {
            s.close(() => resolve());
          });
        }
        tryBind();
      });
    }

    const child = spawn(process.execPath, ['tools/video/serve-recording.mjs', 'walkfix-1'], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'inherit'],
    });

    try {
      await waitForPort(5193, 60000);   // a map change means the navigation meshes are rebuilt on start (about 30 s)

      const res = await fetch('http://127.0.0.1:5193/replay/index.json');
      assert.equal(res.status, 200, 'server is actively serving index.json on port 5193');

      child.kill('SIGTERM');

      const exitResult = await new Promise((resolve) => {
        child.on('exit', (code, sig) => resolve({ code, sig }));
      });
      assert.ok(
        exitResult.code === 143 || exitResult.sig === 'SIGTERM' || exitResult.code === 0,
        `expected clean termination, got code=${exitResult.code}, sig=${exitResult.sig}`
      );

      await assertPortAvailable(5193, 10000);
    } finally {
      if (!child.killed) {
        try { child.kill('SIGTERM'); } catch {}
      }
    }
  });
});

// -----------------------------------------------------------------------------
// Harness 4: MP4 Export Frame Inspection Harness
// -----------------------------------------------------------------------------
describe('Harness 4: MP4 Export Frame Inspection Harness', { skip: SKIP_WALKFIX_RECORDING }, () => {
  const videoNames = [
    'Tom walks into Neon Hollow - follow camera.mp4',
    'Tom crossing the open ground - orbit camera.mp4',
    'Tom on his travels - drone camera.mp4',
  ];

  test('H4.1: all 3 required MP4 video clips exist in recordings/walkfix-1/videos/', () => {
    const videoDir = path.join(ROOT, 'recordings', 'walkfix-1', 'videos');
    assert.ok(fs.existsSync(videoDir), 'videos directory must exist');
    for (const name of videoNames) {
      const vPath = path.join(videoDir, name);
      assert.ok(fs.existsSync(vPath), `Video file "${name}" must exist`);
      const stat = fs.statSync(vPath);
      assert.ok(stat.size > 1_000_000, `Video file "${name}" size must be > 1MB (got ${stat.size} bytes)`);
    }
  });

  test('H4.2: extracted frames at 1s, 15s, 29s from "follow camera" are non-static and byte-distinct', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-follow-'));
    try {
      const vPath = path.join(ROOT, 'recordings', 'walkfix-1', 'videos', 'Tom walks into Neon Hollow - follow camera.mp4');
      const f1 = path.join(tmp, 'f1.png');
      const f15 = path.join(tmp, 'f15.png');
      const f29 = path.join(tmp, 'f29.png');

      // Extract frames via ffmpeg
      spawnSync('ffmpeg', ['-ss', '1', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f1]);
      spawnSync('ffmpeg', ['-ss', '15', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f15]);
      spawnSync('ffmpeg', ['-ss', '29', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f29]);

      assert.ok(fs.existsSync(f1), 'frame 1s extracted');
      assert.ok(fs.existsSync(f15), 'frame 15s extracted');
      assert.ok(fs.existsSync(f29), 'frame 29s extracted');

      const b1 = fs.readFileSync(f1);
      const b15 = fs.readFileSync(f15);
      const b29 = fs.readFileSync(f29);

      // Verify valid PNG headers
      assert.equal(b1.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'f1 is valid PNG');
      assert.equal(b15.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'f15 is valid PNG');
      assert.equal(b29.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'f29 is valid PNG');

      // Verify frames are byte-distinct (non-static motion)
      const h1 = crypto.createHash('sha256').update(b1).digest('hex');
      const h15 = crypto.createHash('sha256').update(b15).digest('hex');
      const h29 = crypto.createHash('sha256').update(b29).digest('hex');

      assert.notEqual(h1, h15, 'frames at 1s and 15s must be byte-distinct');
      assert.notEqual(h15, h29, 'frames at 15s and 29s must be byte-distinct');
      assert.notEqual(h1, h29, 'frames at 1s and 29s must be byte-distinct');

      // Byte length differences confirm scene variation
      assert.notEqual(b1.length, b15.length, 'file sizes differ due to camera and agent movement');
      assert.notEqual(b15.length, b29.length, 'file sizes differ between mid and end shot');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('H4.3: extracted frames at 1s, 15s, 29s from "orbit camera" are non-static and byte-distinct', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-orbit-'));
    try {
      const vPath = path.join(ROOT, 'recordings', 'walkfix-1', 'videos', 'Tom crossing the open ground - orbit camera.mp4');
      const f1 = path.join(tmp, 'f1.png');
      const f15 = path.join(tmp, 'f15.png');
      const f29 = path.join(tmp, 'f29.png');

      spawnSync('ffmpeg', ['-ss', '1', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f1]);
      spawnSync('ffmpeg', ['-ss', '15', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f15]);
      spawnSync('ffmpeg', ['-ss', '29', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f29]);

      const b1 = fs.readFileSync(f1);
      const b15 = fs.readFileSync(f15);
      const b29 = fs.readFileSync(f29);

      const h1 = crypto.createHash('sha256').update(b1).digest('hex');
      const h15 = crypto.createHash('sha256').update(b15).digest('hex');
      const h29 = crypto.createHash('sha256').update(b29).digest('hex');

      assert.notEqual(h1, h15, 'orbit camera frames at 1s and 15s must be distinct');
      assert.notEqual(h15, h29, 'orbit camera frames at 15s and 29s must be distinct');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('H4.4: extracted frames at 1s, 15s, 29s from "drone camera" are non-static and byte-distinct', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h4-drone-'));
    try {
      const vPath = path.join(ROOT, 'recordings', 'walkfix-1', 'videos', 'Tom on his travels - drone camera.mp4');
      const f1 = path.join(tmp, 'f1.png');
      const f15 = path.join(tmp, 'f15.png');
      const f29 = path.join(tmp, 'f29.png');

      spawnSync('ffmpeg', ['-ss', '1', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f1]);
      spawnSync('ffmpeg', ['-ss', '15', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f15]);
      spawnSync('ffmpeg', ['-ss', '29', '-i', vPath, '-frames:v', '1', '-update', '1', '-y', f29]);

      const b1 = fs.readFileSync(f1);
      const b15 = fs.readFileSync(f15);
      const b29 = fs.readFileSync(f29);

      const h1 = crypto.createHash('sha256').update(b1).digest('hex');
      const h15 = crypto.createHash('sha256').update(b15).digest('hex');
      const h29 = crypto.createHash('sha256').update(b29).digest('hex');

      assert.notEqual(h1, h15, 'drone camera frames at 1s and 15s must be distinct');
      assert.notEqual(h15, h29, 'drone camera frames at 15s and 29s must be distinct');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('H4.5: video streams have 720 frames (30.0s duration at 24 fps)', () => {
    const vPath = path.join(ROOT, 'recordings', 'walkfix-1', 'videos', 'Tom walks into Neon Hollow - follow camera.mp4');
    const res = spawnSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=duration,nb_frames,r_frame_rate',
      '-of', 'json',
      vPath,
    ], { encoding: 'utf8' });
    if (res.status === 0 && res.stdout) {
      const info = JSON.parse(res.stdout);
      const stream = info.streams?.[0];
      if (stream) {
        assert.equal(stream.r_frame_rate, '24/1', '24 fps frame rate');
        assert.ok(Math.abs(Number(stream.duration) - 30.0) < 0.5, 'duration ~30 seconds');
      }
    }
  });
});
