// COMPARE: the change list between two revisions (src/core/compare.js). Bodies are matched by what they measure,
// never by how they were meshed: the same model at another mesh deflection has to come back with nothing changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { importCadFile } from '../src/core/step.js';
import { bodiesOf, compareBodies, measureBody, TOL } from '../src/core/compare.js';

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url);
const load = async (name, linearDeflection = 0.0008) => bodiesOf(await importCadFile(fs.readFileSync(fixture(name)), { name, linearDeflection }));

// Meshes made here: a box and a cylinder of n sides (with the surface's own normals, as the importer gives them, or without).
const quad = (a, b, c, d) => [...a, ...b, ...c, ...a, ...c, ...d];
function box(w, d, h, at = [0, 0, 0]) {
  const [x, y, z] = at, p = (i, j, k) => [x + i * w, y + j * d, z + k * h];
  return { positions: new Float32Array([
    ...quad(p(0, 0, 0), p(0, 1, 0), p(1, 1, 0), p(1, 0, 0)), ...quad(p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1)),
    ...quad(p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1)), ...quad(p(0, 1, 0), p(0, 1, 1), p(1, 1, 1), p(1, 1, 0)),
    ...quad(p(0, 0, 0), p(0, 0, 1), p(0, 1, 1), p(0, 1, 0)), ...quad(p(1, 0, 0), p(1, 1, 0), p(1, 1, 1), p(1, 0, 1))]) };
}
function cylinder(r, h, n, { normals = true, at = [0, 0, 0] } = {}) {
  const pos = [], nrm = [], ring = (i, z) => [at[0] + r * Math.cos(2 * Math.PI * i / n), at[1] + r * Math.sin(2 * Math.PI * i / n), at[2] + z];
  const out = (i) => [Math.cos(2 * Math.PI * i / n), Math.sin(2 * Math.PI * i / n), 0];
  for (let i = 0; i < n; i++) {
    pos.push(...quad(ring(i, 0), ring(i + 1, 0), ring(i + 1, h), ring(i, h))); nrm.push(...quad(out(i), out(i + 1), out(i + 1), out(i)));
    pos.push(at[0], at[1], at[2], ...ring(i + 1, 0), ...ring(i, 0), at[0], at[1], at[2] + h, ...ring(i, h), ...ring(i + 1, h)); nrm.push(0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 1);
  }
  return { positions: new Float32Array(pos), normals: normals ? new Float32Array(nrm) : null };
}
const join = (...meshes) => ({ positions: new Float32Array(meshes.flatMap((m) => [...m.positions])) });
/** Turned `deg` about z through the origin, then moved. */
function placed(mesh, deg, by = [0, 0, 0]) {
  const c = Math.cos(deg * Math.PI / 180), s = Math.sin(deg * Math.PI / 180), turn = (a, move) => { const o = new Float32Array(a.length); for (let i = 0; i < a.length; i += 3) { o[i] = c * a[i] - s * a[i + 1] + move[0]; o[i + 1] = s * a[i] + c * a[i + 1] + move[1]; o[i + 2] = a[i + 2] + move[2]; } return o; };
  return { ...mesh, positions: turn(mesh.positions, by), normals: mesh.normals ? turn(mesh.normals, [0, 0, 0]) : null };
}
const named = (name, mesh, path) => ({ name, path, ...mesh });
const kinds = (r) => r.changes.map((c) => `${c.change} ${c.name}`);

test('two revisions of an assembly: what changed, moved, was renamed, added and removed', async () => {
  // fixtures/compare-pair.mjs wrote them: the plate 10 mm longer, the clip 12 mm over and a quarter turn round,
  // the pin gone, a rib new, the cover called lid; the knob and the post as they were
  const r = compareBodies(await load('compare-old.step'), await load('compare-new.step'));
  assert.equal(r.same, false);
  assert.deepEqual(r.bodies, { old: 6, new: 6 });
  assert.deepEqual(r.counts, { unchanged: 2, renamed: 1, moved: 1, changed: 1, added: 1, removed: 1 });
  assert.deepEqual(kinds(r), ['changed plate', 'moved clip', 'renamed lid', 'added rib', 'removed pin']);
  const [plate, clip, lid, rib, pin] = r.changes;
  assert.equal(plate.volume.delta, 2500);
  assert.deepEqual(plate.box.delta, [-5, 0, 0, 5, 0, 0]);
  assert.equal(clip.turned, 90);
  assert.ok(Math.abs(clip.distance - Math.hypot(...clip.by)) < 0.002 && clip.distance > 10, 'the clip went somewhere');
  assert.equal(lid.was, 'cover');
  assert.deepEqual([rib.new, rib.old, pin.old, pin.new], [5, undefined, 5, undefined]);
  assert.equal(rib.volume, 1600);
});

test('the same model meshed fine and coarse has not changed', async () => {
  // deflections of 0.0002 and 0.004 of the model's size: a quarter and five times the app's 0.0008
  for (const name of ['compare-old.step', 'asm.step', 'nested.step', 'rounded.step', 'cube.stp']) {
    const fine = await load(name, 0.0002), coarse = await load(name, 0.004);
    const r = compareBodies(fine, coarse);
    assert.ok(r.same, `${name}: ${JSON.stringify(r.changes)}`);
    assert.equal(r.counts.unchanged, fine.length);
  }
  const fine = await load('compare-old.step', 0.0002), coarse = await load('compare-old.step', 0.004);
  assert.ok(fine.some((b, i) => b.indices.length !== coarse[i].indices.length), 'the two meshes are not the same mesh');
});

test('a round body is the same body at any number of sides, when the mesh has its normals', () => {
  const one = (mesh) => [named('peg', mesh)];
  assert.ok(compareBodies(one(cylinder(10, 30, 24)), one(cylinder(10, 30, 96))).same);
  // 2% wider is a change, whatever the sides
  assert.deepEqual(kinds(compareBodies(one(cylinder(10, 30, 24)), one(cylinder(10.2, 30, 96)))), ['changed peg']);
  // a bare mesh (an STL) has no normals to say its facets stand for a round face: it is taken as it stands
  assert.deepEqual(kinds(compareBodies(one(cylinder(10, 30, 24, { normals: false })), one(cylinder(10, 30, 96, { normals: false })))), ['changed peg']);
  // the facets' error as the mesh shows it is close to the real one: a 24-sided prism in a cylinder of radius 10
  const m = measureBody(cylinder(10, 30, 24)), real = Math.PI * 100 * 30 - m.volume;
  assert.ok(m.dVolume > 0.8 * real && m.dVolume < 1.25 * real, `dVolume ${m.dVolume} against ${real}`);
});

test('a small change to a flat-sided part is seen', () => {
  const r = compareBodies([named('plate', box(100, 100, 5))], [named('plate', box(100, 100.05, 5))]);
  assert.deepEqual(kinds(r), ['changed plate']);
  assert.ok(Math.abs(r.changes[0].volume.delta - 25) < 0.01);
  assert.ok(compareBodies([named('plate', box(100, 100, 5))], [named('plate', box(100, 100, 5))]).same);
});

test('a moved part: how far, and how far round', () => {
  const ell = join(box(20, 6, 4), box(6, 8, 4, [0, 6, 0]));   // an L: no turn brings it onto itself
  const turned = (deg, by) => compareBodies([named('clip', ell)], [named('clip', placed(ell, deg, by))]).changes[0];
  assert.deepEqual(turned(0, [3, 4, 0]), { change: 'moved', name: 'clip', old: 0, new: 0, by: [3, 4, 0], distance: 5, turned: 0 });
  for (const deg of [30, 90, 180]) assert.ok(Math.abs(turned(deg, [1, 2, 3]).turned - deg) < 0.05, `${deg}°`);
  // a cube on its corner is moved, but by how much it turned nobody can say: every turn of 90° looks the same
  const cube = compareBodies([named('die', box(10, 10, 10, [-5, -5, -5]))], [named('die', placed(box(10, 10, 10, [-5, -5, -5]), 45))]).changes[0];
  assert.deepEqual([cube.change, cube.distance, cube.turned], ['moved', 0, null]);
  // a rod turned end over end about its middle: its long axis has turned
  const rod = compareBodies([named('rod', box(40, 4, 4, [-20, -2, -2]))], [named('rod', placed(box(40, 4, 4, [-20, -2, -2]), 60))]).changes[0];
  assert.deepEqual([rod.change, rod.turned], ['moved', 60]);
});

test('bodies are paired by name first, then by shape', () => {
  const screw = (x) => cylinder(2, 10, 16, { at: [x, 0, 0] });
  // four screws of one name: the one that moved is found, the others are not disturbed
  let r = compareBodies([0, 10, 20, 30].map((x) => named('screw', screw(x))), [0, 10, 20, 37].map((x) => named('screw', screw(x))));
  assert.deepEqual(r.counts, { unchanged: 3, renamed: 0, moved: 1, changed: 0, added: 0, removed: 0 });
  assert.deepEqual([r.changes[0].old, r.changes[0].new, r.changes[0].by], [3, 3, [7, 0, 0]]);
  // "body 2" is the importer counting, not a name: a solid added first shifts every number, and nothing else changed
  const a = box(10, 10, 10), b = box(30, 5, 5, [20, 0, 0]), c = box(4, 4, 40, [0, 30, 0]);
  r = compareBodies([named('body 1', a), named('body 2', b)], [named('body 1', c), named('body 2', a), named('body 3', b)]);
  assert.deepEqual(kinds(r), ['added body 1']);
  // the same shape in the same place under a new name is that body renamed; the same shape elsewhere is it moved
  r = compareBodies([named('cover', a), named('arm', b)], [named('lid', a), named('lever', placed(b, 0, [0, 0, 9]))]);
  assert.deepEqual(r.changes.map((x) => [x.change, x.name, x.was]), [['renamed', 'lid', 'cover'], ['moved', 'lever', 'arm']]);
  // a name kept through a change of shape
  r = compareBodies([named('arm', b), named('post', c)], [named('arm', box(30, 5, 9, [20, 0, 0])), named('post', c)]);
  assert.deepEqual(kinds(r), ['changed arm']);
  // a file that is one body (an STL, named for its file) is that body, changed: not one removed and one added
  r = compareBodies([named('bracket_v1.stl', a)], [named('bracket_v2.stl', box(10, 10, 14))]);
  assert.deepEqual(r.changes.map((x) => [x.change, x.name, x.was]), [['changed', 'bracket_v2.stl', 'bracket_v1.stl']]);
  // two leftovers that sit in the same place are one part, changed; one that sits elsewhere is new
  r = compareBodies([named('', a), named('', b)], [named('', box(10, 10, 12)), named('', b), named('', box(1, 1, 1, [90, 90, 90]))]);
  assert.deepEqual(r.changes.map((x) => x.change), ['changed', 'added']);
});

test('the tolerances are stated, and come back with the list', () => {
  assert.deepEqual(compareBodies([], []).tolerances, TOL);
  assert.deepEqual(Object.keys(TOL), ['volume', 'area', 'length', 'mm', 'lie', 'facets', 'overlap']);
  assert.ok(compareBodies([], []).same);
});

test('POST /api/view/compare: two paths on this computer in, the change list out', async () => {
  const { default: express } = await import('express');
  const { viewRouter } = await import('../src/server/view.js');
  const { toBinarySTL } = await import('../src/core/stl.js');
  const os = await import('node:os'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadgang-compare-'));
  const app = express();
  app.use(express.json());
  app.use('/api/view', viewRouter({ dataDir: dir }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));   // as src/server/index.js answers
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const post = async (body, headers = {}) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/view/compare`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
  try {
    const old = fileURLToPath(fixture('compare-old.step')), neu = fileURLToPath(fixture('compare-new.step'));
    let [status, r] = await post({ old, new: neu });
    assert.equal(status, 200);
    assert.deepEqual(r.files, { old, new: neu });
    assert.deepEqual(kinds(r), ['changed plate', 'moved clip', 'renamed lid', 'added rib', 'removed pin']);
    // a file against itself
    [status, r] = await post({ old, new: old });
    assert.deepEqual([status, r.same, r.counts.unchanged], [200, true, 6]);
    // an STL is one body
    const stl = (name, mesh) => { const p = path.join(dir, name); fs.writeFileSync(p, Buffer.from(toBinarySTL(mesh.positions, Uint32Array.from({ length: mesh.positions.length / 3 }, (_, i) => i)))); return p; };
    [status, r] = await post({ old: stl('a.stl', box(10, 10, 10)), new: stl('b.stl', box(10, 10, 12)) });
    assert.deepEqual([status, r.changes.length, r.changes[0].change, r.changes[0].volume.delta], [200, 1, 'changed', 200]);
    // paths are for this computer: not through a proxy, not relative, and with nothing on screen both are needed
    assert.equal((await post({ old, new: neu }, { 'X-Forwarded-For': '203.0.113.9' }))[0], 403);
    assert.equal((await post({ old: 'compare-old.step', new: neu }))[0], 400);
    assert.match((await post({ old }))[1].error, /No file is on screen/);
    assert.match((await post({ old, new: path.join(dir, 'gone.step') }))[1].error, /Cannot read/);
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Compare with… is a command of the viewer with no hotkey of its own', () => {
  const line = fs.readFileSync(new URL('../web/view.js', import.meta.url), 'utf8').split('\n').find((l) => l.includes("label: 'Compare with…'"));
  assert.ok(line, 'the command is in CMDS');
  assert.ok(!/\bkey:/.test(line), 'no default key: the hotkeys are decided');
});

test('a sliver far from the origin: one float32 step on its thin side is not a change, a tenth thicker is', () => {
  // a pad 10 µm thick at z = 45: the float32 numbers there are 3.8e-6 apart, 4 parts in 10,000 of its thickness
  const pad = box(1.2, 0.6, 0.01, [20, 30, 45]), step = new Float32Array(pad.positions);
  const top = Math.max(...pad.positions.filter((_, k) => k % 3 === 2)), up = new Float32Array([top]); new Uint32Array(up.buffer)[0]++;
  for (let k = 2; k < step.length; k += 3) if (step[k] === top) step[k] = up[0];
  const a = measureBody(pad), b = measureBody({ positions: step });
  assert.ok(Math.abs(a.volume - b.volume) > TOL.volume * a.volume, 'the step alone is over the volume tolerance');
  assert.ok(compareBodies([named('pad', pad)], [named('pad', { positions: step })]).same);
  assert.deepEqual(kinds(compareBodies([named('pad', pad)], [named('pad', box(1.2, 0.6, 0.011, [20, 30, 45]))])), ['changed pad']);
});
