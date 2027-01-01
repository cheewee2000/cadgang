// Which parameters break the part: GET /robustness nudges each number on a copy of the document (src/core/robust.js).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { CellDocument, evaluateCells, clearCellCache } from '../src/core/cells.js';
import { beginBrepScope } from '../src/core/brep.js';
import { persistMeasureMemo, saveMeasureMemo } from '../src/core/cellapi.js';
import { cellsRouter } from '../src/server/cells.js';
import { nudges, verdict, summarize } from '../src/core/robust.js';

const doc = new CellDocument();
let base, server;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cells', cellsRouter(doc, '/tmp/cadgang-test'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}/api/cells`;
});
after(() => server?.close());
// which cells answer from the cache, asked of the kernel itself (GET /evaluate builds the geometry first, and then reads it back)
const cached = () => { const scope = beginBrepScope(); try { return evaluateCells(doc, doc.terminal, { stopOnError: false }).report.map((c) => !!c.cached); } finally { scope.dispose(); } };
// the measures the kernel remembers (a bbox, a clash volume), by key, read off the file a kernel keeps them in
const memoFile = path.join(os.tmpdir(), 'cadgang-test', 'robustness-measures.json');
persistMeasureMemo(memoFile);
const measures = () => { saveMeasureMemo(); return JSON.parse(fs.readFileSync(memoFile, 'utf8')).map(([k]) => k).sort().join(); };
const api = async (path, method = 'GET', body) => (await fetch(base + path, { method, headers: body && { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json();

test('each number is nudged down and up, and the answer says which ones break the part and where', async () => {
  clearCellCache();
  // a 2 mm plate, its top rim rounded nearly all the way down, a hole 0.5 mm from the long edge, and a later cell that counts the corners
  await api('/', 'POST', { id: 'plate', code: 'export const params = { w: 40, d: 20, t: 2, spare: 7, vented: true }; export default ({ p, brep }) => brep.box(p.w, p.d, p.t);' });
  await api('/', 'POST', { id: 'round', code: 'export const params = { r: 1.9 }; export default ({ p, brep, q, input }) => brep.fillet(input, q.edges(input).where((e) => e.center[2] > brep.bbox(input).max[2] - 0.01), p.r, { strict: true });' });
  await api('/', 'POST', { id: 'hole', code: 'export const params = { y: 6 }; export default ({ p, brep, input }) => brep.subtract(input, brep.translate(brep.cylinder(3.5, 10), [0, p.y, -5]));' });
  await api('/', 'POST', { id: 'mark', code: "export default ({ q, input }) => { q.edges(input).linear().along('z').expect(5); return input; };" });
  const built = await api('/evaluate?stopOnError=0');
  assert.deepEqual(built.cells.map((c) => c.status), ['ok', 'ok', 'ok', 'ok']);
  const was = JSON.stringify(doc.toJSON()), undo = doc._undo.length, redo = doc._redo.length;

  const r = await api('/robustness');
  const of = (name, label) => r.trials.find((t) => `${t.cell}.${t.param}` === name && t.label === label);
  assert.deepEqual(r.brittle, ['plate.d', 'plate.t', 'round.r', 'hole.y']);
  assert.deepEqual(r.dead, ['plate.spare']);
  assert.deepEqual(r.fine, ['plate.w']);
  assert.deepEqual(r.skipped, [{ cell: 'plate', param: 'vented', why: 'boolean' }]);
  assert.equal(of('plate.w', '−10%').verdict, 'builds');
  assert.equal(of('plate.spare', '+10%').verdict, 'same');
  // the fillet is a later cell than the thickness it no longer fits, and the kernel's own hint comes with it
  assert.deepEqual([of('plate.t', '−10%').verdict, of('plate.t', '−10%').failed, of('plate.t', '+10%').verdict], ['fails', 'round', 'builds']);
  assert.match(of('plate.t', '−10%').error, /too large.*Measured: the face beside the edge .* is 1\.8 mm across and the fillet asks 1\.9 mm of it/);
  assert.deepEqual([of('round.r', '+10%').verdict, of('round.r', '−10%').verdict], ['fails', 'builds']);
  // the hole breaks out of the side, and the count two cells on no longer holds
  assert.deepEqual([of('hole.y', '+10%').verdict, of('hole.y', '+10%').failed, of('hole.y', '−10%').verdict], ['fails', 'mark', 'builds']);
  assert.match(of('hole.y', '+10%').error, /matched 6 edges, expected 5/);
  assert.equal(of('plate.d', '−10%').failed, 'mark');
  assert.match(r.summary, /^4 of 6 parameters are brittle \(12 nudges of ±10%, [\d.]+ s\):\n- plate\.d −10% \(20 → 18\): cell 'mark' fails: /);
  assert.match(r.summary, /\n- plate\.t −10% \(2 → 1\.8\): cell 'round' fails: .*\nDoes nothing \(1\): plate\.spare\. .*\nFine \(1\): plate\.w\nSkipped \(1\): plate\.vented \(boolean\)$/s);

  // nothing of it is left: the document and its undo history as they were, and every cell still answers from the cache
  const remembered = measures();
  assert.equal((await api('/robustness?percent=5')).trials[0].to, 38);
  assert.equal(measures(), remembered, 'and the memos hold what they held');
  assert.equal(JSON.stringify(doc.toJSON()), was);
  assert.deepEqual([doc._undo.length, doc._redo.length], [undo, redo]);
  assert.deepEqual(cached(), [true, true, true, true]);

  // one cell's parameters, a count moved by one, and a cap that stops it
  const some = await api('/robustness?cells=hole,round&seconds=0');
  assert.deepEqual(some.trials.map((t) => [t.cell, t.param, t.verdict]), [['round', 'r', undefined], ['round', 'r', undefined], ['hole', 'y', undefined], ['hole', 'y', undefined]]);
  assert.match(some.summary, /Not reached \(4, the 0 s cap\): round\.r −10%, round\.r \+10%, hole\.y −10%, hole\.y \+10%$/);
  assert.match((await api('/robustness?cells=nope')).error, /nope/);

  // and nothing a trial built was kept (so nothing was pushed out for it): the hole where the last nudge put it is built when it is asked for
  await api('/hole', 'PATCH', { params: { y: 6.3 } });
  assert.deepEqual(cached(), [true, true, false, false]);
});

test('a nudge that builds is read for what should have held: the bodies, the warnings, the validity', () => {
  const cells = (logs = []) => [{ id: 'base', kind: 'model', status: 'ok', error: null, logs }], out = { bodies: 2, voids: 0, volume: 100, valid: true, faces: 12, print: 'a', parts: [{ name: 'case', count: 1 }, { name: 'lid', count: 1 }] };
  const base = { cells: cells([{ level: 'warn', text: 'fillet: not every edge took its radius — 1 of 4 at R1.5' }]), assertions: [], out };
  const after = (o, logs = base.cells[0].logs) => verdict(base, { cells: cells(logs), assertions: [], out: { ...out, ...o } });
  assert.deepEqual(after({}), { verdict: 'same' });
  assert.deepEqual(after({ print: 'b', faces: 10 }), { verdict: 'builds', faces: [12, 10] });
  assert.deepEqual(after({ print: 'b', bodies: 5, parts: [{ name: 'case', count: 5 }] }), { verdict: 'changed', why: ["bodies 2 → 5 ('case' 1 → 5, 'lid' 1 → 0)"] });
  assert.deepEqual(after({ print: 'b', valid: false, volume: 0 }).why, ["the output no longer passes the kernel's validity check", 'the output is empty']);
  assert.match(after({ print: 'b', voids: 4 }).why[0], /^4 closed voids inside a body that were not there/);
  // the warning that was already there, with other numbers in it, is not news; another one is
  assert.equal(after({ print: 'b' }, [{ level: 'warn', text: 'fillet: not every edge took its radius — 2 of 4 at R1.2' }]).verdict, 'builds');
  assert.deepEqual(after({ print: 'b' }, [...base.cells[0].logs, { level: 'warn', text: 'subtract() removed nothing' }]).why, ["new warning in 'base': subtract() removed nothing"]);
  assert.deepEqual(verdict(base, { cells: cells(), assertions: [], out: null }).why, ['the output has no solid']);

  const d = new CellDocument();
  d.addCell({ id: 'ring', code: 'export const params = { n: 2, gap: 0, label: "a" }; export default ({ p, brep }) => brep.box(p.n, 1, 1);' });
  d.addCell({ id: 'limit', kind: 'assert', code: 'export const params = { min: 1 }; export default ({ input }) => input;' });
  const n = nudges(d, { whole: ['ring.n'] });
  assert.deepEqual(n.trials.map((t) => [t.param, t.to, t.label]), [['n', 1, '−1'], ['n', 3, '+1']]);
  assert.deepEqual(n.skipped.map((s) => s.why), ['0: a fraction of it is no change', 'string', "a check's own limit"]);
  assert.match(summarize({ ...n, percent: 10, ms: 0 }).summary, /^0 of 1 parameter is brittle \(0 nudges of ±10% or ±1, 0\.0 s\)\.\nSkipped/);
});
