/**
 * A drawing → G-code for a small CNC mill. The outlines of a DXF are cut with a flat end mill: a part's outside with the
 * bit outside the line and a hole's with it inside (Clipper offsets by the bit's radius), a pocket cleared in rings, a
 * hole drilled, a line engraved on itself; each in equal passes down to depth, with tabs holding a part that is cut
 * through. Holes and pockets go first and the outsides last, so a part is held until its own last cut.
 *
 * The output is lines only (G0/G1, no cutter compensation) in mm, so GRBL, Mach3 and LinuxCNC all run it. With `arcs`
 * the stretches of a cut that lie on a circle go out as G2/G3 instead (fitArcs): a shorter file and a smoother cut, for
 * a controller known to take arcs with I and J measured from the arc's start (the file sets G91.1).
 * X0 Y0 is a corner (or the middle) of the drawing. Z0 is the top of the stock, or the bed under it (`zZero: 'bottom'`,
 * as a shop that zeros on its spoilboard has it). With `air` every Z is lifted so the deepest cut runs 2 mm above the
 * stock: the way to watch a first run without cutting anything.
 *
 * Parts that overlap in the drawing, or sit closer than the bit, are named in the warnings: cutting one cuts the other.
 *
 * ponytail: no ramping in (plunges straight, so the bit must cut at its centre), no V-carving, no 3D surfacing; add them
 * when someone's part needs them.
 * A circle or arc in the drawing is read as lines that stand no more than CHORD off it, whatever its radius.
 * ponytail: ellipses and splines are still 96 lines a turn and 24 a span (web/dxf.js); give them the chord when a part needs it.
 */
import * as THREE from 'three';
import { NURBSCurve } from '../../web/vendor/jsm/curves/NURBSCurve.js';
import ClipperLib from 'clipper-lib';
import { parseDxf } from '../../web/dxf.js';

const UNITS = { 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000 };   // $INSUNITS → mm
const S = 1000;                                              // Clipper works in whole numbers: µm
const CHORD = 0.005;                                         // mm a line may stand off the drawing's arc
export const OPS = ['profile', 'pocket', 'drill', 'engrave', 'skip'];
export const ORIGINS = ['lower-left', 'lower-right', 'upper-left', 'upper-right', 'center', 'drawing'];
/** Where zero is, in words, for the file's header and the tool's answer. */
export const zeroSaid = (o) => `X0 Y0 is ${o.origin === 'center' ? 'the middle of the drawing' : o.origin === 'drawing' ? "the drawing's own 0,0" : `the ${o.origin || 'lower-left'} corner of the drawing`}. Z0 is ${o.zZero === 'bottom' ? 'the bed under the stock' : 'the top of the stock'}.`;

/** The drawing as closed loops and open lines per layer, in mm. */
export function readDrawing(text, { units } = {}) {
  const code = /\$INSUNITS\s*\r?\n\s*70\s*\r?\n\s*(\d+)/.exec(text)?.[1];
  const scale = units === 'in' ? 25.4 : units === 'mm' ? 1 : UNITS[code] ?? 1;
  const unitsFrom = units ? 'given' : UNITS[code] ? 'drawing' : 'assumed mm';
  const { parts, skipped } = parseDxf(text, { THREE, NURBSCurve, chord: CHORD / scale });
  const layers = parts.map(({ name, lines }) => {
    const segs = [];
    for (let i = 0; i < lines.length; i += 6) segs.push([[lines[i] * scale, lines[i + 1] * scale], [lines[i + 3] * scale, lines[i + 4] * scale]]);
    return { name, paths: chain(segs) };
  });
  return { layers, unitsFrom, skipped };
}

/** What a drawing holds, for asking the user what each layer is. */
export function describeDrawing(d) {
  const box = bbox(d.layers.flatMap((l) => l.paths.flatMap((p) => p.pts)));
  return {
    units: d.unitsFrom,
    sizeMm: box ? { x: r1(box.maxX - box.minX), y: r1(box.maxY - box.minY) } : null,
    layers: d.layers.map((l) => {
      const closed = l.paths.filter((p) => p.closed);
      const sizes = closed.map((p) => { const b = bbox(p.pts); return `${r1(b.maxX - b.minX)} x ${r1(b.maxY - b.minY)}`; });
      return { name: l.name, closedOutlines: closed.length, openLines: l.paths.length - closed.length, outlineSizesMm: sizes.slice(0, 12) };
    }),
    skipped: d.skipped,
  };
}

/**
 * The toolpath. o: { toolDiameter, depth, stepdown, feed, plunge?, rpm?, safeZ?, thickness?, stepover?, direction?,
 * origin?, zZero?, layers?: { [name]: { op, depth? } }, tabs?: { count, width, height } | false, air?, travel?: { x, y } }
 */
export function planJob(d, o) {
  const D = +o.toolDiameter, r = D / 2, warnings = [];
  if (!(D > 0)) throw new Error('toolDiameter must be more than 0 mm.');
  if (!(o.depth > 0) || !(o.stepdown > 0) || !(o.feed > 0)) throw new Error('depth, stepdown and feed must each be more than 0.');
  if (o.zZero === 'bottom' && !(o.thickness > 0)) throw new Error('With Z0 on the bed, the stock thickness is needed.');
  if (o.origin && !ORIGINS.includes(o.origin)) throw new Error(`origin must be one of ${ORIGINS.join(', ')}.`);
  // Rings further apart than the bit's radius leave a ridge down the middle of a pocket.
  if (o.stepover != null && !(o.stepover > 0 && o.stepover <= 0.5)) throw new Error('stepover must be more than 0 and at most 0.5 of the bit: wider rings leave a ridge in the pocket.');
  const plunge = o.plunge ?? Math.round(o.feed / 3), safe = o.safeZ ?? 5, step = (o.stepover ?? 0.4) * D;
  const climb = o.direction === 'climb';
  const unknown = Object.keys(o.layers || {}).filter((n) => !d.layers.some((l) => l.name === n));
  if (unknown.length) warnings.push(`No layer named ${unknown.join(', ')} in the drawing (it has ${d.layers.map((l) => l.name).join(', ')}).`);
  for (const [n, s] of Object.entries(o.layers || {})) if (s?.op && !OPS.includes(s.op)) throw new Error(`Layer ${n}: op must be one of ${OPS.join(', ')}.`);

  // Every path with its layer, what is done to it and how deep.
  const items = [];
  for (const L of d.layers) {
    const spec = { op: 'profile', ...(o.layers?.[L.name] || {}) };
    if (spec.op === 'skip') continue;
    for (const p of L.paths) items.push({ pts: p.pts, closed: p.closed, layer: L.name, op: spec.op, depth: +(spec.depth ?? o.depth) });
  }
  if (!items.length) throw new Error('Nothing to cut: every layer is skipped, or the drawing is empty.');

  // X0 Y0: a corner of the drawing (lower-left by default), its middle, or where the drawing has it.
  const box = bbox(items.flatMap((i) => i.pts)), corner = o.origin || 'lower-left';
  const shift = corner === 'drawing' ? [0, 0] : corner === 'center' ? [-(box.minX + box.maxX) / 2, -(box.minY + box.maxY) / 2]
    : [-(corner.endsWith('right') ? box.maxX : box.minX), -(corner.startsWith('upper') ? box.maxY : box.minY)];
  for (const it of items) it.pts = it.pts.map(([x, y]) => [x + shift[0], y + shift[1]]);

  // A loop inside an odd number of cut outlines is a hole (a pocket's outline doesn't count: a hole in a pocket is a hole).
  // A loop directly inside a pocket has the pocket's floor around it, so it is a hole whatever is cut around the pocket.
  // For a pocket, a loop of its own layer inside it is an island.
  const closed = items.filter((i) => i.closed);
  for (const c of closed) { c.pts = ccw(c.pts); c.area = area(c.pts); }
  for (const c of closed) {
    const around = closed.filter((e) => e !== c && e.area > c.area && inside(c.pts[0], e.pts));
    const nearest = around.reduce((a, e) => (!a || e.area < a.area ? e : a), null);
    c.level = nearest?.op === 'pocket' ? 1 : around.filter((e) => e.op === 'profile').length;
    c.own = around.filter((e) => e.layer === c.layer).length;
  }

  const tabs = o.tabs && { count: Math.max(1, Math.round(o.tabs.count ?? 4)), width: +(o.tabs.width ?? 6), height: +(o.tabs.height ?? 2) };
  const through = (depth) => o.thickness == null || depth >= o.thickness;
  const features = [], small = [], open = {};
  // Innermost first: a part nested in another part's window is cut while the offcut it sits on is still held. (Holes
  // before outsides, as ever; with a third level the window waited its turn and the part inside was cut on a loose slug.)
  const innermost = Math.max(1, ...closed.filter((c) => c.op === 'profile').map((c) => c.level));
  for (const it of items) {
    if (it.op === 'drill') {
      if (!it.closed) { warnings.push(`An open line on layer ${it.layer} can't be drilled; left out.`); continue; }
      const b = bbox(it.pts); features.push({ kind: 'drill', at: [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2], depth: it.depth, order: 0 });
      continue;
    }
    if (!it.closed && it.op !== 'engrave') {   // an outline that doesn't quite close would be cut on its line, a bit's radius small
      const e = (open[it.layer] ??= { n: 0, gap: Infinity });
      e.n++; e.gap = Math.min(e.gap, Math.hypot(it.pts[0][0] - it.pts.at(-1)[0], it.pts[0][1] - it.pts.at(-1)[1]));
    }
    if (it.op === 'engrave' || !it.closed) { features.push({ kind: 'line', pts: it.pts, closed: it.closed, depth: it.depth, order: 1 }); continue; }
    if (it.op === 'pocket') {
      if (it.own % 2) continue;   // an island
      const islands = closed.filter((p) => p.layer === it.layer && p.own === it.own + 1 && inside(p.pts[0], it.pts));
      const region = [it.pts, ...islands.map((p) => [...p.pts].reverse())], rings = [];
      for (let k = 0; k < 5000; k++) { const ring = offset(region, -(r + k * step)); if (!ring.length) break; rings.push(...ring); }
      if (!rings.length) { small.push(it); continue; }
      features.push({ kind: 'pocket', rings: rings.reverse().map((q) => (climb ? q : [...q].reverse())), depth: it.depth, order: 1 });
      continue;
    }
    const outside = it.level % 2 === 0, paths = offset([it.pts], outside ? r : -r);
    if (!paths.length) { small.push(it); continue; }
    for (const p of paths) {
      const q = ccw(p), pts = outside !== climb ? q : [...q].reverse();   // conventional: outside anticlockwise, holes clockwise
      features.push({ kind: 'loop', pts, outside, depth: it.depth, order: 1 + innermost - it.level, tabs: outside && tabs && through(it.depth) ? tabs : null });
    }
  }
  // A hole the bit's own size is plunged; a smaller one can't be cut with this bit.
  for (const it of small) {
    const b = bbox(it.pts), w = b.maxX - b.minX, h = b.maxY - b.minY, dia = (w + h) / 2;
    const round = Math.abs(w - h) < 0.02 * dia + 0.05 && Math.abs(it.area - Math.PI * dia * dia / 4) < 0.06 * it.area;
    if (round && dia >= D * 0.97) {
      features.push({ kind: 'drill', at: [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2], depth: it.depth, order: 0 });
      warnings.push(`A ${r1(dia)} mm hole on layer ${it.layer} is the bit's size, so it is drilled with the bit.`);
    } else warnings.push(`A ${r1(w)} x ${r1(h)} mm ${it.op === 'pocket' ? 'pocket' : 'hole'} on layer ${it.layer} is too small for a ${D} mm bit; left out.`);
  }
  for (const [layer, e] of Object.entries(open)) {
    warnings.push(`Layer ${layer} has ${e.n} open line${e.n > 1 ? 's' : ''}, cut on the line and not beside it. The nearest to closed has its ends ${Math.round(e.gap * 100) / 100} mm apart: if it is a part's edge, close it in the drawing.`);
  }
  crowded(closed.filter((c) => c.op === 'profile' && c.level === 0), D, warnings);
  if (!tabs && o.thickness != null && features.some((f) => f.kind === 'loop' && f.outside && f.depth >= o.thickness)) {
    warnings.push('The outside cuts go through with no tabs: the part comes loose on the last pass. Hold it with screws or tape, or add tabs.');
  }

  // Holes first, then inner cuts, outsides last; within each, the nearest next.
  const moves = [];
  let at = [0, 0], z = safe;
  const rapid = (x, y, zz) => { moves.push({ g: 0, x, y, z: zz }); at = [x, y]; z = zz; };
  const cut = (x, y, zz, f) => { moves.push({ g: 1, x, y, z: zz, f }); at = [x, y]; z = zz; };
  const goTo = ([x, y]) => { if (z < safe) rapid(at[0], at[1], safe); rapid(x, y, safe); rapid(x, y, 1); };
  const passes = (depth) => { const n = Math.max(1, Math.ceil(depth / o.stepdown - 1e-9)); return Array.from({ length: n }, (_, i) => -depth * (i + 1) / n); };
  const near = (p) => Math.hypot(p[0] - at[0], p[1] - at[1]);
  const startOf = (f) => (f.kind === 'drill' ? f.at : f.kind === 'pocket' ? f.rings[0][0] : f.kind === 'line' && !f.closed ? f.pts[0] : f.pts.reduce((a, b) => (near(b) < near(a) ? b : a)));
  const todo = [...features];
  const tabSpans = [];
  while (todo.length) {
    const order = Math.min(...todo.map((f) => f.order));
    const f = todo.filter((g) => g.order === order).reduce((a, b) => (near(startOf(b)) < near(startOf(a)) ? b : a));
    todo.splice(todo.indexOf(f), 1);
    if (f.kind === 'drill') {
      goTo(f.at);
      for (const zz of passes(f.depth)) { cut(f.at[0], f.at[1], zz, plunge); rapid(f.at[0], f.at[1], 1); }
    } else if (f.kind === 'pocket') {
      // Between rings the bit lifts 1 mm clear of the stock: an island stands at full height.
      goTo(f.rings[0][0]);
      for (const zz of passes(f.depth)) for (const ring of f.rings) {
        if (at[0] !== ring[0][0] || at[1] !== ring[0][1]) { rapid(at[0], at[1], Math.max(z, 1)); rapid(ring[0][0], ring[0][1], 1); }
        cut(ring[0][0], ring[0][1], zz, plunge);
        for (const p of [...ring.slice(1), ring[0]]) cut(p[0], p[1], zz, o.feed);
      }
    } else {
      let pts = f.pts;
      if (f.closed !== false) { const i = pts.indexOf(startOf(f)); pts = [...pts.slice(i), ...pts.slice(0, i)]; }
      goTo(pts[0]);
      const loop = f.kind === 'loop' || f.closed;
      const L = length(pts, loop);
      const spans = f.tabs ? tabsOn(L, f.tabs, D, warnings) : [];
      const tabTop = -(o.thickness ?? f.depth) + (f.tabs?.height ?? 0);
      if (spans.length) tabSpans.push({ pts, spans, z: Math.max(tabTop, -f.depth) });
      let forward = true;
      for (const zz of passes(f.depth)) {
        const path = loop || forward ? pts : [...pts].reverse();
        if (at[0] !== path[0][0] || at[1] !== path[0][1]) { rapid(at[0], at[1], Math.max(z, 1)); rapid(path[0][0], path[0][1], 1); }
        cut(path[0][0], path[0][1], zz, plunge);
        trace(path, loop, zz, spans, tabTop, cut, () => z, o.feed, plunge);
        forward = !forward;
      }
    }
  }
  if (z < safe) rapid(at[0], at[1], safe);

  const ext = bbox(moves.filter((m) => m.g === 1).map((m) => [m.x, m.y])) || { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  if (o.travel && (ext.maxX - Math.min(0, ext.minX) > o.travel.x || ext.maxY - Math.min(0, ext.minY) > o.travel.y)) {
    warnings.push(`The cut runs ${r1(ext.maxX - ext.minX)} x ${r1(ext.maxY - ext.minY)} mm, more than the machine's ${o.travel.x} x ${o.travel.y} mm travel.`);
  }
  const deepest = Math.max(...features.map((f) => f.depth));
  const count = (k, pred = () => true) => features.filter((f) => f.kind === k && pred(f)).length;
  return {
    moves, warnings: tally(warnings), safe, plunge, deepest, tabSpans,
    drawing: items.map((i) => ({ pts: i.pts, closed: i.closed })),
    extentMm: { minX: r1(ext.minX), minY: r1(ext.minY), maxX: r1(ext.maxX), maxY: r1(ext.maxY) },
    cuts: { outsides: count('loop', (f) => f.outside), holes: count('loop', (f) => !f.outside), pockets: count('pocket'), lines: count('line'), drills: count('drill') },
  };
}

/** The G-code text. meta: { name, version, date } for the header. */
export function writeGcode(job, o, meta = {}) {
  const lift = (o.air ? job.deepest + 2 : 0) + (o.zZero === 'bottom' ? +o.thickness : 0), f = (v) => { const s = (Math.round(v * 1000) / 1000).toFixed(3).replace(/\.?0+$/, ''); return s === '-0' ? '0' : s; };
  const head = [
    `(${ascii(meta.name || 'drawing')}: made by CADgang${meta.version ? ` ${meta.version}` : ''}${meta.date ? ` on ${meta.date}` : ''})`,
    `(bit: ${o.toolDiameter} mm flat end mill. deepest cut ${f(job.deepest)} mm, passes of up to ${o.stepdown} mm)`,
    `(${zeroSaid(o)})`,
    `(feed ${o.feed} mm/min, plunge ${job.plunge} mm/min)`,
    ...(o.air ? [`(AIR RUN: every Z is ${f(job.deepest + 2)} mm higher, so nothing is cut)`] : []),
    'G21 G90 G17 G94',
    ...(o.arcs ? ['G91.1 (arcs: I and J are measured from the start of the arc)'] : []),
    `G0 Z${f(job.safe + lift)}`,
    ...(o.rpm ? [`M3 S${Math.round(o.rpm)}`, 'G4 P3'] : ['(start the spindle, then resume)', 'M0']),
  ];
  const body = [], arcs = o.arcs ? arcMoves(job.moves) : new Map();
  let last = {}, feed = null;
  for (const m of job.moves) {
    const arc = arcs.get(m);
    if (arc === 'within') continue;   // a point along an arc: the arc's own line covers it
    const w = [m.g === 0 ? 'G0' : arc ? (arc.cw ? 'G2' : 'G3') : 'G1'];
    if (arc) w.push(`X${f(m.x)}`, `Y${f(m.y)}`, `I${f(arc.cx - last.x)}`, `J${f(arc.cy - last.y)}`);
    else {
      if (m.x !== last.x) w.push(`X${f(m.x)}`);
      if (m.y !== last.y) w.push(`Y${f(m.y)}`);
      if (m.z !== last.z) w.push(`Z${f(m.z + lift)}`);
    }
    if (w.length === 1) continue;
    if (m.g === 1 && m.f !== feed) { w.push(`F${f(m.f)}`); feed = m.f; }
    body.push(w.join(' ')); last = m;
  }
  return [...head, ...body, ...(o.rpm ? ['M5'] : []), `G0 X0 Y0`, 'M30', ''].join('\n');
}

/**
 * The stretches of a path that lie on one circle, for G2/G3: [{ from, to, cx, cy, cw }] (indices into pts). An arc holds
 * at least four points, each within tol of it, turns one way for at most half a turn, and no line it replaces stood more
 * than tol off it: so a hexagon drawn as a hexagon stays one, and only what was already an arc in all but name is written as one.
 */
export function fitArcs(pts, tol = 0.01) {
  const out = [];
  for (let i = 0; i + 3 < pts.length;) {
    let best = null;
    for (let j = i + 3; j < pts.length; j++) {
      const c = onCircle(pts, i, j, tol);
      if (!c) break;
      best = { from: i, to: j, ...c };
    }
    // a stretch that a straight line follows just as well is a line: a side broken into collinear points (tabs do that)
    // plus the first step of a corner fits a circle kilometres wide, whose I and J a controller cannot hold
    if (best && bulge(pts, best) > tol) { out.push(best); i = best.to; } else i++;
  }
  return out;
}
const ARC_MAX_R = 2000;   // mm. Past this an arc is written as its lines: GRBL keeps I and J in 32-bit floats, good to about a micron here
/** How far the arc stands off the straight line between its ends. */
function bulge(pts, { from, to, cx, cy }) {
  const R = Math.hypot(pts[from][0] - cx, pts[from][1] - cy), c = Math.hypot(pts[to][0] - pts[from][0], pts[to][1] - pts[from][1]);
  return R - Math.sqrt(Math.max(0, R * R - c * c / 4));
}
function onCircle(pts, i, j, tol) {
  const [ax, ay] = pts[i], [bx, by] = pts[(i + j) >> 1], [ex, ey] = pts[j];
  const d = 2 * (ax * (by - ey) + bx * (ey - ay) + ex * (ay - by));
  if (Math.abs(d) < 1e-9) return null;   // in a line
  const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, e2 = ex * ex + ey * ey;
  const cx = (a2 * (by - ey) + b2 * (ey - ay) + e2 * (ay - by)) / d, cy = (a2 * (ex - bx) + b2 * (ax - ex) + e2 * (bx - ax)) / d;
  const R = Math.hypot(ax - cx, ay - cy), cw = d < 0;
  if (R > ARC_MAX_R) return null;
  let sweep = 0;
  for (let k = i; k <= j; k++) {
    if (Math.abs(Math.hypot(pts[k][0] - cx, pts[k][1] - cy) - R) > tol) return null;
    if (k === j) break;
    const ux = pts[k][0] - cx, uy = pts[k][1] - cy, vx = pts[k + 1][0] - cx, vy = pts[k + 1][1] - cy, L = Math.hypot(vx - ux, vy - uy);
    if ((ux * vy - uy * vx < 0) !== cw || L > 2 * R || R - Math.sqrt(R * R - L * L / 4) > tol) return null;   // turns back, or a line too long to pass for the arc
    sweep += 2 * Math.asin(L / (2 * R));
  }
  return sweep <= Math.PI + 1e-9 ? { cx, cy, cw } : null;
}
/** Which moves of a job end an arc ({ cx, cy, cw }) and which lie along one ('within'): cuts at one depth and one feed only. */
function arcMoves(moves) {
  const out = new Map();
  for (let a = 0; a + 1 < moves.length;) {
    let b = a + 1;
    while (b < moves.length && moves[b].g === 1 && moves[b].z === moves[a].z && moves[b].f === moves[a + 1].f) b++;
    for (const arc of fitArcs(moves.slice(a, b).map((m) => [m.x, m.y]))) {
      for (let k = arc.from + 1; k < arc.to; k++) out.set(moves[a + k], 'within');
      out.set(moves[a + arc.to], arc);
    }
    a = Math.max(b - 1, a + 1);
  }
  return out;
}

/** How long the cutting takes at the feeds given, in minutes (moves between cuts not counted). */
export function cuttingMinutes(job) {
  let t = 0, p = null;
  for (const m of job.moves) { if (p && m.g === 1) t += Math.hypot(m.x - p.x, m.y - p.y, m.z - p.z) / m.f; p = m; }
  return Math.round(t * 10) / 10;
}

/** The toolpath as a DXF the window opens: the drawing, the cuts, the moves between them and the tabs, a layer each. */
export function previewDxf(job) {
  const out = ['0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', '4', '0', 'ENDSEC', '0', 'SECTION', '2', 'ENTITIES'];
  const line = (layer, a, b) => out.push('0', 'LINE', '8', layer, '10', g(a[0]), '20', g(a[1]), '30', g(a[2] ?? 0), '11', g(b[0]), '21', g(b[1]), '31', g(b[2] ?? 0));
  const g = (v) => (Math.round(v * 1000) / 1000).toString();
  for (const p of job.drawing) { const n = p.closed ? p.pts.length : p.pts.length - 1; for (let i = 0; i < n; i++) line('drawing', p.pts[i], p.pts[(i + 1) % p.pts.length]); }
  let prev = null;
  for (const m of job.moves) { if (prev && (prev.x !== m.x || prev.y !== m.y)) line(m.g === 0 ? 'moves' : 'cuts', [prev.x, prev.y, prev.z], [m.x, m.y, m.z]); prev = m; }
  for (const { pts, spans } of job.tabSpans) for (const [a, b] of spans) { const pa = pointAt(pts, a), pb = pointAt(pts, b); line('tabs', pa, pb); }
  out.push('0', 'ENDSEC', '0', 'EOF', '');
  return out.join('\n');
}

// ---- geometry

/** Segments → paths: chains from loose ends first, then the loops that are left. Ends within 0.01 mm meet. */
function chain(segs, tol = 0.01) {
  const nodes = [], grid = new Map(), cell = (v) => Math.round(v / tol);
  const node = ([x, y]) => {
    const cx = cell(x), cy = cell(y);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const n of grid.get(`${cx + dx},${cy + dy}`) || []) if (Math.hypot(nodes[n].p[0] - x, nodes[n].p[1] - y) <= tol) return n;
    const n = nodes.push({ p: [x, y], edges: [] }) - 1, k = `${cx},${cy}`;
    (grid.get(k) || grid.set(k, []).get(k)).push(n);
    return n;
  };
  const edges = [];
  for (const [a, b] of segs) {
    const na = node(a), nb = node(b);
    if (na === nb) continue;
    const e = edges.push({ a: na, b: nb, used: false }) - 1; nodes[na].edges.push(e); nodes[nb].edges.push(e);
  }
  const free = (n) => nodes[n].edges.find((i) => !edges[i].used);
  const walk = (start) => {
    const ids = [start]; let at = start, e;
    while ((e = free(at)) !== undefined) { edges[e].used = true; at = edges[e].a === at ? edges[e].b : edges[e].a; ids.push(at); if (at === start) break; }
    return ids;
  };
  const out = [], add = (ids) => {
    const closed = ids.length > 3 && ids[0] === ids.at(-1), pts = (closed ? ids.slice(0, -1) : ids).map((i) => nodes[i].p);
    if (pts.length >= 2) out.push({ pts, closed });
  };
  for (let n = 0; n < nodes.length; n++) if (nodes[n].edges.length % 2) while (free(n) !== undefined) add(walk(n));
  for (let n = 0; n < nodes.length; n++) while (free(n) !== undefined) add(walk(n));
  return out;
}

/** Closed paths grown (d > 0) or shrunk by d mm, round at the corners as a bit leaves them. Outer loops anticlockwise. */
function offset(paths, d) {
  const co = new ClipperLib.ClipperOffset(2, 0.005 * S);
  co.AddPaths(paths.map((q) => q.map(([x, y]) => ({ X: Math.round(x * S), Y: Math.round(y * S) }))), ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
  const out = new ClipperLib.Paths();
  co.Execute(out, d * S);
  return out.map((p) => p.map(({ X, Y }) => [X / S, Y / S])).filter((q) => q.length > 2 && Math.abs(area(q)) > 1e-4);
}

/** Parts that overlap, or that the bit can't pass between: each pair named once, by where it is (X0 Y0 already placed). */
function crowded(parts, D, warnings) {
  const C = (q) => q.map(([x, y]) => ({ X: Math.round(x * S), Y: Math.round(y * S) }));
  const meet = (a, b) => {
    const c = new ClipperLib.Clipper(); c.AddPaths(a, ClipperLib.PolyType.ptSubject, true); c.AddPaths(b, ClipperLib.PolyType.ptClip, true);
    const out = new ClipperLib.Paths(); c.Execute(ClipperLib.ClipType.ctIntersection, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
    return out.reduce((n, q) => n + Math.abs(ClipperLib.Clipper.Area(q)), 0) / (S * S) > 0.01;
  };
  const grown = (q) => { const co = new ClipperLib.ClipperOffset(2, 0.005 * S); co.AddPath(C(q), ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon); const out = new ClipperLib.Paths(); co.Execute(out, (D / 2 - 0.01) * S); return out; };
  const P = parts.map((p) => ({ box: bbox(p.pts), own: [C(p.pts)], wide: null, pts: p.pts }));
  const at = (p) => `${r1((p.box.minX + p.box.maxX) / 2)}, ${r1((p.box.minY + p.box.maxY) / 2)}`;
  const over = [], close = [];
  for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
    const a = P[i].box, b = P[j].box;
    if (a.maxX + D < b.minX || b.maxX + D < a.minX || a.maxY + D < b.minY || b.maxY + D < a.minY) continue;
    if (meet(P[i].own, P[j].own)) { over.push(`${at(P[i])} and ${at(P[j])}`); continue; }
    P[i].wide ??= grown(P[i].pts); P[j].wide ??= grown(P[j].pts);
    if (meet(P[i].wide, P[j].wide)) close.push(`${at(P[i])} and ${at(P[j])}`);
  }
  const list = (v) => v.slice(0, 4).join('; ') + (v.length > 4 ? `; and ${v.length - 4} more` : '');
  if (over.length) warnings.push(`${over.length} pair${over.length > 1 ? 's' : ''} of parts overlap in the drawing, so cutting one cuts into the other. Parts centred at (mm, from X0 Y0): ${list(over)}.`);
  if (close.length) warnings.push(`${close.length} pair${close.length > 1 ? 's' : ''} of parts sit closer than the ${D} mm bit, so the bit takes an edge off each. Parts centred at (mm, from X0 Y0): ${list(close)}.`);
}

/** The same warning once, with how many times it came up. */
const tally = (w) => [...w.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map())].map(([x, n]) => (n > 1 ? `${x} (${n} times)` : x));

/** Tabs spread along a loop: [from, to] in mm along it, the bit's width added so each tab is `width` wide on the part. */
function tabsOn(L, t, D, warnings) {
  let n = t.count;
  while (n > 1 && n * (t.width + D) > L / 2) n--;
  if (n * (t.width + D) > L / 2) { warnings.push(`A part ${r1(L)} mm round is too small for tabs; cut without.`); return []; }
  if (n < t.count) warnings.push(`A part ${r1(L)} mm round has room for ${n} tab${n > 1 ? 's' : ''}, not ${t.count}.`);
  return Array.from({ length: n }, (_, i) => { const c = L * (i + 0.5) / n; return [c - (t.width + D) / 2, c + (t.width + D) / 2]; });
}

/** Cut along a path at depth z, rising to tabTop over each tab span. */
function trace(pts, closed, z, spans, tabTop, cut, zNow, feed, plunge) {
  const n = closed ? pts.length : pts.length - 1;
  const zAt = (s) => (spans.some(([a, b]) => s > a && s < b) && tabTop > z ? tabTop : z);
  let s = 0;
  for (let i = 0; i < n; i++) {
    const u = pts[i], v = pts[(i + 1) % pts.length], L = Math.hypot(v[0] - u[0], v[1] - u[1]);
    if (!L) continue;
    const ts = [0, ...spans.flat().map((x) => x - s).filter((t) => t > 0 && t < L), L].sort((a, b) => a - b);
    for (let k = 0; k + 1 < ts.length; k++) {
      const zz = zAt(s + (ts[k] + ts[k + 1]) / 2), p = lerp(u, v, ts[k] / L), q = lerp(u, v, ts[k + 1] / L);
      if (zz !== zNow()) cut(p[0], p[1], zz, plunge);
      cut(q[0], q[1], zz, feed);
    }
    s += L;
  }
  if (zNow() !== z) { const e = closed ? pts[0] : pts[n]; cut(e[0], e[1], z, plunge); }
}

const lerp = (u, v, t) => [u[0] + (v[0] - u[0]) * t, u[1] + (v[1] - u[1]) * t];
const length = (pts, closed) => { let L = 0; const n = closed ? pts.length : pts.length - 1; for (let i = 0; i < n; i++) { const u = pts[i], v = pts[(i + 1) % pts.length]; L += Math.hypot(v[0] - u[0], v[1] - u[1]); } return L; };
function pointAt(pts, s) {
  for (let i = 0; i < pts.length; i++) {
    const u = pts[i], v = pts[(i + 1) % pts.length], L = Math.hypot(v[0] - u[0], v[1] - u[1]);
    if (s <= L) return lerp(u, v, L ? s / L : 0);
    s -= L;
  }
  return pts[0];
}
const area = (q) => q.reduce((n, u, i) => { const v = q[(i + 1) % q.length]; return n + u[0] * v[1] - v[0] * u[1]; }, 0) / 2;
const ccw = (q) => (area(q) >= 0 ? q : [...q].reverse());
const inside = ([x, y], q) => { let o = false; for (let i = 0, j = q.length - 1; i < q.length; j = i++) if ((q[i][1] > y) !== (q[j][1] > y) && x < (q[j][0] - q[i][0]) * (y - q[i][1]) / (q[j][1] - q[i][1]) + q[i][0]) o = !o; return o; };
function bbox(pts) {
  if (!pts.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  return { minX, minY, maxX, maxY };
}
const r1 = (v) => Math.round(v * 10) / 10;
const ascii = (s) => String(s).replace(/[^\x20-\x7e]/g, '').replace(/[()]/g, '');
