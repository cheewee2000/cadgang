// A hand on the cloth (the viewer's joint mode, web/softgrab.js): the solver's grab, dragTo and release.
import test from 'node:test';
import assert from 'node:assert/strict';
import { meshPattern } from '../src/core/softgoods-mesh.js';
import { simulate, advance, grab, dragTo, release } from '../web/softgoods-worker.js';

test('cloth taken by a corner follows the hand and hangs from it, and falls when it lets go', () => {
  const s = ['bottom', 'right', 'top', 'left'], c = ['bl', 'br', 'tr', 'tl'], at = { bl: [0, 0], br: [200, 0], tr: [200, 200], tl: [0, 200] };
  const sheet = { id: 'sheet', name: 'sheet', material: 'canvas', cut: 1, points: c.map((k) => ({ id: `sheet_${k}`, x: at[k][0], y: at[k][1] })), segments: s.map((n, i) => ({ id: `sheet_${n}`, type: 'line', a: `sheet_${c[i]}`, b: `sheet_${c[(i + 1) % 4]}` })), contours: [s.map((n) => `sheet_${n}`)] };
  const mesh = meshPattern(sheet, { target: 25 }), input = { meshes: [mesh], seams: [], attachments: [], arrangement: [{ pattern: 'sheet', position: [0, 0, 1000], rotation: [0, 0, 0] }], materials: { canvas: { arealDensity: 340, thickness: 0.6 } }, patterns: [sheet] };
  const corner = (u, v) => { let best = 0; for (let i = 0; i < mesh.uv.length / 2; i++) if (Math.hypot(mesh.uv[i * 2] - u, mesh.uv[i * 2 + 1] - v) < Math.hypot(mesh.uv[best * 2] - u, mesh.uv[best * 2 + 1] - v)) best = i; return best; };
  const near = corner(0, 0), far = corner(200, 200), P = (f, i) => [...f.positions.slice(i * 3, i * 3 + 3)], to = [0, 0, 1100];
  simulate(input, 0); grab([0, 0, 1000]); dragTo(to);
  let f = advance(120);   // a second: let go of, the sheet would have fallen 4.9 m
  assert.deepEqual(P(f, near).map((x) => +x.toFixed(6)), to, 'the held corner is where the hand is');
  const d = Math.hypot(...P(f, far).map((x, k) => x - to[k]));
  assert.ok(P(f, far)[2] < to[2] - 150, `the far corner hangs below the hand (${(to[2] - P(f, far)[2]).toFixed(0)} mm)`);
  assert.ok(d < 283 * 1.05, `and is no further from it than the cloth is long (${d.toFixed(0)} mm of 283)`);
  release(); f = advance(30);
  assert.ok(P(f, near)[2] < to[2] - 100, 'let go, the corner falls with the rest');
});

test('a drape on screen is simulated as the design in its own folder, whichever design is open', async () => {
  const { default: express } = await import('express'), fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { SoftgoodsDocument } = await import('../src/core/softgoods-document.js'), { softgoodsRouter } = await import('../src/server/softgoods.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadgang-grab-')), theirs = new SoftgoodsDocument(path.join(dir, 'cadgang', 'softgoods.json')); theirs.addRectangle({ id: 'theirs' });
  const open = new SoftgoodsDocument(null); open.addRectangle({ id: 'open' });
  const app = express(); app.use('/s', softgoodsRouter(open)); const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const ids = async (file) => (await (await fetch(`http://127.0.0.1:${server.address().port}/s/simulation-input?target=60`, { headers: file ? { 'X-Cadgang-File': encodeURIComponent(file) } : {} })).json()).meshes.map((m) => m.id);
  try {
    assert.deepEqual(await ids(path.join(dir, 'a drape & co.glb')), ['theirs']);
    assert.deepEqual(await ids(path.join(os.tmpdir(), 'no design beside it.glb')), ['open']);
    assert.deepEqual(await ids(), ['open']);
  } finally { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true }); }
});
