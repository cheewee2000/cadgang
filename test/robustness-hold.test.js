// A robustness trial holds the kernel's memos (src/server/cells.js outcome) and gives the loop a turn while it does.
// Requests that arrive in that turn wait for the build lock: they answer right, and the real shapes outlive the sweep.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

// With no room at all every cell a trial builds settles first, so every trial yields inside its hold.
process.env.CADGANG_BREP_ROOM = '0';
const { CellDocument, clearCellCache } = await import('../src/core/cells.js');
const { cellsRouter } = await import('../src/server/cells.js');
const { progress } = await import('../src/core/brep.js');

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
const api = async (path, method = 'GET', body) => (await fetch(base + path, { method, headers: body && { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json();

test('an evaluate, a topology and an export asked for during a sweep answer as before it, and after it too', async () => {
  clearCellCache();
  await api('/', 'POST', { id: 'plate', code: 'export const params = { w: 40, d: 20, t: 4 }; export default ({ p, brep }) => brep.box(p.w, p.d, p.t);' });
  await api('/', 'POST', { id: 'round', code: "export const params = { r: 3 }; export default ({ p, brep, q, input }) => brep.fillet(input, q.edges(input).linear().along('z').expect(4), p.r);" });
  await api('/', 'POST', { id: 'hole', code: 'export const params = { x: 8, dia: 5 }; export default ({ p, brep, input }) => brep.hole(input, [p.x, 0, brep.bbox(input).max[2]], p.dia);' });
  const step = async () => { const text = await (await fetch(`${base}/export/step`)).text(); return [text.slice(0, 12), text.length > 5000]; };
  const ask = async () => [(await api('/evaluate?stopOnError=0')), (await api('/topology?cell=round')).counts, await step()];
  const told = ([e, counts, s]) => [e.cells.map((c) => c.status), e.measures, counts, s];
  const was = told(await ask());
  assert.deepEqual(was.slice(0, 1).concat(was.slice(2)), [['ok', 'ok', 'ok'], { faces: 10, edges: 24 }, ['ISO-10303-21', true]]);

  let done = false, during = 0;
  const sweep = api('/robustness').then((r) => { done = true; return r; });
  while (!done) { const got = await ask(); if (!done) { during++; assert.deepEqual(told(got), was); } }
  const r = await sweep;
  assert.equal(r.trials.filter((t) => t.verdict).length, 12, r.error);
  assert.ok(during >= 2, `asked ${during} times while the sweep ran`);

  assert.deepEqual(told(await ask()), was);

  // An edit sent from inside a trial's hold, and the build it asks for: the build waits for the trial, and ends the sweep.
  // A trial silences progress.fn for as long as it holds, so a loop turn that finds it gone is inside a hold. The edit's
  // three cells are each announced once: a build let into the hold would be silent, or be built again (with the lock
  // taken off the trials this count is 4).
  let announced = 0;
  progress.fn = (op) => { if (op === 'cell') announced++; };
  let over = false;
  const cut = api('/robustness').finally(() => { over = true; });
  while (progress.fn && !over) await new Promise((r) => setImmediate(r));
  assert.ok(!over, 'a trial gave the loop a turn inside its hold');
  await api('/plate', 'PATCH', { params: { t: 5 } });
  const thick = told(await ask());
  assert.equal((await cut).stopped, 'the document was edited');
  assert.equal(announced, 3);
  progress.fn = null;
  assert.deepEqual([thick[0], +(thick[1].volume / was[1].volume).toFixed(6), thick[2], thick[3]], [['ok', 'ok', 'ok'], 1.25, was[2], was[3]]);
  assert.deepEqual(told(await ask()), thick, 'and what it built is still there to ask again');
});
