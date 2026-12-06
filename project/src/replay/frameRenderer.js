// Frame renderer for the replay: applies the recorded world at a time, points the camera with the shot's
// rig and draws one frame. The clip exporter (order R3b) calls prepare() then render() for every output
// frame. prepare() is a pure function of (t, shot, clipT0) and the loaded recording, so the same inputs
// always give the same pixels.
import * as THREE from 'three';
import { cameraFor, fovFromFocal } from './cameras.js';

// Used when a rig points at an agent that is not in the sample and nothing was drawn before: a high
// view of the origin, so the frame is never blank and never NaN.
const FALLBACK_POSE = { position: [0, 30, 0], target: [0, 0, -0.01], fov: 50 };

export function createFrameRenderer({
  renderer,
  scene,
  camera,
  replayScene,
  playback,
  getAgentsLayout = () => [],
}) {
  if (!renderer || !scene || !camera || !replayScene || !playback) {
    throw new Error('createFrameRenderer needs renderer, scene, camera, replayScene and playback');
  }
  let lastPose = null;
  let lastAgents = [];

  function setSize(width, height) {
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  function prepare({ t, shot, clipT0 = 0 }) {
    const sample = playback.sample(t);
    const applied = replayScene.apply(sample, t);
    lastAgents = applied.agents;
    const agents = new Map(applied.agents.map((a) => [a.name, a]));
    const pose = cameraFor(shot.rig, { t, agents, clipT0 }) ?? lastPose ?? FALLBACK_POSE;
    lastPose = pose;

    camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
    camera.lookAt(pose.target[0], pose.target[1], pose.target[2]);
    camera.fov = shot.lens ? fovFromFocal(shot.lens.focalMm) : pose.fov;
    camera.updateProjectionMatrix();
    // project() reads the world matrix, which lookAt does not refresh: update it here so a projection
    // taken before render() is still correct.
    camera.updateMatrixWorld();
    return { sample, pose };
  }

  function render() {
    renderer.render(scene, camera);
  }

  // World point to pixel in the current canvas. visible is false behind the camera and beyond the planes.
  function project(x, y, z) {
    const v = new THREE.Vector3(x, y, z).project(camera);
    const size = renderer.getSize(new THREE.Vector2());
    return {
      x: (v.x * 0.5 + 0.5) * size.x,
      y: (-v.y * 0.5 + 0.5) * size.y,
      visible: v.z > -1 && v.z < 1,
    };
  }

  // The agents as last prepared, with any per-agent extras (for example a label anchor) merged by name.
  function getAgents() {
    const extras = getAgentsLayout() || {};
    return lastAgents.map((a) => ({ ...a, ...(extras[a.name] || {}) }));
  }

  return {
    canvas: renderer.domElement,
    setSize,
    prepare,
    render,
    project,
    getAgents,
  };
}
