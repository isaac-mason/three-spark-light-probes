import * as THREE from 'three';
import { LightProbeGenerator } from 'three/addons/lights/LightProbeGenerator.js';

// A baked grid of irradiance light probes. Each grid point holds an order-2 SH
// probe captured from the splat at that spot; at runtime we blend the nearby probes
// into a single scene LightProbe so a moving object picks up the scene's local
// lighting. Gaussian splats are self-lit and ignore three lights, so this only
// affects standard-material meshes (MeshStandardMaterial), never the splat itself.
export type ProbeGrid = {
    positions: THREE.Vector3[];
    sh: THREE.SphericalHarmonics3[];
    blendRadius: number; // world-space falloff for the inverse-distance blend
    saturation?: number; // chroma boost already baked into `sh` (undefined / 1 = raw)
};

export type BakeOptions = {
    resolution?: number; // per-face render size (px); 128 is plenty for order-2 SH
    near?: number;
    far?: number;
    saturation?: number; // chroma boost to bake into every probe (1 = raw); see saturateSphericalHarmonics
    blendRadius?: number;
    flipY?: boolean; // flip captured faces vertically (GL readback is bottom-up)
    settleFrames?: number; // frames waited per face for Spark's sort/instances to catch up (default 2)
    onProgress?: (done: number, total: number) => void;
};

// Wrap Spark's six raw RGBA face buffers as a CubeTexture of canvases, which is
// what LightProbeGenerator.fromCubeTexture consumes (it drawImage()s each face).
function facesToCubeTexture(faces: Uint8Array[], size: number, flipY: boolean): THREE.CubeTexture {
    const row = size * 4;
    const images = faces.map((buf) => {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) return canvas;
        const img = ctx.createImageData(size, size);
        if (flipY) {
            for (let y = 0; y < size; y++) img.data.set(buf.subarray((size - 1 - y) * row, (size - y) * row), y * row);
        } else {
            img.data.set(buf);
        }
        ctx.putImageData(img, 0, 0);
        return canvas;
    });
    const tex = new THREE.CubeTexture(images as unknown as HTMLImageElement[]);
    tex.needsUpdate = true;
    return tex;
}

// The six cube-map faces, in three's CubeTexture order (px, nx, py, ny, pz, nz):
// look direction + camera up, matching three's CubeCamera so fromCubeTexture reads
// them in the right orientation.
const CUBE_FACES: { look: [number, number, number]; up: [number, number, number] }[] = [
    { look: [1, 0, 0], up: [0, -1, 0] }, // +X
    { look: [-1, 0, 0], up: [0, -1, 0] }, // -X
    { look: [0, 1, 0], up: [0, 0, 1] }, // +Y
    { look: [0, -1, 0], up: [0, 0, -1] }, // -Y
    { look: [0, 0, 1], up: [0, -1, 0] }, // +Z
    { look: [0, 0, -1], up: [0, -1, 0] }, // -Z
];

// Yield to the event loop for one animation frame. Spark prepares splat instances
// and runs its depth sort in a worker whose result lands on a LATER tick — so we
// MUST let real frames pass between renders, or nothing is drawn yet and the readback
// comes back black. (A tight synchronous render loop never lets that work complete.)
const nextFrame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));

// Capture the six cube faces at `center` by rendering each as its own 90° view to
// the CANVAS (renderer.render with target=null) — the only path that makes Spark
// draw splats (it won't render into an arbitrary render target; renderCubeMap only
// fills 2-3 faces) — then reading the canvas framebuffer back with gl.readPixels.
// `size` = the renderer's square canvas size; `settleFrames` = frames waited after
// pointing the camera so Spark's sort/instances catch up before readback.
async function captureCubeFaces(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    center: THREE.Vector3,
    near: number,
    far: number,
    size: number,
    settleFrames: number,
): Promise<Uint8Array[]> {
    const gl = renderer.getContext();
    const cam = new THREE.PerspectiveCamera(90, 1, near, far);
    cam.updateProjectionMatrix();
    const target = new THREE.Vector3();
    const faces: Uint8Array[] = [];
    for (const f of CUBE_FACES) {
        cam.position.copy(center);
        cam.up.set(f.up[0], f.up[1], f.up[2]);
        target.set(center.x + f.look[0], center.y + f.look[1], center.z + f.look[2]);
        cam.lookAt(target);
        cam.updateMatrixWorld(true);
        renderer.setRenderTarget(null); // canvas
        // Render, then let real frames pass so Spark's worker sort + instance upload
        // for this viewpoint completes; render once more and read the finished frame.
        for (let s = 0; s < settleFrames; s++) {
            renderer.render(scene, cam);
            await nextFrame();
        }
        renderer.render(scene, cam);
        const buf = new Uint8Array(size * size * 4);
        gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, buf); // bottom-up (flipY handles it)
        faces.push(buf);
    }
    return faces;
}

// Capture an SH probe at each position: six per-face renders -> CubeTexture ->
// order-2 SH projection. Assumes the splat is already fully resident.
export async function bakeProbeGrid(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    positions: THREE.Vector3[],
    opts: BakeOptions = {},
): Promise<ProbeGrid> {
    const near = opts.near ?? 0.05;
    const far = opts.far ?? 100;
    const flipY = opts.flipY ?? true;
    const size = opts.resolution ?? 128;
    const saturation = opts.saturation ?? 1;
    const settleFrames = opts.settleFrames ?? 2;

    const sh: THREE.SphericalHarmonics3[] = [];
    for (let i = 0; i < positions.length; i++) {
        const faces = await captureCubeFaces(renderer, scene, positions[i], near, far, size, settleFrames);
        const cube = facesToCubeTexture(faces, size, flipY);
        const probeSh = LightProbeGenerator.fromCubeTexture(cube).sh;
        // Bake the chroma boost straight into the SH so the shipped grid (and the
        // debug spheres) already carry it — the runtime then does no per-frame work.
        saturateSphericalHarmonics(probeSh, saturation);
        sh.push(probeSh);
        cube.dispose();
        opts.onProgress?.(i + 1, positions.length);
    }

    return { positions, sh, blendRadius: opts.blendRadius ?? 1, saturation };
}

// Capture the six faces at a point and return the flat RGBA buffers + their side
// length — used by the bake's diagnostic (a raw six-face env-capture strip).
export async function captureCubeFacesAt(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    pos: THREE.Vector3,
    size = 128,
    near = 0.05,
    far = 100,
    settleFrames = 2,
): Promise<{ faces: Uint8Array[]; size: number }> {
    const faces = await captureCubeFaces(renderer, scene, pos, near, far, size, settleFrames);
    return { faces, size };
}

// Serialize a baked grid to JSON: positions + the 9 SH coefficients (x,y,z each)
// per probe, flattened. Small — a few hundred probes is tens of KB. Bake once,
// commit the file, load it at runtime (deserializeProbeGrid).
export function serializeProbeGrid(grid: ProbeGrid): string {
    return JSON.stringify({
        blendRadius: grid.blendRadius,
        saturation: grid.saturation,
        positions: grid.positions.map((p) => [p.x, p.y, p.z]),
        sh: grid.sh.map((s) => s.coefficients.flatMap((c) => [c.x, c.y, c.z])),
    });
}

export function deserializeProbeGrid(text: string): ProbeGrid {
    const d = JSON.parse(text) as { blendRadius: number; saturation?: number; positions: number[][]; sh: number[][] };
    const positions = d.positions.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
    const sh = d.sh.map((arr) => {
        const s = new THREE.SphericalHarmonics3();
        for (let i = 0; i < 9; i++) s.coefficients[i].set(arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]);
        return s;
    });
    return { positions, sh, blendRadius: d.blendRadius, saturation: d.saturation };
}

// Rec.709 luma weights — a colour's perceived brightness, the axis saturation
// pivots around.
const LUMA = { x: 0.2126, y: 0.7152, z: 0.0722 };
const ZERO = new THREE.Vector3(0, 0, 0);

// Push an SH probe's colours away from grey. A diffuse irradiance probe integrates
// the whole hemisphere, so localized coloured light averages toward grey. Boosting
// saturation amplifies whatever chroma the probe *did* capture so it reads on the
// lit meshes. Exact on SH: the saturation map is linear in RGB, so applying it
// per-coefficient equals applying it to the final evaluated irradiance. saturation
// = 1 is a no-op; > 1 boosts. Baked into every grid probe offline (bakeProbeGrid),
// so the shipped grid carries it and the runtime does no per-frame work.
export function saturateSphericalHarmonics(sh: THREE.SphericalHarmonics3, saturation: number): void {
    if (saturation === 1) return;
    const coeffs = sh.coefficients;
    for (const c of coeffs) {
        const lum = c.x * LUMA.x + c.y * LUMA.y + c.z * LUMA.z;
        c.x = lum + (c.x - lum) * saturation;
        c.y = lum + (c.y - lum) * saturation;
        c.z = lum + (c.z - lum) * saturation;
    }
    // Keep the average (DC) irradiance non-negative — a strong boost on a channel far
    // below the luminance could otherwise push it slightly negative (unphysical).
    coeffs[0].max(ZERO);
}

// Blend the grid's probes near (x, y, z) into `out` via compact-support inverse-
// distance weighting (smooth, local, 3D so vertical layers resolve). Falls back to
// the single nearest probe when nothing is in range. Cheap for a small grid.
export function sampleProbeGrid(grid: ProbeGrid, x: number, y: number, z: number, out: THREE.LightProbe): void {
    const R = grid.blendRadius;
    const coeffs = out.sh.coefficients;
    for (let c = 0; c < coeffs.length; c++) coeffs[c].set(0, 0, 0);

    let sumW = 0;
    let nearest = -1;
    let nearestD2 = Infinity;
    for (let i = 0; i < grid.positions.length; i++) {
        const p = grid.positions[i];
        const dx = p.x - x;
        const dy = p.y - y;
        const dz = p.z - z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < nearestD2) {
            nearestD2 = d2;
            nearest = i;
        }
        const d = Math.sqrt(d2);
        if (d >= R) continue;
        let w = 1 - d / R;
        w *= w; // smoother falloff
        sumW += w;
        const src = grid.sh[i].coefficients;
        for (let c = 0; c < coeffs.length; c++) coeffs[c].addScaledVector(src[c], w);
    }

    if (sumW > 0) {
        const inv = 1 / sumW;
        for (let c = 0; c < coeffs.length; c++) coeffs[c].multiplyScalar(inv);
    } else if (nearest >= 0) {
        out.sh.copy(grid.sh[nearest]);
    }
}

// Build the axis-aligned lattice of sample points spanning [min, max] at `spacing`
// on every axis. Shared by the offline bake and any in-app preview so both place
// probes identically. Inclusive of the max corner (within a small epsilon).
export function buildProbeGridPositions(min: THREE.Vector3, max: THREE.Vector3, spacing: number): THREE.Vector3[] {
    const positions: THREE.Vector3[] = [];
    const eps = spacing * 1e-3;
    for (let x = min.x; x <= max.x + eps; x += spacing) {
        for (let y = min.y; y <= max.y + eps; y += spacing) {
            for (let z = min.z; z <= max.z + eps; z += spacing) {
                positions.push(new THREE.Vector3(x, y, z));
            }
        }
    }
    return positions;
}

// A coarse cubic-voxel occupancy grid over the splat centers. Each cell stores how
// many splat centers fall in it, so we can answer "how far is the nearest splat to
// this point?" (nearestSplatDistance) without an O(probes × splats) brute scan.
// Built once at bake time from the flat [x,y,z, x,y,z, …] center buffer.
export type SplatGrid = {
    cell: number;
    min: THREE.Vector3; // world position of voxel (0,0,0)'s min corner
    nx: number;
    ny: number;
    nz: number;
    counts: Uint32Array; // length nx*ny*nz, row-major (x outer, z inner)
};

// Bin `count` splat centers (flat xyz triples in `centers`) into a voxel grid spanning
// [min, max]. Centers outside the box are clamped to the edge voxels — we only use this
// for a coarse proximity test near the probe box, so out-of-box floaters don't matter.
export function buildSplatGrid(
    centers: Float32Array,
    count: number,
    min: THREE.Vector3,
    max: THREE.Vector3,
    cell: number,
): SplatGrid {
    const nx = Math.max(1, Math.ceil((max.x - min.x) / cell) + 1);
    const ny = Math.max(1, Math.ceil((max.y - min.y) / cell) + 1);
    const nz = Math.max(1, Math.ceil((max.z - min.z) / cell) + 1);
    const counts = new Uint32Array(nx * ny * nz);
    const clamp = (v: number, hi: number) => (v < 0 ? 0 : v > hi ? hi : v);
    for (let i = 0; i < count; i++) {
        const gx = clamp(Math.floor((centers[i * 3] - min.x) / cell), nx - 1);
        const gy = clamp(Math.floor((centers[i * 3 + 1] - min.y) / cell), ny - 1);
        const gz = clamp(Math.floor((centers[i * 3 + 2] - min.z) / cell), nz - 1);
        counts[(gx * ny + gy) * nz + gz]++;
    }
    return { cell, min: min.clone(), nx, ny, nz, counts };
}

// Robust probe-box bounds from local splat OCCUPANCY rather than a per-axis percentile.
// Returns the box around every voxel of `grid` holding at least `minCount` splats. Unlike a
// percentile trim, this is per-VOXEL, so it can reject sparse floaters on every axis AND
// keep sparsely-sampled-but-real geometry on a lopsided axis at the same time — a single
// per-axis percentile knife can't do both (it over-includes floaters on the dense side while
// cutting real geometry on the sparse side). Pass a coarse full-extent grid (bounds need no
// detail). Falls back to the grid's full span if nothing clears the threshold.
export function occupancyBounds(grid: SplatGrid, minCount: number): THREE.Box3 {
    const { cell, min, nx, ny, nz, counts } = grid;
    const bmin = new THREE.Vector3(Infinity, Infinity, Infinity);
    const bmax = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    for (let gx = 0; gx < nx; gx++) {
        for (let gy = 0; gy < ny; gy++) {
            for (let gz = 0; gz < nz; gz++) {
                if (counts[(gx * ny + gy) * nz + gz] < minCount) continue;
                // Grow the box to this voxel's outer corners (min corner + one cell).
                bmin.min(_bv.set(min.x + gx * cell, min.y + gy * cell, min.z + gz * cell));
                bmax.max(_bv.addScalar(cell));
            }
        }
    }
    // Nothing cleared the threshold (minCount too high) — fall back to the grid's full span
    // so the bake still produces a grid instead of an empty box.
    if (bmin.x > bmax.x) {
        bmin.copy(min);
        bmax.set(min.x + nx * cell, min.y + ny * cell, min.z + nz * cell);
    }
    return new THREE.Box3(bmin, bmax);
}
const _bv = new THREE.Vector3(); // scratch for occupancyBounds

// Distance (m) from (x,y,z) to the nearest occupied voxel's center, searching voxel
// shells outward from the query point and stopping once no closer cell can exist.
// Quantized to ~cell resolution — enough for a keep/drop band decision. Returns
// Infinity if nothing is occupied within `maxDist`.
export function nearestSplatDistance(grid: SplatGrid, x: number, y: number, z: number, maxDist: number): number {
    const { cell, min, nx, ny, nz, counts } = grid;
    const gx = Math.floor((x - min.x) / cell);
    const gy = Math.floor((y - min.y) / cell);
    const gz = Math.floor((z - min.z) / cell);
    const maxR = Math.ceil(maxDist / cell) + 1;
    let best2 = Infinity;
    for (let r = 0; r <= maxR; r++) {
        // Every unsearched cell is at least (r-1)*cell away, so once that exceeds the
        // best distance found, no closer splat remains — stop expanding.
        if (best2 < Infinity && (r - 1) * cell > Math.sqrt(best2)) break;
        for (let dx = -r; dx <= r; dx++) {
            const cx = gx + dx;
            if (cx < 0 || cx >= nx) continue;
            const ax = Math.abs(dx);
            for (let dy = -r; dy <= r; dy++) {
                const cy = gy + dy;
                if (cy < 0 || cy >= ny) continue;
                const ay = Math.abs(dy);
                // Only visit the shell surface at Chebyshev radius r (cells already
                // covered by a smaller r were handled on an earlier iteration).
                const edgeXY = ax === r || ay === r;
                for (let dz = -r; dz <= r; dz++) {
                    if (!edgeXY && Math.abs(dz) !== r) continue;
                    const cz = gz + dz;
                    if (cz < 0 || cz >= nz) continue;
                    if (counts[(cx * ny + cy) * nz + cz] === 0) continue;
                    const px = min.x + (cx + 0.5) * cell;
                    const py = min.y + (cy + 0.5) * cell;
                    const pz = min.z + (cz + 0.5) * cell;
                    const d2 = (px - x) ** 2 + (py - y) ** 2 + (pz - z) ** 2;
                    if (d2 < best2) best2 = d2;
                }
            }
        }
    }
    return best2 === Infinity ? Infinity : Math.sqrt(best2);
}

// Fraction (0..1) of the voxels within `radius` of (x,y,z) that contain at least one
// splat — a NORMALIZED local density, independent of absolute splat counts and scene
// scale. This is the key difference from nearestSplatDistance: a lone floater within
// range barely moves it (1 occupied voxel out of a few hundred), whereas a real
// surface nearby fills a whole slab of voxels and pushes it up. So it distinguishes
// "next to substantial geometry" (keep) from "next to a stray speck / in open void"
// (drop) — which a nearest-splat test cannot.
export function localSplatDensity(grid: SplatGrid, x: number, y: number, z: number, radius: number): number {
    const { cell, min, nx, ny, nz, counts } = grid;
    const gx = Math.floor((x - min.x) / cell);
    const gy = Math.floor((y - min.y) / cell);
    const gz = Math.floor((z - min.z) / cell);
    const rV = Math.ceil(radius / cell);
    const r2 = radius * radius;
    let total = 0;
    let occupied = 0;
    for (let dx = -rV; dx <= rV; dx++) {
        const cx = gx + dx;
        const wx = (dx + 0.5) * cell - (x - (min.x + gx * cell)); // probe→voxel-center x offset
        for (let dy = -rV; dy <= rV; dy++) {
            const cy = gy + dy;
            const wy = (dy + 0.5) * cell - (y - (min.y + gy * cell));
            for (let dz = -rV; dz <= rV; dz++) {
                const wz = (dz + 0.5) * cell - (z - (min.z + gz * cell));
                if (wx * wx + wy * wy + wz * wz > r2) continue; // sphere, not box
                const cz = gz + dz;
                total++;
                if (cx < 0 || cx >= nx || cy < 0 || cy >= ny || cz < 0 || cz >= nz) continue;
                if (counts[(cx * ny + cy) * nz + cz] > 0) occupied++;
            }
        }
    }
    return total === 0 ? 0 : occupied / total;
}

export type SplatProximityFilter = {
    minClearance: number; // drop probes with nearest splat closer than this (jammed in a surface); 0 = off
    densityRadius: number; // radius (m) the local density is measured over
    minDensity: number; // drop probes whose local occupied-voxel fraction is below this
};

// Keep only lattice points that sit near real, substantial geometry: enough splat
// DENSITY nearby (not a sparse/floater region), and not jammed inside a surface.
// Returns the survivors plus per-probe nearest-distance and density (for logging).
export function filterProbesBySplatProximity(
    positions: THREE.Vector3[],
    grid: SplatGrid,
    { minClearance, densityRadius, minDensity }: SplatProximityFilter,
): { kept: THREE.Vector3[]; distances: number[]; densities: number[] } {
    const kept: THREE.Vector3[] = [];
    const distances: number[] = [];
    const densities: number[] = [];
    for (const p of positions) {
        const density = localSplatDensity(grid, p.x, p.y, p.z, densityRadius);
        if (density < minDensity) continue; // sparse region / open void — no local geometry to light from
        // Only search as far as the clearance we care about; Infinity (nothing that
        // close) passes. Skip the search entirely when the near cull is disabled.
        const d = minClearance > 0 ? nearestSplatDistance(grid, p.x, p.y, p.z, minClearance) : Infinity;
        if (d < minClearance) continue; // jammed against / inside a surface — captures black
        kept.push(p);
        distances.push(d);
        densities.push(density);
    }
    return { kept, distances, densities };
}
