import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { rigidBody } from 'crashcat';
import * as THREE from 'three';

import { loadColliderGLB } from './collider';
import { initZeroGControls, syncZeroGCamera, updateZeroGControls, type ZeroGControls } from './controls';
import { attachProbeGizmos, buildColliderDebug, createDebugOverlay, updateDebugOverlay } from './debug';
import { deserializeProbeGrid, type ProbeGrid, sampleProbeGrid } from './light-probes';
import { applyPerformance, initPerformance } from './performance';
import {
    createPlayer,
    createSplatCollider,
    type Debris,
    initPhysics,
    shootDebris,
    spawnDebris,
    spawnScatteredDebris,
    updatePhysics,
} from './physics';
import { buildProbeGizmos } from './probe-debug';
import { applyProbeSH, createProbeLitMaterial, type ProbeLitMaterial } from './probe-material';
import {
    AMBIENT_INTENSITY,
    CAMERA_POSITION,
    CAMERA_TARGET,
    COLLIDER_URL,
    DEBRIS_ANCHOR,
    DEBRIS_COUNT,
    HEMI_INTENSITY,
    PROBE_INTENSITY,
    PROBE_URL,
    SPLAT_URL,
} from './scene';
import './style.css';

// One white mesh paired with its physics body (see physics.ts) and its own probe-lit
// material. Each frame we copy the body's transform onto the mesh AND sample the baked
// grid at the mesh's own position into its material's SH uniform — so every box is lit
// by the local scene colour it is actually floating in (per-mesh, not one shared probe).
type DebrisMesh = { mesh: THREE.Mesh; body: Debris; material: ProbeLitMaterial };

// Build a mesh per spawned body, sized to the body's box half-extents, each with its own
// per-mesh probe material. Returns the mesh↔body pairs to sync + light each frame.
function createDebrisMeshes(scene: THREE.Scene, debris: Debris[]): DebrisMesh[] {
    return debris.map((body) => {
        const [hx, hy, hz] = body.halfExtents;
        const material = createProbeLitMaterial();
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2), material);
        scene.add(mesh);
        return { mesh, body, material };
    });
}

function init() {
    const scene = new THREE.Scene();

    // Low neutral fill so the debris boxes' shadowed sides don't go fully black. Each
    // box's own per-mesh probe (see probe-material.ts) is the main, colourful,
    // position-varying light. Splats are self-lit and ignore all three of these — they
    // only touch the debris meshes.
    scene.add(new THREE.AmbientLight(0xffffff, AMBIENT_INTENSITY));
    scene.add(new THREE.HemisphereLight(0xbfd4ff, 0x2a1c12, HEMI_INTENSITY));

    const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.05, 1000);
    camera.position.copy(CAMERA_POSITION);

    // antialias: false is recommended for Spark — MSAA doesn't help splats and costs perf.
    const renderer = new THREE.WebGLRenderer({ antialias: false });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(window.devicePixelRatio);
    const app = document.querySelector<HTMLDivElement>('#app') ?? document.body;
    app.appendChild(renderer.domElement);

    // SparkRenderer drives splat sorting and LOD streaming/updates for the .rad file.
    // Widen the LOD foveation cone so splats near the screen corners stay full-res
    // (defaults: coneFov0 90, coneFov 120, coneFoveate 0.4).
    const spark = new SparkRenderer({ renderer, coneFov0: 120, coneFov: 160, coneFoveate: 0.5 });
    scene.add(spark);

    // paged: true is REQUIRED for a .rad (LOD-paged) asset — Spark streams only the
    // LOD chunks it needs via HTTP Range requests instead of downloading the whole
    // file up front. `splat.initialized` then resolves early (wired up, not fully
    // downloaded); the render loop streams pages in over the next frames.
    const splat = new SplatMesh({ url: encodeURI(SPLAT_URL), paged: true });
    scene.add(splat);

    // Touch devices (coarse primary pointer) can't do pointer-lock look or WASD thrust, so
    // there we keep the camera stationary and let a tap fire a box at the touched point.
    const isTouch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

    // Runtime perf/quality settings (LOD budget); the debug panel's slider tweaks these.
    const perf = initPerformance();

    // Debug panel (backtick `): readouts + a probe-gizmo toggle + the LOD slider.
    const debug = createDebugOverlay(perf, isTouch);

    // The physics world; the splat collider and the debris bodies are added in load().
    const physics = initPhysics();

    // Desktop: a zero-g player sphere at the spawn point, driven by the controls (pointer-
    // lock look + WASD/Space/Ctrl thrust + click shoot); the camera rides it. Touch: no
    // player — the camera sits at the spawn point, aimed at the scene target, and stays put.
    let controls: ZeroGControls | null = null;
    if (isTouch) {
        camera.lookAt(CAMERA_TARGET);
    } else {
        const playerBodyId = createPlayer(physics, [CAMERA_POSITION.x, CAMERA_POSITION.y, CAMERA_POSITION.z]);
        controls = initZeroGControls(camera, renderer.domElement, physics, playerBodyId);
    }

    // Collider debug wireframe lives in the scene (hidden until the panel checkbox
    // flips it on); its geometry is filled once the collider loads (buildColliderDebug).
    scene.add(debug.colliderLines);

    window.addEventListener('resize', () => {
        camera.aspect = window.innerWidth / window.innerHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(window.innerWidth, window.innerHeight);
    });

    const state = {
        scene,
        camera,
        renderer,
        spark,
        splat,
        controls,
        perf,
        debug,
        physics,
        debris: [] as DebrisMesh[],
        probeGrid: null as ProbeGrid | null,
        fps: 60,
    };

    // Wire shooting now that `state` exists (the handler needs the scene + debris list).
    // Desktop: click (while pointer-locked) fires along the view. Touch: tap fires a box
    // toward the touched screen point (the camera doesn't move, so aim is by tap position).
    if (controls) {
        controls.onShoot = () => shootFromCamera(state);
    } else {
        renderer.domElement.addEventListener('pointerdown', (event) => {
            shootFromScreen(state, event.clientX, event.clientY);
        });
    }

    return state;
}

type State = ReturnType<typeof init>;

// Fire a fresh debris box from the camera along `dir` (a unit vector), spawned just ahead
// of the near plane, and add its display mesh to the scene so it's synced + probe-lit.
const _shootDir = new THREE.Vector3();
const _shootOrigin = new THREE.Vector3();

function shoot(state: State, dir: THREE.Vector3): void {
    _shootOrigin.copy(state.camera.position).addScaledVector(dir, 0.6);
    const debris = shootDebris(state.physics, [_shootOrigin.x, _shootOrigin.y, _shootOrigin.z], [dir.x, dir.y, dir.z]);
    state.debris.push(...createDebrisMeshes(state.scene, [debris]));
}

// Desktop: fire along the view direction (from the centre reticle).
function shootFromCamera(state: State): void {
    state.camera.getWorldDirection(_shootDir);
    shoot(state, _shootDir);
}

// Touch: fire toward a screen point — unproject the tap into a ray from the camera. Uses
// the canvas rect so it's correct even if the canvas isn't full-window.
function shootFromScreen(state: State, clientX: number, clientY: number): void {
    const rect = state.renderer.domElement.getBoundingClientRect();
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;
    _shootDir.set(ndcX, ndcY, 0.5).unproject(state.camera).sub(state.camera.position).normalize();
    shoot(state, _shootDir);
}

// Per-frame: copy each body's simulated transform onto its display mesh, and sample the
// baked grid at THAT mesh's position into its own material's SH — so every box is lit by
// the local scene colour it's actually floating in. Returns the cluster centroid (used
// only for the debug readout). Bodies are pooled, so we re-fetch by id, never hold refs.
const _centroid = new THREE.Vector3();
const _sampleProbe = new THREE.LightProbe(); // scratch target for sampleProbeGrid

function syncDebris(state: State): THREE.Vector3 {
    _centroid.set(0, 0, 0);
    let n = 0;
    for (const { mesh, body, material } of state.debris) {
        const rb = rigidBody.get(state.physics.world, body.id);
        if (!rb) continue;
        mesh.position.set(rb.position[0], rb.position[1], rb.position[2]);
        mesh.quaternion.set(rb.quaternion[0], rb.quaternion[1], rb.quaternion[2], rb.quaternion[3]);
        if (state.probeGrid) {
            sampleProbeGrid(state.probeGrid, mesh.position.x, mesh.position.y, mesh.position.z, _sampleProbe);
            applyProbeSH(material, _sampleProbe.sh, PROBE_INTENSITY);
        }
        _centroid.add(mesh.position);
        n++;
    }
    if (n > 0) _centroid.multiplyScalar(1 / n);
    return _centroid;
}

const _sampledColor = new THREE.Color();
const SH_Y00 = 0.28209479; // DC SH coeff -> average radiance colour (for the readout)

function update(state: State, dt: number) {
    // Order matters: thrust the player + servo any held box (pre-step), step the sim so
    // collisions/momentum resolve, move the debris meshes + light each from its own probe
    // (per-mesh, see syncDebris), then snap the camera to the player body's new position.
    // On touch there are no controls — the camera is stationary — so we skip both steps.
    if (state.controls) updateZeroGControls(state.controls, dt);
    updatePhysics(state.physics, dt);
    const centroid = syncDebris(state);
    if (state.controls) syncZeroGCamera(state.controls);

    // Debug readout only: the DC radiance colour at the debris centroid.
    if (state.probeGrid && state.debris.length > 0) {
        sampleProbeGrid(state.probeGrid, centroid.x, centroid.y, centroid.z, _sampleProbe);
    }
    const c0 = _sampleProbe.sh.coefficients[0];
    _sampledColor.setRGB(Math.max(0, c0.x) * SH_Y00, Math.max(0, c0.y) * SH_Y00, Math.max(0, c0.z) * SH_Y00);

    applyPerformance(state.perf, state.spark);
    updateDebugOverlay(state.debug, state.camera, {
        fps: state.fps,
        spark: state.spark,
        probeCount: state.probeGrid?.positions.length ?? 0,
        sampledColor: _sampledColor,
    });
    state.renderer.render(state.scene, state.camera);
}

async function load(state: State) {
    // Wait for the splat to be wired up (with paged streaming this is early — pages
    // stream in over the next frames driven by the render loop).
    await state.splat.initialized;

    // Load the precomputed probe grid (baked offline: pnpm bake:probes). Without it
    // the debris boxes just use the flat fill lights.
    try {
        const res = await fetch(PROBE_URL);
        if (res.ok) {
            state.probeGrid = deserializeProbeGrid(await res.text());
            const gizmos = buildProbeGizmos(state.probeGrid);
            state.scene.add(gizmos);
            attachProbeGizmos(state.debug, gizmos);
            console.log(`probe grid: loaded ${state.probeGrid.positions.length} probes`);
        } else {
            console.warn('no light-probes.json — run `pnpm bake:probes` to create one');
        }
    } catch (err) {
        console.warn('failed to load probe grid:', err);
    }

    // Add the splat scene's collision geometry, then drop the debris in on top of it
    // so the boxes collide with the world instead of drifting through it.
    try {
        const collider = await loadColliderGLB(COLLIDER_URL);
        createSplatCollider(state.physics, collider);
        buildColliderDebug(state.debug, state.physics.world); // fill the (hidden) debug wireframe
        console.log(`collider loaded: ${collider.positions.length / 3} verts, ${collider.indices.length / 3} tris`);
    } catch (err) {
        console.warn('failed to load collider — debris will float without collisions:', err);
    }

    // Scatter debris across the ship at random probe-grid points (open spots near
    // surfaces); if the grid didn't load, fall back to a single cluster at the anchor.
    const debris = state.probeGrid
        ? spawnScatteredDebris(
              state.physics,
              state.probeGrid.positions.map((p) => [p.x, p.y, p.z]),
              DEBRIS_COUNT,
          )
        : spawnDebris(state.physics, [DEBRIS_ANCHOR.x, DEBRIS_ANCHOR.y, DEBRIS_ANCHOR.z], DEBRIS_COUNT);
    state.debris = createDebrisMeshes(state.scene, debris);
    console.log(`spawned ${state.debris.length} debris boxes`);
}

// Fade out + remove the loading overlay once everything's ready.
function hideLoading() {
    const el = document.getElementById('loading');
    if (!el) return;
    el.classList.add('hidden');
    setTimeout(() => el.remove(), 700); // after the CSS fade
}

// `splat.initialized` only means the .rad is wired up — the splats aren't on screen
// until Spark has streamed in the LOD pages, which the render loop drives.
// `spark.activeSplats` climbs from 0 as pages arrive, so we keep the loader up until
// it crosses a fraction of the model total (or a timeout backstop fires).
const SPLAT_READY_FRACTION = 0.8;
const SPLAT_WAIT_TIMEOUT_MS = 10000;
const MAX_DT = 0.1; // clamp dt so a tab-switch can't jump the sim far

async function start() {
    const state = init();
    await load(state);

    let lastTime = performance.now();
    let loaderUp = true;
    const startedAt = performance.now();

    function loop() {
        const now = performance.now();
        const dt = Math.min((now - lastTime) / 1000, MAX_DT);
        lastTime = now;
        if (dt > 0) state.fps += (1 / dt - state.fps) * 0.1; // smoothed fps for the readout
        update(state, dt); // renders the frame, which drives Spark's sort + LOD streaming

        if (loaderUp) {
            const active = state.spark.activeSplats;
            const total = state.splat.numSplats;
            const ready = total > 0 && active >= total * SPLAT_READY_FRACTION;
            if (ready || now - startedAt >= SPLAT_WAIT_TIMEOUT_MS) {
                loaderUp = false;
                console.log(`splats ready: ${active}/${total} active${ready ? '' : ' (timed out)'}`);
                hideLoading();
            }
        }
        requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
}

start();
