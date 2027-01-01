/**
 * A part a STEP places more than once comes to the viewer once: importCadFile with `instances` keeps the first
 * body's triangles and gives each later one { of, at }, the body it repeats and the rigid placement from it.
 * Written out in full again (flatCad: what a project file holds), it is the buffer everyone else still gets.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importCadFile } from '../src/core/step.js';
import { pack } from '../src/server/view.js';
import { readCad, flatCad, atToMatrix } from '../web/cadbuf.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

// fixtures/cube.stp (one solid: product definition #14, shape representation #22 about the placement #126, context #187)
// placed three times in an assembly: where it is, moved, and turned a quarter about z and moved.
const PLACES = [
  { at: [0, 0, 0], z: [0, 0, 1], x: [1, 0, 0] },
  { at: [30, 0, 0], z: [0, 0, 1], x: [1, 0, 0] },
  { at: [0, 40, 5], z: [0, 0, 1], x: [0, 1, 0] },
];
function rack() {
  const cube = fs.readFileSync(path.join(fixtures, 'cube.stp'), 'latin1'), f = (v) => v.map((n) => n.toFixed(1)).join(',');
  const lines = [
    "#1000=PRODUCT('rack','rack',' ',(#19));",
    "#1001=PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE(' ',' ',#1000,.NOT_KNOWN.);",
    "#1002=PRODUCT_DEFINITION(' ','',#1001,#15);",
    "#1003=PRODUCT_DEFINITION_SHAPE('','',#1002);",
    `#1004=SHAPE_REPRESENTATION('rack',(${PLACES.map((_, k) => `#${1100 + 10 * k}`).join(',')}),#187);`,
    '#1005=SHAPE_DEFINITION_REPRESENTATION(#1003,#1004);',
  ];
  PLACES.forEach((p, k) => {
    const n = 1100 + 10 * k;
    lines.push(
      `#${n}=AXIS2_PLACEMENT_3D('',#${n + 1},#${n + 2},#${n + 3});`,
      `#${n + 1}=CARTESIAN_POINT('',(${f(p.at)}));`, `#${n + 2}=DIRECTION('',(${f(p.z)}));`, `#${n + 3}=DIRECTION('',(${f(p.x)}));`,
      `#${n + 4}=NEXT_ASSEMBLY_USAGE_OCCURRENCE('${k + 1}','cube ${k + 1}','',#1002,#14,$);`,
      `#${n + 5}=PRODUCT_DEFINITION_SHAPE('Placement','Placement of an item',#${n + 4});`,
      `#${n + 6}=ITEM_DEFINED_TRANSFORMATION('','',#126,#${n});`,
      `#${n + 7}=(REPRESENTATION_RELATIONSHIP('','',#22,#1004)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#${n + 6})SHAPE_REPRESENTATION_RELATIONSHIP());`,
      `#${n + 8}=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#${n + 7},#${n + 5});`,
    );
  });
  return Buffer.from(cube.replace(/ENDSEC;\s*END-ISO-10303-21;\s*$/, `${lines.join('\n')}\nENDSEC;\nEND-ISO-10303-21;\n`), 'latin1');
}
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
/** Every triangle corner of a packed buffer, body by body. */
const corners = (c, b, what = c.pos) => Array.from(c.idx.subarray(c.bodies[2 * b] * 3, (c.bodies[2 * b] + c.bodies[2 * b + 1]) * 3), (v) => [what[3 * v], what[3 * v + 1], what[3 * v + 2]]);

test('a part placed three times: one body drawn, two that repeat it, and written out they are the three bodies as before', async (t) => {
  const step = rack();
  const flat = await importCadFile(step, { name: 'rack.step' });
  assert.equal(flat.bodies.length, 3);
  assert.ok(flat.bodies.every((b) => b.of == null), 'nobody who does not ask is told of repeats');
  const inst = await importCadFile(step, { name: 'rack.step', instances: true });
  if (inst.bodies.every((b) => b.of == null)) return t.skip('the native importer is not built here, or is an older one: it writes every body out');

  // the records
  assert.deepEqual(inst.bodies.map((b) => b.of ?? null), [null, 0, 0]);
  assert.equal(inst.triangleCount * 3, flat.triangleCount, 'the triangles of one cube, not three');
  assert.deepEqual(inst.bodies.map((b) => [b.name, b.color, b.path ?? null]), flat.bodies.map((b) => [b.name, b.color, b.path ?? null]), 'each keeps its own name and colour');
  for (const k of [1, 2]) {
    assert.deepEqual([inst.bodies[k].first, inst.bodies[k].count], [inst.bodies[0].first, inst.bodies[0].count], 'a repeat has the range of the body it repeats');
    const { at, z, x } = PLACES[k], y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    const want = [0, 1, 2].flatMap((r) => [x[r], y[r], z[r], at[r]]);   // rows of the 3x4: the cube's first placement is the identity
    inst.bodies[k].at.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-9, `body ${k} at[${i}] = ${v}, not ${want[i]}`));
  }
  assert.deepEqual(inst.bbox.min.map(Math.round), flat.bbox.min.map(Math.round));
  assert.deepEqual(inst.bbox.max.map(Math.round), flat.bbox.max.map(Math.round), 'the box is the whole model, repeats in their places');

  // packed, then written out in full: the buffer a caller who did not ask gets
  const packed = ab(pack(inst)), a = readCad(flatCad(packed)), b = readCad(ab(pack(flat)));
  assert.ok(packed.byteLength < ab(pack(flat)).byteLength / 2, 'and it is the smaller for it');
  assert.equal(readCad(packed).names[2].of, 0);
  assert.equal(a.pos.length > readCad(packed).pos.length, true);
  assert.deepEqual(a.raw, b.raw, 'names as they were: no of, no at');
  assert.deepEqual(Array.from(a.bodies), Array.from(b.bodies), 'the same triangle ranges');
  assert.deepEqual(Array.from(a.faces), Array.from(b.faces), 'the same B-rep face ranges');
  assert.equal(a.idx.length, b.idx.length);
  for (let body = 0; body < 3; body++) for (const [what, tol] of [['pos', 1e-4], ['nrm', 1e-4]]) {
    const pa = corners(a, body, a[what]), pb = corners(b, body, b[what]);
    assert.equal(pa.length, pb.length);
    pa.forEach((p, i) => p.forEach((v, j) => assert.ok(Math.abs(v - pb[i][j]) < tol, `body ${body} ${what} of corner ${i}: ${p} is not ${pb[i]}`)));
  }
  const m = atToMatrix(inst.bodies[2].at);
  assert.deepEqual(m.slice(12), [0, 40, 5, 1], 'the placement as a column-major 4x4: its move in the last column');
});

test('a buffer with no repeated part is written out as itself', async () => {
  const flat = ab(pack(await importCadFile(fs.readFileSync(path.join(fixtures, 'asm.step')), { name: 'asm.step', instances: true })));
  assert.equal(flatCad(flat), flat);
});
