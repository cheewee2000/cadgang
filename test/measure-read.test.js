// What Measure reads off a drawing and between two faces (web/measure.js, driven here without a page).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { NURBSCurve } from 'three/examples/jsm/curves/NURBSCurve.js';
import { parseDxf } from '../web/dxf.js';
import { createMeasure } from '../web/measure.js';

globalThis.document ??= { createElement: () => ({ addEventListener() {}, remove() {}, style: {} }), querySelector: () => null };
const dxf = (pairs) => pairs.map(([c, v]) => `${c}\n${v}`).join('\n') + '\n';
const lw = (pts, closed = 1) => [[0, 'LWPOLYLINE'], [8, 'A'], [70, closed], ...pts.flatMap(([x, y]) => [[10, x], [20, y]])];
function read(ents) {
  const { parts } = parseDxf(dxf([[0, 'SECTION'], [2, 'ENTITIES'], ...ents, [0, 'ENDSEC'], [0, 'EOF']]), { THREE, NURBSCurve });
  const model = new THREE.Group();
  for (const p of parts) model.add(new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(p.lines, 3)), new THREE.LineBasicMaterial()));
  const measure = createMeasure({ THREE, scene: new THREE.Scene(), renderer: { domElement: {} }, model, getCamera: () => null, layer: null, getOrbit: () => ({ dist: 1 }), say() {} });
  return measure.features.map((f) => (f.kind === 'arc' ? `${f.closed ? 'circle' : 'arc'} ${+(f.closed ? 2 * f.r : f.r).toFixed(1)}` : `line ${+f.a.distanceTo(f.b).toFixed(1)}`));
}

test('a rectangle, a hexagon and a channel are straight edges, not a circle through their corners', () => {
  assert.deepEqual(read(lw([[0, 0], [100, 0], [100, 60], [0, 60]])), ['line 100', 'line 60', 'line 100', 'line 60']);   // it read ⌀116.619, with no corner to snap to
  assert.deepEqual(read(lw(Array.from({ length: 6 }, (_, k) => [20 * Math.cos(k * Math.PI / 3), 20 * Math.sin(k * Math.PI / 3)]))), Array(6).fill('line 20'));
  assert.deepEqual(read(lw([[0, 40], [0, 0], [50, 0], [50, 40]], 0)), ['line 40', 'line 50', 'line 40']);
  assert.deepEqual(read([[0, 'CIRCLE'], [8, 'A'], [10, 0], [20, 0], [40, 10]]), ['circle 20']);
});

// A cylinder's side as a B-rep mesher leaves it: vertices on the two end circles only, long triangles between.
function rod(axis, centre, r = 5, L = 100, n = 64) {
  const pos = [], idx = [];
  for (let k = 0; k < n; k++) { const a = k / n * Math.PI * 2, c = r * Math.cos(a), s = r * Math.sin(a); for (const t of [-L / 2, L / 2]) pos.push(...(axis === 'x' ? [t, c, s] : [c, t, s])); }
  for (let k = 0; k < n; k++) { const a = 2 * k, b = 2 * k + 1, c = 2 * ((k + 1) % n), d = c + 1; idx.push(a, c, b, b, c, d); }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })); m.position.set(...centre); m.userData.faces = [{ first: 0, count: idx.length / 3 }];
  return m;
}
test('the gap between two rods is the gap, crossed or side by side', () => {
  const W = 1000, H = 800;
  for (const [B, first, second] of [[rod('y', [0, 0, 20]), [35, -4.2, 2.7], [-3.5, -30, 16.4]], [rod('x', [0, 0, 20]), [35, -4.9, 1], [10, -4.9, 21]]]) {
    const model = new THREE.Group(); model.add(rod('x', [0, 0, 0]), B); model.updateMatrixWorld(true);
    const cam = new THREE.PerspectiveCamera(40, W / H, 1, 5000); cam.position.set(120, -160, 260); cam.up.set(0, 0, 1); cam.lookAt(0, 0, 10); cam.updateMatrixWorld(true);
    const canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }), style: {} };
    const measure = createMeasure({ THREE, scene: new THREE.Scene(), renderer: { domElement: canvas }, model, getCamera: () => cam, layer: { appendChild() {} }, getOrbit: () => ({ dist: 300 }), say() {} });
    const ev = (p) => { const v = new THREE.Vector3(...p).project(cam); return { clientX: (v.x + 1) / 2 * W, clientY: (1 - v.y) / 2 * H, altKey: false, shiftKey: false }; };
    measure.setOn(true);
    for (const p of [first, second]) measure.click(ev(p));
    const d = measure.dims.find((x) => x.kind === 'dist');
    assert.ok(d, 'a distance was taken');
    const shown = new THREE.Vector3(...d.a).distanceTo(new THREE.Vector3(...d.b));
    assert.ok(Math.abs(shown - 10) < 0.05, `read ${shown.toFixed(3)} for a gap of 10`);   // crossed rods read 47.2: no vertex of either is near where they pass
  }
});
