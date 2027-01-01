/**
 * A kernel failure says what to try next, from what was measured on the part: each test is a cell-sized
 * program that fails and a piece of the hint it must carry. The hints only measure once something has failed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { initBrep, beginBrepScope } from '../src/core/brep.js';
import * as ops from '../src/core/ops.js';
import { q } from '../src/core/query.js';
import { Sketch } from '../src/core/sketch.js';
import { cellApi } from '../src/core/cellapi.js';

await initBrep();

const inScope = (fn) => { const s = beginBrepScope(); try { return fn(); } finally { s.dispose(); } };
const square = (w, offset = 0) => { const s = new Sketch().on('XY', offset); s.rectangle(-w / 2, -w / 2, w / 2, w / 2); return s; };

test('a selection that matched nothing says which step dropped the last candidates, and how near the nearest was', () => inScope(() => {
  const box = ops.box(60, 40, 24);
  assert.throws(() => ops.fillet(box, q.edges(box).circular(), 1), /matched no edges.*12 of the shape's 12 edges reached \.ofKind\(CIRCLE\) \(12 LINE\) and it kept none/);
  assert.throws(() => q.edges(box).linear().along('z').near([0, 0, 0], 2).expect(1),
    /matched 0 edges, expected 1\. 4 of the shape's 12 edges reached \.near\(\[0,0,0\], 2\) \(4 LINE\) and it kept none: the nearest is 38 mm from that point/);
  assert.throws(() => q.faces(box).cylindrical().one(), /6 of the shape's 6 faces reached \.ofKind\(CYLINDER\) \(6 PLANE\).*They are: PLANE \(area 1440\)/);
  const peg = ops.cylinder(5, 20);
  assert.throws(() => ops.pushPull(peg, q.faces(peg).cylindrical().ofRadius(3), 1), /matched no faces\. 1 of the shape's 3 faces reached \.ofRadius\(3\).*the radii there are 5\./);
  // a shell whose selection matched nothing used to fall through to the fallback and come back as a sealed void
  assert.throws(() => ops.shell(box, q.faces(box).planar().near([0, 0, 50], 1), 2), /shell: .* matched no faces.*the nearest is 26 mm from that point, a PLANE centred at \[0, 0, 24\]/);
  assert.equal(q.edges(box).linear().expect(12).count(), 12, 'a query that matches says nothing more');
}));

test('a chamfer or a strict fillet that does not fit names the edges or the face in its way, and the size that fits', () => inScope(() => {
  const plate = ops.box(20, 20, 4);
  assert.throws(() => ops.chamfer(plate, q.edges(plate), 5), /too large.*Measured: the edges at \[0,10,0\] and \[0,10,4\] are 4 mm apart.*their chamfers need 10 mm — use a distance under 2/);
  const thin = ops.box(40, 20, 2), rim = () => q.edges(thin).where((d) => d.center[2] > 1.9);
  assert.throws(() => ops.chamfer(thin, rim(), 3), /too large.*Measured: the face beside the edge at \[0,10,2\] is 2 mm across and the chamfer asks 3 mm of it — try under 2 mm/);
  assert.throws(() => ops.fillet(thin, rim(), 3, { strict: true }), /too large.*Measured: the face beside the edge at \[0,10,2\] is 2 mm across and the fillet asks 3 mm of it/);
  assert.ok(ops.volume(ops.chamfer(thin, rim(), 1)) < ops.volume(thin), 'one that fits is built');
}));

test('a shell or an inward offset that leaves nothing says whether the part or its rounds were too small', () => inScope(() => {
  const box = ops.box(60, 40, 24), top = (s) => q.faces(s).atExtreme('+z');
  assert.throws(() => ops.shell(box, null, 13), /left nothing.*Measured: the part is 60 × 40 × 24 mm, so 13 mm in from both sides leaves nothing along z — stay under 12 mm/);
  // the open top leaves one wall along z, so y is what runs out
  assert.throws(() => ops.shell(box, top(box), 21), /Measured: the part is 60 × 40 × 24 mm, so 21 mm in from both sides leaves nothing along y — stay under 20 mm/);
  const round = ops.fillet(box, q.edges(box), 1);
  assert.throws(() => ops.shell(round, top(round), 2), /left nothing.*Measured: 20 rounded faces on the part have a radius under 2 mm \(the smallest R1, at .*shell or offset before rounding, or stay under 1 mm/);
  // a hole is a round too, but an inward offset opens it wider: it is not blamed
  const drilled = ops.subtract(ops.fillet(box, q.edges(box).linear().along('z'), 1), ops.cylinder(0.5, 50));
  assert.throws(() => ops.offset(drilled, -2), /Measured: 4 rounded faces/);
}));

test('a shell to exactly half the part errors like its neighbours, and blames a fillet only where there is a round', () => inScope(() => {
  const slab = ops.box(20, 10, 5);
  // 2.5 mm in from both sides of 5: the kernel handed back an inner solid of no volume, and the shell was the solid block
  assert.throws(() => ops.shell(slab, null, 2.5), /left nothing.*Measured: the part is 20 × 10 × 5 mm, so 2\.5 mm in from both sides leaves nothing along z — stay under 2\.5 mm/);
  assert.ok(ops.volume(ops.shell(slab, null, 2.4)) < ops.volume(slab));
  assert.throws(() => ops.shell(slab, null, 3), (e) => /left nothing/.test(e.message) && !/fillet/.test(e.message), 'a plain box has no fillet to blame');
  // a round of exactly the wall collapses too: the advice is a radius over the wall, not one equal to it
  const box = ops.box(40, 30, 20), corners = (r) => ops.fillet(box, q.edges(box).linear().along('z'), r), top = (s) => q.faces(s).atExtreme('+z');
  assert.throws(() => ops.shell(corners(2), top(corners(2)), 2), /left nothing.*Measured: 4 rounded faces on the part have a radius no larger than 2 mm \(the smallest R2, at .*shell or offset before rounding, or stay under 2 mm/);
  assert.ok(ops.volume(ops.shell(corners(2.1), top(corners(2.1)), 2)) > 0);
  // a round that is not measured (a torus) still gets the usual advice, worded for the equal case too
  const peg = ops.cylinder(10, 20), rim = ops.fillet(peg, q.edges(peg).circular(), 1);
  assert.throws(() => ops.shell(rim, null, 2), /left nothing.*a fillet with a radius no larger than the wall thickness is the usual one \(shell BEFORE filleting, or fillet with a radius over the wall\)/);
}));

test('facing() that matched nothing says which way the nearest face does face', () => inScope(() => {
  const tilted = ops.rotate(ops.box(20, 10, 5), 20, [1, 0, 0]);
  assert.throws(() => ops.shell(tilted, q.faces(tilted).facing('+z'), 1),
    /6 of the shape's 6 faces reached \.facing\("\+z"\) \(6 PLANE\) and it kept none: the nearest is 20° off that direction \(the tolerance is 5°\), a PLANE centred at \[0, -1\.7101, 4\.6985\] whose normal is \[0, -0\.342, 0\.9397\]/);
}));

test('facing() that matched nothing names the tolerance that would have kept the nearest face, when it leans that way', () => inScope(() => {
  const tilted = ops.rotate(ops.box(20, 10, 5), 20, [1, 0, 0]);
  assert.throws(() => q.faces(tilted).facing('+z').expect(1), /whose normal is \[0, -0\.342, 0\.9397\] — \.facing\("\+z", 25\) would keep it\./);
  assert.equal(q.faces(tilted).facing('+z', 25).count(), 1, 'and it does');
  // no face of a box is within 45° of its corner's diagonal: a wider tolerance is not the answer there
  assert.throws(() => q.faces(ops.box(10, 10, 10)).facing([1, 1, 1]).expect(1), (e) => /the nearest is 54\.7° off that direction/.test(e.message) && !/would keep it/.test(e.message));
}));

test('a cut that removes nothing and an intersection of two shapes apart say so in the log, with the boxes', () => inScope(() => {
  const logs = [], { brep } = cellApi({ logs }), body = brep.box(60, 40, 24);
  brep.subtract(body, brep.translate(brep.cylinder(3, 10), [0, 0, 40]));
  assert.match(logs.pop().text, /subtract\(\) removed nothing: the tool's box \[-3, -3, 40\] to \[3, 3, 50\] is 16 mm clear of the base's \[-30, -20, 0\] to \[30, 20, 24\] along z/);
  brep.subtract(body, brep.translate(brep.cylinder(3, 10), [0, 0, 40]), brep.translate(brep.cylinder(3, 10), [0, 0, 60]));
  assert.match(logs.pop().text, /none of the 2 tools reaches the base: the nearest one's box \[-3, -3, 40\]/);
  brep.intersect(body, brep.translate(brep.box(5, 5, 5), [100, 0, 0]));
  assert.match(logs.pop().text, /intersect\(\) left no solid.*Measured: the tool's box \[97\.5, -2\.5, 0\] to \[102\.5, 2\.5, 5\] is 67\.5 mm clear of the base's .* along x/);
  brep.subtract(body, brep.box(200, 200, 200, { center: 'xyz' }));
  assert.match(logs.pop().text, /subtract\(\) left no solid.*Measured: the base's box \[-30, -20, 0\] to \[30, 20, 24\] lies inside the tool's \[-100, -100, -100\] to \[100, 100, 100\]/);
  brep.subtract(body, brep.cylinder(3, 50)); brep.intersect(body, brep.box(10, 10, 10));
  assert.equal(logs.length, 0, 'a boolean that did its work says nothing');
}));

test('a sketch that is not closed says where the loose end is and which other loose end is nearest', () => {
  const s = new Sketch(), a = s.point(0, 0), b = s.point(10, 0), c = s.point(10, 10), d = s.point(0, 0.5);
  s.line(a, b); s.line(b, c); s.line(c, d);
  assert.throws(() => s.loops(), /point 0 joins 1 edge, not 2\. Point 0 is a loose end at \(0, 0\), and the nearest other loose end is point 3 at \(0, 0\.5\), 0\.5 mm away — .*s\.line\(3, 0\)/);
});

test('a loft section with a hole in it is named, and a profile drawn across its revolve axis is measured', () => inScope(() => {
  const holed = square(10); holed.circle(holed.anchor(0, 0), 2);
  assert.throws(() => ops.loft([holed, square(10, 20)]), /loft: section 1 of 2 has 2 closed loops, and a loft section is one loop/);
  const whole = new Sketch().on('XZ'); whole.rectangle(-5, 0, 5, 10);
  assert.throws(() => ops.revolve(whole, [0, 0, 1]), /revolve failed.*Measured: the profile reaches 5 mm to one side of the axis and 5 mm to the other/);
  const half = new Sketch().on('XZ'); half.rectangle(0, 0, 5, 10);
  assert.ok(Math.abs(ops.volume(ops.revolve(half, [0, 0, 1])) - Math.PI * 250) < 1);
}));
