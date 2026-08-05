import { type BodyId, rigidBody } from 'crashcat';
import * as THREE from 'three';

import type { Physics } from './physics';
import { CAMERA_POSITION, CAMERA_TARGET, LOOK_SENSITIVITY, THRUST_ACCEL } from './scene';

const PITCH_LIMIT = Math.PI / 2 - 0.05; // stop just short of straight up/down

export type ZeroGControls = {
    camera: THREE.PerspectiveCamera;
    physics: Physics;
    playerBodyId: BodyId;
    /** Is the pointer locked (mouse driving the look)? */
    locked: boolean;
    yaw: number;
    pitch: number;
    input: { forward: boolean; backward: boolean; left: boolean; right: boolean; up: boolean; down: boolean };
    /** Fired on a click while the pointer is locked - index.ts spawns a box (shoot). Set
     *  after the state exists (the handler needs the scene + debris list). */
    onShoot: (() => void) | null;
};

// Initial look angles pointing CAMERA_POSITION -> CAMERA_TARGET (see scene.ts).
function initialAngles(): { yaw: number; pitch: number } {
    const dx = CAMERA_TARGET.x - CAMERA_POSITION.x;
    const dy = CAMERA_TARGET.y - CAMERA_POSITION.y;
    const dz = CAMERA_TARGET.z - CAMERA_POSITION.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    return { yaw: Math.atan2(-dx, -dz), pitch: Math.asin(Math.max(-1, Math.min(1, dy / len))) };
}

// Movement keys -> input flags. event.code so it's keyboard-layout independent. Space is
// up; Shift or Ctrl is down (both bound so either works).
const KEY_TO_INPUT: Record<string, keyof ZeroGControls['input']> = {
    KeyW: 'forward',
    KeyS: 'backward',
    KeyA: 'left',
    KeyD: 'right',
    Space: 'up',
    ShiftLeft: 'down',
    ShiftRight: 'down',
    ControlLeft: 'down',
    ControlRight: 'down',
};

// Reused scratch vectors.
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _accel = new THREE.Vector3();
const _WORLD_UP = new THREE.Vector3(0, 1, 0);

export function initZeroGControls(
    camera: THREE.PerspectiveCamera,
    domElement: HTMLElement,
    physics: Physics,
    playerBodyId: BodyId,
): ZeroGControls {
    const { yaw, pitch } = initialAngles();
    const controls: ZeroGControls = {
        camera,
        physics,
        playerBodyId,
        locked: false,
        yaw,
        pitch,
        input: { forward: false, backward: false, left: false, right: false, up: false, down: false },
        onShoot: null,
    };

    // A minimal center dot to aim your shots while the cursor is hidden (pointer lock).
    // Not the speed HUD - just an aim reticle, shown only while locked.
    const reticle = document.createElement('div');
    reticle.style.cssText = [
        'position:fixed',
        'left:50%',
        'top:50%',
        'width:6px',
        'height:6px',
        'margin:-3px 0 0 -3px',
        'border-radius:50%',
        'background:rgba(255,255,255,0.85)',
        'box-shadow:0 0 2px rgba(0,0,0,0.8)',
        'pointer-events:none',
        'display:none',
        'z-index:20',
    ].join(';');
    document.body.appendChild(reticle);

    window.addEventListener('keydown', (e) => {
        const key = KEY_TO_INPUT[e.code];
        if (key) {
            controls.input[key] = true;
            e.preventDefault(); // stop Space/arrows scrolling the page
        }
    });
    window.addEventListener('keyup', (e) => {
        const key = KEY_TO_INPUT[e.code];
        if (key) controls.input[key] = false;
    });

    // First click locks the pointer; subsequent clicks (while locked) shoot a new box.
    domElement.addEventListener('mousedown', () => {
        if (!controls.locked) {
            domElement.requestPointerLock();
            return;
        }
        controls.onShoot?.();
    });

    document.addEventListener('pointerlockchange', () => {
        controls.locked = document.pointerLockElement === domElement;
        reticle.style.display = controls.locked ? 'block' : 'none';
    });

    document.addEventListener('mousemove', (e) => {
        if (!controls.locked) return;
        controls.yaw -= e.movementX * LOOK_SENSITIVITY;
        controls.pitch -= e.movementY * LOOK_SENSITIVITY;
        controls.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, controls.pitch));
    });

    return controls;
}

// Pre-physics-step: orient the camera from the look angles, thrust the player body along
// the view/world axes, and servo any held box toward the hold point in front of the view.
export function updateZeroGControls(controls: ZeroGControls, dt: number): void {
    const { camera, input } = controls;
    camera.quaternion.setFromEuler(new THREE.Euler(controls.pitch, controls.yaw, 0, 'YXZ'));

    // Thrust axes: forward/right follow the view (so looking up + W thrusts up - true
    // 6DOF); up/down are world-vertical for a stable ascent/descent.
    camera.getWorldDirection(_fwd);
    _right.crossVectors(_fwd, _WORLD_UP).normalize();
    _accel.set(0, 0, 0);
    if (input.forward) _accel.add(_fwd);
    if (input.backward) _accel.sub(_fwd);
    if (input.right) _accel.add(_right);
    if (input.left) _accel.sub(_right);
    if (input.up) _accel.add(_WORLD_UP);
    if (input.down) _accel.sub(_WORLD_UP);

    const body = rigidBody.get(controls.physics.world, controls.playerBodyId);
    if (body && _accel.lengthSq() > 0) {
        _accel.normalize().multiplyScalar(THRUST_ACCEL * dt);
        rigidBody.addLinearVelocity(controls.physics.world, body, [_accel.x, _accel.y, _accel.z]);
    }
}

// Post-physics-step: snap the camera to the player body's new position. Orientation is
// the mouse look (set above), so we only copy position here.
export function syncZeroGCamera(controls: ZeroGControls): void {
    const body = rigidBody.get(controls.physics.world, controls.playerBodyId);
    if (body) controls.camera.position.set(body.position[0], body.position[1], body.position[2]);
}
