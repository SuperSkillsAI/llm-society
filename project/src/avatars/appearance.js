// Per-agent look (skin, hair, clothes, build). Pure and deterministic: the same name always gives
// the same person, on the server, in the viewer and in replay. Uses the same string hash as
// colorFor() in src/agents/avatars.js so the two stay in step.

export const SKIN = [0xf1c9a5, 0xe0ac86, 0xc68642, 0x8d5524, 0x6b4226, 0xffdbac];
export const HAIR = [0x1b1b1b, 0x3b2314, 0x6a4a2a, 0xa5762f, 0xd9b36a, 0x8a8a8a];
export const SHIRT = [0x3b6ea8, 0xb04a3c, 0x4a8f5c, 0xd1a23a, 0x7a5aa8, 0xe6e6e6, 0x2f2f33, 0x3a8f93];
export const TROUSERS = [0x2b2f3a, 0x4a3b2a, 0x1f3b4d, 0x5a5a5a, 0x3a2f2f];

// Same hash as colorFor(): h = (h*31 + charCode) >>> 0.
export function hashName(name) {
  let h = 0;
  const s = String(name);
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

// Different bit ranges of the hash pick each attribute, so names that differ in one letter still
// usually look different.
export function appearanceFor(name) {
  const h = hashName(name);
  return {
    skin: SKIN[h % 6],
    hair: HAIR[(h >>> 3) % 6],
    shirt: SHIRT[(h >>> 6) % 8],
    trousers: TROUSERS[(h >>> 9) % 5],
    heightScale: 0.95 + ((h >>> 12) % 11) / 100, // 0.95 to 1.05
    build: 0.92 + ((h >>> 16) % 17) / 100, // 0.92 to 1.08
  };
}
