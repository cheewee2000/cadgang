/** The dry run (cellapi.js dryRunCell): a call to what the API lacks is refused before anything is built. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { initBrep, beginBrepScope } from '../src/core/brep.js';
import { CellDocument, evaluateCells } from '../src/core/cells.js';

await initBrep();

test('a misspelt op is refused when the cell is added, with its line and the names there are', () => {
  const doc = new CellDocument();
  assert.throws(() => doc.addCell({ id: 'lid', code: `export const params = { w: 20 };
export default ({ p, brep, q }) => {
  const body = brep.box(p.w, p.w, 4);
  return brep.filet(body, q.edges(body), 1);
};` }), (err) => /Cell 'lid' line 4: brep\.filet is not in the cell API/.test(err.message) && /brep has: .*\bfillet\b/.test(err.message));
  assert.equal(doc.cells.length, 0);
});

test('a name from another namespace says where it is', () => {
  assert.throws(() => new CellDocument().addCell({ id: 'a', code: 'export default ({ brep }) => brep.sketch();' }), /brep\.sketch is not in the cell API \(there is sk\.sketch\)/);
});

test('the dry run refuses nothing else: the program\'s own logic on stand-in values is not evidence', () => {
  const doc = new CellDocument();
  doc.addCell({ id: 'a', code: `export default ({ brep }) => {
  const body = brep.box(10, 10, 10);
  if (!(brep.volume(body) > 999)) throw new Error('too small');   // a stand-in is not: the dry run throws here
  for (const list of [[1, 2]]) list.map((n) => n.toFixed(1));
  return body;
};` });
  doc.addCell({ id: 'b', code: 'export default ({ input, brep }) => (brep.notYet ? brep.notYet(input) : brep.translate(input, [0, 0, 1]));' });
  const scope = beginBrepScope();
  try { assert.ok(evaluateCells(doc, 'b').value); } finally { scope.dispose(); }
});
