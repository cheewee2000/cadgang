// A STEP file a cell imports is saved again from CAD: the cell reads the new one, not the solid it first read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBrep, beginBrepScope, exportStep } from '../src/core/brep.js';
import * as ops from '../src/core/ops.js';
import { CellDocument, evaluateCells } from '../src/core/cells.js';

test('a cell that imports a STEP file follows the file when it changes', async () => {
  await initBrep();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadgang-stale-')), file = path.join(dir, 'part.step');
  const save = async (side, at) => { const s = beginBrepScope(); try { fs.writeFileSync(file, await exportStep(ops.box(side, side, side))); } finally { s.dispose(); } fs.utimesSync(file, at, at); };
  ops.setImportRoot(dir);
  const doc = new CellDocument();
  doc.addCell({ id: 'part', code: "export default ({ brep }) => brep.importStep('part.step');" });
  doc.addCell({ id: 'moved', code: 'export default ({ brep, input }) => brep.translate(input, [5, 0, 0]);' });
  const run = () => { const s = beginBrepScope(); try { const r = evaluateCells(doc); return { volume: Math.round(ops.volume(r.value)), cached: r.report.map((c) => !!c.cached) }; } finally { s.dispose(); } };
  try {
    await save(10, new Date(2026, 0, 1));
    assert.deepEqual(run(), { volume: 1000, cached: [false, false] });
    assert.deepEqual(run(), { volume: 1000, cached: [true, true] }, 'unchanged: still from the cache');
    await save(20, new Date(2026, 0, 2));
    assert.deepEqual(run(), { volume: 8000, cached: [false, false] }, 'the cell and the one below it rebuild');
  } finally { ops.setImportRoot(process.cwd()); fs.rmSync(dir, { recursive: true, force: true }); }
});
