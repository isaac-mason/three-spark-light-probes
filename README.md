# three-spark-light-probes

A minimal, visual-only example of **baking a grid of irradiance light probes from a
Gaussian splat offline, then using them to light ordinary meshes at runtime**, with
[Spark](https://github.com/sparkjsdev/spark) and [three.js](https://threejs.org).

Gaussian splats are self-lit: they already contain the scene's captured lighting and
ignore three.js lights. So a normal `MeshStandardMaterial` object dropped into a splat
scene looks pasted-on, because nothing in the environment lights it. Light probes fix
that. We capture the splat's lighting into a grid of spherical-harmonic probes ahead
of time, then at runtime sample the grid wherever the object is and feed that into a
`THREE.LightProbe`. The object picks up the local colour of the scene as it moves.

The splat here is the "blue space" scene (`assets/blue_space.spz`).

### Two forms of the same splat

- The **offline bake** reads the source **`.spz`** (`assets/blue_space.spz`) loaded
  whole (`nonLod: true`), so every splat is resident before capture.
- The **runtime** streams a **LOD-paged `.rad`** (`public/blue_space-lod.rad`, built
  from the `.spz` by `pnpm build:lod`) so the scene loads progressively instead of
  downloading the whole file up front.

## How it works

**Offline bake (`pnpm bake:probes`, writes `public/light-probes.json`)**

1. Auto-fit an axis-aligned box to the splat and lay out a plain lattice of sample
   points across it at `PROBE_SPACING` (`src/scene.ts`). The box comes from *robust*
   bounds: splat scenes carry stray "floater" splats that would blow a true min/max
   box up many times past the room, so the bake trims `PROBE_OUTLIER_TRIM` off each
   axis end and insets by `PROBE_BOX_INSET`.
2. **Cull the lattice by local splat density.** Bin every splat center into a coarse
   voxel occupancy grid, then keep only points with enough geometry around them: the
   fraction of voxels within `PROBE_DENSITY_RADIUS` that contain splats must clear
   `PROBE_DENSITY_MIN` (`src/scene.ts`), and the nearest splat must be no closer than
   `PROBE_SURFACE_MIN` (not jammed inside a surface, which captures black). Density —
   not distance to the single *nearest* splat — is the point: one stray floater is
   enough to satisfy a nearest-splat test, leaving probes stranded in sparse areas, so
   we ask how *much* geometry surrounds a point instead. No collider or navmesh, just
   proximity to the captured geometry. The bake logs the density distribution so you
   can calibrate the threshold.
3. At each surviving point, render the splat to the six cube faces and project them to an
   order-2 SH irradiance probe (`src/light-probes.ts`, via three's
   `LightProbeGenerator`).
4. Serialize every probe's position and 9 SH coefficients to a small JSON file.

The bake runs the page `bake.html` (`src/bake.ts`) in **real, headed Google Chrome**,
driven by `scripts/bake-probes.mjs`. Spark renders splats through WebGL2, and headless
Chromium / SwiftShader render them faithlessly, so a real GPU is required. The `.spz`
is loaded whole (`nonLod: true`) so every splat is resident before capture, and the
capture yields real frames between renders so Spark's async sort catches up.

**Runtime (`src/index.ts`)**

1. Stream the LOD `.rad` (`paged: true`) and load `light-probes.json`.
2. Each frame, `sampleProbeGrid()` blends the nearby probes (compact-support
   inverse-distance weighting, in 3D) into one `THREE.LightProbe` at the demo object's
   position.
3. That probe lights the demo meshes. Splats ignore it, so only the meshes react.

## Controls

- **drag**: orbit the camera
- **WASD**: move the probe-lit object (camera-relative); **Q / E**: down / up
- **`` ` ``** (backtick): open the debug panel, with an fps / camera / splat /
  sampled-rgb readout, a **light probes** checkbox (draws one SH-shaded sphere per
  baked probe so you can see the captured lighting field), and a **lod scale** slider.

## Run it

```bash
pnpm install
pnpm build:lod assets/blue_space.spz   # build public/blue_space-lod.rad (needs Rust/cargo)
pnpm dev            # open the app (uses the committed light-probes.json)
```

`public/blue_space-lod.rad` is committed, so you can skip `build:lod` if you just
want to run the app. Rebuild it only when the source splat changes; it shallow-clones
Spark's source into a gitignored `vendor/` and runs its `build-lod` Rust tool.

Re-bake the probes whenever you change the splat or the `PROBE_*` grid config in
`src/scene.ts`:

```bash
pnpm bake:probes    # drives bake.html in real Chrome, writes public/light-probes.json
```

This requires Google Chrome installed (Playwright uses the `chrome` channel). The bake
also writes `env-capture.png`, the raw six-face capture at a central probe, so you can
eyeball exactly what Spark captured.

## Tuning (`src/scene.ts`)

| Constant | Effect |
| --- | --- |
| `PROBE_SPACING` | Grid density. Denser means more local colour and a slower bake. |
| `PROBE_OUTLIER_TRIM` | Fraction of splats ignored per axis end when fitting the box (drops floaters). Raise it if the fitted box overshoots the room. |
| `PROBE_BOX_INSET` | Metres to pull the grid in from the fitted box, so probes sit inside the room. |
| `PROBE_SURFACE_CELL` | Voxel size (m) of the occupancy grid the density/proximity cull queries. |
| `PROBE_DENSITY_RADIUS` | Radius (m) the local splat density is measured over. |
| `PROBE_DENSITY_MIN` | Min occupied-voxel fraction (0..1) near a probe to keep it. **The main "how sparse is too sparse" knob.** Raise to prune harder. |
| `PROBE_SURFACE_MIN` | Drop probes whose nearest splat is closer than this (jammed in a surface). 0 disables. |
| `PROBE_BLEND_RADIUS` | Runtime falloff between probes. |
| `PROBE_INTENSITY` | How strongly the probe lights the meshes (raw irradiance is dim). |
| `PROBE_SATURATION` | Chroma boost baked into the grid (a diffuse probe washes colour toward grey; >1 brings it back). **Change this, then re-bake.** |

## Using a different splat

1. Drop your source splat in `assets/` and point `SPLAT_BAKE_URL` at it (any format
   Spark reads: `.spz`, `.ply`, `.splat`, `.ksplat`, ...).
2. `pnpm build:lod <path>` to produce the runtime `.rad` in `public/`, and update
   `SPLAT_URL` to its name.
3. `pnpm bake:probes`. The probe box auto-fits to the new splat. If the fitted box
   overshoots (too many floaters) or clips the room, nudge `PROBE_OUTLIER_TRIM` or
   `PROBE_BOX_INSET`; the bake logs the fitted box and probe count.

(If your source is already huge you can skip the `.rad` and stream or warm it
directly. The split here keeps the bake simple and the runtime light.)

## Layout

```
assets/
  blue_space.spz   source splat: read by the bake, input to build:lod (not served in prod)
public/
  blue_space-lod.rad    LOD-paged runtime splat (built by build:lod)
  light-probes.json     the baked probe grid (written by bake:probes)
src/
  scene.ts         scene-specific config (asset URLs, grid bounds, tuning)
  light-probes.ts  the core: capture to SH, serialize, blend/sample (bake + runtime)
  bake.ts          offline bake harness page (bake.html)
  index.ts         runtime app: stream splat, load grid, sample it, light the meshes
  probe-debug.ts   builds the probe-gizmo spheres
  debug.ts         backtick debug panel (readout + probe toggle + lod slider)
  performance.ts   runtime LOD-budget knob
scripts/
  bake-probes.mjs  drives bake.html in real headed Chrome, writes the JSON
  build-lod.sh     builds the runtime .rad from the source .spz (Spark's Rust tool)
```
