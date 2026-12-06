// Atomic saves write a temp file and rename it over the real one. On Windows, antivirus scanning or a reader can
// hold a just-written file for a moment, and the rename then fails with EPERM, EACCES or EBUSY. Retrying for a short
// while is the usual fix; on other systems the first try succeeds and nothing changes.
import fsp from 'node:fs/promises';

const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function renameWithRetry(from, to, { tries = 8, firstDelayMs = 25, rename = fsp.rename } = {}) {
  for (let i = 0; ; i++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (!RETRY_CODES.has(err?.code) || i >= tries - 1) throw err;
      await new Promise((r) => setTimeout(r, firstDelayMs * 2 ** i)); // 25 ms, 50 ms, ... about 6 s in all
    }
  }
}
