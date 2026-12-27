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
