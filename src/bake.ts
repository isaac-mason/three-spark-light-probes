/**
 * Offline light-probe bake harness.
 *
 * A deliberately minimal scene - JUST the splat - so each probe capture integrates
 * only the scene environment (no fill lights, no demo meshes). The .spz is loaded
 * with `nonLod: true`, decoding the WHOLE splat into a non-paged set, so
 * `splat.initialized` resolving is a real "everything is in memory" guarantee.
 *
 * scripts/bake-probes.mjs drives this page headed in real Chrome (Spark needs a
 * real GPU) and writes the result to public/light-probes.json via window.__saveProbes.
 * It also dumps a raw six-face env-capture strip (window.__saveDebugPng) so you can
 * eyeball exactly what Spark captured. Opened manually in a browser it downloads instead.
 */
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import * as THREE from 'three';

import {
    bakeProbeGrid,
    buildDenseLattice,
    buildSplatGrid,
    captureCubeFacesAt,
    filterProbesBySplatProximity,
    localSplatDensity,
    occupancyBounds,
    packProbeAtlas,
    serializeProbeGridFile,
} from './light-probes';
import {
    CAMERA_TARGET,
    PROBE_BOUNDS_CELL,
    PROBE_BOUNDS_MIN_COUNT,
    PROBE_BOX_INSET,
    PROBE_DENSITY_MIN,
    PROBE_DENSITY_RADIUS,
    PROBE_INTENSITY,
    PROBE_SATURATION,
    PROBE_SPACING,
    PROBE_SURFACE_CELL,
    PROBE_SURFACE_MIN,
    SPLAT_BAKE_URL,
} from './scene';

declare global {
    interface Window {
        __saveProbes?: (json: string) => void | Promise<void>;
        __saveDebugPng?: (dataUrl: string) => void | Promise<void>;
        __bakeError?: (msg: string) => void;
    }
}

// Collect every splat center into one flat [x,y,z, x,y,z, ...] buffer, in a single pass.
// Both the robust bounds and the occupancy grid (splat-distance probe culling) read
// from this, so we only walk the millions of splats once.
function collectSplatCenters(splat: SplatMesh): { centers: Float32Array; count: number } {
    const n = splat.numSplats;
    const centers = new Float32Array(n * 3);
    let k = 0;
    splat.forEachSplat((_i, center) => {
        centers[k * 3] = center.x;
        centers[k * 3 + 1] = center.y;
        centers[k * 3 + 2] = center.z;
        k++;
    });
    return { centers, count: k };
}

function downloadText(filename: string, text: string): void {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
}

// Capture the six per-face renders at `pos` (raw - no colour/flip/SH) and lay them
// out in a horizontal strip data URL: exactly what the SH sees, so you can confirm
// all six faces are populated + distinct.
async function captureFaceStrip(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    pos: THREE.Vector3,
    faceSize: number,
): Promise<string> {
    const { faces, size } = await captureCubeFacesAt(renderer, scene, pos, faceSize);
    const canvas = document.createElement('canvas');
    canvas.width = size * faces.length;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    faces.forEach((buf, i) => {
        const img = ctx.createImageData(size, size);
        img.data.set(buf.subarray(0, size * size * 4));
        ctx.putImageData(img, i * size, 0);
    });
    return canvas.toDataURL('image/png');
}

async function main(): Promise<void> {
    // Square canvas at the capture resolution: we render each cube face to the canvas and
    // read the framebuffer back, so its size IS the face size. 128 is plenty for order-2 SH.
    // pixelRatio 1 so the drawing buffer == size.
    const FACE_SIZE = 128;
    const scene = new THREE.Scene();
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(FACE_SIZE, FACE_SIZE);
    document.body.appendChild(renderer.domElement);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.05, 1000);
    camera.position.copy(CAMERA_TARGET);

    const spark = new SparkRenderer({ renderer, coneFoveate: 0 });
    scene.add(spark);

    // nonLod: true decodes the whole source .spz into a non-paged PackedSplats set,
    // so `splat.initialized` resolving means every splat is resident - exactly the
    // guarantee the bake needs (no per-probe streaming/settle to worry about). We
    // bake from the .spz, not the runtime .rad, precisely so we get full residency.
    const splat = new SplatMesh({ url: encodeURI(SPLAT_BAKE_URL), nonLod: true });
    scene.add(splat);
    await splat.initialized;
    console.log(`bake: splat fully resident - ${splat.numSplats.toLocaleString()} splats`);

    // Warm-up: render real frames (yielding to the event loop each time) so Spark builds its
    // splat instances + first sort before we start capturing. The per-face settle in
    // captureCubeFaces handles the rest; this just primes the pump.
    for (let i = 0; i < 30; i++) {
        renderer.render(scene, camera);
        await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    }

    // One pass over every splat center - reused for both the bounds fit and the
    // occupancy grid the distance cull runs against.
    const { centers, count } = collectSplatCenters(splat);

    // Auto-fit the probe box to the splat's OCCUPANCY bounds (voxels holding enough splats
    // to be real geometry, not floaters), then inset it so probes sit inside the room rather
    // than on the outer shell. A coarse full-extent occupancy grid drives both the fit and
    // the calibration log below; the density cull further down uses its own finer grid.
    const fullExt = new THREE.Box3().setFromArray(centers.subarray(0, count * 3));
    const boundsGrid = buildSplatGrid(centers, count, fullExt.min, fullExt.max, PROBE_BOUNDS_CELL);
    // Distribution of per-voxel counts among OCCUPIED (nonzero) voxels - floaters cluster in
    // the low tail, real surfaces in the bulk, so PROBE_BOUNDS_MIN_COUNT should sit between.
    const occ = Uint32Array.from(boundsGrid.counts.filter((c) => c > 0)).sort();
    const cpct = (f: number) => occ[Math.min(occ.length - 1, Math.floor(occ.length * f))] ?? 0;
    console.log(
        `bake: occupied bounds-voxels ${occ.length} - count p10 ${cpct(0.1)} p25 ${cpct(0.25)} ` +
            `med ${cpct(0.5)} p75 ${cpct(0.75)} p90 ${cpct(0.9)} (cell ${PROBE_BOUNDS_CELL}m)`,
    );

    const bbox = occupancyBounds(boundsGrid, PROBE_BOUNDS_MIN_COUNT);
    const min = bbox.min.clone().addScalar(PROBE_BOX_INSET);
    const max = bbox.max.clone().addScalar(-PROBE_BOX_INSET);
    const fmt = (v: THREE.Vector3) => `(${v.x.toFixed(2)}, ${v.y.toFixed(2)}, ${v.z.toFixed(2)})`;
    console.log(`bake: occupancy bbox ${fmt(bbox.min)} -> ${fmt(bbox.max)}  (min-count ${PROBE_BOUNDS_MIN_COUNT})`);
    console.log(`bake: probe box   ${fmt(min)} -> ${fmt(max)}  (inset ${PROBE_BOX_INSET}m)`);
    // DENSE regular grid: every cell is baked (three's LightProbeGrid samples a 3D texture
    // and can't ship holes - a void cell just captures dark). Fixed resolution + cell order
    // match the atlas packer; the effective box is what the runtime shader samples against.
    const { positions, nx, ny, nz, box } = buildDenseLattice(min, max, PROBE_SPACING);
    console.log(`bake: dense ${nx}x${ny}x${nz} = ${positions.length} probes on a ${PROBE_SPACING}m grid`);

    // Debris seed points: reuse the splat-proximity cull to pick OPEN cells near real
    // geometry. This NO LONGER gates the light grid (every cell is baked) - it only decides
    // where debris spawns, so boxes still appear in nice open spots rather than inside walls.
    const splatGrid = buildSplatGrid(centers, count, bbox.min, bbox.max, PROBE_SURFACE_CELL);
    const { kept: seedPositions } = filterProbesBySplatProximity(positions, splatGrid, {
        minClearance: PROBE_SURFACE_MIN,
        densityRadius: PROBE_DENSITY_RADIUS,
        minDensity: PROBE_DENSITY_MIN,
    });
    // Density distribution across ALL cells, so PROBE_DENSITY_MIN can be calibrated from one
    // run: the threshold should sit between the sparse tail and the surface-hugging bulk.
    const allDens = Float32Array.from(
        positions.map((p) => localSplatDensity(splatGrid, p.x, p.y, p.z, PROBE_DENSITY_RADIUS)),
    ).sort();
    const pct = (f: number) => allDens[Math.min(allDens.length - 1, Math.floor(allDens.length * f))];
    console.log(
        `bake: cell density (occupied-voxel fraction within ${PROBE_DENSITY_RADIUS}m) ` +
            `p10 ${pct(0.1).toFixed(3)} p25 ${pct(0.25).toFixed(3)} med ${pct(0.5).toFixed(3)} ` +
            `p75 ${pct(0.75).toFixed(3)} max ${pct(1).toFixed(3)}`,
    );
    console.log(
        `bake: ${seedPositions.length}/${positions.length} cells are open debris-seed spots (density >= ${PROBE_DENSITY_MIN})`,
    );
    if (seedPositions.length === 0) {
        console.warn('bake: no open debris-seed cells - lower PROBE_DENSITY_MIN or raise PROBE_DENSITY_RADIUS in src/scene.ts.');
    }

    // Guard: a mis-fit box (floaters kept by too low a min-count) blows up a DENSE grid fast
    // (nx*ny*nz). Bail loudly instead - raise PROBE_BOUNDS_MIN_COUNT to tighten the box, or
    // raise PROBE_SPACING to coarsen the grid.
    const MAX_PROBES = 20000;
    if (positions.length > MAX_PROBES) {
        throw new Error(
            `dense grid is ${nx}x${ny}x${nz} = ${positions.length} cells (> ${MAX_PROBES}). The fitted box ${fmt(min)}->${fmt(max)} ` +
                `is probably too big - raise PROBE_BOUNDS_MIN_COUNT or PROBE_SPACING in src/scene.ts.`,
        );
    }

    // Diagnostic: dump the raw six per-face renders of a central probe so you can
    // confirm all six faces are populated + distinct.
    if (positions.length > 0) {
        const mid = positions[Math.floor(positions.length / 2)];
        const strip = await captureFaceStrip(renderer, scene, mid, FACE_SIZE);
        if (window.__saveDebugPng) await window.__saveDebugPng(strip);
        console.log(
            `bake: dumped raw env faces at [${mid
                .toArray()
                .map((v) => v.toFixed(1))
                .join(', ')}]`,
        );
    }

    // Six per-face canvas renders per probe. Bake PROBE_SATURATION straight into the SH so
    // the shipped atlas carries the chroma boost. Coefficients come back in `positions` order.
    const probeSH = await bakeProbeGrid(renderer, scene, positions, {
        resolution: FACE_SIZE,
        saturation: PROBE_SATURATION,
        onProgress: (done, total) => {
            if (done % 64 === 0 || done === total) console.log(`bake: ${done}/${total} probes`);
        },
    });

    // Bake the runtime intensity into the coefficients too: our volume shader (probe-volume-
    // material.ts) has no per-probe intensity multiplier - unlike the old per-mesh LightProbe
    // path, which multiplied at runtime - so it must live in the packed atlas.
    for (const sh of probeSH) for (const c of sh.coefficients) c.multiplyScalar(PROBE_INTENSITY);

    const dc = probeSH.map((sh) => sh.coefficients[0].length());
    console.log(`bake: done ${probeSH.length} probes, DC min ${Math.min(...dc).toFixed(3)} max ${Math.max(...dc).toFixed(3)}`);

    // Pack into the 3D-texture atlas layout our volume shader reads (see light-probes.ts).
    const atlas = packProbeAtlas(probeSH, nx, ny, nz);
    const json = serializeProbeGridFile(atlas, box, {
        intensity: PROBE_INTENSITY,
        saturation: PROBE_SATURATION,
        seedPositions,
    });
    if (window.__saveProbes) await window.__saveProbes(json);
    else downloadText('light-probes.json', json);
    console.log(`bake: saved light-probes.json (${(json.length / 1024).toFixed(0)} KB, ${nx}x${ny}x${nz} atlas)`);
    document.title = 'bake complete';
}

main().catch((err) => {
    console.error(err);
    window.__bakeError?.(String((err as Error)?.stack ?? err));
});
