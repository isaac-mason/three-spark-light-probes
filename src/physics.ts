import {
    addBroadphaseLayer,
    addObjectLayer,
    type BodyId,
    box,
    createWorld,
    createWorldSettings,
    enableCollision,
    MotionType,
    registerAll,
    rigidBody,
    sphere,
    triangleMesh,
    updateWorld,
    type World,
} from 'crashcat';
import type { Vec3 } from 'mathcat';
import type { Collider } from './collider';
import {
    DEBRIS_DRIFT,
    DEBRIS_MAX_SIZE,
    DEBRIS_MIN_SIZE,
    DEBRIS_SPIN,
    DEBRIS_SPREAD,
    GRAVITY,
    PLAYER_DAMPING,
    PLAYER_RADIUS,
    SHOOT_SPEED,
} from './scene';

// Register all shapes & constraints up front. Simplest during development; swap
// for granular registerShapes/registerConstraints later for better tree-shaking.
registerAll();

const settings = createWorldSettings();

// Near-zero for the floating-debris scene (see scene.ts GRAVITY).
settings.gravity = GRAVITY;

export const BROADPHASE_LAYER_MOVING = addBroadphaseLayer(settings);
export const BROADPHASE_LAYER_NOT_MOVING = addBroadphaseLayer(settings);

export const OBJECT_LAYER_MOVING = addObjectLayer(settings, BROADPHASE_LAYER_MOVING);
export const OBJECT_LAYER_NOT_MOVING = addObjectLayer(settings, BROADPHASE_LAYER_NOT_MOVING);

// Debris + player collide with the static ship (NOT_MOVING) and with each other (MOVING).
enableCollision(settings, OBJECT_LAYER_MOVING, OBJECT_LAYER_NOT_MOVING);
enableCollision(settings, OBJECT_LAYER_MOVING, OBJECT_LAYER_MOVING);

export type Physics = {
    world: World;
    /** The zero-g player body (createPlayer). Held so the view ray can exclude it. */
    playerBodyId: BodyId | null;
};

// A single spawned debris box: its physics body id plus the half-extents used to
// build the matching three.js mesh (see index.ts). Bodies are pooled, so we hold the
// id - never the body reference - and re-fetch with rigidBody.get each frame.
export type Debris = {
    id: BodyId;
    halfExtents: Vec3;
};

export function initPhysics(): Physics {
    const world = createWorld(settings);
    return { world, playerBodyId: null };
}

/**
 * Create the zero-g player: a dynamic collision sphere with linear damping so it coasts
 * then slows. We drive it by adding velocity along the thrust direction (controls.ts)
 * and read back only its position for the camera - its orientation is the mouse look, so
 * we let the body spin freely and ignore it. Collides with the ship and the debris.
 */
export function createPlayer(physics: Physics, position: Vec3): BodyId {
    const body = rigidBody.create(physics.world, {
        shape: sphere.create({ radius: PLAYER_RADIUS }),
        position,
        motionType: MotionType.DYNAMIC,
        objectLayer: OBJECT_LAYER_MOVING,
        linearDamping: PLAYER_DAMPING,
        friction: 0.2,
        restitution: 0.1,
    });
    physics.playerBodyId = body.id;
    return body.id;
}

// Clamp the frame delta so a long pause (e.g. tab refocus) can't blow up the sim.
const MAX_DELTA = 1 / 30;

export function updatePhysics(physics: Physics, dt: number): void {
    updateWorld(physics.world, undefined, Math.min(dt, MAX_DELTA));
}

/**
 * Add the splat scene's collision geometry as a single static triangle-mesh body.
 * Returns the body id - don't hold the body reference, it's pooled (see crashcat README).
 */
export function createSplatCollider(physics: Physics, collider: Collider): BodyId {
    const shape = triangleMesh.create({
        positions: Array.from(collider.positions),
        indices: Array.from(collider.indices),
    });

    const body = rigidBody.create(physics.world, {
        shape,
        motionType: MotionType.STATIC,
        objectLayer: OBJECT_LAYER_NOT_MOVING,
    });

    return body.id;
}

const rand = (min: number, max: number) => min + Math.random() * (max - min);
const randSigned = (mag: number) => rand(-mag, mag);
const randSpin = (): Vec3 => [randSigned(DEBRIS_SPIN), randSigned(DEBRIS_SPIN), randSigned(DEBRIS_SPIN)];

/**
 * Create one dynamic debris box with the given transform and initial motion. Returns the
 * id + half-extents so the caller can build a matching white mesh and sync it each frame.
 */
export function spawnDebrisBox(
    physics: Physics,
    position: Vec3,
    halfExtents: Vec3,
    velocity: Vec3,
    angularVelocity: Vec3,
): Debris {
    const body = rigidBody.create(physics.world, {
        shape: box.create({ halfExtents }),
        position,
        motionType: MotionType.DYNAMIC,
        objectLayer: OBJECT_LAYER_MOVING,
        restitution: 0.4,
        friction: 0.3,
        // Low damping so the initial drift/tumble persists - floating, not falling.
        linearDamping: 0.05,
        angularDamping: 0.05,
    });

    rigidBody.setLinearVelocity(physics.world, body, velocity);
    rigidBody.setAngularVelocity(physics.world, body, angularVelocity);

    return { id: body.id, halfExtents };
}

const randHalfExtents = (): Vec3 => {
    const half = rand(DEBRIS_MIN_SIZE, DEBRIS_MAX_SIZE) / 2;
    return [half, half, half];
};

const gentleDrift = (): Vec3 => [randSigned(DEBRIS_DRIFT), randSigned(DEBRIS_DRIFT), randSigned(DEBRIS_DRIFT)];

/**
 * Spawn a cluster of dynamic box bodies scattered around `anchor` - the fallback used
 * only when the probe grid isn't available to scatter across the ship.
 */
export function spawnDebris(physics: Physics, anchor: Vec3, count: number): Debris[] {
    const debris: Debris[] = [];
    for (let i = 0; i < count; i++) {
        const position: Vec3 = [
            anchor[0] + randSigned(DEBRIS_SPREAD),
            anchor[1] + randSigned(DEBRIS_SPREAD),
            anchor[2] + randSigned(DEBRIS_SPREAD),
        ];
        debris.push(spawnDebrisBox(physics, position, randHalfExtents(), gentleDrift(), randSpin()));
    }
    return debris;
}

/**
 * Scatter `count` debris boxes across the ship by dropping each at a random point drawn
 * from `sites` (the baked probe-grid positions - already filtered to sit in open space
 * near surfaces, so boxes land in reachable spots rather than buried in geometry).
 */
export function spawnScatteredDebris(physics: Physics, sites: Vec3[], count: number): Debris[] {
    const debris: Debris[] = [];
    if (sites.length === 0) return debris;
    for (let i = 0; i < count; i++) {
        const site = sites[Math.floor(Math.random() * sites.length)];
        debris.push(spawnDebrisBox(physics, site, randHalfExtents(), gentleDrift(), randSpin()));
    }
    return debris;
}

/**
 * Fire a single debris box from `origin` along `direction` (a unit vector) at SHOOT_SPEED
 * with a random size and tumble - the click-to-shoot action (controls.ts / index.ts).
 */
export function shootDebris(physics: Physics, origin: Vec3, direction: Vec3): Debris {
    const velocity: Vec3 = [direction[0] * SHOOT_SPEED, direction[1] * SHOOT_SPEED, direction[2] * SHOOT_SPEED];
    return spawnDebrisBox(physics, origin, randHalfExtents(), velocity, randSpin());
}
