// Exports videos from a saved recording served by tools/video/serve-recording.mjs (world on :5193, viewer on :5190).
// Usage: node tools/video/export-film.mjs   -> writes recordings/film-1/videos/*.mp4
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const W = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rawArg = process.argv[2];
const isNum = rawArg !== undefined && rawArg.trim() !== '' && !isNaN(Number(rawArg));
const rawName = isNum ? (process.env.FILM || 'walkfix-1') : (rawArg || process.env.FILM || 'walkfix-1');
const only = isNum ? Number(rawArg) : (process.argv[3] !== undefined && !isNaN(Number(process.argv[3])) ? Number(process.argv[3]) : null);

const NAME = rawName.replace(/^recordings\//, '').replace(/\/+$/, '');
const recDir = path.isAbsolute(NAME) ? NAME : path.join(W, 'recordings', NAME);
const OUT = path.join(recDir, 'videos');

const index = JSON.parse(fs.readFileSync(path.join(recDir, 'replay', 'index.json'), 'utf8'));
fs.mkdirSync(OUT, { recursive: true });
// an experiment run shows its own map (its food and water)
const runMeta = fs.existsSync(path.join(recDir, 'run-meta.json')) ? JSON.parse(fs.readFileSync(path.join(recDir, 'run-meta.json'), 'utf8')) : {};
const mapParam = runMeta.condition ? `&map=${runMeta.condition}` : '';
const chunkStarts = (index.chunks || []).map((c) => c.startT).filter((t) => typeof t === 'number');
const chunkEnds = (index.chunks || []).map((c) => c.endT).filter((t) => typeof t === 'number');
const T0 = chunkStarts.length ? Math.min(...chunkStarts) : 0; // start of the recording (ms)
const TEnd = chunkEnds.length ? Math.max(...chunkEnds) : T0 + 800_000;
const durationSec = Math.max(0, (TEnd - T0) / 1000);
let recAgents = [];
try {
  const firstChunkFile = index.chunks?.[0]?.file;
  if (firstChunkFile) {
    const firstChunk = JSON.parse(fs.readFileSync(path.join(recDir, 'replay', firstChunkFile), 'utf8'));
    recAgents = Object.keys(firstChunk.frames?.[0]?.agents || {});
  }
} catch {}
const defaultAgent = recAgents.length && !recAgents.includes('Tom') ? recAgents[0] : 'Tom';
const clampAt = (sec) => durationSec > 32 ? Math.min(sec, Math.max(0, Math.floor(durationSec - 31))) : 0;
const VIDEOS = [
  { file: 'Tom walks into Neon Hollow - follow camera.mp4', agent: defaultAgent, rigKind: 'follow', at: clampAt(Number(process.env.AT0 || 40)) },
  { file: 'Tom crossing the open ground - orbit camera.mp4', agent: defaultAgent, rigKind: 'orbit', at: clampAt(Number(process.env.AT1 || 360)) },
  { file: 'Tom on his travels - drone camera.mp4', agent: defaultAgent, rigKind: 'drone', at: clampAt(Number(process.env.AT2 || 700)) },
];
if (process.env.VIDEOS_JSON) VIDEOS.splice(0, VIDEOS.length, ...JSON.parse(process.env.VIDEOS_JSON));
const SECONDS = 30, FPS = 24;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  await page.goto(`http://127.0.0.1:${process.env.VIEWER_PORT || 5190}/?debug=1${mapParam}&world=ws://127.0.0.1:${process.env.WORLD_PORT || 5193}`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__replayDemo, null, { timeout: 60000 });
  await page.evaluate(() => document.getElementById('btnTheatre')?.click());
  await page.waitForTimeout(8000);
  for (const [i, v] of VIDEOS.entries()) {
    if (only !== null && i !== only) continue;
    const t = Date.now();
    const made = await page.evaluate((o) => window.__replayDemo.makeAndExport(o), { seconds: v.seconds ?? SECONDS, fps: FPS, width: 1280, height: 720, startT: T0 + v.at * 1000, agent: v.agent, rigKind: v.rigKind, rig: v.rig ?? null, asBase64: true, captions: !!v.captions, overlays: v.overlays ?? null, thoughts: v.thoughts ?? {} });
    fs.writeFileSync(path.join(OUT, v.file), Buffer.from(made.base64, 'base64'));
    console.log(`wrote "${v.file}" (${made.size} bytes, ${made.frames} frames, ${Math.round((Date.now() - t) / 1000)} s)`);
  }
} finally { await browser.close(); }
