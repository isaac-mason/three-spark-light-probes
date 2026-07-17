import * as THREE from 'three';

// three defines getLightProbeIrradiance() / shGetIrradianceAt() UNCONDITIONALLY in its
// fragment shader — only the built-in `lightProbe` uniform is gated behind a scene
// LightProbe (see three's lights_pars_begin / lights_fragment_begin chunks). So we can
// hand each mesh its OWN 9-coefficient SH via onBeforeCompile and get true per-mesh
// irradiance: every debris box lit by the probe sampled at ITS position, which a single
// global scene LightProbe cannot do (light layers are tested against the camera, not the
// object). The injected line adds our probe's irradiance on top of the ambient/hemi fill,
// exactly where three would add the global light probe's.
export type ProbeLitMaterial = THREE.MeshStandardMaterial & { userData: { probeSH: THREE.Vector3[] } };

export function createProbeLitMaterial(): ProbeLitMaterial {
    const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0.0 });

    // The mesh's own SH coefficients, referenced directly by the shader uniform below —
    // so writes to these vectors (applyProbeSH) reach the GPU with no per-frame realloc.
    const probeSH = Array.from({ length: 9 }, () => new THREE.Vector3());
    material.userData.probeSH = probeSH;

    material.onBeforeCompile = (shader) => {
        shader.uniforms.probeSH = { value: probeSH };
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <lights_pars_begin>', '#include <lights_pars_begin>\nuniform vec3 probeSH[ 9 ];')
            .replace(
                '#include <lights_fragment_begin>',
                '#include <lights_fragment_begin>\n\tirradiance += getLightProbeIrradiance( probeSH, geometryNormal );',
            );
    };

    return material as ProbeLitMaterial;
}

// Write a sampled SH probe into a mesh's per-mesh uniform, scaled by `intensity` — which
// matches THREE.LightProbe.intensity (three bakes the intensity into its uniform the
// same way, so this reads identically to the old global probe, just per-mesh).
export function applyProbeSH(material: ProbeLitMaterial, sh: THREE.SphericalHarmonics3, intensity: number): void {
    const dst = material.userData.probeSH;
    const src = sh.coefficients;
    for (let i = 0; i < 9; i++) dst[i].copy(src[i]).multiplyScalar(intensity);
}
