// Writes the two revisions test/compare.test.js compares (compare-old.step, compare-new.step), with the cells kernel:
//   node test/fixtures/compare-pair.mjs [folder]
// Between them: the plate is 10 mm longer (changed), the clip sits 12 mm over and a quarter turn round (moved),
// the pin is gone (removed), a rib is new (added), the cover is called lid (renamed); the knob and the post stay.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initBrep, beginBrepScope, exportStep } from '../../src/core/brep.js';
import { CellDocument, evaluateCells } from '../../src/core/cells.js';

const rev = (v2) => `export default ({ brep, q }) => {
  const hole = (x) => brep.translate(brep.cylinder(3, 9), [x, 0, -2]);
  const plate = brep.name(brep.subtract(brep.box(${v2 ? 90 : 80}, 50, 5), hole(-30), hole(30)), 'plate');
  const post = brep.name(brep.translate(brep.cylinder(6, 30), [-30, 15, 5]), 'post');
  const knob = brep.name(brep.translate(((c) => brep.fillet(c, q.edges(c), 2))(brep.cylinder(8, 12)), [0, -12, 5]), 'knob');
  const ell = brep.union(brep.box(20, 6, 4, { center: '' }), brep.box(6, 14, 4, { center: '' }));
  const clip = brep.name(${v2 ? 'brep.translate(brep.rotate(ell, 90), [20, 12, 5])' : 'brep.translate(ell, [20, 0, 5])'}, 'clip');
  const cover = brep.name(brep.translate(brep.box(16, 16, 3), [0, 15, 5]), '${v2 ? 'lid' : 'cover'}');
  const extra = ${v2 ? "brep.name(brep.translate(brep.box(4, 40, 10), [-12, 0, 5]), 'rib')" : "brep.name(brep.translate(brep.cylinder(2, 12), [30, -18, 5]), 'pin')"};
  return brep.compound(plate, post, knob, clip, cover, extra);
};`;

const dir = process.argv[2] || path.dirname(fileURLToPath(import.meta.url));
await initBrep();
for (const [file, v2] of [['compare-old.step', false], ['compare-new.step', true]]) {
  const doc = new CellDocument();
  doc.addCell({ id: 'bracket', code: rev(v2) });
  const scope = beginBrepScope();
  try { fs.writeFileSync(path.join(dir, file), await exportStep(evaluateCells(doc, 'bracket').value, { name: 'bracket' })); } finally { scope.dispose(); }
  console.log(path.join(dir, file));
}
