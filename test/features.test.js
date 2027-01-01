/**
 * topology() says what holes a part has, not only what faces: each test builds a part with known holes and
 * reads the numbers back, or builds something round that is not a hole and checks nothing is claimed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { initBrep, beginBrepScope } from '../src/core/brep.js';
import * as ops from '../src/core/ops.js';
import { q, topology } from '../src/core/query.js';

await initBrep();

const inScope = (fn) => { const s = beginBrepScope(); try { return fn(); } finally { s.dispose(); } };
const holesOf = (shape) => topology(shape).features.holes;
const kinds = (shape, list) => list.map((i) => topology(shape).faces[i].kind).sort();

test('a grid of holes is one entry with its counts and pitches, and the odd hole beside it stays single', () => inScope(() => {
  let plate = ops.box(80, 50, 6);
  for (const x of [-20, 0, 20]) for (const y of [-8, 8]) plate = ops.hole(plate, [x, y, 6], 3.2);
  plate = ops.hole(plate, [33, 18, 6], 3.2);
  const [grid, odd, ...rest] = holesOf(plate);
  assert.equal(rest.length, 0);
  assert.deepEqual({ ...grid, faces: grid.faces.length, edges: grid.edges.length }, {
    count: 6,
    pattern: { type: 'grid', counts: [2, 3], pitch: [16, 20], along: [[0, 1, 0], [1, 0, 0]], centre: [0, 0, 6] },
    form: 'simple', diameter: 3.2, depth: 6, through: true, axis: [0, 0, -1], at: [-20, -8, 6], faces: 6, edges: 12,
  });
  assert.deepEqual({ ...odd, faces: kinds(plate, odd.faces), edges: odd.edges.length },
    { form: 'simple', diameter: 3.2, depth: 6, through: true, at: [33, 18, 6], axis: [0, 0, -1], faces: ['CYLINDER'], edges: 2 });

  // the same holes, picked by a query: every rim for a chamfer, every wall by its size
  assert.equal(q.faces(plate).holes({ diameter: 3.2 }).cylindrical().expect(7).count(), 7);
  assert.equal(q.faces(plate).holes({ through: false }).count(), 0);
  assert.ok(ops.volume(ops.chamfer(plate, q.edges(plate).holes().atExtreme('+z').expect(7), 0.3)) < ops.volume(plate));
  assert.throws(() => q.faces(plate).holes({ dia: 3.2 }), /filters on diameter, form and through, not 'dia'/);
}));

test('a bolt circle is one entry with its diameter and centre, and a line with its pitch', () => inScope(() => {
  let flange = ops.translate(ops.cylinder(30, 8), [5, -3, 0]);
  for (let i = 0; i < 6; i++) flange = ops.hole(flange, [5 + 20 * Math.cos(i * Math.PI / 3 + 0.2), -3 + 20 * Math.sin(i * Math.PI / 3 + 0.2), 8], 5);
  const [circle, ...rest] = holesOf(flange);
  assert.equal(rest.length, 0);
  assert.deepEqual([circle.count, circle.pattern, circle.diameter, circle.through], [6, { type: 'circle', diameter: 40, centre: [5, -3, 8] }, 5, true]);

  // four at one pitch are a line; the two further along at other spacings are not part of it
  let bar = ops.box(100, 20, 4);
  for (const x of [-40, -30, -20, -10, 10, 40]) bar = ops.hole(bar, [x, 0, 4], 3);
  const found = holesOf(bar), line = found.find((h) => h.pattern);
  assert.deepEqual([found.length, line.count, line.pattern, line.at], [3, 4, { type: 'line', pitch: 10, along: [1, 0, 0], centre: [-25, 0, 4] }, [-40, 0, 4]]);

  // a square of four with a fifth in its middle: the square, and the middle one
  let five = ops.box(60, 60, 5);
  for (const [x, y] of [[-15, -15], [15, -15], [15, 15], [-15, 15], [0, 0]]) five = ops.hole(five, [x, y, 5], 4);
  assert.deepEqual(holesOf(five).map((h) => h.pattern?.counts ?? h.at), [[2, 2], [0, 0, 5]]);
}));

test('a counterbore and a countersink are one hole each, with their steps from the mouth inward', () => inScope(() => {
  const bored = ops.hole(ops.box(30, 30, 10), [4, -2, 10], 5, { counterbore: { diameter: 10, depth: 4 } });
  const [cb, ...none] = holesOf(bored);
  assert.equal(none.length, 0);
  assert.deepEqual({ ...cb, faces: kinds(bored, cb.faces), edges: cb.edges.length }, {
    form: 'counterbore', diameter: 5, depth: 10, through: true, at: [4, -2, 10], axis: [0, 0, -1],
    steps: [{ diameter: 10, depth: 4 }, { diameter: 5, depth: 6 }], faces: ['CYLINDER', 'CYLINDER', 'PLANE'], edges: 2,
  });
  assert.equal(q.faces(bored).holes({ form: 'counterbore' }).count(), 3);

  // drilled from below: the mouth is on the underside and the axis points up
  const sunk = ops.hole(ops.box(30, 30, 10), [3, 2, 0], 4, { direction: [0, 0, 1], countersink: { diameter: 8, angle: 90 } });
  const [cs] = holesOf(sunk);
  assert.deepEqual({ ...cs, faces: kinds(sunk, cs.faces), edges: cs.edges.length }, {
    form: 'countersink', diameter: 4, depth: 10, through: true, at: [3, 2, 0], axis: [0, 0, 1],
    steps: [{ diameter: 8, to: 4, depth: 2, angle: 90 }, { diameter: 4, depth: 8 }], faces: ['CONE', 'CYLINDER'], edges: 2,
  });
}));

test('a blind hole has its depth, its floor and one rim; a rounded floor is still its depth', () => inScope(() => {
  const blind = ops.hole(ops.box(30, 30, 10), [0, 0, 10], 6, { depth: 7 });
  const [h, ...none] = holesOf(blind);
  assert.equal(none.length, 0);
  assert.deepEqual({ ...h, faces: kinds(blind, h.faces) },
    { form: 'simple', diameter: 6, depth: 7, through: false, at: [0, 0, 10], axis: [0, 0, -1], faces: ['CYLINDER', 'PLANE'], edges: h.edges });
  assert.equal(h.edges.length, 1);
  assert.deepEqual(topology(blind).edges[h.edges[0]].center, [0, 0, 10]);
  const round = ops.fillet(blind, q.edges(blind).circular().where((d) => d.center[2] < 5), 1);
  assert.deepEqual(holesOf(round).map((x) => [x.diameter, x.depth, x.through]), [[6, 7, false]]);
}));

test('what is round and not a hole is not reported: a boss, a filleted block, a slot, a notch, a groove round an island', () => inScope(() => {
  const block = () => ops.box(40, 30, 10), at = (s, v) => ops.translate(s, v);
  assert.deepEqual(holesOf(ops.union(ops.box(30, 30, 5), ops.cylinder(4, 12))), [], 'a boss');
  // every edge rounded, inside corners too: quarter cylinders facing both ways, none of them a full turn
  const step = ops.union(block(), at(ops.box(20, 30, 10), [-10, 0, 10]));
  const rounded = ops.fillet(step, q.edges(step), 2);
  assert.ok(topology(rounded).faces.some((f) => f.kind === 'CYLINDER'));
  assert.deepEqual(holesOf(rounded), [], 'a filleted block');
  assert.deepEqual(holesOf(ops.subtract(block(), ops.union(at(ops.cylinder(3, 10), [-6, 0, 0]), at(ops.cylinder(3, 10), [6, 0, 0]), ops.box(12, 6, 10)))), [], 'a slot');
  assert.deepEqual(holesOf(ops.subtract(block(), at(ops.cylinder(4, 10), [20, 0, 0]))), [], 'a hole half out of the side');
  assert.deepEqual(holesOf(ops.subtract(block(), at(ops.subtract(ops.cylinder(8, 3), ops.cylinder(5, 3)), [0, 0, 7]))), [], 'a groove round an island');
  // in an assembly the bolt through a hole is not one, and the hole still is
  const bolt = at(ops.union(ops.cylinder(2.4, 20), at(ops.cylinder(4, 3), [0, 0, 20])), [0, 0, -5]);
  assert.deepEqual(holesOf(ops.compound(ops.hole(block(), [0, 0, 10], 5), bolt)).map((h) => h.diameter), [5]);
}));

test('a hole through a curved wall, and one at a slant, are read with their own axes', () => inScope(() => {
  const tube = ops.subtract(ops.cylinder(10, 40), ops.cylinder(8, 40));
  const found = holesOf(ops.hole(tube, [10, 0, 20], 4, { direction: [-1, 0, 0], depth: 6 }));
  const cross = found.find((h) => h.diameter === 4), bore = found.find((h) => h.diameter === 16);
  assert.equal(found.length, 2);
  // as deep as the wall where it is deepest: from the outside at 10 to where the bore's curve lets go of it
  assert.deepEqual({ ...cross, faces: 0, edges: 0 },
    { form: 'simple', diameter: 4, depth: Math.round((10 - Math.sqrt(8 * 8 - 2 * 2)) * 1e4) / 1e4, through: true, at: [10, 0, 20], axis: [-1, 0, 0], faces: 0, edges: 0 });
  // the tube's own bore is a hole too, and the window the cross hole cuts in it is not one of its rims
  assert.deepEqual([bore.depth, bore.through, bore.at, bore.edges.length], [40, true, [0, 0, 40], 2]);

  // a bead: the ball's one face has no edge but the hole's two rims, and is still what the hole opens onto
  assert.deepEqual(holesOf(ops.subtract(ops.sphere(10), ops.cylinder(2, 30, { center: 'xyz' }))).map((h) => [h.diameter, h.through, h.depth]),
    [[4, true, Math.round(2 * Math.sqrt(96) * 1e4) / 1e4]]);

  const tilt = 30 * Math.PI / 180;
  const [slant, ...none] = holesOf(ops.subtract(ops.box(40, 40, 10), ops.rotate(ops.cylinder(2, 60, { center: 'xyz' }), 30, [0, 1, 0], [0, 0, 5])));
  assert.equal(none.length, 0);
  assert.deepEqual([slant.diameter, slant.through, slant.axis], [4, true, [-0.5, 0, -0.866]]);
  assert.ok(Math.abs(slant.depth - (10 / Math.cos(tilt) + 4 * Math.tan(tilt))) < 1e-3, `depth ${slant.depth}`);
}));
