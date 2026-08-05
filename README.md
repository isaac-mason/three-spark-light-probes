# three-spark-light-probes

A minimal, visual-only example of **baking a volume of irradiance light probes from a
Gaussian splat offline, then using it to light ordinary meshes at runtime**, with
[Spark](https://github.com/sparkjsdev/spark) and [three.js](https://threejs.org).

Gaussian splats are self-lit: they already contain the scene's captured lighting and
ignore three.js lights. So a normal `MeshStandardMaterial` object dropped into a splat
scene looks pasted-on, because nothing in the environment lights it. Light probes fix
that. We capture the splat's lighting into a dense grid of spherical-harmonic probes
ahead of time, pack them into a 3D texture, and at runtime sample that texture in a
shader by world position. Objects pick up the local colour of the scene, and the light
even varies across each surface.

The demo is a zero-g flythrough of the "blue space" scene (`assets/blue_space.spz`)
with white debris boxes drifting through it, each lit by the baked probe volume.

### Two forms of the same splat

- The **offline bake** reads the source **`.spz`** (`assets/blue_space.spz`) loaded
  whole (`nonLod: true`), so every splat is resident before capture.
- The **runtime** streams a **LOD-paged `.rad`** (`public/blue_space-lod.rad`, built
  from the `.spz` by `pnpm build:lod`) so the scene loads progressively instead of
  downloading the whole file up front.

## How it works

**Offline bake (`pnpm bake:probes`, writes `public/light-probes.json`)**

1. Auto-fit an axis-aligned box to the splat from *occupancy*: bin every splat center
   into a coarse voxel grid (`PROBE_BOUNDS_CELL`) and fit the box to voxels holding at
   least `PROBE_BOUNDS_MIN_COUNT` splats, then inset by `PROBE_BOX_INSET`. Splat scenes
   carry stray "floater" splats (sky, specks) that would blow a raw min/max box up many
   times past the room; an occupancy fit rejects them without cropping real geometry.
2. Lay out a **dense** regular grid across the box at `PROBE_SPACING` and capture
   **every** cell. Unlike a sparse point set, a 3D-texture volume cannot ship holes, so
   there is no lighting cull: a cell inside geometry just captures dark.
3. At each cell, render the splat to the six cube faces and project them to an order-2
   SH irradiance probe (`src/light-probes.ts`, via three's `LightProbeGenerator`).
   `PROBE_INTENSITY` and `PROBE_SATURATION` are baked straight into the coefficients.
4. Pack the grid of probes into a 3D-texture atlas (9 SH coefficients across 7 RGBA
   sub-volumes, padded so hardware trilinear filtering does not bleed across a
   boundary) and serialize it, plus a header, to `light-probes.json` (base64 float
   atlas). A separate splat-density pass (`PROBE_DENSITY_*`, `PROBE_SURFACE_*`) picks
   "open spots near geometry" and ships them as debris spawn points - this no longer
   gates lighting, only where the boxes appear.

The bake runs the page `bake.html` (`src/bake.ts`) in **real, headed Google Chrome**,
driven by `scripts/bake-probes.mjs`. Spark renders splats through WebGL2, and headless
Chromium / SwiftShader render them faithlessly, so a real GPU is required. Each cube
face is rendered to the canvas and read back (the reliable path for Spark), with real
frames yielded between renders so Spark's async sort catches up.

**Runtime (`src/index.ts`)**

1. Stream the LOD `.rad` (`paged: true`) and load `light-probes.json` into a
   `Data3DTexture`.
2. Debris boxes use a `MeshStandardMaterial` whose shader is extended (via
   `onBeforeCompile`) to sample the SH atlas at each fragment's world position and add
   the irradiance - a self-contained probe volume, with no dependency on three's own
   light-probe features. The boxes float under a physics sim and collide with the
   ship's collision mesh.
3. Splats ignore the probe volume (they are self-lit), so only the meshes react.

## Relationship to three.js and Spark

The texture format and SH evaluation are an effective fork of three.js r185's
`LightProbeGrid` addon and its core `lightprobes_pars_fragment` shader chunk: the atlas
layout (9 SH coefficients across 7 padded RGBA sub-volumes) and the irradiance eval are
cribbed from it. But we deliberately vendor **both** halves - the packer and the sampling
GLSL - into `src/light-probes.ts` and inject the shader ourselves, so that:

- a three.js upgrade cannot silently change the packing and break the committed atlas, and
- it works without three's r185 light-probe-grid feature or its WebGL renderer wiring.

We also do **not** use three's `LightProbeGrid.bake()`. It captures each probe with a
`CubeCamera` into an offscreen cube render target, and Spark does not draw splats there:
Spark only composites splats when its own internal draw-override is set, which the vanilla
`CubeCamera` path never does, so the offscreen faces come back black or only partly filled
(Spark's own `renderCubeMap` hit the same wall for us). The reliable path is to render each
cube face to the on-screen canvas and read it back with `gl.readPixels`, which is what the
bake does - and the reason the bake must run in real, headed Chrome.

## Controls

Zero-g flythrough (desktop):

- **click**: lock the pointer / look around
- **W A S D**: thrust (camera-relative); **Space**: up; **Shift** or **Ctrl**: down
- **click** (while locked): shoot a debris box along the view
- **`` ` ``** (backtick): open the debug panel - fps / position / splat / probe-cell
  readout, a **light probes** checkbox (draws one SH-shaded sphere per baked cell so you
  can see the captured lighting field), a **collider debug** checkbox, and a **lod
  scale** slider.

On touch devices the camera stays put and a **tap** fires a box toward the touched point.

## Run it

```bash
pnpm install
pnpm build:lod assets/blue_space.spz   # build public/blue_space-lod.rad (needs Rust/cargo)
pnpm dev            # open the app (uses the committed light-probes.json)
```

`public/blue_space-lod.rad` is committed, so you can skip `build:lod` if you just want
to run the app. Rebuild it only when the source splat changes; it shallow-clones Spark's
source into a gitignored `vendor/` and runs its `build-lod` Rust tool.

Re-bake the probes whenever you change the splat or the `PROBE_*` grid config in
`src/scene.ts`:

```bash
pnpm bake:probes    # drives bake.html in real Chrome, writes public/light-probes.json
```

This requires Google Chrome installed (Playwright uses the `chrome` channel). The bake
also writes `env-capture.png`, the raw six-face capture at a central probe, so you can
eyeball exactly what Spark captured.

> Note: the bake renders the whole splat once per cube face per cell, so a dense grid
> over a many-million-splat scene is slow. `PROBE_SPACING` is currently set to a coarse
> stopgap for that reason (see the comment in `src/scene.ts`). Baking against a decimated
> low-LOD splat is the way back to a fine grid at speed.

## Tuning (`src/scene.ts`)

| Constant | Effect |
| --- | --- |
| `PROBE_SPACING` | Grid resolution (metres between cells). Denser means finer GI, a bigger atlas, and a slower bake. |
| `PROBE_BOUNDS_CELL` | Voxel size (m) of the occupancy grid used to fit the probe box. |
| `PROBE_BOUNDS_MIN_COUNT` | Min splats in a voxel for it to count as real geometry when fitting the box. Raise it if the box overshoots the room (floaters); lower it if it clips real geometry. |
| `PROBE_BOX_INSET` | Metres to pull the grid in from the fitted box, so probes sit inside the room. |
| `PROBE_INTENSITY` | How strongly the volume lights the meshes (raw irradiance is dim). Baked into the atlas - change it, then re-bake. |
| `PROBE_SATURATION` | Chroma boost baked into the atlas (a diffuse probe washes colour toward grey; >1 brings it back). Baked in - change it, then re-bake. |
| `PROBE_DENSITY_RADIUS` / `PROBE_DENSITY_MIN` / `PROBE_SURFACE_CELL` / `PROBE_SURFACE_MIN` | The splat-proximity cull - now only picks debris **spawn** points (open spots near geometry), not what gets lit. |

## Using a different splat

1. Drop your source splat in `assets/` and point `SPLAT_BAKE_URL` at it (any format
   Spark reads: `.spz`, `.ply`, `.splat`, `.ksplat`, ...).
2. `pnpm build:lod <path>` to produce the runtime `.rad` in `public/`, and update
   `SPLAT_URL` to its name.
3. `pnpm bake:probes`. The probe box auto-fits to the new splat. If the fitted box
   overshoots (too many floaters) or clips the room, nudge `PROBE_BOUNDS_MIN_COUNT` or
   `PROBE_BOX_INSET`; the bake logs the fitted box and cell count.

You will also want a collision mesh for the new scene (`public/*.collider.glb`, pointed
at by `COLLIDER_URL`) if you want the debris to bounce off it.

## Layout

```
assets/
  blue_space.spz          source splat: read by the bake, input to build:lod (not served in prod)
public/
  blue_space-lod.rad      LOD-paged runtime splat (built by build:lod)
  blue_space.collider.glb collision mesh for the physics world
  light-probes.json       the baked probe volume: atlas + header (written by bake:probes)
src/
  scene.ts         scene-specific config (asset URLs, grid bounds, tuning)
  light-probes.ts  the whole probe volume: pack/unpack, the sampling material, the offline bake
  bake.ts          offline bake harness page (bake.html)
  index.ts         runtime app: stream splat, load the volume, light + simulate the debris
  physics.ts       the debris + player physics world (crashcat)
  collider.ts      loads the collision mesh (.glb) into the physics world
  controls.ts      zero-g player: pointer-lock look + WASD/Space/Ctrl thrust + click shoot
  debug.ts         backtick debug panel (readout + probe/collider toggles + lod slider)
  performance.ts   runtime LOD-budget knob
scripts/
  bake-probes.mjs  drives bake.html in real headed Chrome, writes the JSON
  build-lod.sh     builds the runtime .rad from the source .spz (Spark's Rust tool)
```
