// What src/core/brep.js adds to the OCCT glue (patchGlue): an object dropped without delete() is freed when it is
// collected, and a failed operation gives its stack back. Without the first a dropped shape keeps the whole part;
// without the second the kernel dies of "memory access out of bounds" after some 260,000 caught failures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { initBrep, brepKernel, brepHeapBytes, settleBrep, beginBrepScope } from '../src/core/brep.js';
import * as ops from '../src/core/ops.js';
import { q } from '../src/core/query.js';

const MB = 2 ** 20;
// The heap's size is a high-water mark and starts at 100 MB, so it hides a leak. What is in use is read by
// counting the 1 MB blocks that still fit before it grows.
function usedMB(OC) {
  const room = () => { const h = brepHeapBytes(), got = []; for (;;) { const p = OC.___libc_malloc(MB); if (!p) break; got.push(p); if (brepHeapBytes() !== h) break; } got.forEach((p) => OC.___libc_free(p)); return got.length - 1; };
  room();   // the first count may grow the heap; the second reads it
  return brepHeapBytes() / MB - room();
}

test('a shape dropped without delete() is freed when it is collected', async () => {
  await initBrep();
  const OC = brepKernel().getOC(), drop = (n) => { for (let i = 0; i < n; i++) { const mk = new OC.BRepPrimAPI_MakeBox(1, 2, 3); mk.Shape(); } };
  drop(1000); await settleBrep(); await settleBrep();
  const before = usedMB(OC);
  for (let i = 0; i < 10; i++) { drop(2000); await settleBrep(); }   // 20,000 boxes and their builders: 190 MB if nothing frees them
  await settleBrep(); await settleBrep();
  const grew = usedMB(OC) - before;
  assert.ok(grew <= 8, `20,000 dropped boxes kept ${grew.toFixed(0)} MB`);
});

test('a failed operation gives its stack back', async () => {
  await initBrep();
  const OC = brepKernel().getOC(), rest = OC.__cadgangStack.save(), s = beginBrepScope();
  try {
    const plate = ops.box(20, 20, 4);
    assert.throws(() => ops.chamfer(plate, q.edges(plate), 5), /too large/);
    assert.equal(OC.__cadgangStack.save(), rest, 'after a failure that reached the caller');
    try { new OC.gp_Dir(0, 0, 0); assert.fail('a zero direction is refused'); } catch (e) { assert.ok(e instanceof WebAssembly.Exception); }
    assert.ok(OC.__cadgangStack.save() < rest, 'a throw caught outside the kernel module does keep stack: this test would not see a fix otherwise');
  } finally { s.dispose(); }
  await settleBrep();   // between units of work, for the throws swallowed on the way
  assert.equal(OC.__cadgangStack.save(), rest);
});
