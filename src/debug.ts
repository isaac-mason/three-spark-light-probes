import type { SparkRenderer } from '@sparkjsdev/spark';
import { debug as ccDebug, MotionType, rigidBody, type World } from 'crashcat';
import * as THREE from 'three';

import type { Performance } from './performance';

export type DebugOverlay = {
    element: HTMLDivElement;
    text: HTMLDivElement;
    /** Whether the panel body is expanded (toggled by the header click / backtick key). */
    enabled: boolean;
    /** Whether the probe-gizmo spheres are drawn (toggled by the checkbox). */
    showProbes: boolean;
    /** The probe-gizmo group, set once the grid loads (attachProbeGizmos). */
    probeGroup: THREE.Group | null;
    /**
     * Wireframe of the static physics collider. Built once (buildColliderDebug) — the
     * collider never moves — and toggled on/off with the "collider debug" checkbox.
     * Add it to the scene in index.ts.
     */
    colliderLines: THREE.LineSegments;
};

// Flat, monospace debug HUD. Deliberately plain: no rounded corners, blur, or shadows.
const MONO = 'ui-monospace,SFMono-Regular,Menlo,monospace';
const FG = '#cfcfcf'; // primary text
const MUTED = '#7c7c7c'; // labels / secondary
const VALUE = '#8fd7c4'; // live readouts

function createCheckbox(label: string, checked: boolean, onChange: (checked: boolean) => void): HTMLLabelElement {
    const wrapper = document.createElement('label');
    wrapper.style.cssText = `display:flex;gap:7px;align-items:center;cursor:pointer;user-select:none;color:${FG}`;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.style.cssText = `accent-color:${VALUE};width:12px;height:12px;cursor:pointer`;
    input.addEventListener('change', () => onChange(input.checked));
    wrapper.append(input, label);
    return wrapper;
}

// An always-on labelled range slider that reports its value live, with a readout.
function createRange(
    label: string,
    opts: { min: number; max: number; step: number; value: number },
    onChange: (value: number) => void,
): HTMLLabelElement {
    const wrapper = document.createElement('label');
    wrapper.style.cssText = `display:flex;gap:8px;align-items:center;cursor:pointer;user-select:none;color:${FG}`;
    const text = document.createElement('span');
    text.textContent = label;
    text.style.flex = '1';
    const range = document.createElement('input');
    range.type = 'range';
    range.min = String(opts.min);
    range.max = String(opts.max);
    range.step = String(opts.step);
    range.value = String(opts.value);
    range.style.cssText = `width:90px;accent-color:${VALUE};cursor:pointer`;
    const readout = document.createElement('span');
    readout.textContent = opts.value.toFixed(2);
    readout.style.cssText = `color:${VALUE};min-width:32px;text-align:right`;
    range.addEventListener('input', () => {
        const v = Number(range.value);
        readout.textContent = v.toFixed(2);
        onChange(v);
    });
    wrapper.append(text, range, readout);
    return wrapper;
}

// A single key-hint: bracketed key(s) followed by a muted label, e.g. "[W A S D] thrust".
function createHint(keys: string[], label: string): HTMLDivElement {
    const item = document.createElement('div');
    item.style.cssText = 'display:flex;gap:6px;align-items:center';
    const key = document.createElement('span');
    key.textContent = `[${keys.join(' ')}]`;
    key.style.color = FG;
    const text = document.createElement('span');
    text.textContent = label;
    text.style.color = MUTED;
    item.append(key, text);
    return item;
}

// Debug overlay (plain DOM): a flat panel pinned to the top-right corner showing camera +
// splat + probe readouts, plus a probe-gizmo toggle and a LOD slider. Starts collapsed to
// just its header; clicking the header (or pressing backtick) expands/collapses the body.
// A matching key-hint strip sits bottom-left. On touch the movement keys don't apply, so
// the strip just shows the tap-to-fire hint.
export function createDebugOverlay(perf: Performance, isTouch = false): DebugOverlay {
    const element = document.createElement('div');
    element.style.cssText = [
        'position:fixed',
        'top:0',
        'right:0',
        // Fixed width in ch (monospace char widths) sized for the widest stats line, so the
        // panel never resizes as numbers change length or when the body first fills in. The
        // +22px covers the 11px horizontal padding (box-sizing: border-box).
        'width:calc(48ch + 22px)',
        'box-sizing:border-box',
        'padding:9px 11px',
        'display:flex',
        'flex-direction:column',
        'gap:8px',
        `font:11px/1.4 ${MONO}`,
        `color:${FG}`,
        'background:rgba(0,0,0,0.55)',
        'border-left:1px solid rgba(255,255,255,0.12)',
        'border-bottom:1px solid rgba(255,255,255,0.12)',
        'z-index:1000',
    ].join(';');

    // Header: the title plus the expand/collapse caret. Pure white so the toggle affordance
    // is legible against the scene; only the caret is enlarged (the title keeps panel size).
    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;gap:10px;color:#fff';
    const title = document.createElement('span');
    title.textContent = 'debug';
    // Clicking the header collapses/expands the body (starts collapsed). The caret shows
    // the state; on desktop the backtick key toggles it too (wired below).
    header.style.cursor = 'pointer';
    header.style.userSelect = 'none';
    const caret = document.createElement('span');
    caret.style.cssText = 'margin-left:auto;color:#fff;font-size:15px;line-height:1';
    header.append(title, caret);

    // Static collider wireframe — built once (buildColliderDebug), coloured per-vertex.
    // frustumCulled off so it never vanishes when its (huge) bounds leave the frustum.
    const colliderLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ vertexColors: true }));
    colliderLines.visible = false;
    colliderLines.frustumCulled = false;

    const overlay: DebugOverlay = {
        element,
        text: document.createElement('div'),
        enabled: false,
        showProbes: false,
        probeGroup: null,
        colliderLines,
    };

    const probesCheckbox = createCheckbox('light probes', overlay.showProbes, (checked) => {
        overlay.showProbes = checked;
        if (overlay.probeGroup) overlay.probeGroup.visible = checked;
    });

    const colliderCheckbox = createCheckbox('collider debug', colliderLines.visible, (checked) => {
        colliderLines.visible = checked;
    });

    const lodSlider = createRange('lod scale', { min: 0.2, max: 2, step: 0.05, value: perf.lodScale }, (value) => {
        perf.lodScale = value;
    });

    // Controls grouped, then a divider, then the monospace stats readout.
    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;flex-direction:column;gap:8px';
    controls.append(probesCheckbox, colliderCheckbox, lodSlider);

    const divider = document.createElement('div');
    divider.style.cssText = 'height:1px;background:rgba(255,255,255,0.12)';

    overlay.text.style.cssText = [
        'line-height:1.5',
        `color:${MUTED}`,
        'white-space:pre',
        'user-select:text',
        '-webkit-user-select:text',
        'cursor:text',
    ].join(';');

    // The collapsible body — everything under the header. The panel width is fixed, so a
    // plain display toggle is enough; it doesn't affect width either way.
    const body = document.createElement('div');
    body.style.cssText = 'display:flex;flex-direction:column;gap:8px';
    body.append(controls, divider, overlay.text);

    function setExpanded(expanded: boolean): void {
        overlay.enabled = expanded;
        body.style.display = expanded ? 'flex' : 'none';
        caret.textContent = expanded ? '▾' : '▸'; // ▾ / ▸
    }
    header.addEventListener('click', () => setExpanded(!overlay.enabled));
    setExpanded(false); // start collapsed

    element.append(header, body);
    document.body.appendChild(element);

    // Always-on key-hint strip (the source scenes assume you know the keys; an example
    // shouldn't). Flat strip in the bottom-left corner, matching the panel.
    const hint = document.createElement('div');
    hint.style.cssText = [
        'position:fixed',
        'left:0',
        'bottom:0',
        'display:flex',
        'flex-wrap:wrap',
        'align-items:center',
        'gap:6px 16px',
        'padding:8px 11px',
        `font:11px/1 ${MONO}`,
        'background:rgba(0,0,0,0.55)',
        'border-top:1px solid rgba(255,255,255,0.12)',
        'border-right:1px solid rgba(255,255,255,0.12)',
        'pointer-events:none',
        'z-index:10',
    ].join(';');
    if (isTouch) {
        hint.append(createHint(['tap'], 'fire'));
    } else {
        hint.append(
            createHint(['click'], 'look'),
            createHint(['W', 'A', 'S', 'D'], 'thrust'),
            createHint(['Space', 'Ctrl'], 'up / down'),
            createHint(['click'], 'shoot'),
        );
    }
    document.body.appendChild(hint);

    window.addEventListener('keydown', (event) => {
        if (event.key === '`') setExpanded(!overlay.enabled);
    });

    return overlay;
}

// Register the probe-gizmo group with the panel so the checkbox controls it.
export function attachProbeGizmos(overlay: DebugOverlay, group: THREE.Group): void {
    overlay.probeGroup = group;
    group.visible = overlay.showProbes;
}

// Build the collider wireframe from the static bodies in the physics world. Run once,
// after the collider is added (the collider never moves); the "collider debug" checkbox
// then just flips its visibility. Skips dynamic bodies (debris), which move each frame.
export function buildColliderDebug(overlay: DebugOverlay, world: World): void {
    let total = 0;
    const parts: ReturnType<typeof ccDebug.body>[] = [];
    for (const body of rigidBody.iterate(world)) {
        if (body.motionType !== MotionType.STATIC) continue;
        const segments = ccDebug.body(body);
        parts.push(segments);
        total += segments.vertices.length;
    }

    const positions = new Float32Array(total);
    const colors = new Float32Array(total);
    let offset = 0;
    for (const { vertices, colors: c } of parts) {
        positions.set(vertices, offset);
        colors.set(c, offset);
        offset += vertices.length;
    }

    const geometry = overlay.colliderLines.geometry;
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
}

export type DebugInfo = {
    fps: number;
    spark: SparkRenderer;
    probeCount: number;
    sampledColor: THREE.Color; // the DC radiance colour the lit object is sampling
};

export function updateDebugOverlay(overlay: DebugOverlay, camera: THREE.PerspectiveCamera, info: DebugInfo): void {
    if (!overlay.enabled) return;

    const p = camera.position;
    camera.getWorldDirection(_look);
    const c = info.sampledColor;
    const active = info.spark.activeSplats.toLocaleString();
    const max = info.spark.maxSplats.toLocaleString();
    overlay.text.textContent =
        `fps     ${info.fps.toFixed(0)}\n` +
        `pos     ${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}\n` +
        `look    ${_look.x.toFixed(2)}, ${_look.y.toFixed(2)}, ${_look.z.toFixed(2)}\n` +
        `splats  ${active} / ${max}  (lod x${info.spark.lodSplatScale.toFixed(2)})\n` +
        `probes  ${info.probeCount}  sampled rgb ${c.r.toFixed(2)}, ${c.g.toFixed(2)}, ${c.b.toFixed(2)}`;
}

const _look = new THREE.Vector3();
