import * as THREE from 'three';
import { LightProbeHelper } from 'three/addons/helpers/LightProbeHelper.js';

import type { ProbeGrid } from './light-probes';

// Visualize a baked probe grid: one THREE.LightProbeHelper per probe — a small
// sphere shaded by that probe's actual SH, so you SEE the directional colour each
// grid point captured (warm near the boiler, cool/dark in the corners). A pure-black
// sphere means that probe captured nothing (buried in geometry, or a truly unlit
// spot). The backing LightProbes are NOT added to the scene, so they light nothing —
// the helpers only draw them. Toggled by the debug panel's "light probes" checkbox.
const GIZMO_SIZE = 0.06; // radius (m) of each probe helper sphere

export function buildProbeGizmos(grid: ProbeGrid): THREE.Group {
    const group = new THREE.Group();
    for (let i = 0; i < grid.positions.length; i++) {
        const probe = new THREE.LightProbe(); // detached (not added to scene → lights nothing)
        probe.sh.copy(grid.sh[i]);
        probe.position.copy(grid.positions[i]);
        group.add(new LightProbeHelper(probe, GIZMO_SIZE));
    }
    return group;
}
