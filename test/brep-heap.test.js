// The OCCT heap only grows, and a kernel is replaced when it fills: what an operation leaves behind each time is
// how soon that is. A boolean kept ~170 KB (the validity analyzer) and a fillet ~190 KB (its builder) before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { initBrep, brepHeapBytes, settleBrep, beginBrepScope } from '../src/core/brep.js';
import * as ops from '../src/core/ops.js';
import { q } from '../src/core/query.js';

const MB = 2 ** 20, box = () => ops.box(20, 20, 20);
async function grown(n, fn) {
  for (let i = 0; i < 20; i++) { const s = beginBrepScope(); try { fn(); } finally { s.dispose(); } }   // what the first uses allocate once is not growth
  await settleBrep(); await settleBrep();
  const before = brepHeapBytes();
  for (let i = 0; i < n; i++) { const s = beginBrepScope(); try { fn(); } finally { s.dispose(); } if (i % 100 === 99) await settleBrep(); }
  await settleBrep(); await settleBrep();
  return (brepHeapBytes() - before) / MB;
}

test('booleans, fillets, chamfers, shells and offsets give back what they built with', async () => {
  await initBrep();
  const cases = {
    union: () => ops.union(box(), ops.translate(box(), [10, 0, 0])),
    fillet: () => { const b = box(); ops.fillet(b, q.edges(b).linear().along('z'), 2); },
    chamfer: () => { const b = box(); ops.chamfer(b, q.edges(b).linear().along('z'), 2); },
    shell: () => { const b = box(); ops.shell(b, q.faces(b).facing('+z'), 2); },
    offset: () => ops.offset(box(), 1),
  };
  for (const [name, fn] of Object.entries(cases)) { const mb = await grown(200, fn); assert.ok(mb <= 4, `200 × ${name} grew the heap by ${mb.toFixed(0)} MB`); }
  assert.equal(ops.volume(ops.union(box(), ops.translate(box(), [10, 0, 0]))).toFixed(2), '12000.00');
  const b = box(); assert.equal(ops.volume(ops.fillet(b, q.edges(b).linear().along('z'), 2)).toFixed(2), '7931.33');
});
