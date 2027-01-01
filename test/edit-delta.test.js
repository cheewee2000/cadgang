// What an edit did to the bodies, said with the edit: POST /baseline, the edit, /evaluate?delta=1 (src/core/delta.js).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { CellDocument, clearCellCache } from '../src/core/cells.js';
import { cellsRouter } from '../src/server/cells.js';
import { measureBody } from '../src/core/compare.js';
import { editDelta } from '../src/core/delta.js';

// A box as 12 triangles, measured: what the server keeps of a body.
const box = (name, [x, y, z], [w, d, h], key) => {
  const p = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => [x + (i & 1 ? w : 0), y + (i & 2 ? d : 0), z + (i & 4 ? h : 0)]);
  const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
  return { name, key, ...measureBody({ positions: Float32Array.from(p), indices: Uint32Array.from(quads.flatMap(([a, b, c, e]) => [a, b, c, a, c, e])) }) };
};

test('the delta is one line a changed body, and flags the ones the edit was not meant to touch', () => {
  const screws = (z, key) => [0, 1, 2, 3].map((i) => box('screw', [10 * i, 0, z], [3, 3, 8], `${key}${i}`));
  const olds = [box('base', [0, 0, 0], [60, 40, 5], 'b1'), box('lid', [0, 0, 20], [60, 40, 4], 'l1'), ...screws(24, 's')];
  assert.equal(editDelta(olds, olds, { cell: 'lid' }), 'no body changed (6)');

  // the lid 2 mm thicker, and the screws ride up with it
  const news = [olds[0], box('lid', [0, 0, 20], [60, 40, 6], 'l2'), ...screws(26, 't')];
  assert.deepEqual(editDelta(olds, news, { cell: 'lid' }), {
    changed: ['lid: volume +4800 mm³ (+50%), box max z +2'],
    alsoChanged: ['screw ×4: moved [0, 0, 2] mm'],
    unchanged: 1,
  });
  assert.deepEqual(editDelta(olds, news, { cell: 'lid', expect: ['lid', 'screw'] }).alsoChanged, undefined, 'expect says the screws were meant to move');
  assert.deepEqual(editDelta(olds, news, { expect: ['base'] }).expectedButUnchanged, ['base']);
  assert.deepEqual(editDelta(olds, news.map((b) => (b.name === 'lid' ? { ...b, name: 'lid, aluminum' } : b)), { cell: 'lid' }).changed, ['lid, aluminum: volume +4800 mm³ (+50%), box max z +2 (was lid)'], 'the material in a name is not another body');
  assert.equal(editDelta(olds, news, { cell: 'dims' }).alsoChanged, undefined, 'a cell that names no body expects nothing in particular');

  // the same key is the same body whatever its mesh says, and a new key that measures the same is unchanged too
  const coarse = { ...olds[0], volume: olds[0].volume * 1.01 };
  assert.equal(editDelta(olds, [coarse, ...olds.slice(1)]), 'no body changed (6)');
  assert.equal(editDelta(olds, [box('base', [0, 0, 0], [60, 40, 5], 'b2'), ...olds.slice(1)]), 'no body changed (6)');

  // a part of several solids: the further ones are numbered, 'posts 2', and are the cell's own all the same
  const posts = ['posts', 'posts 2', 'posts 3'].map((name, i) => box(name, [10 * i, 0, 0], [3, 3, 8], `q${i}`));
  assert.deepEqual(editDelta([], [...posts, box('posts holder', [0, 0, -2], [30, 3, 2], 'h')], { cell: 'posts' }), {
    changed: ['posts: added, 72 mm³, 3 × 3 × 8 mm', 'posts 2: added, 72 mm³, 3 × 3 × 8 mm', 'posts 3: added, 72 mm³, 3 × 3 × 8 mm'],
    alsoChanged: ['posts holder: added, 180 mm³, 30 × 3 × 2 mm'],
    unchanged: 0,
  });

  const many = Array.from({ length: 14 }, (_, i) => box(`part_${i}`, [0, 0, 10 * i], [5 + i, 5, 5], `p${i}`));
  const d = editDelta([], many, { cap: 10 });
  assert.equal(d.changed.length, 11);
  assert.equal(d.changed[10], '+ 4 more');
  assert.equal(d.changed[0], 'part_0: added, 125 mm³, 5 × 5 × 5 mm');
});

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
const edit = async (id, patch, query = '') => { await api('/baseline', 'POST'); await api(`/${id}`, 'PATCH', patch); return (await api(`/evaluate?stopOnError=0&delta=1&edited=${id}${query}`)).delta; };

test('an edit over HTTP answers with its delta, and the baseline is never built for it', async () => {
  clearCellCache();
  assert.deepEqual(await api('/baseline', 'POST'), { baseline: true }, 'an empty document is a baseline of no bodies');
  await api('/', 'POST', { id: 'base', code: 'export const params = { h: 5 }; export default ({ p, brep }) => brep.box(60, 40, p.h);' });
  await api('/', 'POST', { id: 'lid', code: 'export const params = { t: 4 }; export default ({ p, brep }) => brep.translate(brep.box(60, 40, p.t), [0, 0, 20]);' });
  await api('/', 'POST', { id: 'case', refs: ['base', 'lid'], code: 'export default ({ brep, inputs }) => brep.compound(inputs.base, inputs.lid);' });
  assert.deepEqual((await api('/evaluate?delta=1&edited=case')).delta, { changed: ['base: added, 12000 mm³, 60 × 40 × 5 mm', 'lid: added, 9600 mm³, 60 × 40 × 4 mm'], unchanged: 0 });

  assert.deepEqual(await edit('lid', { params: { t: 6 } }), { changed: ['lid: volume +4800 mm³ (+50%), box max z +2'], unchanged: 1 });
  assert.deepEqual(await edit('base', { params: { h: 5 } }), 'no body changed (2)');
  assert.deepEqual(await edit('lid', { params: { t: 6 } }, `&expect=${encodeURIComponent('["base"]')}`), 'no body changed (2)');
  assert.deepEqual(await edit('base', { params: { h: 8 } }, `&expect=${encodeURIComponent('["lid"]')}`), { alsoChanged: ['base: volume +7200 mm³ (+60%), box max z +3'], expectedButUnchanged: ['lid'], unchanged: 1 });

  // a cell that breaks: no delta beside its error, and its fix is compared with the last model that built
  // (it throws in its own code: a call to something the cell API lacks is refused before it is stored, where cells are dry-run)
  assert.equal(await edit('lid', { code: 'export default () => { throw new Error("broken on purpose"); };' }), undefined);
  assert.deepEqual(await edit('lid', { code: 'export default ({ brep }) => brep.translate(brep.box(60, 40, 6), [0, 0, 30]);' }), { changed: ['lid: moved [0, 0, 10] mm'], unchanged: 1 });

  // the document moved without a delta being asked (the user's own edit): the baseline is read back from the cell cache
  await api('/base', 'PATCH', { params: { h: 9 } });
  await api('/evaluate');
  assert.deepEqual(await edit('lid', { params: {} }), 'no body changed (2)');
  // and when it is not there, the edit goes without: nothing is built to tell a delta
  await api('/base', 'PATCH', { params: { h: 10 } });
  clearCellCache();
  assert.deepEqual(await api('/baseline', 'POST'), { baseline: false });
  assert.match((await api('/evaluate?delta=1')).delta, /^no baseline/);
});

test('an assembly handed on as the next cell\'s input keeps its bodies apart: the delta names the part that changed', async () => {
  doc.clear(); clearCellCache();
  const add = async (cell) => { await api('/baseline', 'POST'); await api('/', 'POST', cell); return (await api(`/evaluate?stopOnError=0&delta=1&edited=${cell.id}`)).delta; };
  await add({ id: 'tray', code: 'export default ({ brep }) => brep.box(40, 30, 4);' });
  assert.deepEqual(await add({ id: 'tray_with_post', code: "export const params = { h: 12 }; export default ({ p, brep, input }) => brep.compound(input, brep.name(brep.translate(brep.box(6, 6, p.h), [0, 0, 4]), 'post'));" }),
    { changed: ['post: added, 432 mm³, 6 × 6 × 12 mm'], unchanged: 1 });
  // the output is now an assembly (tray, post) inside an assembly: it was one body called 'tray', so the cap read as the tray growing and the post going
  assert.deepEqual(await add({ id: 'tray_with_cap', code: "export default ({ brep, input }) => brep.compound(input, brep.name(brep.translate(brep.box(10, 10, 2), [12, 0, 4]), 'cap'));" }),
    { changed: ['cap: added, 200 mm³, 10 × 10 × 2 mm'], unchanged: 2 });
  assert.deepEqual(await edit('tray_with_post', { params: { h: 16 } }), { changed: ['post: volume +144 mm³ (+33.33%), box max z +4'], unchanged: 2 });
  await api('/baseline', 'POST');
  await api('/tray_with_post', 'DELETE');
  assert.deepEqual((await api('/evaluate?stopOnError=0&delta=1&edited=tray_with_post')).delta, { changed: ['post: removed (576 mm³)'], unchanged: 2 });
});

test('a cell that makes several solids is expected to change all of them', async () => {
  doc.clear(); clearCellCache();
  await api('/baseline', 'POST');
  await api('/', 'POST', { id: 'standoff_posts', code: 'export default ({ brep }) => brep.linearPattern(brep.box(4, 4, 8), [10, 0, 0], 4);' });
  const delta = (await api('/evaluate?stopOnError=0&delta=1&edited=standoff_posts')).delta;
  assert.equal(delta.alsoChanged, undefined);
  assert.deepEqual(delta.changed.map((l) => l.split(':')[0]), ['standoff_posts', 'standoff_posts 2', 'standoff_posts 3', 'standoff_posts 4']);
});
