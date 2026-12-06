// Hand-sculpted ground: a sparse grid of height changes painted in the map editor, added on top of the
// countryside. Stored in layout.sculpt as { cell, size, chunks: { "ci,cj": base64 } }: the grid has a node
// every `cell` metres, nodes are grouped in size x size chunks, and only chunks someone painted are kept.
// Each chunk is size*size little-endian int16 values in centimetres. Pure (no THREE, no node:), so the
// browser, the server and the tests read the same numbers.

const DEFAULT_CELL = 4;
const DEFAULT_SIZE = 32;
const LIMIT_CM = 32000;   // int16 range, with a little room

function decode(b64, n) {
  const bin = atob(b64);
  const out = new Int16Array(n);
  for (let k = 0; k < n && 2 * k + 1 < bin.length; k++) {
    const v = bin.charCodeAt(2 * k) | (bin.charCodeAt(2 * k + 1) << 8);
    out[k] = v >= 0x8000 ? v - 0x10000 : v;
  }
  return out;
}

function encode(arr) {
  let s = '';
  for (let k = 0; k < arr.length; k++) {
    const v = arr[k] & 0xffff;
    s += String.fromCharCode(v & 0xff, v >> 8);
  }
  return btoa(s);
}

export function createSculpt(data = null) {
  const cell = data?.cell ?? DEFAULT_CELL;
  const size = data?.size ?? DEFAULT_SIZE;
  const chunks = new Map();   // numeric key -> Int16Array(size * size)
  const keyOf = (ci, cj) => (ci + 32768) * 65536 + (cj + 32768);
  for (const [k, b64] of Object.entries(data?.chunks ?? {})) {
    const [ci, cj] = k.split(',').map(Number);
    chunks.set(keyOf(ci, cj), decode(b64, size * size));
  }

  // height change in metres at grid node (gx, gz)
  function node(gx, gz) {
    const ci = Math.floor(gx / size), cj = Math.floor(gz / size);
    const c = chunks.get(keyOf(ci, cj));
    return c ? c[(gz - cj * size) * size + (gx - ci * size)] / 100 : 0;
  }

  // bilinear height change at a world point, 0 where nothing was painted
  function sample(x, z) {
    if (chunks.size === 0) return 0;
    const fx = x / cell, fz = z / cell;
    const gx = Math.floor(fx), gz = Math.floor(fz), tx = fx - gx, tz = fz - gz;
    const a = node(gx, gz), b = node(gx + 1, gz), c = node(gx, gz + 1), d = node(gx + 1, gz + 1);
    return a + (b - a) * tx + (c - a) * tz + (a - b - c + d) * tx * tz;
  }

  // Calls fn(wx, wz, current) for every node within radius r of (x, z) and stores what it returns (metres).
  // Returns the box of world space that changed: [x0, z0, x1, z1].
  function paint(x, z, r, fn) {
    const g0x = Math.floor((x - r) / cell), g1x = Math.ceil((x + r) / cell);
    const g0z = Math.floor((z - r) / cell), g1z = Math.ceil((z + r) / cell);
    for (let gz = g0z; gz <= g1z; gz++) {
      for (let gx = g0x; gx <= g1x; gx++) {
        const wx = gx * cell, wz = gz * cell;
        if (Math.hypot(wx - x, wz - z) > r) continue;
        const ci = Math.floor(gx / size), cj = Math.floor(gz / size), key = keyOf(ci, cj);
        let c = chunks.get(key);
        const cur = c ? c[(gz - cj * size) * size + (gx - ci * size)] / 100 : 0;
        const next = fn(wx, wz, cur);
        if (next === cur) continue;
        if (!c) { c = new Int16Array(size * size); chunks.set(key, c); }
        c[(gz - cj * size) * size + (gx - ci * size)] = Math.max(-LIMIT_CM, Math.min(LIMIT_CM, Math.round(next * 100)));
      }
    }
    return [g0x * cell - cell, g0z * cell - cell, g1x * cell + cell, g1z * cell + cell];
  }

  // the stored form; chunks that went back to all zeros are dropped
  function toJSON() {
    const out = {};
    for (const [key, c] of chunks) {
      if (!c.some((v) => v !== 0)) continue;
      const ci = Math.floor(key / 65536) - 32768, cj = (key % 65536) - 32768;
      out[`${ci},${cj}`] = encode(c);
    }
    return { cell, size, chunks: out };
  }

  const snapshot = () => new Map([...chunks].map(([k, c]) => [k, c.slice()]));
  function restore(snap) {
    chunks.clear();
    for (const [k, c] of snap) chunks.set(k, c.slice());
  }

  return { cell, size, sample, paint, toJSON, snapshot, restore, get empty() { return chunks.size === 0; } };
}
