// Nightly copy of the server's archive folders (replay chunks and the transcript backup) to the
// Tigris bucket. The server runs it itself once a day at hourUtc:00 UTC, but only when the four
// Tigris variables are set (`fly storage create` sets them). No log line here ever contains a value.
const DAY_MS = 24 * 60 * 60 * 1000;

export const TIGRIS_VARS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_ENDPOINT_URL_S3', 'BUCKET_NAME'];

export function createNightlyArchive({
  env = process.env,
  dirs,
  now = Date.now,
  fetchImpl = fetch,
  runSyncImpl = null,
  log = console.log,
  hourUtc = 3,
  // Runs first in every pass (the server copies the transcript database here). Failures are logged and ignored.
  beforeRun = null,
  // Injectable for tests: the real timer is unref'd, so it never keeps the process alive.
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let timer = null;
  let stopped = false;

  function enabled() {
    return TIGRIS_VARS.every((name) => String(env[name] || '').trim() !== '');
  }

  // Milliseconds until the next hourUtc:00 UTC. Exactly on the hour counts as already past, so the wait is a full day.
  function msUntilNextRun(nowMs) {
    const d = new Date(nowMs);
    const todayAtHour = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hourUtc);
    let wait = todayAtHour - nowMs;
    if (wait <= 0) wait += DAY_MS;
    return wait;
  }

  // One pass over every folder. A failing folder is logged and the others still run.
  async function runOnce() {
    if (beforeRun) {
      try {
        await beforeRun();
      } catch (err) {
        log(`[archive] backup before upload failed: ${String(err?.message ?? err)}`);
      }
    }
    const results = [];
    for (const { dir, prefix } of dirs) {
      try {
        // Loaded lazily: the tool is only needed when the archive is on.
        const runSync = runSyncImpl ?? (await import('../../tools/archive-sync.mjs')).runSync;
        const result = await runSync({ env, fetchImpl, dir, prefix, dryRun: false });
        const uploaded = result?.uploaded ?? 0;
        log(`[archive] ${prefix} uploaded ${uploaded} files`);
        results.push({ prefix, ok: true, uploaded });
      } catch (err) {
        const message = String(err?.message ?? err);
        log(`[archive] ${prefix} failed: ${message}`);
        results.push({ prefix, ok: false, error: message });
      }
    }
    return { ok: results.every((r) => r.ok), results };
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeoutImpl(async () => {
      timer = null;
      try {
        await runOnce();
      } catch (err) {
        log(`[archive] nightly run failed: ${String(err?.message ?? err)}`);
      }
      schedule();
    }, msUntilNextRun(now()));
    timer?.unref?.();
  }

  function start() {
    stopped = false;
    if (!enabled()) {
      log('[archive] Tigris variables not set: nightly archive is off');
      return;
    }
    schedule();
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeoutImpl(timer);
    timer = null;
  }

  return { enabled, msUntilNextRun, runOnce, start, stop };
}
