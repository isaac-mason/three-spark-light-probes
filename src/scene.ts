import type { Vec3 } from 'mathcat';
import * as THREE from 'three';

// Everything specific to THIS scene lives here, so pointing the example at a
// different splat is a one-file edit: swap SPLAT_URL, then retune the probe-grid
// bounds to your world and re-bake (pnpm bake:probes).

// --- Assets ---
// BASE_URL is '/' in dev and '/<repo>/' for the GitHub Pages build (vite.config.ts),
// so these resolve whether served from the domain root or a project subpath.
//
// Two forms of the same splat, for two different jobs:
//  - Runtime streams the LOD-paged .rad from public/ (built by `pnpm build:lod`).
//  - The offline bake reads the source .spz WHOLE (non-paged) so every splat is
//    resident before capture - it fetches straight from assets/ (dev-server only;
//    assets/ isn't part of the production build, and the bake only runs in dev).
const BASE = import.meta.env.BASE_URL;
export const SPLAT_URL = `${BASE}blue_space-lod.rad`;
export const SPLAT_BAKE_URL = `${BASE}assets/blue_space.spz`;
export const PROBE_URL = `${BASE}light-probes.json`;
// Triangle-mesh collision geometry for the splat scene, loaded into the physics world
// (see physics.ts / collider.ts). Baked from the splat offline; served from public/.
export const COLLIDER_URL = `${BASE}blue_space.collider.glb`;

// --- Camera framing (world-space) - the zero-g player (see controls.ts) spawns at
// CAMERA_POSITION and initially faces CAMERA_TARGET; from there you thrust around the
// ship freely. ---
export const CAMERA_POSITION = new THREE.Vector3(4.5, 1.5, 0);
export const CAMERA_TARGET = new THREE.Vector3(-1.3, 1.5, 0);

// --- Light-probe VOLUME (baked offline: pnpm bake:probes) ---
// A DENSE axis-aligned grid of order-2 SH irradiance probes, packed into a 3D texture and
// sampled per-fragment by world position at runtime (see light-probes.ts) - so
// lighting varies both across the room AND across each lit surface. The box is auto-fit to
// the splat at bake time from OCCUPANCY, not a per-axis percentile: splat scenes carry stray
// "floater" splats (sky, specks) AND are often lopsided, so a percentile knife over-includes
// floaters on the dense side and crops real geometry on the sparse side. Instead we voxelize
// the splat centres and fit the box to voxels holding >= PROBE_BOUNDS_MIN_COUNT splats (see
// occupancyBounds), then inset. EVERY cell is captured (a volume can't have holes; a cell
// inside geometry just captures dark) - unlike the old approach, there's no lighting cull.
// NOTE: 1.2m is a STOPGAP. At 0.8m this scene is 34x7x21 ~ 5000 cells, and the canvas
// capture (6 renders x 11M splats per probe) can't finish that in a sane time. 1.2m ~ 1600
// cells -> a correct, finishable bake. To go back to a fine grid, bake against a decimated
// (low-LOD) splat set instead - irradiance is low-freq, so ~1-2M splats give near-identical
// probes at ~10x the speed.
export const PROBE_SPACING = 1.2; // metres between cells on every axis -> grid resolution (denser = finer GI, bigger atlas, slower bake)
// Voxel size (m) for the occupancy grid used to FIT the probe box. Coarser than the
// density-cull grid is fine - bounds need no detail, and bigger voxels accumulate more
// splats so the count threshold is stabler. ~2x PROBE_SPACING is a sensible start.
export const PROBE_BOUNDS_CELL = 0.3;
// Minimum splats in a bounds voxel for it to count as "real geometry" when fitting the
// box. Below this a voxel is treated as floaters/noise and excluded, so the box hugs the
// actual ship. Too low re-includes floater clusters (box overshoots); too high crops
// sparsely-sampled real geometry. The bake logs the occupied-voxel count distribution so
// you can calibrate it against a run.
export const PROBE_BOUNDS_MIN_COUNT = 20;
// Metres to pull the grid in from the fitted box on every side, so probes sit inside
// the room rather than on the outer shell of splats. 0 = flush to the box.
export const PROBE_BOX_INSET = 0.1;

// --- Splat-aware culling - now DEBRIS-SEEDING ONLY (see filterProbesBySplatProximity) ---
// The light volume is DENSE (every cell baked), so this no longer gates lighting. It only
// picks which cells are "open spots near real geometry" for scattering the debris boxes, so
// they appear in the room rather than inside walls or floating in dead void. We bin every
// splat center into a coarse voxel occupancy grid, then keep cells by local splat DENSITY -
// not distance to the single nearest splat, which a lone floater would satisfy.
//
// Voxel size (m) for the occupancy grid. Smaller = finer density/distance resolution
// but more memory/time. ~half PROBE_DENSITY_RADIUS is a good balance.
export const PROBE_SURFACE_CELL = 0.15;
// Radius (m) the local density is measured over. Roughly "how far around a probe do
// we look for surfaces". Too small and thin/distant geometry reads as empty; too big
// and everything looks dense. ~the probe spacing is a sensible start.
export const PROBE_DENSITY_RADIUS = 0.6;
// Minimum fraction (0..1) of voxels within PROBE_DENSITY_RADIUS that must contain
// splats for a probe to survive. This is THE knob for "how sparse is too sparse":
// raise it to prune more aggressively (keep only probes hugging solid geometry),
// lower it to keep probes in emptier spots. The bake logs the density distribution
// so you can calibrate it against a run.
export const PROBE_DENSITY_MIN = 0.04;
// Drop a probe if the nearest splat is CLOSER than this (m): it's jammed against or
// buried inside a surface and would mostly capture black. 0 disables the near cull.
export const PROBE_SURFACE_MIN = 0.1;

// Multiplier on the probe contribution to the demo meshes. Raw diffuse irradiance is
// fairly dim, so >1 makes the scene's local colour read on them. BAKED INTO the atlas SH
// at bake time (the volume shader has no runtime multiplier) - change this, then re-bake.
export const PROBE_INTENSITY = 4.0;

// Saturation boost baked into every probe (see saturateSphericalHarmonics). A
// diffuse probe integrates the whole hemisphere, averaging localized coloured light
// (the boiler's fire glow, cool ambient) toward grey; >1 amplifies the captured
// chroma so it reads. 1 = raw, ~2 = punchy. Change this, then re-bake.
export const PROBE_SATURATION = 2.0;

// --- Fill lighting for the demo meshes (splats are self-lit and ignore three
// lights, so these only touch the MeshStandardMaterial probes). Kept low so the
// baked probe's coloured, position-varying light carries the look rather than a
// flat wash. ---
export const AMBIENT_INTENSITY = 0.15;
export const HEMI_INTENSITY = 0.15;

// --- Floating debris (see physics.ts) ---
// White MeshStandardMaterial boxes scattered through the ship - each floats under the
// physics world, collides with the ship + the player + each other, and is lit by the baked
// probe volume sampled per-fragment at its world position (see light-probes.ts). They're
// seeded at random probe-grid points (which already sit in open space near surfaces),
// so exploring the ship keeps revealing new probe-lit boxes catching the local colour.
export const DEBRIS_COUNT = 28; // boxes scattered across the ship
export const DEBRIS_ANCHOR = new THREE.Vector3(-2.0, 1.5, 0.3); // fallback cluster centre if the probe grid is missing
export const DEBRIS_SPREAD = 0.35; // metres: scatter radius for the fallback cluster
export const DEBRIS_MIN_SIZE = 0.1; // box edge length range (m) - sizes randomised per box
export const DEBRIS_MAX_SIZE = 0.22;
export const DEBRIS_DRIFT = 0.2; // m/s: initial random velocity magnitude (gentle float)
export const DEBRIS_SPIN = 0.5; // rad/s: initial random tumble magnitude

// --- Zero-g player + controls (see physics.ts / controls.ts) ---
export const PLAYER_RADIUS = 0.3; // collision sphere for the player body
export const PLAYER_DAMPING = 1.6; // linear damping - you coast then slow (terminal speed ~ THRUST_ACCEL / this)
export const THRUST_ACCEL = 11; // m/s^2 added along the thrust direction while a key is held
export const LOOK_SENSITIVITY = 0.0022; // radians of look per pixel of mouse movement
export const SHOOT_SPEED = 7; // m/s: speed a fresh debris box is fired at when you click

// --- Physics ---
// Zero gravity so everything floats: debris and the player drift on their own momentum
// and bounce off the ship collider. Nudge Y negative for a slow "settling" drift.
export const GRAVITY: Vec3 = [0, 0, 0];
