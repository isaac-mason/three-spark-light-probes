import type * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// Triangle-mesh collision geometry: flat world-space vertex positions (xyz triples)
// and triangle indices, ready to hand to crashcat's triangleMesh.create (see
// physics.ts). Mirrors the shape space-fetch bakes into a .bin — here we extract it
// straight from a .glb at load time instead.
export type Collider = {
    positions: Float32Array;
    indices: Uint32Array;
};

// Load a .glb and flatten every mesh in it into a single world-space triangle soup.
// Each mesh's geometry is baked through its world matrix so the collider matches what
// the splat renders, non-indexed geometry gets sequential indices, and per-mesh index
// buffers are offset into the shared vertex array as we concatenate.
export async function loadColliderGLB(url: string): Promise<Collider> {
    const gltf = await new GLTFLoader().loadAsync(url);
    gltf.scene.updateMatrixWorld(true);

    const positionChunks: Float32Array[] = [];
    const indexChunks: Uint32Array[] = [];
    let vertexOffset = 0;

    gltf.scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;

        // Bake the mesh's world transform into a standalone position buffer.
        const geom = mesh.geometry.clone();
        geom.applyMatrix4(mesh.matrixWorld);
        const posAttr = geom.getAttribute('position');
        const positions = new Float32Array(posAttr.array as ArrayLike<number>);

        // Copy indices (offset into the merged buffer); synthesize them for non-indexed
        // geometry, where every three consecutive vertices form a triangle.
        const vertexCount = posAttr.count;
        const src = geom.getIndex();
        const indices = new Uint32Array(src ? src.count : vertexCount);
        if (src) {
            for (let i = 0; i < src.count; i++) indices[i] = src.getX(i) + vertexOffset;
        } else {
            for (let i = 0; i < vertexCount; i++) indices[i] = i + vertexOffset;
        }

        positionChunks.push(positions);
        indexChunks.push(indices);
        vertexOffset += vertexCount;
        geom.dispose();
    });

    return { positions: concatFloat32(positionChunks), indices: concatUint32(indexChunks) };
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

function concatUint32(chunks: Uint32Array[]): Uint32Array {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint32Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}
