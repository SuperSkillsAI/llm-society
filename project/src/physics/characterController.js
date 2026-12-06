// Capsule-vs-BVH character controller. DOM-free (imports only three + three-mesh-bvh) so the same
// code can run headless in Node for AI agents, not just in the browser player.
//
// Coordinate convention: `state.position` is the TOP of the capsule (the eye/camera point), exactly
// like `player.position` in the old src/main.js. Feet sit at `position.y - height`. The capsule
// itself is a swept sphere of `radius` along the vertical segment from
// `position.y - (height - radius)` (bottom hemisphere centre) to `position.y - radius` (top
// hemisphere centre) - same representation the old collide() used.
import { Vector3, Line3, Box3, Ray } from 'three';

export const CAPSULE = { radius: 0.35, height: 1.75 };

// ---- module-level scratch (no per-frame allocation) ----
const _seg = new Line3();
const _capBox = new Box3();
const _vA = new Vector3();
const _vB = new Vector3();
const _dir = new Vector3();
const _move = new Vector3();
const _rayOrigin = new Vector3();
const _ray = new Ray();
const _triA = new Vector3();
const _triB = new Vector3();
const _triC = new Vector3();
const _edge1 = new Vector3();
const _edge2 = new Vector3();
const _normal = new Vector3();
const _stepCtx = { feetY: 0, stepHeight: 0, maxSlopeCos: 0 };

const EPS = 1e-5;

// Push a vertical capsule segment [start.y, end.y] (both at `position.x/z`) out of every triangle it
// penetrates, across every collider. Mutates `seg` in place. Returns the y-component of the most
// upward-facing contact direction seen (a stand-in for "the ground/wall normal"), or -Infinity if
// nothing was touched. `radius` is the capsule radius.
//
// `step`, when given ({ feetY, stepHeight, maxSlopeCos }), makes this ignore a *non-walkable*
// contact (dir.y < maxSlopeCos - a wall/corner, not a floor or ramp) whose triangle never rises
// above feetY + stepHeight: a short lip/curb/threshold that pass 1's step-raised sweep already let
// the capsule walk over. Without this, such a triangle's top corner sits right at belly height
// (between `radius` and `stepHeight` above the ground) and pushes the capsule straight back out
// every frame, turning a climbable step into an unclimbable wall. A walkable floor/ramp contact
// (dir.y >= maxSlopeCos) is never ignored, at any height - that's what lets this same pass lift the
// capsule up onto the step once it's standing over it, and up a slope within maxSlopeDeg.
function depenetrate(seg, radius, colliders, step = null) {
  let bestNormalY = -Infinity;
  for (let ci = 0; ci < colliders.length; ci++) {
    const geo = colliders[ci].geometry;
    if (!geo || !geo.boundsTree) continue;
    _capBox.makeEmpty().expandByPoint(seg.start).expandByPoint(seg.end);
    _capBox.min.addScalar(-radius);
    _capBox.max.addScalar(radius);
    if (geo.boundingBox && !geo.boundingBox.intersectsBox(_capBox)) continue;
    geo.boundsTree.shapecast({
      intersectsBounds: (b) => b.intersectsBox(_capBox),
      intersectsTriangle: (tri) => {
        const d = tri.closestPointToSegment(seg, _vA, _vB);
        if (d < radius) {
          _dir.copy(_vB).sub(_vA);
          const len = _dir.length();
          if (len > EPS) _dir.multiplyScalar(1 / len);
          else _dir.set(0, 1, 0);
          if (step && _dir.y < step.maxSlopeCos) {
            const triTop = Math.max(tri.a.y, tri.b.y, tri.c.y);
            if (triTop <= step.feetY + step.stepHeight + EPS) return;
          }
          const depth = radius - d;
          seg.start.addScaledVector(_dir, depth);
          seg.end.addScaledVector(_dir, depth);
          if (_dir.y > bestNormalY) bestNormalY = _dir.y;
        }
      },
    });
  }
  return bestNormalY;
}

// Nearest downward hit across every collider, with a manually-computed face normal (the collision
// meshes carry no NORMAL attribute). Returns { distance, point, normalY } or null.
function raycastDown(origin, maxDist, colliders) {
  _ray.origin.copy(origin);
  _ray.direction.set(0, -1, 0);
  let best = null;
  for (let ci = 0; ci < colliders.length; ci++) {
    const geo = colliders[ci].geometry;
    if (!geo || !geo.boundsTree) continue;
    const hit = geo.boundsTree.raycastFirst(_ray, 2 /* THREE.DoubleSide */, 0, maxDist);
    if (hit && (!best || hit.distance < best.hit.distance)) best = { hit, geo };
  }
  if (!best) return null;
  const { hit, geo } = best;
  const pos = geo.attributes.position, idx = geo.index;
  const fi = hit.faceIndex;
  let normalY = 1;
  if (idx) {
    const a = idx.getX(fi * 3), b = idx.getX(fi * 3 + 1), c = idx.getX(fi * 3 + 2);
    _triA.fromBufferAttribute(pos, a); _triB.fromBufferAttribute(pos, b); _triC.fromBufferAttribute(pos, c);
    _edge1.copy(_triB).sub(_triA); _edge2.copy(_triC).sub(_triA);
    _normal.crossVectors(_edge1, _edge2).normalize();
    normalY = Math.abs(_normal.y);
  }
  return { distance: hit.distance, point: hit.point, normalY };
}

export class CharacterController {
  constructor({ radius = CAPSULE.radius, height = CAPSULE.height, gravity = -22, stepHeight = 0.45, maxSlopeDeg = 50, jumpSpeed = 8 } = {}) {
    this.radius = radius;
    this.height = height;
    this.gravity = gravity;
    this.stepHeight = stepHeight;
    this.maxSlopeDeg = maxSlopeDeg;
    this.maxSlopeCos = Math.cos((maxSlopeDeg * Math.PI) / 180);
    this.jumpSpeed = jumpSpeed;
  }

  // state: { position: Vector3, velocity: Vector3, onGround: bool }
  // input: { move: Vector3 (desired horizontal velocity, m/s; .y ignored), jump: bool }
  // getColliders(): () => THREE.Mesh[] with .geometry.boundsTree + .geometry.boundingBox, world space
  step(state, input, dt, getColliders) {
    if (dt <= 0) return;
    const colliders = getColliders();
    const { position, velocity } = state;

    _move.set(input.move?.x || 0, 0, input.move?.z || 0);
    const horizSpeed = _move.length();
    const vertSpeed = Math.abs(velocity.y) + Math.abs(this.gravity * dt);
    const maxSpeed = Math.max(horizSpeed, vertSpeed, this.jumpSpeed);
    // sub-step so sprint (or a big single dt) never tunnels through a wall thinner than ~0.8*radius
    const steps = Math.max(1, Math.ceil((maxSpeed * dt) / (this.radius * 0.8)));
    const dtSub = dt / steps;
    for (let i = 0; i < steps; i++) this._substep(state, input, dtSub, colliders);
  }

  _substep(state, input, dt, colliders) {
    const { position, velocity } = state;
    const wasOnGround = state.onGround;
    const noMove = (_move.x === 0 && _move.z === 0);
    const startX = position.x, startZ = position.z;

    // gravity (tentative; a ground contact below will zero this back out)
    velocity.y += this.gravity * dt;

    // jump: only takes effect the instant you're grounded and jump is pressed, same as before
    if (input.jump && wasOnGround) {
      velocity.y = this.jumpSpeed;
      state.onGround = false;
    }

    // ---- 1. horizontal move, resolved with a step-raised capsule ----
    // The segment's bottom hemisphere is lifted by stepHeight, so geometry below that (a curb, a
    // stair) is invisible to this pass and never blocks horizontal motion; the ground-snap pass
    // below settles the character back down onto it afterwards. This is what makes stepping onto a
    // low ledge instant and jitter-free instead of "bump into the lip, then slowly get pushed up".
    position.x += _move.x * dt;
    position.z += _move.z * dt;
    {
      const feetY = position.y - this.height;
      const bottomY = feetY + this.radius + this.stepHeight;
      const topY = position.y - this.radius;
      if (bottomY < topY) {
        _seg.start.set(position.x, bottomY, position.z);
        _seg.end.set(position.x, topY, position.z);
        depenetrate(_seg, this.radius, colliders);
        position.x = _seg.start.x;
        position.z = _seg.start.z;
      }
    }

    // ---- 2. vertical move (gravity / jump) ----
    position.y += velocity.y * dt;

    // ---- 3. full-height depenetration: walls, ceiling, and resting/ramps - the full belly, down to
    // feetY + radius (not raised), so a flat floor or a <=maxSlopeDeg ramp still gets a direct push
    // (that's what lifts you smoothly up a ramp, and what sets bestNormalY for grounding below). The
    // `step` arg tells depenetrate() to ignore a short non-walkable lip (see its comment above) so a
    // climbable curb/threshold doesn't get caught by the belly the instant pass 1 lets you over it.
    let bestNormalY;
    {
      const feetY = position.y - this.height;
      _seg.start.set(position.x, feetY + this.radius, position.z);
      _seg.end.set(position.x, position.y - this.radius, position.z);
      const before = _seg.start.y;
      // Add 1-frame gravity sag tolerance (0.5 * |gravity| * dt^2 ~ 0.006m) so steps of height == stepHeight are not blocked
      _stepCtx.feetY = feetY;
      _stepCtx.stepHeight = this.stepHeight + 0.015;
      _stepCtx.maxSlopeCos = this.maxSlopeCos;
      bestNormalY = depenetrate(_seg, this.radius, colliders, _stepCtx);
      const dy = _seg.start.y - before;
      position.x = _seg.start.x;
      position.z = _seg.start.z;
      position.y += dy;
      if (dy < -EPS && velocity.y > 0) velocity.y = 0;   // bonked a ceiling
    }

    let grounded = bestNormalY > -Infinity && bestNormalY >= this.maxSlopeCos;

    // ---- 4. ground snap: only a short reach (<=stepHeight), only while not actively jumping up ----
    // Keeps contact on the way down stairs/slopes (each individual step is far smaller than a frame
    // of freefall would otherwise cover) and climbs up onto a curb pass 3 just stepped over (the
    // ignored-lip case above leaves pass 3 without a floor contact there) - without ever snapping
    // across a real drop, and without bunny-hopping, since a grounded step always re-zeroes
    // velocity.y before the next one begins. `drop` > 0 means the surface is below current feet
    // (move down to it); < 0 means it's above within reach (climb up to it).
    if (velocity.y <= 0) {
      const feetY = position.y - this.height;
      const rayLift = Math.max(this.radius, this.stepHeight) + 0.05;
      _rayOrigin.set(position.x, feetY + rayLift, position.z);
      const hit = raycastDown(_rayOrigin, rayLift + this.stepHeight + 0.05, colliders);
      if (hit && hit.normalY >= this.maxSlopeCos) {
        const drop = hit.distance - rayLift;
        const maxDrop = this.stepHeight + 0.015;
        if ((!grounded && Math.abs(drop) <= maxDrop) || (grounded && drop < -EPS && -drop <= maxDrop)) {
          position.y -= drop;
          grounded = true;
        }
      }
    }

    state.onGround = grounded;
    if (grounded) velocity.y = 0;
    if (noMove && wasOnGround && grounded && !input.jump) {
      position.x = startX;
      position.z = startZ;
    }
  }
}
