// Procedural humanoid placeholder: boxes, capsules and spheres on a jointed skeleton. It is what
// every agent looks like until a real character GLB is exported to public/characters/.
//
// Frame: the returned group's origin is at the feet and the body faces local -Z. The joint rig
// inside is authored facing +Z (so a positive pitch leans or swings forward), then turned 180 deg
// about Y to face -Z. That keeps every pose number in pose.js meaning "forward" in the same
// direction it says it does.
import * as THREE from 'three';
import { appearanceFor } from './appearance.js';

const BASE_HIPS_Y = 0.95; // pelvis centre: sits above the legs so the soles touch y = 0
const TAU = Math.PI * 2;
const DARK = 0x1c1c1e;

// Material colours for props. Fixed here so they stay the same for every agent.
const PROP_COLORS = { wood: 0x7a5230, steel: 0x9aa0a6, food: 0xd9512c, cup: 0xf5f5f5, camera: 0x222222 };

export function createProceduralHuman({ name, color = null } = {}) {
  const appearance = appearanceFor(name ?? '');
  const shirtColor = color ?? appearance.shirt;

  // Every geometry and material made here is tracked so dispose() can free them.
  const geometries = [];
  const materials = new Map();
  const geo = (g) => {
    geometries.push(g);
    return g;
  };
  const mat = (hex) => {
    if (!materials.has(hex)) {
      materials.set(hex, new THREE.MeshStandardMaterial({ color: hex, roughness: 0.85 }));
    }
    return materials.get(hex);
  };
  const mesh = (g, hex, parent, pos = [0, 0, 0]) => {
    const m = new THREE.Mesh(geo(g), mat(hex));
    m.position.set(pos[0], pos[1], pos[2]);
    parent.add(m);
    return m;
  };
  const pivot = (parent, pos = [0, 0, 0], name = '') => {
    const g = new THREE.Group();
    g.position.set(pos[0], pos[1], pos[2]);
    if (name) g.name = name;
    parent.add(g);
    return g;
  };

  const group = new THREE.Group();
  group.name = `avatar-${name ?? 'agent'}`;
  group.scale.setScalar(appearance.heightScale);

  // The inner rig faces +Z; see the header comment.
  const rig = new THREE.Group();
  rig.rotation.y = Math.PI;
  group.add(rig);

  // Hips, legs and torso. Leg capsules are sized to a total length of 0.44 m (end to end) so the
  // soles land on y = 0 with the hips at BASE_HIPS_Y.
  const hips = pivot(rig, [0, BASE_HIPS_Y, 0], 'hips');
  mesh(new THREE.BoxGeometry(0.34, 0.2, 0.2), appearance.trousers, hips);

  const torso = pivot(hips, [0, 0.1, 0], 'torso'); // pivot at the top of the pelvis
  const torsoMesh = mesh(new THREE.BoxGeometry(0.38, 0.4, 0.22), shirtColor, torso, [0, 0.2, 0]);
  torsoMesh.scale.set(appearance.build, 1, appearance.build); // broader or slimmer build

  const neck = pivot(torso, [0, 0.4, 0], 'neck'); // pivot at the top of the torso
  mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.08, 12), appearance.skin, neck, [0, 0.04, 0]);
  const head = mesh(new THREE.SphereGeometry(0.12, 20, 14), appearance.skin, neck, [0, 0.175, 0]);
  // Hair: the top half of a sphere slightly larger than the head.
  mesh(new THREE.SphereGeometry(0.125, 20, 12, 0, TAU, 0, Math.PI / 2), appearance.hair, head);
  // Eyes on the front of the face (+Z in the rig, which is -Z in the group).
  mesh(new THREE.BoxGeometry(0.03, 0.03, 0.02), DARK, head, [-0.045, 0.02, 0.115]);
  mesh(new THREE.BoxGeometry(0.03, 0.03, 0.02), DARK, head, [0.045, 0.02, 0.115]);

  const arm = (side) => {
    const sx = side === 'l' ? 0.23 : -0.23;
    const shoulder = pivot(torso, [sx, 0.4, 0], side === 'l' ? 'lShoulder' : 'rShoulder'); // torso top
    mesh(new THREE.CapsuleGeometry(0.05, 0.28, 6, 12), shirtColor, shoulder, [0, -0.19, 0]);
    const elbow = pivot(shoulder, [0, -0.38, 0], side === 'l' ? 'lElbow' : 'rElbow');
    mesh(new THREE.CapsuleGeometry(0.045, 0.26, 6, 10), appearance.skin, elbow, [0, -0.175, 0]);
    mesh(new THREE.SphereGeometry(0.04, 10, 8), appearance.skin, elbow, [0, -0.37, 0]);
    return { shoulder, elbow };
  };
  const leg = (side) => {
    const sx = side === 'l' ? 0.09 : -0.09;
    const hip = pivot(hips, [sx, 0, 0], side === 'l' ? 'lHip' : 'rHip');
    // Thigh: total length 0.44 m (capsule length 0.29 plus 0.075 radius caps on both ends).
    mesh(new THREE.CapsuleGeometry(0.075, 0.29, 6, 12), appearance.trousers, hip, [0, -0.22, 0]);
    const knee = pivot(hip, [0, -0.44, 0], side === 'l' ? 'lKnee' : 'rKnee');
    // Shin: total length 0.44 m (capsule length 0.31 plus 0.065 radius caps).
    mesh(new THREE.CapsuleGeometry(0.065, 0.31, 6, 12), appearance.trousers, knee, [0, -0.22, 0]);
    // Foot: sole at y = 0, toes forward (+Z in the rig).
    mesh(new THREE.BoxGeometry(0.1, 0.07, 0.26), DARK, knee, [0, -0.475, 0.06]);
    return { hip, knee };
  };

  const L = arm('l');
  const R = arm('r');
  const LL = leg('l');
  const RL = leg('r');

  // Right hand holds the prop. Its meshes are built once and shown or hidden in setPose.
  const propHand = pivot(R.elbow, [0, -0.36, 0.03], 'propHand');
  const props = {
    hammer: new THREE.Group(),
    food: new THREE.Group(),
    cup: new THREE.Group(),
    camera: new THREE.Group(),
  };
  mesh(new THREE.BoxGeometry(0.025, 0.22, 0.025), PROP_COLORS.wood, props.hammer, [0, 0.1, 0]);
  mesh(new THREE.BoxGeometry(0.07, 0.04, 0.04), PROP_COLORS.steel, props.hammer, [0, 0.22, 0]);
  mesh(new THREE.SphereGeometry(0.04, 12, 8), PROP_COLORS.food, props.food);
  mesh(new THREE.CylinderGeometry(0.04, 0.035, 0.09, 12), PROP_COLORS.cup, props.cup, [0, 0.045, 0]);
  mesh(new THREE.BoxGeometry(0.12, 0.08, 0.06), PROP_COLORS.camera, props.camera, [0, 0.02, 0.03]);
  for (const p of Object.values(props)) {
    p.visible = false;
    propHand.add(p);
  }

  const joints = {
    hips,
    torso,
    neck,
    lShoulder: L.shoulder,
    lElbow: L.elbow,
    rShoulder: R.shoulder,
    rElbow: R.elbow,
    lHip: LL.hip,
    lKnee: LL.knee,
    rHip: RL.hip,
    rKnee: RL.knee,
    propHand,
  };

  function setPose(pose) {
    hips.position.y = BASE_HIPS_Y + pose.hipsY;
    torso.rotation.set(pose.torsoPitch, pose.torsoYaw, 0);
    neck.rotation.set(pose.headPitch, pose.headYaw, 0);
    joints.lShoulder.rotation.set(pose.lArmPitch, 0, pose.lArmRoll);
    joints.rShoulder.rotation.set(pose.rArmPitch, 0, pose.rArmRoll);
    // A positive elbow value bends the forearm forward and up (see the header).
    joints.lElbow.rotation.x = -pose.lElbow;
    joints.rElbow.rotation.x = -pose.rElbow;
    joints.lHip.rotation.x = pose.lLegPitch;
    joints.rHip.rotation.x = pose.rLegPitch;
    joints.lKnee.rotation.x = pose.lKnee;
    joints.rKnee.rotation.x = pose.rKnee;
    for (const [kind, p] of Object.entries(props)) {
      p.visible = pose.held === 1 && pose.prop === kind;
    }
  }

  function dispose() {
    for (const g of geometries) g.dispose();
    for (const m of materials.values()) m.dispose();
    geometries.length = 0;
    materials.clear();
  }

  return { group, setPose, dispose, joints };
}
