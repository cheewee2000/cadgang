import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseLength, thicken } from '../web/thickness.js';

const ring = (pts, z = 0) => pts.flatMap(([x, y], i) => { const q = pts[(i + 1) % pts.length]; return [x, y, z, q[0], q[1], z]; });
const box = (x, y, w, h) => ring([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]);
const circle = (cx, cy, r, n = 72) => ring(Array.from({ length: n }, (_, i) => [cx + r * Math.cos(i / n * 2 * Math.PI), cy + r * Math.sin(i / n * 2 * Math.PI)]));
const lines = (...a) => new Float32Array(a.flat());
const near = (a, b, e = 1e-3) => assert.ok(Math.abs(a - b) < e * Math.max(1, Math.abs(b)), `${a} is not ${b}`);

function volume({ positions: p }) {   // signed: positive only when every face looks out
  let v = 0;
  for (let i = 0; i < p.length; i += 9) v += p[i] * (p[i + 4] * p[i + 8] - p[i + 5] * p[i + 7]) - p[i + 1] * (p[i + 3] * p[i + 8] - p[i + 5] * p[i + 6]) + p[i + 2] * (p[i + 3] * p[i + 7] - p[i + 4] * p[i + 6]);
  return v / 6;
}
function closed({ positions: p }) {   // every edge is walked once each way
  const n = new Map(), at = (i) => [0, 1, 2].map((k) => Math.round(p[i + k] * 1e3)).join();
  for (let i = 0; i < p.length; i += 9) for (let e = 0; e < 3; e++) { const a = at(i + 3 * e), b = at(i + 3 * ((e + 1) % 3)), k = a < b ? `${a};${b}` : `${b};${a}`; n.set(k, (n.get(k) ?? 0) + (a < b ? 1 : -1)); }
  return [...n.values()].every((v) => v === 0);
}
const zs = ({ positions: p }) => { const z = p.filter((_, i) => i % 3 === 2); return [Math.min(...z), Math.max(...z)]; };

test('thickness: a length as a person types it', () => {
  for (const [s, mm] of [['1/4"', 6.35], ['1/4', 6.35], ['1/4 in', 6.35], ['1/4”', 6.35], ['1 1/2"', 38.1], ['1-1/2 in', 38.1], ['.25in', 6.35], ['0.25 inches', 6.35], ['6mm', 6], ['6 MM', 6], ['5,2 mm', 5.2], ['1.2cm', 12], ['6', 6], ['', 0], [' ', 0], ['0', 0]]) near(parseLength(s), mm, 1e-9);
  near(parseLength('0.25', 'in'), 6.35, 1e-9);
  near(parseLength('1/4', 'mm'), 6.35, 1e-9);   // a fraction alone is inches whatever the units
  for (const s of ['thick', '1/0', '-3', '6 ft', '1 5', '1/4 ply', '1/4/2']) assert.equal(parseLength(s), null, s);
});

test('thickness: an outline grows down from the drawing, closed and facing out', () => {
  const r = thicken(lines(box(10, 20, 100, 50)), 6.35);
  near(volume(r), 100 * 50 * 6.35); assert.ok(closed(r));
  const [lo, hi] = zs(r); near(lo, -6.35); assert.equal(hi, 0);
  assert.equal(r.faces.length, 6);   // top, bottom and four sides: each measured as one face
  assert.equal(r.faces.reduce((n, f) => n + f.count, 0), r.positions.length / 9);
  assert.equal(r.outlines, 1); assert.equal(r.open, 0); assert.equal(r.tangled, 0);
});

test('thickness: an outline inside another is a hole, one inside that an island, whichever way they are drawn', () => {
  const back = (a) => ring([[a[0], a[1]], [a[0], a[1] + a[3]], [a[0] + a[2], a[1] + a[3]], [a[0] + a[2], a[1]]]);
  for (const hole of [box(10, 10, 60, 60), back([10, 10, 60, 60])]) {
    const r = thicken(lines(hole, box(0, 0, 80, 80), box(30, 30, 10, 10), box(200, 0, 5, 5)), 3);
    near(volume(r), 3 * (6400 - 3600 + 100 + 25)); assert.ok(closed(r)); assert.equal(r.outlines, 4);
  }
});

test('thickness: a circle has one round side, and its hole too', () => {
  const r = thicken(lines(circle(0, 0, 50), circle(0, 0, 10)), 6);
  assert.equal(r.faces.length, 4); assert.ok(closed(r));
  near(volume(r), 6 * 36 * Math.sin(Math.PI / 36) * (2500 - 100));
  const w = r.faces[2].first * 9;   // the outer side's first normal points straight out from the centre
  const l = Math.hypot(r.positions[w], r.positions[w + 1]);
  near(r.normals[w], r.positions[w] / l); near(r.normals[w + 1], r.positions[w + 1] / l);
});

test('thickness: lines drawn twice, points on a straight side, and shapes that touch at a corner', () => {
  const twice = thicken(lines(box(0, 0, 10, 10), box(0, 0, 10, 10)), 2);
  near(volume(twice), 200); assert.ok(closed(twice));
  const mid = thicken(lines(ring([[0, 0], [5, 0], [10, 0], [10, 10], [0, 10]])), 2);
  near(volume(mid), 200); assert.ok(closed(mid)); assert.equal(mid.faces.length, 6);
  near(volume(thicken(lines(box(0, 0, 10, 10), box(10, 10, 10, 10)), 2)), 400);
  const speck = thicken(lines(ring([[0, 0], [10, 0], [10, 10], [0.0049, 10], [-0.0049, 10.0005], [-0.0049, 0]])), 2);   // a side of 0.01 mm
  assert.equal(speck.open, 0); near(volume(speck), 200, 2e-3);
});

test('thickness: what it cannot do, it says', () => {
  assert.match(thicken(lines([0, 0, 0, 10, 0, 0]), 2).error, /no closed outline/);
  assert.match(thicken(lines(ring([[0, 0], [10, 0], [10, 10]]), [0, 0, 0, 0, 0, 5]), 2).error, /flat/);
  const r = thicken(lines(box(0, 0, 10, 10), [20, 0, 0, 30, 0, 0]), 2);
  assert.equal(r.open, 1); near(volume(r), 200);
  assert.equal(r.tangled, 0);
  assert.equal(thicken(lines(box(0, 0, 10, 10), box(8, 2, 10, 4), box(50, 0, 5, 5)), 2).tangled, 2);   // two overlap, the third is clear of them
  assert.equal(thicken(lines(ring([[0, 0], [10, 10], [10, 0], [0, 6]])), 2).tangled, 1);   // a bow tie crosses itself
});

test('thickness: the page gives the explode solver solids only, and saves each body\'s material', () => {
  const view = readFileSync(new URL('../web/view.js', import.meta.url), 'utf8');
  assert.match(view, /explodeOffsets\(movers\(\)\.filter\(\(m\) => m\.isMesh\)/);   // on a layer of lines it threw half way and left a turned model unturned
  assert.doesNotMatch(view, /\.map\(materialOf\)/);   // map hands on the index as the finish: SAVE and Share threw once a material was picked
});
