// A drawing → G-code (src/core/gcode.js): the bit beside the line by its radius, passes, tabs, holes first, and no rapid
// move below the top of the stock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readDrawing, describeDrawing, planJob, writeGcode, previewDxf, cuttingMinutes, fitArcs } from '../src/core/gcode.js';

const LINE = (a, b, c, d, layer = '0') => ['0', 'LINE', '8', layer, '10', a, '20', b, '30', 0, '11', c, '21', d, '31', 0];
const CIRCLE = (x, y, r, layer = '0') => ['0', 'CIRCLE', '8', layer, '10', x, '20', y, '30', 0, '40', r];
const RECT = (x0, y0, x1, y1, layer) => [...LINE(x0, y0, x1, y0, layer), ...LINE(x1, y0, x1, y1, layer), ...LINE(x1, y1, x0, y1, layer), ...LINE(x0, y1, x0, y0, layer)];
const dxf = (ents, units) => [...(units ? ['0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', units, '0', 'ENDSEC'] : []), '0', 'SECTION', '2', 'ENTITIES', ...ents, '0', 'ENDSEC', '0', 'EOF'].join('\n');
// A 100 x 50 plate with a 10 mm hole and a 6 mm hole.
const PLATE = dxf([...RECT(0, 0, 100, 50), ...CIRCLE(20, 25, 5), ...CIRCLE(80, 25, 3)]);
const BASE = { toolDiameter: 6, depth: 12.5, thickness: 12, stepdown: 4, feed: 800 };
const cuts = (job) => job.moves.filter((m) => m.g === 1);
const signed = (q) => q.reduce((n, u, i) => { const v = q[(i + 1) % q.length]; return n + u[0] * v[1] - v[0] * u[1]; }, 0) / 2;

test('gcode: the outside runs the bit radius outside the part, from X0 Y0 at its lower-left corner', () => {
  const job = planJob(readDrawing(PLATE), BASE);
  assert.deepEqual(job.extentMm, { minX: -3, minY: -3, maxX: 103, maxY: 53 });
  assert.deepEqual(job.cuts, { outsides: 1, holes: 1, pockets: 0, lines: 0, drills: 1 });
});

test('gcode: a hole the bit fits is cut inside the line; a hole the bit\'s size is drilled; a smaller one is left out', () => {
  const job = planJob(readDrawing(PLATE), BASE);
  const near = cuts(job).filter((m) => Math.hypot(m.x - 20, m.y - 25) < 4.5 && m.z === -12.5);
  assert.ok(near.length > 10 && near.every((m) => Math.abs(Math.hypot(m.x - 20, m.y - 25) - 2) < 0.05), 'the 10 mm hole is cut on a 2 mm radius');
  assert.ok(cuts(job).some((m) => m.x === 80 && m.y === 25 && m.z === -12.5), 'the 6 mm hole is plunged at its centre');
  const small = planJob(readDrawing(dxf([...RECT(0, 0, 100, 50), ...CIRCLE(50, 25, 2)])), BASE);
  assert.match(small.warnings.join(' '), /too small for a 6 mm bit/);
});

test('gcode: equal passes down to depth, and no rapid below the top of the stock', () => {
  const job = planJob(readDrawing(PLATE), BASE);
  const depths = [...new Set(cuts(job).map((m) => m.z))].sort((a, b) => b - a);
  assert.deepEqual(depths, [-3.125, -6.25, -9.375, -12.5]);
  assert.equal(job.moves.filter((m) => m.g === 0 && m.z < 0).length, 0);
});

test('gcode: holes first, the outside last', () => {
  const job = planJob(readDrawing(PLATE), BASE);
  const lastHole = job.moves.findLastIndex((m) => m.g === 1 && Math.hypot(m.x - 20, m.y - 25) < 5);
  const firstOutside = job.moves.findIndex((m) => m.g === 1 && (m.x < 0 || m.y < 0));
  assert.ok(lastHole < firstOutside);
});

test('gcode: conventional by default (outside anticlockwise, holes clockwise); climb the other way', () => {
  for (const [direction, sign] of [[undefined, 1], ['climb', -1]]) {
    const job = planJob(readDrawing(PLATE), { ...BASE, direction });
    const ring = (pred) => cuts(job).filter((m) => m.z === -12.5 && pred(m)).map((m) => [m.x, m.y]);
    assert.ok(sign * signed(ring((m) => m.x < 0 || m.y < 0 || m.x > 100 || m.y > 50)) > 0, `${direction ?? 'conventional'} outside`);
    assert.ok(sign * signed(ring((m) => Math.hypot(m.x - 20, m.y - 25) < 4.5)) < 0, `${direction ?? 'conventional'} hole`);
  }
});

test('gcode: tabs hold a part cut through, at their height above the bottom of the stock', () => {
  const job = planJob(readDrawing(PLATE), { ...BASE, tabs: { count: 4, width: 6, height: 3 } });
  const outside = cuts(job).filter((m) => m.x < 0 || m.y < 0 || m.x > 100 || m.y > 50);
  assert.ok(outside.some((m) => m.z === -9), 'the bit rises to 3 mm above the bottom over a tab');
  assert.equal(job.tabSpans[0].spans.length, 4);
  const none = planJob(readDrawing(PLATE), BASE);
  assert.match(none.warnings.join(' '), /no tabs/);
});

test('gcode: a pocket is cleared in rings, inside its line by the bit radius', () => {
  const d = readDrawing(dxf([...RECT(0, 0, 100, 50, 'outline'), ...RECT(20, 10, 60, 40, 'dado')]));
  const job = planJob(d, { ...BASE, layers: { dado: { op: 'pocket', depth: 6 } } });
  assert.equal(job.cuts.pockets, 1);
  const p = cuts(job).filter((m) => m.z === -6 && m.x > 0 && m.x < 100 && m.y > 0 && m.y < 50);
  assert.ok(Math.min(...p.map((m) => m.x)) >= 22.99 && Math.max(...p.map((m) => m.x)) <= 57.01);
  assert.ok(Math.max(...p.map((m) => m.y)) - Math.min(...p.map((m) => m.y)) > 20, 'the rings reach across the pocket');
});

test('gcode: inches in the drawing come out in mm; a skipped layer is not cut', () => {
  const d = readDrawing(dxf([...RECT(0, 0, 4, 2, 'cut'), ...RECT(1, 0.5, 2, 1.5, 'notes')], 1));
  assert.deepEqual(describeDrawing(d).sizeMm, { x: 101.6, y: 50.8 });
  const job = planJob(d, { ...BASE, layers: { notes: { op: 'skip' } } });
  assert.deepEqual(job.cuts, { outsides: 1, holes: 0, pockets: 0, lines: 0, drills: 0 });
});

test('gcode: the file says where zero is; the air run lifts every Z clear of the stock', () => {
  const job = planJob(readDrawing(PLATE), BASE);
  const g = writeGcode(job, BASE, { name: 'plate' });
  assert.match(g, /X0 Y0 is the lower-left corner of the drawing\. Z0 is the top of the stock\./);
  assert.match(g, /^G21 G90 G17 G94$/m);
  assert.match(g, /^M0$/m, 'no rpm: it stops for the spindle to be started by hand');
  assert.ok(!/[^\x00-\x7f]/.test(g), 'plain ASCII');
  const air = writeGcode(job, { ...BASE, air: true });
  const zs = [...air.split('\n').filter((l) => !l.startsWith('(')).join('\n').matchAll(/Z(-?[\d.]+)/g)].map((m) => +m[1]);
  assert.ok(Math.min(...zs) >= 2, 'nothing below 2 mm above the stock');
  assert.match(writeGcode(job, { ...BASE, rpm: 12000 }), /^M3 S12000$/m);
  assert.ok(cuttingMinutes(job) > 0);
  assert.match(previewDxf(job), /\ncuts\n/);
});

test('gcode: a hole inside a pocket is still a hole, and an island in a pocket is left standing', () => {
  const d = readDrawing(dxf([...RECT(0, 0, 100, 50, 'outline'), ...RECT(10, 10, 90, 40, 'dado'), ...RECT(40, 20, 60, 30, 'dado'), ...CIRCLE(20, 25, 5, 'holes')]));
  const job = planJob(d, { ...BASE, layers: { dado: { op: 'pocket', depth: 6 } } });
  assert.deepEqual(job.cuts, { outsides: 1, holes: 1, pockets: 1, lines: 0, drills: 0 });
  const pocket = cuts(job).filter((m) => m.z === -6);
  assert.ok(!pocket.some((m) => m.x > 40 && m.x < 60 && m.y > 20 && m.y < 30), 'nothing cut on the island');
});

test('gcode: a hole in a pocket is a hole even when the outline around the pocket is not cut', () => {
  const d = readDrawing(dxf([...RECT(0, 0, 100, 60, 'outline'), ...RECT(20, 10, 80, 50, 'dado'), ...CIRCLE(50, 30, 6, 'holes')]));
  const job = planJob(d, { ...BASE, origin: 'drawing', layers: { outline: { op: 'skip' }, dado: { op: 'pocket', depth: 4 } } });
  assert.deepEqual(job.cuts, { outsides: 0, holes: 1, pockets: 1, lines: 0, drills: 0 });
  const hole = cuts(job).filter((m) => m.z === -12.5);
  assert.ok(hole.length > 10 && hole.every((m) => Math.abs(Math.hypot(m.x - 50, m.y - 30) - 3) < 0.05), 'the 12 mm hole is cut on a 3 mm radius, not 9');
});

test('gcode: the rings of a pocket reach its middle, and a stepover that would leave a ridge is refused', () => {
  const d = readDrawing(dxf(RECT(0, 0, 27.4, 100, 'dado')));
  const job = planJob(d, { ...BASE, depth: 3, stepover: 0.5, layers: { dado: { op: 'pocket' } } });
  assert.ok(cuts(job).some((m) => Math.abs(m.x - 13.7) <= 3), 'the innermost ring runs within the bit radius of the centre line');
  assert.throws(() => planJob(d, { ...BASE, depth: 3, stepover: 0.6, layers: { dado: { op: 'pocket' } } }), /at most 0.5/);
});

test('gcode: an outline that does not quite close is named in the warnings', () => {
  const gap = dxf([...LINE(0, 0, 50, 0), ...LINE(50, 0, 50, 50), ...LINE(50, 50, 0, 50), ...LINE(0, 50, 0, 0.05)]);
  assert.match(planJob(readDrawing(gap), BASE).warnings.join(' '), /Layer 0 has 1 open line, cut on the line.*ends 0.05 mm apart/);
  assert.doesNotMatch(planJob(readDrawing(gap), { ...BASE, layers: { 0: { op: 'engrave' } } }).warnings.join(' '), /open line/);
  assert.doesNotMatch(planJob(readDrawing(PLATE), BASE).warnings.join(' '), /open line/);
});

test('gcode: zero at another corner, and Z0 on the bed as a shop that zeros on its spoilboard has it', () => {
  const o = { ...BASE, origin: 'lower-right', zZero: 'bottom' };
  const job = planJob(readDrawing(PLATE), o);
  assert.deepEqual(job.extentMm, { minX: -103, minY: -3, maxX: 3, maxY: 53 });
  const g = writeGcode(job, o);
  assert.match(g, /X0 Y0 is the lower-right corner of the drawing\. Z0 is the bed under the stock\./);
  const zs = [...g.split('\n').filter((l) => !l.startsWith('(')).join('\n').matchAll(/Z(-?[\d.]+)/g)].map((m) => +m[1]);
  assert.equal(Math.min(...zs), -0.5, 'a through cut ends 0.5 mm into the bed');
  assert.equal(Math.max(...zs), 17, 'moves between cuts stay 5 mm above the stock');
  assert.throws(() => planJob(readDrawing(PLATE), { ...BASE, thickness: undefined, zZero: 'bottom' }), /thickness/);
});

test('gcode: parts that overlap, or sit closer than the bit, are named; the same warning comes once with a count', () => {
  const two = (gap) => readDrawing(dxf([...RECT(0, 0, 50, 50), ...RECT(50 + gap, 0, 100 + gap, 50)]));
  assert.match(planJob(two(-5), BASE).warnings.join(' '), /1 pair of parts overlap/);
  assert.match(planJob(two(4), BASE).warnings.join(' '), /1 pair of parts sit closer than the 6 mm bit/);
  assert.doesNotMatch(planJob(two(7), BASE).warnings.join(' '), /closer|overlap/);
  const holes = planJob(readDrawing(dxf([...RECT(0, 0, 100, 50), ...CIRCLE(20, 25, 2), ...CIRCLE(40, 25, 2)])), BASE);
  assert.equal(holes.warnings.filter((w) => /too small/.test(w)).length, 1);
  assert.match(holes.warnings.join(' '), /\(2 times\)/);
});

test('gcode: a part nested in another part\'s window is cut before the window frees the offcut it sits on', () => {
  const sq = (h) => RECT(50 - h, 50 - h, 50 + h, 50 + h);   // a 100 frame, a 60 window in it, a 40 part in the window
  const job = planJob(readDrawing(dxf([...sq(50), ...sq(30), ...sq(20)])), { toolDiameter: 3, depth: 6, thickness: 6, stepdown: 3, feed: 600 });
  const widths = []; let cur = null;
  for (const m of job.moves) { if (m.g === 0) { if (cur) widths.push(Math.round(cur.max - cur.min)); cur = null; continue; } cur ??= { min: Infinity, max: -Infinity }; cur.min = Math.min(cur.min, m.x); cur.max = Math.max(cur.max, m.x); }
  if (cur) widths.push(Math.round(cur.max - cur.min));
  assert.deepEqual(widths.filter((w, i) => w !== widths[i - 1]), [43, 57, 103], 'the 40 part, then the 60 window, then the outside');
});

test('gcode: a big circle is read as lines that stand no more than 0.005 mm off it', () => {
  const [ring] = readDrawing(dxf([...CIRCLE(0, 0, 300)])).layers[0].paths;
  const off = ring.pts.map((p, i) => { const q = ring.pts[(i + 1) % ring.pts.length]; return 300 - Math.hypot((p[0] + q[0]) / 2, (p[1] + q[1]) / 2); });
  assert.ok(Math.max(...off) <= 0.0051, `the furthest a line stands off the circle: ${Math.max(...off)}`);   // it was 0.29 mm at 72 lines
});

test('gcode: arcs are off unless asked for; asked for, a round cut is G2/G3 about its true centre and the file is shorter', () => {
  const job = planJob(readDrawing(PLATE), BASE);
  const lines = writeGcode(job, BASE).split('\n'), arcs = writeGcode(job, { ...BASE, arcs: true }).split('\n');
  assert.ok(!lines.some((l) => /^G[23] |G91\.1/.test(l)), 'lines only by default');
  assert.ok(arcs.includes('G91.1 (arcs: I and J are measured from the start of the arc)'));
  assert.ok(arcs.length < lines.length / 3, `${arcs.length} lines against ${lines.length}`);
  // Run the file as a controller would: each arc's start and end the same distance from its centre (GRBL refuses over 0.005 mm).
  const at = { X: 0, Y: 0 }, holes = [];
  for (const l of arcs) {
    const w = Object.fromEntries([...l.matchAll(/([XYIJ])(-?[\d.]+)/g)].map((m) => [m[1], +m[2]]));
    if (/^G[23] /.test(l)) {
      const c = [at.X + w.I, at.Y + w.J], r0 = Math.hypot(at.X - c[0], at.Y - c[1]), r1 = Math.hypot(w.X - c[0], w.Y - c[1]);
      assert.ok(Math.abs(r0 - r1) < 0.005, `${l}: ${r0} at its start, ${r1} at its end`);
      if (Math.hypot(c[0] - 20, c[1] - 25) < 0.01) holes.push([l.slice(0, 2), r0]);
    }
    if (/^G[0-3] /.test(l)) Object.assign(at, 'X' in w && { X: w.X }, 'Y' in w && { Y: w.Y });
  }
  assert.ok(holes.length >= 2 && holes.every(([g, r]) => g === 'G2' && Math.abs(r - 2) < 0.01), 'the 10 mm hole: clockwise arcs on a 2 mm radius');
});

test('gcode: a polygon drawn as a polygon is not rounded into an arc', () => {
  const ngon = (n, r) => Array.from({ length: n + 1 }, (_, k) => [r * Math.cos(2 * Math.PI * k / n), r * Math.sin(2 * Math.PI * k / n)]);
  assert.deepEqual(fitArcs(ngon(6, 20)), []);
  assert.deepEqual(fitArcs(ngon(72, 300)), []);   // 0.29 mm off the circle: not an arc
  const fine = fitArcs(ngon(720, 20));
  assert.ok(fine.length >= 2 && fine.every((a) => Math.hypot(a.cx, a.cy) < 1e-6 && !a.cw), 'a fine one is: anticlockwise, about 0,0, in half turns or less');
  assert.equal(fine.at(-1).to, 720);
});

test('gcode: a straight side cut into pieces (tabs do that) stays a line, and the round end after it is an arc on its own radius', () => {
  // a side along y = -20 in five collinear pieces, then a half turn of radius 20 about (80, 0) in fine steps
  const side = [0, 12, 31, 40, 66, 80].map((x) => [x, -20]);
  const end = Array.from({ length: 360 }, (_, k) => { const t = -Math.PI / 2 + Math.PI * (k + 1) / 360; return [80 + 20 * Math.cos(t), 20 * Math.sin(t)]; });
  const arcs = fitArcs([...side, ...end]);
  assert.ok(arcs.length >= 1 && arcs[0].from >= side.length - 1, `no arc starts on the side (first starts at ${arcs[0]?.from})`);
  for (const a of arcs) assert.ok(Math.hypot(a.cx - 80, a.cy) < 0.01, `centre ${a.cx}, ${a.cy}`);
  assert.equal(arcs.at(-1).to, side.length + end.length - 1);
  // and an arc too wide for a controller's numbers is left as its lines
  const wide = Array.from({ length: 200 }, (_, k) => [5000 * Math.sin(k / 2000), 5000 - 5000 * Math.cos(k / 2000)]);
  assert.deepEqual(fitArcs(wide), []);
});
