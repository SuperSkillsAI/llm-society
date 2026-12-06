// Bundled to an IIFE and injected into each world's page by tools/city-assets/bake-web.mjs.
// Picks the world's main THREE.Scene (captured through three's __THREE_DEVTOOLS__ hook),
// hides everything that isn't static scenery, and exports the rest as a binary glTF.
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

const meshCount = (root) => { let n = 0; root.traverse((o) => { if (o.isMesh) n++; }); return n; };

window.__pickScene = () => {
  const scenes = window.__scenes || [];
  return scenes.slice().sort((a, b) => meshCount(b) - meshCount(a))[0] || null;
};
window.__sceneMeshes = () => { const s = window.__pickScene(); return s ? meshCount(s) : 0; };

// Characters, enemies and floating labels: climb to the largest small group that owns them
// (never a group big enough to be the level itself).
function dynamicRoots(scene) {
  const found = [];
  scene.traverse((c) => { if (c.isSkinnedMesh || c.isSprite || c.userData?.tag === 'enemy' || c.userData?.enemy) found.push(c); });
  const roots = new Set();
  for (const c of found) {
    let a = c;
    while (a.parent && a.parent !== scene && meshCount(a.parent) < 60) a = a.parent;
    roots.add(a);
  }
  return [...roots];
}

window.__exportGLB = async (extraSkip) => {
  const scene = window.__pickScene();
  const skipRe = extraSkip ? new RegExp(extraSkip, 'i') : null;
  const hidden = [];
  const hide = (o) => { if (o.visible) { o.visible = false; hidden.push(o); } };
  const report = { skippedDynamic: 0, skippedShader: 0, skippedHuge: 0, skippedOther: 0, kept: 0 };
  for (const child of scene.children) {
    if (child.isCamera) { hide(child); report.skippedOther++; }
  }
  if (skipRe) scene.traverse((o) => { if (o.name && skipRe.test(o.name)) { hide(o); report.skippedOther++; } });
  for (const r of dynamicRoots(scene)) { hide(r); report.skippedDynamic++; }
  scene.traverse((o) => {
    if (!o.visible) return;
    if (o.isPoints || o.isLine || o.isLineSegments || o.isSprite) { hide(o); report.skippedOther++; return; }
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    if (mats.some((m) => m && (m.isShaderMaterial || m.isRawShaderMaterial))) { hide(o); report.skippedShader++; return; }
    if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
    const r = o.geometry.boundingSphere.radius * Math.max(o.scale.x, o.scale.y, o.scale.z);
    if (r > 2500 || (mats[0]?.side === 1 /* BackSide: sky domes */ && r > 200)) { hide(o); report.skippedHuge++; return; }
    report.kept++;
  });
  const exporter = new GLTFExporter();
  const glb = await exporter.parseAsync(scene.children.filter((c) => c.visible && !c.isLight), {
    binary: true, onlyVisible: true, maxTextureSize: 2048, includeCustomExtensions: false,
  });
  hidden.forEach((o) => { o.visible = true; });
  // hand the bytes back in base64 chunks
  const bytes = new Uint8Array(glb);
  window.__glbChunks = [];
  const CH = 4 << 20;
  for (let i = 0; i < bytes.length; i += CH) {
    let s = '';
    const part = bytes.subarray(i, i + CH);
    for (let j = 0; j < part.length; j += 0x8000) s += String.fromCharCode.apply(null, part.subarray(j, j + 0x8000));
    window.__glbChunks.push(btoa(s));
  }
  return { ...report, bytes: bytes.length, chunks: window.__glbChunks.length };
};
