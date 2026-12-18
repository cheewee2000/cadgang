import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { initBrep, beginBrepScope } from '../src/core/brep.js';
import * as ops from '../src/core/ops.js';
import { plywoodNamespace, cutFiles, layout, sampled, polyDist, PANELS } from '../src/core/plywood.js';
import { readDrawing, describeDrawing, planJob } from '../src/core/gcode.js';

before(async () => { await initBrep(); });

const I = 25.4;

/** The stool in drawing/plywood.html on cadgang.com: a seat and two legs slotted into each other, tabs through the seat. */
function stool(ply, s) {
  const H = 17.25 * I, TAB = 0.75 * I, W = s.slot;
  const leg = (name) => ply.part(name, s).outline(ply.poly([[-7 * I, 0], [-4 * I, 0], { through: [0, 3 * I], to: [4 * I, 0] }, [7 * I, 0], [5.5 * I, H],
    [4.25 * I, H], [4.25 * I, H + TAB], [2.25 * I, H + TAB], [2.25 * I, H], [-2.25 * I, H], [-2.25 * I, H + TAB], [-4.25 * I, H + TAB], [-4.25 * I, H], [-5.5 * I, H]]));
  const a = leg('leg_a').cut(ply.rect(-W / 2, H / 2, W / 2, H + 2 * TAB));   // a slot down from the top
  const b = leg('leg_b').cut(ply.rect(-W / 2, -I, W / 2, H / 2));            // and one up from the foot
  const seat = ply.part('seat', s).outline(ply.rect(-7 * I, -7 * I, 7 * I, 7 * I, 1.5 * I))
    .cut(ply.rect(2.25 * I, -W / 2, 4.25 * I, W / 2), ply.rect(-4.25 * I, -W / 2, -2.25 * I, W / 2), ply.rect(-W / 2, 2.25 * I, W / 2, 4.25 * I), ply.rect(-W / 2, -4.25 * I, W / 2, -2.25 * I));
  return [
    a.make({ origin: [0, s.t / 2, 0], u: [1, 0, 0], n: [0, -1, 0] }),
    b.make({ origin: [-s.t / 2, 0, 0], u: [0, 1, 0], n: [1, 0, 0] }),
    seat.make({ origin: [0, 0, H], u: [1, 0, 0], n: [0, 0, 1] }),
  ];
}

test('sheet: a slot is the plywood as measured plus 0.01 in; thickness and bit must be said', () => {
  const ply = plywoodNamespace();
  const s = ply.sheet({ thickness: 0.71 * I, bit: 0.25 * I });
  assert.ok(Math.abs(s.slot - 0.72 * I) < 1e-9);
  assert.ok(Math.abs(s.gap - 0.375 * I) < 1e-9, 'a bit plus 1/8 in apart');
  assert.match(s.name, /plywood 0.71 in, bit 0.25 in/);
  assert.throws(() => ply.sheet({ bit: 6.35 }), /thickness/);
  assert.throws(() => ply.sheet({ thickness: 18 }), /bit/);
  assert.throws(() => ply.sheet({ thickness: 18, bit: 6.35, panel: '5x5' }), /panel/);
});

test('the stool: three parts stand as one 14 x 14 x 18 in stool, slots the width of a slot, dogbones in every inside corner', () => {
  const scope = beginBrepScope();
  try {
    const checked = [], flats = [], ply = plywoodNamespace(checked, flats), s = ply.sheet({ thickness: 0.71 * I, bit: 0.25 * I });
    const all = ops.union(...stool(ply, s));
    assert.equal(ops.bodies(all), 1, 'slotted together');
    const bb = ops.bbox(all).size.map((x) => x / I);
    assert.ok(Math.abs(bb[0] - 14) < 0.01 && Math.abs(bb[1] - 14) < 0.01 && Math.abs(bb[2] - 18) < 0.01, `stool ${bb}`);
    assert.ok(checked.every((c) => c.ok) && checked.length === 3, JSON.stringify(checked));
    const by = Object.fromEntries(flats.map((f) => [f.name, f]));
    // a leg: the slot's two corners and both corners at the foot of each tab; the seat: four corners in each of four mortises
    assert.deepEqual([by.leg_a.dogbones, by.leg_b.dogbones, by.seat.dogbones], [6, 6, 16]);
    // the slot's sides run up the middle of the leg (7 in from its left once flat), a slot apart
    const ups = by.leg_a.outside.flat().filter((g) => !g.c && Math.abs(g.a[0] - g.b[0]) < 1e-6 && Math.abs(g.a[1] - g.b[1]) > I).map((g) => g.a[0]);
    const mid = ups.filter((x) => Math.abs(x - 7 * I) < I).sort((a, b) => a - b);
    assert.equal(mid.length, 2, `slot sides ${ups}`);
    assert.ok(Math.abs(mid[1] - mid[0] - s.slot) < 1e-6, `slot ${(mid[1] - mid[0]) / I} in`);
    assert.equal(by.seat.holes.length, 4, 'four mortises');
  } finally { scope.dispose(); }
});

test('the cut file: the stool on one 2 x 4 ft panel, no two parts closer than the bit, layers the gang site reads, and G-code can be made from it', () => {
  const scope = beginBrepScope();
  try {
    const flats = [], ply = plywoodNamespace([], flats), s = ply.sheet({ thickness: 0.71 * I, bit: 0.25 * I });
    stool(ply, s);
    const [cf, ...more] = cutFiles(flats);
    assert.equal(more.length, 0);
    assert.equal(cf.panel, '2 x 4 ft');
    assert.deepEqual(cf.counts, { leg_a: 1, leg_b: 1, seat: 1 });
    // every part inside the margin, and apart by at least the bit
    const lay = layout(flats), [L, W] = PANELS['2x4'];
    const placed = lay.panels[0].map((p) => {
      const r = flats.find((f) => f.name === p.name);
      return r.outside.map((loop) => sampled(loop, 0.1).map(([x, y]) => { let q = [x, y]; for (let k = 0; k < p.k; k++) q = [-q[1], q[0]]; return [q[0] + p.dx, q[1] + p.dy]; }));
    });
    for (const P of placed.flat()) for (const [x, y] of P) assert.ok(x >= s.margin - 0.01 && y >= s.margin - 0.01 && x <= L - s.margin + 0.01 && y <= W - s.margin + 0.01, 'inside the margin');
    for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) {
      const d = polyDist(placed[i][0], placed[j][0]);
      assert.ok(d >= s.bit, `parts ${i} and ${j} ${(d / I).toFixed(3)} in apart`);
    }
    assert.match(cf.dxf, /\$INSUNITS\n70\n4\n/);
    for (const layer of ['SHEET', 'CUT_OUTSIDE', 'CUT_HOLES', 'LABEL']) assert.match(cf.dxf, new RegExp(`\\n8\\n${layer}\\n`), layer);
    assert.match(cf.dxf, /\nTEXT\n8\nLABEL\n[\s\S]*\n1\nseat\n/);
    // every arc's ends, worked out from its centre and angles as a reader does, meet another entity's end: cadgang.com joins ends to 0.002 in
    const lines = cf.dxf.split('\n'), ents = [];
    for (let i = 0; i + 1 < lines.length; i += 2) {   // code, value pairs; an entity starts at code 0
      if (lines[i] === '0') ents.push({ type: lines[i + 1] }); else if (ents.length) ents.at(-1)[lines[i]] = Number(lines[i + 1]);
    }
    const at = (e, a) => [e['10'] + e['40'] * Math.cos((a * Math.PI) / 180), e['20'] + e['40'] * Math.sin((a * Math.PI) / 180)];
    const segs = ents.filter((e) => e.type === 'LINE' || e.type === 'ARC').map((e) => (e.type === 'LINE' ? [[e['10'], e['20']], [e['11'], e['21']]] : [at(e, e['50']), at(e, e['51'])]));
    const ends = segs.flat();
    for (const p of ends) assert.ok(ends.filter((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-5).length >= 2, `an end alone at ${p}`);
    // read back as the G-code tool reads it
    const d = readDrawing(cf.dxf), desc = describeDrawing(d), n = (name) => desc.layers.find((l) => l.name === name);
    assert.equal(desc.units, 'drawing');
    assert.equal(n('CUT_OUTSIDE').closedOutlines, 3);
    assert.equal(n('CUT_HOLES').closedOutlines, 4);
    assert.equal(n('SHEET').closedOutlines, 1);
    const job = planJob(d, { toolDiameter: s.bit, depth: s.t + 0.3, stepdown: 6, feed: 1500, thickness: s.t,
      layers: { SHEET: { op: 'skip' }, LABEL: { op: 'skip' }, CUT_OUTSIDE: { op: 'profile' }, CUT_HOLES: { op: 'profile' } }, tabs: false });
    assert.ok(job, 'a toolpath');
  } finally { scope.dispose(); }
});

test('pockets: cut into the top face to their depth, with dogbones, on their own layer', () => {
  const scope = beginBrepScope();
  try {
    const flats = [], ply = plywoodNamespace([], flats), s = ply.sheet({ thickness: 18, bit: 6.35 });
    const solid = ply.part('shelf', s).outline(ply.rect(0, 0, 400, 200)).pocket(ply.rect(100, 50, 300, 150), 6).make();
    const v = ops.volume(solid), plain = 400 * 200 * 18 - 200 * 100 * 6, bones = 4 * Math.PI * 3.175 ** 2 * 6;   // each dogbone takes less than its whole circle
    assert.ok(v < plain && v > plain - bones, `volume ${v}, ${plain} less the dogbones`);
    assert.equal(flats[0].dogbones, 4);
    assert.match(flats[0].dxf, /\n8\nPOCKET_6.00mm\n/);
    assert.throws(() => ply.part('x', s).pocket(ply.rect(0, 0, 1, 1), 18), /shallower/);
  } finally { scope.dispose(); }
});

test('more parts than a panel holds go on more panels; a part bigger than the panel fails its check', () => {
  const scope = beginBrepScope();
  try {
    const checked = [], flats = [], ply = plywoodNamespace(checked, flats), s = ply.sheet({ thickness: 18, bit: 6.35, panel: '2x4' });
    for (let i = 0; i < 6; i++) ply.part('board', s).outline(ply.rect(0, 0, 500, 250)).make({ origin: [0, 0, i * 20] });
    assert.equal(flats[0].qty, 6, 'one name, counted');
    const files = cutFiles(flats);
    assert.ok(files.length >= 2, `${files.length} panels`);
    assert.equal(files.reduce((n, f) => n + f.parts, 0), 6);
    assert.throws(() => ply.part('door', s).outline(ply.rect(0, 0, 2000, 300)).make(), /bigger than a 2 x 4 ft panel/);
    assert.equal(checked.at(-1).ok, false);
    assert.throws(() => ply.part('board', s).outline(ply.rect(0, 0, 400, 250)).make(), /two different parts are named 'board'/);
  } finally { scope.dispose(); }
});

test('a shelf whose sides stand taller than a shelf is long still goes on one 2 x 4 ft panel, every part turned the same way', () => {
  const scope = beginBrepScope();
  try {
    const flats = [], ply = plywoodNamespace([], flats), s = ply.sheet({ thickness: 0.71 * I, bit: 0.25 * I });
    for (let i = 0; i < 2; i++) ply.part('side', s).outline(ply.rect(0, 0, 9 * I, 21 * I)).make({ origin: [i * 300, 0, 0] });
    for (let i = 0; i < 3; i++) ply.part('shelf', s).outline(ply.rect(0, 0, 22 * I, 9 * I)).make({ origin: [0, 0, i * 300] });
    const [cf, ...more] = cutFiles(flats);
    assert.equal(more.length, 0);
    assert.equal(cf.panel, '2 x 4 ft');
    assert.equal(cf.parts, 5);
  } finally { scope.dispose(); }
});
