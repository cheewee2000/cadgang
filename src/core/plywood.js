/**
 * Plywood for cell programs: flat parts cut from one panel on a CNC router, slotted together.
 *
 * A part is an outline drawn flat, with cuts through it (slots, holes, notches off an edge) and pockets
 * into its top face. The sheet is the plywood as measured, not as sold (3/4 in is often 0.71 in), and
 * the bit that cuts it: a slot is the measured thickness plus a sliding fit, and every inside corner
 * a round bit can't reach gets a dogbone, in the solid and in the flat alike. The same description
 * gives the part's solid (`make`) and its flat, and `layout` puts every part's flat on panels for
 * one cut file.
 *
 * Every part is in its own flat coordinates, mm: u along it, v across it, the back face at w = 0 and
 * the top face (the one pockets go into) at w = t. `make(frame)` stands it on that frame.
 *
 * ponytail: parts turn by 90° steps on the panel and are packed bottom left by their true outlines;
 * no grain direction, no part inside another's hole, no tabs holding parts to the sheet.
 */

import { brepKernel, brepDrawingSketch, brepExtrude } from './brep.js';
import * as ops from './ops.js';
import { GraphError } from './errors.js';
import { rect, circle, slot, drawShape } from './sheetmetal.js';

const IN = 25.4;
/** Panels as sold, long side along x, mm. */
export const PANELS = Object.freeze({ '2x4': [48 * IN, 24 * IN], '4x4': [48 * IN, 48 * IN], '4x8': [96 * IN, 48 * IN] });
const inch = (mm) => `${+(mm / IN).toFixed(3)} in`;

/**
 * The plywood and the bit, in mm: ply.sheet({thickness: 0.71 * 25.4, bit: 6.35}).
 * fit: what a slot has over the thickness (0.01 in slides by hand). panel: '2x4', '4x4', '4x8' or [x, y] mm;
 * left out, the cut file takes the smallest of the three that holds every part. Parts sit a bit's width
 * plus 1/8 in apart (a web between the two cuts) and `margin` in from the panel's edge.
 */
export function sheet({ thickness, bit, fit = 0.01 * IN, panel = null, margin = 0.5 * IN } = {}) {
  if (!(thickness > 0)) throw new GraphError('ply.sheet: thickness is the plywood as measured, in mm (3/4 in plywood is often 0.71 in: 18.0 mm)');
  if (!(bit > 0)) throw new GraphError('ply.sheet: bit is the diameter of the router bit, in mm (1/4 in is 6.35)');
  if (panel != null && !PANELS[panel] && !(Array.isArray(panel) && panel.length === 2 && panel.every((x) => x > 0))) {
    throw new GraphError(`ply.sheet: panel is ${Object.keys(PANELS).join(', ')} or [x, y] in mm`);
  }
  return Object.freeze({
    t: thickness, bit, fit, slot: thickness + fit, panel, margin, gap: bit + IN / 8,
    name: `plywood ${inch(thickness)}, bit ${inch(bit)}`,
  });
}

// ---------- 2D: shapes as data (sm's rect, circle, slot, and a poly whose points may be arcs)

/** An outline: [[u, v], ..., {through: [u, v], to: [u, v]}, ...]; an object is an arc from the point before it, through one point to another. */
export const poly = (pts) => ({ kind: 'path', pts });

function draw(s) {
  if (s.kind !== 'path') return drawShape(s, (p) => p);
  const [p0, ...rest] = s.pts;
  if (!Array.isArray(p0)) throw new GraphError('ply.poly: the first point is a point [u, v], not an arc');
  let d = brepKernel().draw(p0);
  for (const q of rest) d = Array.isArray(q) ? d.lineTo(q) : d.threePointsArcTo(q.to, q.through);
  return d.close();
}

// ---------- the flat as loops of lines and arcs (from the kernel's SVG; y turned up, as sm's DXF does)

const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const addv = (a, b) => [a[0] + b[0], a[1] + b[1]];
const mul = (a, k) => [a[0] * k, a[1] * k];
const unit = (a) => { const l = Math.hypot(a[0], a[1]) || 1; return [a[0] / l, a[1] / l]; };

/** Closed loops; each segment {a, b} a line, or with {c, r, ccw} an arc from a to b. */
export function loopsOf(svgPaths) {
  const loops = [];
  for (const path of [svgPaths].flat(3)) {
    const tok = path.match(/[MLAZC]|-?[\d.]+(?:e-?\d+)?/gi) || [];
    let i = 0, cur = null, start = null, segs = [];
    const num = () => Number(tok[i++]), pt = () => { const x = num(), y = -num(); return [x, y]; };
    const end = () => { if (segs.length) loops.push(segs); segs = []; };
    while (i < tok.length) {
      const c = tok[i++];
      if (c === 'M') { end(); cur = start = pt(); } else if (c === 'L') { const p = pt(); segs.push({ a: cur, b: p }); cur = p; } else if (c === 'Z' || c === 'z') {
        if (Math.hypot(cur[0] - start[0], cur[1] - start[1]) > 1e-9) segs.push({ a: cur, b: start });
        cur = start; end();
      } else if (c === 'A') {
        const r = num(); num(); num(); const large = num(), sweep = 1 - num(), p = pt();
        const m = mul(addv(cur, p), 0.5), d = sub(p, cur), half = Math.hypot(...d) / 2;
        const h = Math.sqrt(Math.max(0, r * r - half * half)), nrm = [-d[1] / (2 * half), d[0] / (2 * half)];
        const sgn = large === sweep ? -1 : 1;
        segs.push({ a: cur, b: p, c: addv(m, mul(nrm, sgn * h)), r, ccw: sweep === 1 });
        cur = p;
      } else if (c === 'C') {
        throw new GraphError('ply: a spline in a flat outline; draw it with lines and arcs');
      }
    }
    end();
  }
  return loops;
}

/** The way a segment runs at point q. */
function heading(s, q) {
  if (!s.c) return unit(sub(s.b, s.a));
  const rq = sub(q, s.c);
  return unit(s.ccw ? [-rq[1], rq[0]] : [rq[1], -rq[0]]);
}

/** A loop as points, arcs in chords no more than `tol` off the curve. */
export function sampled(loop, tol = 0.25) {
  const out = [];
  for (const s of loop) {
    out.push(s.a);
    if (!s.c) continue;
    const a0 = Math.atan2(s.a[1] - s.c[1], s.a[0] - s.c[0]), a1 = Math.atan2(s.b[1] - s.c[1], s.b[0] - s.c[0]);
    let sweep = s.ccw ? a1 - a0 : a0 - a1;
    while (sweep <= 1e-9) sweep += 2 * Math.PI;
    const step = 2 * Math.acos(Math.max(-1, 1 - tol / s.r)), n = Math.min(90, Math.max(2, Math.ceil(sweep / step)));
    for (let k = 1; k < n; k++) { const t = a0 + (s.ccw ? 1 : -1) * (sweep * k) / n; out.push([s.c[0] + s.r * Math.cos(t), s.c[1] + s.r * Math.sin(t)]); }
  }
  return out;
}

const inPoly = (q, P) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { if ((P[i][1] > q[1]) !== (P[j][1] > q[1]) && q[0] < ((P[j][0] - P[i][0]) * (q[1] - P[i][1])) / (P[j][1] - P[i][1]) + P[i][0]) c = !c; } return c; };
const inAny = (q, polys) => polys.reduce((c, P) => c !== inPoly(q, P), false);   // even-odd over every loop: holes are out
const area = (P) => P.reduce((s, p, i) => { const q = P[(i + 1) % P.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;

/**
 * Where a round bit of radius r can't reach: every corner whose cut side is narrower than 135°, where
 * `solid(q)` is false. Each answer is the centre of a dogbone, a circle of r that takes the corner out.
 */
export function insideCorners(loops, solid, r) {
  const out = [];
  for (const L of loops) for (let i = 0; i < L.length; i++) {
    const s0 = L[i], s1 = L[(i + 1) % L.length], P = s1.a;
    const r1 = mul(heading(s0, s0.b), -1), r2 = heading(s1, s1.a);
    const wedge = Math.acos(Math.max(-1, Math.min(1, r1[0] * r2[0] + r1[1] * r2[1])));
    if (wedge < 1e-3 || wedge > (135 * Math.PI) / 180) continue;
    const bis = unit(addv(r1, r2));
    if (solid(addv(P, mul(bis, Math.min(0.1, r / 4))))) continue;   // the narrow side is wood: an outside corner
    out.push(addv(P, mul(bis, r - 0.02)));   // a hair inside r, so the circle takes the corner cleanly
  }
  return out;
}

/** d with its dogbones: cut out of it when d is the wood, fused onto it when d is what the bit takes away (a pocket). */
function withDogbones(d, solid, r, { removed = false } = {}) {
  const k = brepKernel(), centres = insideCorners(loopsOf(d.toSVGPaths()), solid, r);
  for (const c of centres) {
    const bone = k.drawCircle(r).translate(c[0], c[1]);
    try { d = removed ? d.fuse(bone) : d.cut(bone); } catch { /* ponytail: a corner the 2D boolean refuses stays square */ }
  }
  return { d, dogbones: centres.length };
}

// ---------- the part

function frameOf(name, { origin = [0, 0, 0], u = [1, 0, 0], v = null, n = [0, 0, 1] } = {}) {
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const vv = cross(n, u);
  if (v && Math.hypot(...vv.map((x, i) => x - v[i])) > 1e-6) throw new GraphError(`ply part '${name}': frame u, v, n must be right handed unit vectors`);
  return { origin, u, v: vv, n };
}

class Part {
  constructor(name, sh) {
    if (!sh?.t) throw new GraphError(`ply.part('${name}'): give it the sheet, ply.part(name, ply.sheet({thickness, bit}))`);
    Object.assign(this, { name, sh, shape: null, cuts: [], pockets: [] });
  }
  /** The part's outline, flat: ply.rect, ply.circle, ply.slot or ply.poly. */
  outline(s) { this.shape = s; this._flat = null; return this; }
  /** Through cuts: slots, holes, notches off an edge (a cut may run past the outline). */
  cut(...shapes) { this.cuts.push(...shapes); this._flat = null; return this; }
  /** A pocket into the top face, that deep. */
  pocket(shape, depth) {
    if (!(depth > 0 && depth < this.sh.t)) throw new GraphError(`ply part '${this.name}': a pocket is deeper than 0 and shallower than the plywood (${this.sh.t.toFixed(2)} mm)`);
    this.pockets.push({ shape, depth }); this._flat = null; return this;
  }

  /** The flat part: its drawing with dogbones, its pockets', and loops for the cut file. */
  flat() {
    if (this._flat) return this._flat;
    if (!this.shape) throw new GraphError(`ply part '${this.name}': give it an outline first`);
    const r = this.sh.bit / 2;
    let d = draw(this.shape);
    for (const s of this.cuts) d = d.cut(draw(s));
    const wood = loopsOf(d.toSVGPaths()).map((L) => sampled(L));
    if (!wood.length) throw new GraphError(`ply part '${this.name}': its cuts take the whole outline away`);
    const body = withDogbones(d, (q) => inAny(q, wood), r);
    const pockets = this.pockets.map(({ shape, depth }) => {
      const pd = draw(shape), inside = loopsOf(pd.toSVGPaths()).map((L) => sampled(L));
      const p = withDogbones(pd, (q) => !inAny(q, inside), r, { removed: true });
      return { drawing: p.d, depth, dogbones: p.dogbones };
    });
    const loops = loopsOf(body.d.toSVGPaths());
    const polys = loops.map((L) => sampled(L));
    const level = polys.map((P, i) => polys.filter((Q, j) => j !== i && Math.abs(area(Q)) > Math.abs(area(P)) && inPoly(P[0], Q)).length);
    const bb = body.d.boundingBox, min = bb.bounds[0];
    const sh = (L) => L.map((s) => ({ ...s, a: sub(s.a, min), b: sub(s.b, min), ...(s.c && { c: sub(s.c, min) }) }));
    this._flat = {
      drawing: body.d, dogbones: body.dogbones + pockets.reduce((n, p) => n + p.dogbones, 0), size: [bb.width, bb.height],
      outside: loops.filter((_, i) => level[i] % 2 === 0).map(sh), holes: loops.filter((_, i) => level[i] % 2 === 1).map(sh),
      pockets: pockets.map((p) => ({ depth: p.depth, loops: loopsOf(p.drawing.toSVGPaths()).map(sh) })),
      pocketDrawings: pockets,
    };
    return this._flat;
  }

  /** The part standing on a right handed frame {origin, u, n}: the flat's u along u, its top face toward n. */
  solid(frame) {
    const f = frameOf(this.name, frame), fl = this.flat(), plane = { origin: f.origin, xDir: f.u, normal: f.n };
    let s = brepExtrude(brepDrawingSketch(fl.drawing, plane), this.sh.t, false);
    for (const p of fl.pocketDrawings) {
      const at = f.origin.map((x, i) => x + f.n[i] * (this.sh.t - p.depth));
      s = ops.subtract(s, brepExtrude(brepDrawingSketch(p.drawing, { origin: at, xDir: f.u, normal: f.n }), p.depth + 0.5, false));
    }
    return ops.name(s, `${this.name}, plywood`);   // the viewer reads the material from the name
  }

  /** What the cut file needs of it, as plain data (it is kept with the cell's result, on disk too). */
  record(qty) {
    const f = this.flat(), { t, bit, fit, panel, margin, gap, name } = this.sh;
    return {
      kind: 'ply', name: this.name, qty, size: f.size, gauge: name, hardware: {},
      sheet: { t, bit, fit, panel, margin, gap, name }, outside: f.outside, holes: f.holes, pockets: f.pockets, dogbones: f.dogbones,
      dxf: toDXF([{ name: this.name, k: 0, dx: 0, dy: 0, loops: f }]),
    };
  }
}

// ---------- the cut file

const turn = (p, k) => { for (let i = 0; i < k; i++) p = [-p[1], p[0]]; return p; };
const placeP = (p, pl) => addv(turn(p, pl.k), [pl.dx, pl.dy]);
const bbox = (P) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of P) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
};
const segPt = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
  const k = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
  return Math.hypot(p[0] - a[0] - k * dx, p[1] - a[1] - k * dy);
};
/** Closest approach of two outlines (0 when they overlap), from the slat bench's nest. */
export function polyDist(A, B) {
  if (A.some((p) => inPoly(p, B)) || B.some((p) => inPoly(p, A))) return 0;
  const crosses = (a, b, c, d) => { const o = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
    return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0; };
  for (let i = 0; i < A.length; i++) for (let j = 0; j < B.length; j++) if (crosses(A[i], A[(i + 1) % A.length], B[j], B[(j + 1) % B.length])) return 0;
  let m = Infinity;
  for (const p of A) for (let j = 0; j < B.length; j++) m = Math.min(m, segPt(p, B[j], B[(j + 1) % B.length]));
  for (const p of B) for (let j = 0; j < A.length; j++) m = Math.min(m, segPt(p, A[j], A[(j + 1) % A.length]));
  return m;
}

/** A sheet's panel size, mm, and the name it is said by. */
const panelOf = (p) => (Array.isArray(p) ? { size: p, name: `${inch(p[0])} x ${inch(p[1])}` } : { size: PANELS[p], name: `${p.replace('x', ' x ')} ft` });

/**
 * Every part (each record's qty times) on as few panels as it takes: biggest first, each where it sits lowest, then
 * furthest left, turned whichever 90° step does that. Returns {panel, panels: [[{name, k, dx, dy}]]}.
 */
export function layout(records) {
  if (!records.length) throw new GraphError('ply: no plywood parts to lay out');
  const sh = records[0].sheet;
  const tol = 0.5, items = [];
  for (const r of records) {
    const outs = r.outside.map((L) => sampled(L, tol));
    for (let i = 0; i < r.qty; i++) items.push({ r, outs, area: r.size[0] * r.size[1] });
  }
  items.sort((a, b) => b.area - a.area);
  // way: which turns a part may take. 'free' takes whichever sits lowest; 'x' and 'y' lay every part long side along x or along y,
  // which a greedy 'free' misses when the first part laid flat leaves no room for tall ones (a shelf's sides)
  const pack = ([L, W], way) => {
    const m = sh.margin, g = sh.gap + tol, panels = [];
    const clear = (pn, P, bb) => bb.x0 >= m - 1e-6 && bb.y0 >= m - 1e-6 && bb.x1 <= L - m + 1e-6 && bb.y1 <= W - m + 1e-6
      && pn.every((o) => o.bb.x0 > bb.x1 + g || bb.x0 > o.bb.x1 + g || o.bb.y0 > bb.y1 + g || bb.y0 > o.bb.y1 + g
        || o.P.every((Q) => P.every((Pp) => polyDist(Pp, Q) >= g - 1e-6)));
    for (const it of items) {
      let done = false;
      for (let n = 0; n <= panels.length && !done; n++) {
        const pn = panels[n] ?? [];
        let best = null;
        for (let k = 0; k < 4; k++) {
          const tp = it.outs.map((P) => P.map((p) => turn(p, k))), b0 = bbox(tp.flat());
          if ((way === 'x' && b0.w < b0.h - 1e-6) || (way === 'y' && b0.h < b0.w - 1e-6)) continue;
          if (b0.w > L - 2 * m + 1e-6 || b0.h > W - 2 * m + 1e-6) continue;
          const at = (x, y) => { const P = tp.map((Q) => Q.map((p) => [p[0] - b0.x0 + x, p[1] - b0.y0 + y])); return { P, bb: { x0: x, y0: y, x1: x + b0.w, y1: y + b0.h } }; };
          const ok = (x, y) => { const a = at(x, y); return clear(pn, a.P, a.bb); };
          const xs = [m, ...pn.map((o) => o.bb.x1 + g)], ys = [m, ...pn.map((o) => o.bb.y1 + g)];
          for (const x0 of xs) for (const y0 of ys) {
            const a = at(x0, y0);
            if (a.bb.x1 > L - m + 1e-6 || a.bb.y1 > W - m + 1e-6) continue;
            if (pn.some((o) => !(o.bb.x0 >= a.bb.x1 + g || a.bb.x0 >= o.bb.x1 + g || o.bb.y0 >= a.bb.y1 + g || a.bb.y0 >= o.bb.y1 + g))) continue;
            let x = x0, y = y0;
            for (let pass = 0; pass < 2; pass++) {
              for (const st of [25, 5, 1, 0.2]) while (y - st >= m - 1e-9 && ok(x, y - st)) y -= st;
              for (const st of [25, 5, 1, 0.2]) while (x - st >= m - 1e-9 && ok(x - st, y)) x -= st;
            }
            if (!best || y < best.y - 1e-6 || (Math.abs(y - best.y) < 1e-6 && x < best.x - 1e-6)) best = { x, y, k, b0, ...at(x, y) };
          }
        }
        if (!best) continue;
        if (n === panels.length) panels.push(pn);
        pn.push({ P: best.P, bb: best.bb, place: { name: it.r.name, k: best.k, dx: best.x - best.b0.x0, dy: best.y - best.b0.y0 } });
        done = true;
      }
      if (!done) return null;
    }
    return panels.map((pn) => pn.map((o) => o.place));
  };
  /** The packing that takes fewest panels, then the least of the last panel's length. */
  const best = (size) => {
    const tries = ['free', 'x', 'y'].map((way) => pack(size, way)).filter(Boolean);
    const length = (pns) => Math.max(...pns.at(-1).map((pl) => {
      const r = records.find((x) => x.name === pl.name);
      return Math.max(...r.outside.flat().map((sg) => placeP(sg.a, pl)[0]));
    }));
    return tries.sort((a, b) => a.length - b.length || length(a) - length(b))[0] ?? null;
  };
  const sizes = sh.panel ? [sh.panel] : Object.keys(PANELS);
  for (const p of sizes) {
    const panel = panelOf(p), one = best(panel.size);
    if (!one) throw new GraphError(`ply: a part is bigger than the ${panel.name} panel, less its ${inch(sh.margin)} margin`);
    if (one.length === 1 || p === sizes[sizes.length - 1]) return { panel: panel.name, size: panel.size, panels: one };
  }
}

/** Where a part's name goes: the point in it furthest from its edges, on a grid. */
function labelSpot(rec) {
  const polys = [...rec.outside, ...rec.holes].map((L) => sampled(L, 0.5)), [w, h] = rec.size;
  let best = { q: [w / 2, h / 2], d: 0 };
  for (let i = 1; i < 24; i++) for (let j = 1; j < 24; j++) {
    const q = [(w * i) / 24, (h * j) / 24];
    if (!inAny(q, polys)) continue;
    const d = Math.min(...polys.map((P) => Math.min(...P.map((p, n) => segPt(q, p, P[(n + 1) % P.length])))));
    if (d > best.d) best = { q, d };
  }
  return best;
}

/**
 * A DXF (mm) of placed parts: [{name, k, dx, dy, loops: record}], and the panel when there is one. Layers as cadgang.com's cut
 * check reads them: SHEET, CUT_OUTSIDE (through, the bit outside the line), CUT_HOLES (through, inside), POCKET_<depth>mm, LABEL.
 */
export function toDXF(placed, panel = null) {
  const ents = [], layers = new Set(), f = (x) => +x.toFixed(6);   // 6 places: an arc's ends, worked out again from its angles, meet the lines beside it
  const L = (n) => (layers.add(n), n);
  const seg = (s, pl, layer) => {
    const a = placeP(s.a, pl), b = placeP(s.b, pl);
    if (!s.c) return ents.push(`0\nLINE\n8\n${L(layer)}\n10\n${f(a[0])}\n20\n${f(a[1])}\n30\n0\n11\n${f(b[0])}\n21\n${f(b[1])}\n31\n0`);
    const c = placeP(s.c, pl), ang = (q) => (Math.atan2(q[1] - c[1], q[0] - c[0]) * 180) / Math.PI;
    const [a0, a1] = s.ccw ? [ang(a), ang(b)] : [ang(b), ang(a)];
    ents.push(`0\nARC\n8\n${L(layer)}\n10\n${f(c[0])}\n20\n${f(c[1])}\n30\n0\n40\n${f(s.r)}\n50\n${+a0.toFixed(9)}\n51\n${+a1.toFixed(9)}`);
  };
  if (panel) {
    const [X, Y] = panel, c = [[0, 0], [X, 0], [X, Y], [0, Y]];
    c.forEach((p, i) => seg({ a: p, b: c[(i + 1) % 4] }, { k: 0, dx: 0, dy: 0 }, 'SHEET'));
  }
  for (const pl of placed) {
    const r = pl.loops;
    for (const Lp of r.outside) for (const s of Lp) seg(s, pl, 'CUT_OUTSIDE');
    for (const Lp of r.holes) for (const s of Lp) seg(s, pl, 'CUT_HOLES');
    for (const p of r.pockets) for (const Lp of p.loops) for (const s of Lp) seg(s, pl, `POCKET_${p.depth.toFixed(2)}mm`);
    const spot = r.label ?? labelSpot(r), text = pl.name, hgt = Math.max(3, Math.min(12, spot.d * 0.9, (1.6 * spot.d) / (0.6 * text.length)));
    const k = pl.k % 2, p0 = addv(placeP(spot.q, pl), turn([-0.3 * hgt * text.length, -0.5 * hgt], k));   // centred on the spot, read the right way up
    ents.push(`0\nTEXT\n8\n${L('LABEL')}\n10\n${f(p0[0])}\n20\n${f(p0[1])}\n30\n0\n40\n${f(hgt)}\n50\n${90 * k}\n1\n${text}`);
  }
  const table = [...layers].map((n, i) => `0\nLAYER\n2\n${n}\n70\n0\n62\n${(i % 6) + 1}\n6\nCONTINUOUS`).join('\n');
  return `0\nSECTION\n2\nHEADER\n9\n$INSUNITS\n70\n4\n0\nENDSEC\n0\nSECTION\n2\nTABLES\n0\nTABLE\n2\nLAYER\n70\n${layers.size}\n${table}\n0\nENDTAB\n0\nENDSEC\n`
    + `0\nSECTION\n2\nENTITIES\n${ents.join('\n')}\n0\nENDSEC\n0\nEOF\n`;
}

/**
 * The cut files of every plywood part a stack makes: one layout per sheet (plywood and bit), a DXF per panel.
 * Returns [{dxf, sheet, panel, parts, counts}].
 */
export function cutFiles(flats) {
  const groups = new Map();
  for (const r of flats.filter((x) => x.kind === 'ply')) {
    const key = JSON.stringify([r.sheet.t, r.sheet.bit, r.sheet.panel]);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out = [];
  for (const recs of groups.values()) {
    const lay = layout(recs), byName = new Map(recs.map((r) => [r.name, { ...r, label: labelSpot(r) }]));
    for (const pn of lay.panels) {
      const counts = {};
      for (const p of pn) counts[p.name] = (counts[p.name] ?? 0) + 1;
      out.push({ dxf: toDXF(pn.map((p) => ({ ...p, loops: byName.get(p.name) })), lay.size), sheet: recs[0].sheet.name, panel: lay.panel, parts: pn.length, counts });
    }
  }
  return out;
}

/**
 * The `ply` namespace a cell sees. `checked` is the cell's assertion sink, `flats` collects each named part for the
 * DXF export and the cut file (identical parts by name count up).
 */
export function plywoodNamespace(checked = [], flats = []) {
  return Object.freeze({
    sheet, panels: PANELS, rect, circle, slot, poly,
    /** A new part: ply.part('seat', sheet).outline(...).cut(...).pocket(...) */
    part: (name, sh) => {
      const p = new Part(name, sh);
      /** Stand it on a frame, check it fits a panel (recorded like assert.*; a miss throws), and keep its flat for the cut file. */
      p.make = (frame, { qty = 1 } = {}) => {
        const s = p.solid(frame), rec = p.record(qty), { size: P, name: pn } = panelOf(sh.panel ?? '4x8');
        const [w, h] = [...rec.size].sort((a, b) => a - b), [pw, ph] = P.map((x) => x - 2 * sh.margin).sort((a, b) => a - b);
        const ok = w <= pw + 1e-6 && h <= ph + 1e-6;
        checked.push({ label: `${name}: ${inch(rec.size[0])} x ${inch(rec.size[1])} fits a ${pn} panel`, ok, value: rec.size, limit: [pw, ph], unit: 'mm', detail: null });
        if (!ok) throw new GraphError(`plywood ${name}: bigger than a ${pn} panel`);
        const seen = flats.find((x) => x.name === name);
        if (seen && seen.dxf !== rec.dxf) throw new GraphError(`plywood: two different parts are named '${name}'`);
        if (seen) seen.qty += qty; else flats.push(rec);
        return s;
      };
      return p;
    },
  });
}
