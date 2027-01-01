/**
 * The picture Claude gets, cut open and numbered (core/render.js, GET /api/cells/preview.png).
 * A section shows what is inside, the numbers are cadgang_cells_topology's own, and a call without either
 * option draws what it drew before they existed.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import express from 'express';
import { CellDocument, evaluateCells, clearCellCache } from '../src/core/cells.js';
import { cellsRouter } from '../src/server/cells.js';
import { initBrep, tessellate, tessellateBodies, tessellateEdges, brepBBox } from '../src/core/brep.js';
import { topology, edgePaths } from '../src/core/query.js';
import { renderMesh, renderScene } from '../src/core/render.js';

/** The picture's pixels: (x, y) -> [r, g, b]. */
const pixels = (png) => {
  const w = png.readUInt32BE(16), raw = zlib.inflateSync(png.subarray(41, png.length - 16));
  return Object.assign((x, y) => [...raw.subarray(y * (1 + 3 * w) + 1 + 3 * x, y * (1 + 3 * w) + 4 + 3 * x)], { raw });
};
const grey = ([r, g, b]) => Math.abs(r - b) < 12 && r < 250;      // a shaded face
const cut = ([r, g, b]) => r - b > 50;                            // the first body's cap, plain or hatched

const CELLS = {
  // a closed cavity: nothing of it shows from outside
  hollow: 'export default ({ brep }) => brep.subtract(brep.box(40, 40, 40), brep.translate(brep.box(20, 20, 20), [0, 0, 10]))',
  stepped: 'export default ({ brep }) => brep.hole(brep.subtract(brep.box(60, 40, 20), brep.translate(brep.box(30, 20, 10), [-10, -5, 10])), [20, 10, 20], 6)',
  lid: 'export default ({ brep }) => brep.translate(brep.box(60, 40, 3), [0, 0, 24])',
  pair: 'export default ({ brep, inputs }) => brep.compound(inputs.stepped, inputs.lid, brep.translate(inputs.lid, [0, 0, 10]))',
};
const doc = new CellDocument();
let base, server;
const shapeOf = (cell) => evaluateCells(doc, cell).value;
const look = (cell, opts = {}) => {
  const shape = shapeOf(cell), t = tessellateBodies(shape, { tolerance: 0.1 }, cell);
  return { shape, scene: renderScene(t, tessellateEdges(shape, { tolerance: 0.1 }), brepBBox(shape), { theme: 'paper', bodies: t.bodies, ...opts }), topo: topology(shape) };
};

before(async () => {
  await initBrep(); clearCellCache();
  for (const [id, code] of Object.entries(CELLS)) doc.addCell({ id, prompt: id, code, refs: id === 'pair' ? ['stepped', 'lid'] : [] });
  const app = express();
  app.use('/api/cells', cellsRouter(doc, '/tmp/cadgang-test'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}/api/cells`;
});
after(() => server?.close());

test('a render without the options is the picture it was before they existed', async () => {
  // a cube by hand, so the pixels do not ride on the mesher; the hash is of the renderer before section and labels
  const c = [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0], [0, 0, 10], [10, 0, 10], [10, 10, 10], [0, 10, 10]];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
  const mesh = { positions: Float32Array.from(c.flat()), indices: Uint32Array.from(quads.flatMap(([p, q, r, s]) => [p, q, r, p, r, s])) };
  const lines = quads.flatMap(([p, q, r, s]) => [p, q, q, r, r, s, s, p]).flatMap((v) => c[v]);
  const hash = (opts) => crypto.createHash('sha256').update(pixels(renderMesh(mesh, { lines }, { min: c[0], max: c[6] }, opts)).raw).digest('hex');
  assert.equal(hash({ theme: 'paper' }), 'f1ddffd2d6d015259a94cb16abf7d56e750be6b7a79da031509e4dda88d4e5d9');
  assert.equal(hash({ yaw: 120, pitch: 50, width: 200, height: 160 }), 'b421ce22dcc52143c98673bbc381a4691750c53778f0ba9bc9ba8e5eda541c75');

  const plain = Buffer.from(await (await fetch(`${base}/preview.png?cell=stepped`)).arrayBuffer()), shape = shapeOf('stepped');
  const old = renderMesh(tessellate(shape, { tolerance: 0.1 }), tessellateEdges(shape, { tolerance: 0.1 }), brepBBox(shape), { theme: 'paper' });
  assert.deepEqual(pixels(plain).raw, pixels(old).raw, 'the route, asked for neither, still draws the plain mesh');
});

test('a section shows the pocket inside a closed box', () => {
  const opts = { labels: { faces: true }, section: { axis: 1, at: 0 } };   // the default view stands at -y: the far half is kept
  const { scene, topo } = look('hollow', opts), px = pixels(scene.png);
  assert.deepEqual([scene.section.keep, scene.section.seen], [1, true]);
  const at = (p) => scene.cam.project(p).slice(0, 2).map(Math.floor);
  const wall = at([-15, 0, 20]), pocket = at([0, 0, 20]);
  assert.ok(cut(px(...wall)), 'the wall, cut through, is capped');
  assert.equal(scene.faceAt(...wall), -1, 'and the cap is no face of the part');
  assert.ok(grey(px(...pocket)), 'through the pocket the view goes on to a face');
  assert.deepEqual(topo.faces[scene.faceAt(...pocket)].center, [0, 10, 20], 'which is the back wall of the pocket, not the outer skin');
  for (const p of [[-19, 0, 39], [19, 0, 1], [0, 0, 5], [0, 0, 35]]) assert.ok(cut(px(...at(p))), `material at ${p}`);
  for (const p of [[-9, 0, 11], [9, 0, 29]]) assert.ok(grey(px(...at(p))), `the pocket reaches ${p}`);

  // uncut, the same view sees only the skin; kept on the near side, the cut faces away
  const whole = look('hollow', { labels: { faces: true } });
  assert.equal(whole.topo.faces[whole.scene.faceAt(320, 240)].center[1], -20);
  const near = look('hollow', { labels: { faces: true }, section: { axis: 1, at: 0, keep: -1 } });
  assert.equal(near.scene.section.seen, false);
  assert.equal(near.topo.faces[near.scene.faceAt(320, 240)].center[1], -20);
});

test('each body of an assembly is capped in its own tone', () => {
  const { scene } = look('pair', { section: { axis: 0, at: 0 } }), px = pixels(scene.png);
  const tones = [[0, 0, 2], [0, 0, 25.5], [0, 0, 35.5]].map((p) => px(...scene.cam.project(p).slice(0, 2).map(Math.floor)));
  assert.equal(new Set(tones.map((t) => (t[0] > t[2]) + '|' + (t[1] > t[0]))).size, 3, `three bodies, three tones: ${JSON.stringify(tones)}`);
});

/** Label N is on face N: the renderer says so, and so does the ray through its pixel, met with face N as the topology describes it. */
function onItsFace(scene, topo, l) {
  assert.equal(scene.faceAt(l.x, l.y), l.i);
  const f = topo.faces[l.i], ray = scene.cam.ray(l.x + 0.5, l.y + 0.5), eye = scene.cam.eye;
  if (f.kind !== 'PLANE') return false;
  const z = [0, 1, 2].reduce((n, k) => n + (f.center[k] - eye[k]) * f.normal[k], 0) / [0, 1, 2].reduce((n, k) => n + ray[k] * f.normal[k], 0);
  const hit = eye.map((e, k) => e + ray[k] * z);
  assert.ok(z > 0 && [0, 1, 2].every((k) => hit[k] > f.bbox.min[k] - 0.05 && hit[k] < f.bbox.max[k] + 0.05), `label ${l.i} at ${hit.map((v) => v.toFixed(2))} is not on face ${l.i} (${JSON.stringify(f.bbox)})`);
  return true;
}

test('the number drawn on a face is that face in cadgang_cells_topology, and a hidden face gets none', () => {
  for (const [cell, yaw, least] of [['stepped', -35, 6], ['stepped', 145, 5], ['pair', -35, 11]]) {
    const { scene, topo } = look(cell, { yaw, labels: { faces: true } });
    const faces = scene.labels.filter((l) => l.type === 'face');
    assert.equal(faces.length, scene.labels.length);
    assert.ok(faces.filter((l) => onItsFace(scene, topo, l)).length >= least, `${cell} from ${yaw}: ${faces.length} labels`);
    assert.equal(new Set(faces.map((l) => l.i)).size, faces.length, 'no face twice');
    // a flat face turned away from the eye cannot be seen
    const eye = scene.cam.eye, away = topo.faces.filter((f) => f.kind === 'PLANE' && [0, 1, 2].reduce((n, k) => n + (eye[k] - f.center[k]) * f.normal[k], 0) < 0);
    assert.ok(away.length >= 3);
    for (const f of away) assert.ok(!faces.some((l) => l.i === f.i), `face ${f.i} faces away and is numbered`);
  }
  // the round wall of the hole, seen from above, is numbered as the cylinder it is
  const { scene, topo } = look('stepped', { pitch: 60, width: 1280, height: 960, labels: { faces: true } });
  const round = scene.labels.filter((l) => topo.faces[l.i].kind === 'CYLINDER');
  assert.equal(round.length, 1); assert.equal(scene.faceAt(round[0].x, round[0].y), round[0].i); assert.equal(topo.faces[round[0].i].radius, 3);
  assert.equal(scene.skipped.faces, 0);
});

test('the number drawn on an edge is that edge in cadgang_cells_topology, and a hidden edge gets none', () => {
  const shape = shapeOf('lid'), { scene, topo } = look('lid', { width: 1280, height: 960, labels: { edges: edgePaths(shape) } });
  const eye = scene.cam.eye, seen = (f) => [0, 1, 2].reduce((n, k) => n + (eye[k] - f.center[k]) * f.normal[k], 0) > 0;
  const on = (e, f) => [e.start, e.end].every((p) => Math.abs([0, 1, 2].reduce((n, k) => n + (p[k] - f.center[k]) * f.normal[k], 0)) < 1e-6);
  const visible = topo.edges.filter((e) => topo.faces.some((f) => seen(f) && on(e, f))).map((e) => e.i);   // a box's edge is seen when a face beside it is
  assert.equal(visible.length, 9);
  assert.deepEqual(scene.labels.map((l) => l.i).sort((a, b) => a - b), visible, 'the nine edges in view, and not the three behind');
  for (const l of scene.labels) {
    const e = topo.edges[l.i], [p, q] = [e.start, e.end].map((v) => scene.cam.project(v)), len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const off = Math.abs((q[0] - p[0]) * (l.y - p[1]) - (q[1] - p[1]) * (l.x - p[0])) / len, along = ((l.x - p[0]) * (q[0] - p[0]) + (l.y - p[1]) * (q[1] - p[1])) / len / len;
    assert.ok(off < 1.5 && along > 0.2 && along < 0.8, `edge ${l.i}'s number is ${off.toFixed(1)} px off it, ${along.toFixed(2)} of the way along`);
  }
});

test('the route cuts and numbers on request, says what it did, and refuses what it cannot read', async () => {
  const res = await fetch(`${base}/preview.png?cell=pair&section=y&at=-5&labels=both`);
  assert.equal(res.status, 200);
  const note = decodeURIComponent(res.headers.get('x-render-note')), shape = shapeOf('pair'), t = tessellateBodies(shape, { tolerance: 0.1 }, 'pair');
  assert.match(note, /Section at y = -5 mm \(the part runs -20 to 20\), kept y > -5\. Cut material is hatched/);
  assert.match(note, /Numbered \d+ faces \(black on white\) and \d+ edges \(white on black\): each number is the 'i' in the topology of 'pair'/);
  const scene = renderScene(t, tessellateEdges(shape, { tolerance: 0.1 }), brepBBox(shape), { theme: 'paper', bodies: t.bodies, section: { axis: 1, at: -5 }, labels: { faces: true, edges: edgePaths(shape) } });
  assert.deepEqual(pixels(Buffer.from(await res.arrayBuffer())).raw, pixels(scene.png).raw);
  assert.ok(scene.labels.length > 10);
  // the same part twice in one place: the topology lists its faces once, the mesh twice, so no number could be trusted
  doc.addCell({ id: 'twice', prompt: 'twice', refs: ['lid'], code: 'export default ({ brep, inputs }) => brep.compound(inputs.lid, inputs.lid)' });
  assert.match(decodeURIComponent((await fetch(`${base}/preview.png?cell=twice&labels=faces`)).headers.get('x-render-note')), /^Faces are not numbered/);
  for (const q of ['section=w', 'labels=all', 'section=x&at=here']) assert.equal((await fetch(`${base}/preview.png?cell=pair&${q}`)).status, 400, q);
});
