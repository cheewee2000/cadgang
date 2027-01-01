// A cell whose result is an empty shape (a boolean that left nothing) is a failed cell, with the boolean's measured
// reason, in every answer; and a cell that ran without a ref that did not build says which part it is short.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { CellDocument, clearCellCache } from '../src/core/cells.js';
import { cellsRouter } from '../src/server/cells.js';

const doc = new CellDocument(), exportsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadgang-empty-'));
let base, server;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cells', cellsRouter(doc, '/tmp/cadgang-test', { project: { dir: exportsDir } }));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}/api/cells`;
});
after(() => { server?.close(); fs.rmSync(exportsDir, { recursive: true, force: true }); });
const api = async (p, method = 'GET', body) => {
  const res = await fetch(base + p, { method, headers: body && { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: res.status, data: (res.headers.get('content-type') || '').includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
};

const APART = /Cell 'lens_pocket' built nothing: its result is an empty shape\. intersect\(\) left no solid: the shapes share no volume\..* Measured: the tool's box \[-4, -4, 16\] to \[4, 4, 24\] is 11 mm clear of the base's \[-10, -5, 0\] to \[10, 5, 5\] along z\./;

test('a boolean that leaves nothing fails its cell with the measured reason, in evaluate, topology, render and export', async () => {
  clearCellCache();
  await api('/', 'POST', { id: 'lens_pocket', code: 'export default ({ brep }) => brep.intersect(brep.box(20, 10, 5), brep.translate(brep.sphere(4), [0, 0, 20]));' });
  const walk = await api('/evaluate?stopOnError=0');
  assert.equal(walk.status, 200);
  assert.equal(walk.data.cells[0].status, 'error');
  assert.match(walk.data.cells[0].error, APART);
  assert.match(walk.data.cells[0].logs[0].text, /intersect\(\) left no solid/);
  assert.equal(walk.data.measures, null);
  for (const route of ['/evaluate?stopOnError=1', '/topology', '/preview.png?width=64&height=48', '/export/step?file=lens_pocket', '/export/stl?file=lens_pocket']) {
    const r = await api(route);
    assert.equal(r.status, 400, route);
    assert.match(r.data.error, APART, route);
  }
  assert.deepEqual(fs.readdirSync(exportsDir), [], 'no file is written for a part that is not there');

  // a cut that takes the whole base is the same, with its own reason
  await api('/lens_pocket', 'PATCH', { code: "export default ({ brep }) => brep.subtract(brep.box(10, 10, 5), brep.box(20, 20, 20, { center: 'xyz' }));" });
  assert.match((await api('/evaluate?stopOnError=0')).data.cells[0].error, /built nothing.*subtract\(\) left no solid.*Measured: the base's box \[-5, -5, 0\] to \[5, 5, 5\] lies inside the tool's \[-10, -10, -10\] to \[10, 10, 10\]/);

  // an empty shape along the way, when the cell hands on something else, is still only a warning
  await api('/lens_pocket', 'PATCH', { code: 'export default ({ brep }) => { brep.intersect(brep.box(20, 10, 5), brep.translate(brep.sphere(4), [0, 0, 20])); return brep.box(20, 10, 5); };' });
  const kept = (await api('/evaluate?stopOnError=0')).data;
  assert.equal(kept.cells[0].status, 'ok');
  assert.match(kept.cells[0].logs[0].text, /intersect\(\) left no solid/);
  assert.equal(kept.measures.volume, 1000);
  await api('/lens_pocket', 'DELETE');
});

test('a cell that ran without a ref that did not build says which part is missing, until that part builds', async () => {
  clearCellCache();
  await api('/', 'POST', { id: 'base_plate', code: 'export default ({ brep }) => brep.box(40, 30, 4);' });
  await api('/', 'POST', { id: 'hex_nut', refs: [], code: 'export default () => { throw new Error("broken on purpose"); };' });
  await api('/', 'POST', { id: 'bolt', refs: [], code: 'export default ({ brep }) => brep.translate(brep.cylinder(2, 12), [10, 0, 4]);' });
  await api('/', 'POST', { id: 'assembly', refs: ['base_plate', 'hex_nut', 'bolt'], code: 'export default ({ brep, inputs }) => brep.compound(inputs.base_plate, inputs.hex_nut, inputs.bolt);' });
  for (const pass of ['built', 'from the cache']) {
    const { cells, measures } = (await api('/evaluate?stopOnError=0')).data, asm = cells.find((c) => c.id === 'assembly');
    assert.equal(asm.status, 'ok', pass);   // one broken part does not blank the assembly
    assert.equal(measures.bodies, 2, pass);
    assert.deepEqual(asm.logs, [{ level: 'warn', text: "'hex_nut' did not build, so this cell ran with null in its place: what it made is missing that part. Fix 'hex_nut' first." }], pass);
  }
  await api('/hex_nut', 'PATCH', { code: 'export default ({ brep }) => brep.translate(brep.box(6, 6, 3), [0, 0, 4]);' });
  const fixed = (await api('/evaluate?stopOnError=0')).data;
  assert.deepEqual(fixed.cells.find((c) => c.id === 'assembly').logs, []);
  assert.equal(fixed.measures.bodies, 3);
});

test('a cell that reads input under a broken cell says which cell stood in, until the broken one builds or goes', async () => {
  clearCellCache();
  for (const c of [...doc.cells].reverse()) await api(`/${c.id}`, 'DELETE');   // the cells the tests above left
  await api('/', 'POST', { id: 'base_block', code: 'export default ({ brep }) => brep.box(40, 30, 10);' });
  await api('/', 'POST', { id: 'tall_post', code: 'export default () => { throw new Error("broken on purpose"); };' });
  await api('/', 'POST', { id: 'drilled', code: 'export default ({ brep, input }) => brep.hole(input, [0, 0, 20], 4);' });
  // a part of its own that only lists input in its arguments is built on nothing, and is not warned
  await api('/', 'POST', { id: 'loose_pin', code: 'export default ({ brep, input }) => brep.cylinder(1, 5);' });
  const logsOf = async (id) => (await api('/evaluate?stopOnError=0')).data.cells.find((c) => c.id === id).logs;
  const warn = [{ level: 'warn', text: "'tall_post' above this cell did not build, so its input is 'base_block', the last cell that did: what this cell made is built on that one. Fix 'tall_post' first, or name the cell it should read in refs." }];
  for (const pass of ['built', 'from the cache']) {
    assert.deepEqual(await logsOf('drilled'), warn, pass);   // the hole is in the block, and the answer says so
    assert.deepEqual(await logsOf('loose_pin'), [], pass);
  }
  // the broken cell deleted: the block IS the input now, the same build from the same cache, and nothing to warn of
  await api('/tall_post', 'DELETE');
  assert.deepEqual(await logsOf('drilled'), []);
});
