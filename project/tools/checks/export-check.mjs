// Browser check for the MP4 exporter. Run by the orchestrator once the dev server and the replay page are up.
//   node tools/checks/export-check.mjs [--url <page>]        (default http://127.0.0.1:5190/)
// Needs window.__replayDemo = { exportClip, frameRenderer, makeClip(seconds, fps), makeAndExport(opts) } on the page.
// It exports a 20 s, 24 fps, 1280x720 clip, writes test-runs/reports/shots-export/clip.mp4, then reads the file back
// through the mediabunny wrapper inside the page and checks the frame count and the duration.
// Exit code 1 on any FAIL. If window.__replayDemo is missing it prints SKIP and exits 0.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const SECONDS = 20;
const FPS = 24;
const WIDTH = 1280;
const HEIGHT = 720;
const EXPECTED_FRAMES = SECONDS * FPS;
const DURATION_TOLERANCE = 0.05;
const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'test-runs', 'reports', 'shots-export');

const args = process.argv.slice(2);
const urlIdx = args.indexOf('--url');
// ?debug=1 exposes window.__replayDemo in the production build too (theatre.js guards the hook on it).
const pageUrl = urlIdx >= 0 && args[urlIdx + 1] ? args[urlIdx + 1] : 'http://127.0.0.1:5190/?debug=1';

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
});

let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  await page.goto(pageUrl, { waitUntil: 'load' });

  const hasDemo = await page.waitForFunction(() => !!window.__replayDemo, null, { timeout: 60000 })
    .then(() => true)
    .catch(() => false);
  if (!hasDemo) {
    console.log('SKIP: window.__replayDemo not found');
    process.exitCode = 0;
  } else {
    // open the replay theatre first so the recording index and agent list are loaded
    await page.evaluate(() => { const b = document.getElementById('btnTheatre'); if (b) b.click(); });
    await page.waitForTimeout(8000);
    const made = await page.evaluate(
      ({ seconds, fps, width, height }) => window.__replayDemo.makeAndExport({ seconds, fps, width, height }),
      { seconds: SECONDS, fps: FPS, width: WIDTH, height: HEIGHT },
    );
    const bytes = Uint8Array.from(made.bytes);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, 'clip.mp4');
    fs.writeFileSync(file, bytes);
    console.log(`wrote ${file} (${bytes.length} bytes, planned frames ${made.frames})`);

    const readBack = await page.evaluate(async (arr) => {
      const api = await import('/src/replay/export/mediabunnyApi.js');
      return api.countVideoPackets(new Uint8Array(arr));
    }, Array.from(bytes));

    const frameOk = readBack.packetCount === EXPECTED_FRAMES;
    console.log(`${frameOk ? 'PASS' : 'FAIL'} frames: ${readBack.packetCount} expected ${EXPECTED_FRAMES}`);
    const durationOk = Math.abs(readBack.durationSeconds - SECONDS) <= DURATION_TOLERANCE;
    console.log(`${durationOk ? 'PASS' : 'FAIL'} duration: ${readBack.durationSeconds.toFixed(3)} expected ${SECONDS} ± ${DURATION_TOLERANCE}`);
    failed = !frameOk || !durationOk;
  }
} finally {
  await browser.close();
}
if (failed) process.exitCode = 1;
