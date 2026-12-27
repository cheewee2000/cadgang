import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { NURBSCurve } from 'three/examples/jsm/curves/NURBSCurve.js';
import { parseDxf } from '../web/dxf.js';

const dxf = (pairs) => pairs.map(([c, v]) => `${c}\n${v}`).join('\n') + '\n';
const bounds = (parts) => {
  const b = new THREE.Box3();
  for (const p of parts) for (let i = 0; i < p.lines.length; i += 3) b.expandByPoint(new THREE.Vector3(p.lines[i], p.lines[i + 1], p.lines[i + 2]));
  return b;
};

test('dxf: lines, bulged polyline, circle, arc, block insert, text skipped', () => {
  const text = dxf([
    [0, 'SECTION'], [2, 'BLOCKS'],
    [0, 'BLOCK'], [2, 'B'], [10, 0], [20, 0], [30, 0],
    [0, 'LINE'], [8, '0'], [10, 0], [20, 0], [30, 0], [11, 1], [21, 0], [31, 0],
    [0, 'ENDBLK'], [0, 'ENDSEC'],
    [0, 'SECTION'], [2, 'ENTITIES'],
    [0, 'LINE'], [8, 'OUTLINE'], [10, 0], [20, 0], [30, 0], [11, 10], [21, 0], [31, 0],
    [0, 'LWPOLYLINE'], [8, 'OUTLINE'], [70, 1], [10, 0], [20, 0], [10, 10], [20, 0], [42, 1], [10, 10], [20, 10], // bulge 1 = semicircle
    [0, 'CIRCLE'], [8, 'HOLES'], [10, 5], [20, 5], [40, 2],
    [0, 'ARC'], [8, 'HOLES'], [10, 0], [20, 0], [40, 4], [50, 0], [51, 90],
    [0, 'INSERT'], [8, 'PARTS'], [2, 'B'], [10, 100], [20, 0], [30, 0], [41, 5], [50, 90],   // 5 long, rotated to +Y
    [0, 'TEXT'], [8, 'NOTES'], [10, 0], [20, 0], [1, 'hello'],
    [0, 'ENDSEC'], [0, 'EOF'],
  ]);
  const { parts, skipped } = parseDxf(text, { THREE, NURBSCurve });
  assert.deepEqual(parts.map((p) => p.name).sort(), ['HOLES', 'OUTLINE', 'PARTS']);
  assert.deepEqual(skipped, { TEXT: 1 });
  const holes = bounds(parts.filter((p) => p.name === 'HOLES'));
  assert.ok(Math.abs(holes.max.x - 7) < 1e-6 && Math.abs(holes.min.y - 0) < 1e-6, 'circle r2 at (5,5) and arc r4 bound HOLES');
  const outline = bounds(parts.filter((p) => p.name === 'OUTLINE'));
  assert.ok(outline.max.x > 14.9 && outline.max.x < 15.01, `semicircle bulge reaches x=15, got ${outline.max.x}`);
  const ins = bounds(parts.filter((p) => p.name === 'PARTS'));
  assert.ok(Math.abs(ins.min.x - 100) < 1e-6 && Math.abs(ins.max.y - 5) < 1e-6, 'block scaled 5 and rotated 90° stands up at x=100');
});

test('dxf: no drawable entities → empty parts', () => {
  const { parts } = parseDxf(dxf([[0, 'SECTION'], [2, 'ENTITIES'], [0, 'TEXT'], [1, 'x'], [0, 'ENDSEC'], [0, 'EOF']]), { THREE, NURBSCurve });
  assert.equal(parts.length, 0);
});

// Checked against ezdxf on a generated file: ARC, CIRCLE and polylines with a -Z normal already agreed; these did not.
test('dxf: an ellipse, a spline and a block insert with a -Z normal land where the drawing has them', () => {
  const down = [[210, 0], [220, 0], [230, -1]];
  const one = (ents, blocks = []) => parseDxf(dxf([[0, 'SECTION'], [2, 'BLOCKS'], ...blocks, [0, 'ENDSEC'], [0, 'SECTION'], [2, 'ENTITIES'], ...ents, [0, 'ENDSEC'], [0, 'EOF']]), { THREE, NURBSCurve });
  const r = (b) => [b.min.x, b.max.x, b.min.y, b.max.y].map((v) => +v.toFixed(2));
  // half an ellipse about (110, 20), major axis 20 along +X, minor 10: world coordinates, and with -Z it turns the other way (below the axis)
  assert.deepEqual(r(bounds(one([[0, 'ELLIPSE'], [8, '0'], [10, 110], [20, 20], [30, 0], [11, 20], [21, 0], [31, 0], [40, 0.5], [41, 0], [42, Math.PI], ...down]).parts)), [90, 130, 10, 20]);
  // a clamped cubic through x 10..60
  const ctrl = [[10, 0], [20, 10], [50, 10], [60, 0]], knots = [0, 0, 0, 0, 1, 1, 1, 1];
  const spline = [[0, 'SPLINE'], [8, '0'], [70, 8], [71, 3], ...knots.map((k) => [40, k]), ...ctrl.flatMap(([x, y]) => [[10, x], [20, y], [30, 0]]), ...down];
  assert.deepEqual(r(bounds(one(spline).parts)).slice(0, 2), [10, 60]);
  // a 10 mm line placed at (50, 0) in a plane seen from behind: its point is in that plane, so it lies at x -60..-50
  const block = [[0, 'BLOCK'], [2, 'B'], [10, 0], [20, 0], [30, 0], [0, 'LINE'], [8, '0'], [10, 0], [20, 0], [30, 0], [11, 10], [21, 0], [31, 0], [0, 'ENDBLK']];
  assert.deepEqual(r(bounds(one([[0, 'INSERT'], [8, '0'], [2, 'B'], [10, 50], [20, 0], [30, 0], ...down], block).parts)).slice(0, 2), [-60, -50]);
});

test('dxf: a closed periodic spline stays inside its control points', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]], ctrl = [...sq, ...sq.slice(0, 3)], knots = [-3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7];   // 4 points wrapped by the degree
  const text = dxf([[0, 'SECTION'], [2, 'ENTITIES'], [0, 'SPLINE'], [8, '0'], [70, 11], [71, 3], ...knots.map((k) => [40, k]), ...ctrl.flatMap(([x, y]) => [[10, x], [20, y], [30, 0]]), [0, 'ENDSEC'], [0, 'EOF']]);
  const b = bounds(parseDxf(text, { THREE, NURBSCurve }).parts);
  assert.ok(b.min.x >= 0 && b.min.y >= 0 && b.max.x <= 10 && b.max.y <= 10, `it ran to ${[b.min.x, b.min.y, b.max.x, b.max.y].map((v) => v.toFixed(1))}`);
});

test('dxf: a polyline with no points does not stop the drawing opening', () => {
  const text = dxf([[0, 'SECTION'], [2, 'ENTITIES'], [0, 'LWPOLYLINE'], [8, '0'], [70, 0], [0, 'POLYLINE'], [8, '0'], [70, 0], [0, 'SEQEND'], [0, 'LINE'], [8, '0'], [10, 0], [20, 0], [30, 0], [11, 10], [21, 0], [31, 0], [0, 'ENDSEC'], [0, 'EOF']]);
  assert.equal(bounds(parseDxf(text, { THREE, NURBSCurve }).parts).max.x, 10);
});
