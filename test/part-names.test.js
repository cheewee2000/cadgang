// A part's name (and the colour in it) is what the bodies list, the STEP file and the drawing call it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { initBrep, beginBrepScope, tessellateBodies, partsOf } from '../src/core/brep.js';
import { CellDocument, evaluateCells } from '../src/core/cells.js';

const bodies = (shape, name) => tessellateBodies(shape, {}, name).bodies.map((b) => [b.name, b.color ?? null]);

test('a named part keeps its name and colour when it, or the assembly holding it, is moved', async () => {
  await initBrep();
  const doc = new CellDocument();
  doc.addCell({ id: 'asm', code: `export default ({ brep }) => {
    const lid = brep.name(brep.box(20, 20, 2), 'lid #ff0000'), tray = brep.name(brep.translate(brep.box(20, 20, 10), [0, 0, -12]), 'tray');
    return brep.translate(brep.compound(lid, tray), [100, 0, 0]);
  };` });
  doc.addCell({ id: 'one', code: `export default ({ brep }) => brep.mirror(brep.scale(brep.rotate(brep.name(brep.box(5, 5, 5), 'knob #00ff00'), 30), 2), 'XY');` });
  for (const pass of ['built', 'from the cache']) {
    const scope = beginBrepScope();
    try {
      assert.deepEqual(bodies(evaluateCells(doc, 'asm').value, 'asm'), [['lid', [1, 0, 0]], ['tray', null]], pass);
      assert.deepEqual(bodies(evaluateCells(doc, 'one').value, 'one'), [['knob', [0, 1, 0]]], pass);
    } finally { scope.dispose(); }
  }
});

test('two cells with the same program are each named for themselves', async () => {
  await initBrep();
  const doc = new CellDocument();
  doc.addCell({ id: 'screw_left', code: 'export default ({ brep }) => brep.cylinder(2, 10);' });
  doc.addCell({ id: 'screw_right', code: 'export default ({ brep }) => brep.cylinder(2, 10);' });
  const scope = beginBrepScope();
  try {
    const run = evaluateCells(doc, 'screw_right');
    assert.deepEqual(partsOf(run.results.get('screw_left')).map((p) => p.name), ['screw_left']);
    assert.deepEqual(partsOf(run.results.get('screw_right')).map((p) => p.name), ['screw_right']);
  } finally { scope.dispose(); }
});

test('an assembly inside an assembly lists each named part as its own body, built or from the cache; an unnamed group stays one', async () => {
  await initBrep();
  const doc = new CellDocument();
  doc.addCell({ id: 'tray', code: 'export default ({ brep }) => brep.box(40, 30, 4);' });
  doc.addCell({ id: 'tray_with_post', code: "export default ({ brep, input }) => brep.compound(input, brep.name(brep.translate(brep.cylinder(3, 12), [0, 0, 4]), 'post, rubber #ff0000'));" });
  doc.addCell({ id: 'tray_with_cap', code: "export default ({ brep, input }) => brep.compound(input, brep.name(brep.translate(brep.box(10, 10, 2), [12, 0, 4]), 'cap'));" });
  doc.addCell({ id: 'placed', code: 'export default ({ brep, input }) => brep.translate(input, [100, 0, 0]);' });
  // nested within one cell: a named pair, moved, beside a part; and two unnamed groups, which are one body each as before
  doc.addCell({ id: 'kit', refs: [], code: `export default ({ brep }) => { const b = brep.box(5, 5, 5), at = (x) => brep.translate(b, [x, 0, 0]);
    return brep.compound(brep.translate(brep.compound(brep.name(at(0), 'nut'), brep.name(at(10), 'bolt')), [0, 0, 9]), brep.name(at(20), 'washer')); };` });
  doc.addCell({ id: 'rig', refs: [], code: `export default ({ brep }) => { const b = brep.box(5, 5, 5), at = (x, z) => brep.translate(b, [x, 0, z]);
    return brep.compound(brep.compound(at(0, 0), at(0, 20)), brep.compound(at(20, 0), at(20, 20))); };` });
  const three = [['tray', null], ['post, rubber', [1, 0, 0]], ['cap', null]];
  for (const pass of ['built', 'from the cache']) {
    const scope = beginBrepScope();
    try {
      assert.deepEqual(bodies(evaluateCells(doc, 'tray_with_cap').value, 'tray_with_cap'), three, pass);
      assert.deepEqual(bodies(evaluateCells(doc, 'placed').value, 'placed'), three, pass);
      assert.deepEqual(bodies(evaluateCells(doc, 'kit').value, 'kit'), [['nut', null], ['bolt', null], ['washer', null]], pass);
      assert.deepEqual(bodies(evaluateCells(doc, 'rig').value, 'rig'), [['rig', null], ['rig', null]], pass);
    } finally { scope.dispose(); }
  }
});
