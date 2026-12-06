// Some tests need files that are not in the public repo: the city models (public/zones/*.col.glb), which were downloaded
// or made with tools whose licences could not be confirmed, and old recordings (recordings/). Those tests are skipped,
// with this reason, when the files are absent, and run as before when they are present (see THIRD_PARTY.md).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const has = (rel) => fs.existsSync(path.join(ROOT, rel));

export const SKIP_CITY_MODELS = ['meridian', 'meshcity', 'neon', 'fortnite-city', 'octree'].every((z) => has(`public/zones/${z}.col.glb`))
  ? false
  : 'needs the city models in public/zones/, which are not in the public repo (see THIRD_PARTY.md)';

export const SKIP_WALKFIX_RECORDING = has('recordings/walkfix-1/replay/index.json')
  ? false
  : 'needs recordings/walkfix-1, an old recording that is not in the public repo';
