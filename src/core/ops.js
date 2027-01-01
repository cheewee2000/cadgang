/**
 * Query-driven B-rep operations — the `brep` half of the cell API.
 *
 * These are the operations a cell program calls. They differ from the ones in
 * brep.js in exactly one way, and it is the whole point of v2: where the old
 * block-graph fillet took a direction keyword ('x' | 'y' | 'z' | 'all'), these
 * take a Query. That turns "fillet the vertical edges" from a fixed enum into
 * an expression the model can compose — and, because a query re-resolves
 * against the shape it is about to modify, into one that survives a parameter
 * change.
 *
 * Every operation resolves its query against its OWN working copy of the
 * shape, never against the caller's. OCCT sub-shape identity is per-shape, so
 * resolving anywhere else would hand a fillet builder edges belonging to a
 * different solid and it would silently select nothing.
 */

import fs from 'node:fs';
import path from 'node:path';
import { GraphError } from './errors.js';
import {
  borrowBrepShape as borrow,
  brepBoolean,
  brepAttempt as attempt,
  trackBrepShape as track,
  brepKernel as kernelOf,
  brepSketchLoops,
  brepExtrude,
  brepRevolve,
  brepLoft,
  brepSweep,
  brepPolyline,
  brepCompound,
  partsOf,
  setParts,
  brepSpline,
  brepHelix,
  brepOffset,
  brepDraft,
  brepCentroid,
  brepDistanceBetween,
  brepPlaneOfFace,
  brepDrawingSketch,
  brepPathAt,
  brepFacePrism,
  brepAxisOfFace,
  brepSimplify,
  brepEdgeLength,
  brepLocalFillet,
  brepFillet,
  brepFilletEach,
  brepEdgeDistance,
  brepEdgePoints,
  brepIsValid,
  brepEdgeFaces,
  brepTwistedSolid,
  brepBodies,
  tightBounds,
  requireSolid,
  importStepSolids,
 beginBrepScope, brepCommonVolume } from './brep.js';

// ------------------------------------------------------------------ import

let importRoot = process.cwd();
/** The folder importStep reads from: the project folder, set by the server. */
export function setImportRoot(dir) { importRoot = path.resolve(dir || process.cwd()); }
const importCache = new Map(); // full path -> { mtime, solids (untracked, never freed) }
/** Which file `file` is and which version of it: what a cache above this one (the cell API's, a cell's result) keys an import by. */
export function importStamp(file) {
  const full = path.resolve(importRoot, String(file));
  try { const st = fs.statSync(full); return `${full}|${st.mtimeMs}|${st.size}`; } catch { return full; }
}

/**
 * An exact solid from a STEP file in the project folder, untouched: body `i`
 * in file order, or every body as one compound. The parse is cached per file
 * and mtime, so re-running the stack costs a clone, not a read.
 */
export function importStep(file, { body = null } = {}) {
  const full = path.resolve(importRoot, String(file));
  if (!full.startsWith(importRoot + path.sep)) throw new GraphError(`importStep: '${file}' is outside the project folder ${importRoot}`);
  let st;
  try { st = fs.statSync(full); } catch { throw new GraphError(`importStep: no file '${file}' in ${importRoot}`); }
  let hit = importCache.get(full);
  if (!hit || hit.mtime !== st.mtimeMs) {
    hit = { mtime: st.mtimeMs, solids: importStepSolids(fs.readFileSync(full)) };
    importCache.set(full, hit);
  }
  const { solids } = hit;
  if (!solids.length) throw new GraphError(`importStep: '${file}' holds no solids`);
  if (body === null) return solids.length === 1 ? track(solids[0].clone()) : compound(...solids);
  if (!(Number.isInteger(body) && body >= 0 && body < solids.length)) {
    throw new GraphError(`importStep: '${file}' has bodies 0..${solids.length - 1}, not ${body}`);
  }
  return track(solids[body].clone());
}

const vsub = (a, b) => a.map((c, i) => c - b[i]);
const vadd = (a, b) => a.map((c, i) => c + b[i]);
const vmul = (a, k) => a.map((c) => c * k);
const vdot = (a, b) => a.reduce((t, c, i) => t + c * b[i], 0);
const vcross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const vnorm = (a) => { const n = Math.hypot(...a); if (!(n > 0)) throw new GraphError('Direction cannot be [0, 0, 0]'); return vmul(a, 1 / n); };
/** Rotate vector `v` by `deg` about unit axis `k` (Rodrigues). */
const vrot = (v, k, deg) => {
  const t = (deg * Math.PI) / 180; const c = Math.cos(t); const s = Math.sin(t);
  return vadd(vadd(vmul(v, c), vmul(vcross(k, v), s)), vmul(k, vdot(k, v) * (1 - c)));
};
import { Query, q, enumerate } from './query.js';
import { Sketch } from './sketch.js';

/**
 * Turn a query into a replicad finder bound to `shape`.
 *
 * Refusing an empty match is deliberate. OCCT is perfectly happy to fillet zero
 * edges and hand back the original solid, which looks like success and ships a
 * part with no fillets on it. A query that matches nothing is a broken
 * reference, and it should read as one.
 */
function finderFor(query, shape, opName) {
  if (!(query instanceof Query)) {
    throw new GraphError(
      `${opName} needs a query — for example q.edges(shape).linear().along('z')`
    );
  }
  const matched = query.resolveOn(shape);
  if (!matched.length) {
    throw new GraphError(
      `${opName}: ${query.expression} matched no ${query.type}s on this shape. ` +
      'Inspect the shape\'s topology and loosen the query.' + query.whyEmpty(shape)
    );
  }
  const elements = matched.map((e) => e.element);
  return { finder: (f) => f.inList(elements), count: elements.length, elements, matched };
}

// ------------------------------------------------------------------ primitives

/** Box centred in X/Y, sitting on z = 0. `center: 'xyz'` centres it fully. */
const positive = (op, values) => {
  for (const [name, v] of Object.entries(values)) {
    if (!(typeof v === 'number' && Number.isFinite(v) && v > 0)) {
      const shown = typeof v === 'string' ? JSON.stringify(v) : Array.isArray(v) ? `[${v}]` : String(v);
      throw new GraphError(`${op}: ${name} must be a positive number, got ${shown}`);
    }
  }
};

export function box(sx, sy, sz, { center = 'xy' } = {}) {
  positive('box', { sx, sy, sz });
  return attempt('box', () => {
    const rc = kernelOf();
    let s = track(rc.makeBaseBox(sx, sy, sz));
    if (String(center).includes('z')) s = track(s.translateZ(-sz / 2));
    if (!String(center).includes('x')) s = track(s.translateX(sx / 2));
    if (!String(center).includes('y')) s = track(s.translateY(sy / 2));
    return s;
  });
}

export function cylinder(radius, height, { center = '' } = {}) {
  positive('cylinder', { radius, height });
  return attempt('cylinder', () => {
    const rc = kernelOf();
    let s = track(rc.makeCylinder(radius, height));
    if (String(center).includes('z')) s = track(s.translateZ(-height / 2));
    return s;
  });
}

export function sphere(radius) {
  positive('sphere', { radius });
  return attempt('sphere', () => track(kernelOf().makeSphere(radius)));
}

/** Torus about Z, centred on the origin: ring radius `major`, tube radius `minor`. */
export function torus(major, minor) {
  if (!(major > minor && minor > 0)) throw new GraphError('torus needs major > minor > 0');
  return attempt('torus', () => {
    const rc = kernelOf();
    return track(rc.drawCircle(minor).translate(major, 0).sketchOnPlane('XZ').revolve([0, 0, 1]));
  });
}

/** Cone (or frustum) sitting on z = 0: radius `r1` at the base, `r2` at height `h`. */
export function cone(r1, r2, h, { center = '' } = {}) {
  if (!(h > 0) || !(r1 >= 0) || !(r2 >= 0) || (r1 === 0 && r2 === 0)) {
    throw new GraphError(`cone needs h > 0 and radii ≥ 0 with at least one non-zero, got r1=${r1}, r2=${r2}, h=${h}`);
  }
  return attempt('cone', () => {
    const rc = kernelOf();
    let pen = rc.draw([0, 0]);
    if (r1 > 0) pen = pen.lineTo([r1, 0]);
    pen = pen.lineTo([r2, h]);
    if (r2 > 0) pen = pen.lineTo([0, h]);
    let s = track(pen.close().sketchOnPlane('XZ').revolve([0, 0, 1]));
    if (String(center).includes('z')) s = track(s.translateZ(-h / 2));
    return s;
  });
}

// ------------------------------------------------------------------ booleans

function boolean(op, base, tools) {
  const list = (Array.isArray(tools) ? tools : [tools]).filter(Boolean);
  if (!list.length) throw new GraphError(`${op}() needs at least one shape to combine`);
  return attempt(op, () => {
    const b = borrow(base, 'base'), t = list.map((tool) => borrow(tool, 'tool'));
    if (op !== 'intersect') return brepBoolean(op, b, t);   // every tool in one operation; see brepBoolean
    // Intersection is pairwise by definition here: base ∩ t1 ∩ t2. Route each
    // Common through the same validated local-frame rescue as fuse and cut.
    let acc = b;
    for (const tool of t) acc = brepBoolean('intersect', acc, [tool]);
    return acc;
  });
}

export const union = (base, ...tools) => boolean('union', base, tools.flat());
export const subtract = (base, ...tools) => boolean('subtract', base, tools.flat());
export const intersect = (base, ...tools) => boolean('intersect', base, tools.flat());

/**
 * Parts kept as SEPARATE bodies — an assembly, not a fuse. A lid seated on a
 * body unions into one solid because they touch; compound keeps them distinct,
 * measures report bodies = N, and STEP writes N solids.
 */
export function compound(...shapes) {
  const list = shapes.flat().filter(Boolean);
  if (list.length < 2) throw new GraphError('compound() needs at least two shapes to keep apart');
  // each operand's parts (a cell's result is named for the cell), so the STEP file names every solid
  const parts = list.map((s) => partsOf(s) ?? [{ name: null, count: brepBodies(s) }]).flat();
  return setParts(brepCompound(list.map((s, i) => borrow(s, `shape${i + 1}`))), parts);
}

/** Name a shape's solids: the STEP writes them as `name`, `name 2`, …; the viewer reads a material word in it ("caster wheel, rubber"). */
export const name = (shape, label) => setParts(shape, [{ name: String(label), count: brepBodies(shape) }]);

// ---------------------------------------------------------------- modifiers

/**
 * Roll a ball of `radius` along every edge the query selects.
 *
 * `radius` may be a number or a function of the edge descriptor, so a variable
 * fillet ("bigger on the long edges") is one expression rather than four
 * separate operations.
 */
export function fillet(shape, query, radius, { local = 'auto', runout = null, setback = null, reach = null, from = null, strict = false } = {}) {
  // A radius is a number, [start, end], or stops [[t, r], …] with t from 0 to 1 along the seam: all become { r: [a, b], law? }.
  const spec = (r) => {
    const ok = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
    if (ok(r)) return { r: [r, r] };
    if (Array.isArray(r) && r.length === 2 && r.every(ok)) return { r };
    if (Array.isArray(r) && r.length >= 2 && r.every((p, i) => Array.isArray(p) && p.length === 2 && p[0] >= 0 && p[0] <= 1 && ok(p[1]) && (!i || p[0] > r[i - 1][0]))) {
      const top = Math.max(...r.map((p) => p[1]));
      const law = (_, t) => { let i = 1; while (i < r.length - 1 && r[i][0] < t) i++; const [t0, r0] = r[i - 1], [t1, r1] = r[i]; return r0 + (r1 - r0) * Math.min(Math.max((t - t0) / (t1 - t0), 0), 1); };
      return { r: [top, top], law };
    }
    return null;
  };
  if (typeof radius !== 'function' && !spec(radius)) {
    throw new GraphError('Fillet radius must be greater than zero: a number, [start, end] for a radius that runs from one to the other along the seam, stops [[0, r], [0.5, r], [1, r]] (places from 0 to 1 along the seam, in order), or a function of the edge');
  }
  return attempt('fillet', () => {
    const s = borrow(shape, 'shape');
    const { elements, matched } = finderFor(query, s, 'fillet');
    // local: each seam in its own cut-out tube, for seams whose ends the whole-body fillet cannot resolve
    const locally = () => brepLocalFillet(borrow(shape, 'shape'), elements, radius, { runout, setback, reach });
    if (local === true) {
      if (typeof radius !== 'number') throw new GraphError('fillet: a local fillet takes one radius, not a function of the edge');
      return locally();
    }
    const items = matched.map((m) => ({ edge: m.element.wrapped, at: m.d.center, element: m.element, ...spec(typeof radius === 'function' ? radius(m.element) : radius) })).filter((it) => it.r);
    if (!items.length) throw new GraphError('fillet: the radius function gave no edge a radius');
    const scaled = (k) => items.map((it, i) => {
      const f = typeof k === 'number' ? k : k[i], law = it.law;
      return { ...it, r: it.r.map((v) => v * f), ...(law && { law: (p, t) => law(p, t) * f }) };
    });
    try {
      return brepFillet(s, items, { from });
    } catch (failed) {
      if (failed instanceof GraphError && /closed loop/.test(failed.message)) throw failed;
      const why = crowdedEdges(s, items);
      const stop = () => (why ? new GraphError(`fillet failed: ${why.message}`) : failed instanceof GraphError ? new GraphError(failed.message + narrowFace(s, items, 'fillet')) : failed);
      // A radius of exactly half a thickness (a full round) leaves the kernel a face of zero width and it
      // refuses; a hair under builds.
      if (!why || why.tangent) { try { return brepFillet(s, scaled(1 - 1e-4), { from }); } catch { /* not a tangent radius */ } }
      if (strict) throw stop();
      // From here on the fillet is fitted: every seam gets the radius asked for where it fits, less where it
      // does not, and the result carries a note saying which (the cell's log shows it).
      const n = (v) => +v.toFixed(2), R = (r) => (r[0] === r[1] ? `R${n(r[0])}` : `R${n(r[0])}–${n(r[1])}`), at = (p) => `[${(p ?? []).map((c) => +c.toFixed(1))}]`;
      const noted = (out, lines) => {
        out.__note = `fillet: not every edge took its radius — ${lines.slice(0, 6).join('; ')}${lines.length > 6 ? `; and ${lines.length - 6} more` : ''}. Pass { strict: true } to make this an error instead.`;
        return out;
      };
      let fitted = items;
      if (why && !why.tangent) {
        // Two edges too close for both radii. First PINCH: each keeps its radius along the seam and narrows only
        // where the other is near, by a law of the distance between them (0.9 of the room, for the interpolation's overshoot).
        const near = items.map((it) => brepEdgeDistance(it.edge)), top = items.map((it) => Math.max(...it.r));
        const pinched = items.map((it, i) => {
          const others = why.pairs.flatMap(([a, b]) => (a === i ? [b] : b === i ? [a] : []));
          if (!others.length) return it;
          const capped = { ...it, r: it.r.map((v) => v * why.scale[i] * 0.98), ...(it.law && { law: (p, t) => it.law(p, t) * why.scale[i] * 0.98 }) };
          if (it.law || it.r[0] !== it.r[1]) return capped;
          const law = (p) => Math.min(top[i], ...others.map((j) => 0.9 * near[j](p) * top[i] / (top[i] + top[j])));
          const along = brepEdgePoints(it.edge).map(law);
          if (Math.max(...along) - Math.min(...along) < 0.05 * top[i]) return capped;   // as tight all the way along: one radius
          const pts = brepEdgePoints(it.edge), loop = Math.hypot(...pts[0].map((c, k) => c - pts[pts.length - 1][k])) < 1e-6;
          return { ...it, law, least: Math.min(...along), loop, capped };
        });
        // The kernel refuses some closed seams with a law beside another fillet (a boss next to a wall), so the
        // second try pinches the open seams only and gives the loops the one radius the gap allows.
        const tries = [pinched, ...(pinched.some((it) => it.loop) && pinched.some((it) => it.least && !it.loop) ? [pinched.map((it) => (it.loop ? it.capped : it))] : [])];
        for (const tried of tries) {
          try {
            const out = brepFillet(s, tried, { from });
            return noted(out, tried.flatMap((it, i) => (it === items[i] ? []
              : [`${at(it.at)} ${R(items[i].r)} ${it.least ? `narrows to R${n(it.least)} where the next edge is near` : `built ${R(it.r)}`}`])));
          } catch (e) { if (process.env.CADGANG_FILLET_TRACE) console.error(`  [fillet] pinch failed: ${e?.message ?? e}`); }
        }
        // Then the plain way: those edges at the one radius the gap allows.
        fitted = scaled(why.scale.map((k) => (k < 1 ? k * 0.98 : 1)));
        try {
          return noted(brepFillet(s, fitted, { from }), items.flatMap((it, i) => (why.scale[i] < 1 ? [`${at(it.at)} ${R(it.r)} built ${R(fitted[i].r)}`] : [])).concat(why.message));
        } catch { /* something else is in the way too */ }
      } else if (local !== false && typeof radius === 'number') {
        try { return locally(); } catch { /* seam by seam, then */ }
      }
      const fit = brepFilletEach(s, fitted, { from });
      if (!fit.shape) throw stop();
      const was = (p) => items.find((it) => it.at === p)?.r;
      const lines = [
        ...items.flatMap((it, i) => (fitted[i].r[0] < it.r[0] && !fit.reduced.some((x) => x.at === it.at) && !fit.skipped.some((x) => x.at === it.at) ? [`${at(it.at)} ${R(it.r)} built ${R(fitted[i].r)}`] : [])),
        ...fit.reduced.map((x) => `${at(x.at)} ${R(was(x.at))} built ${R(x.to)}`),
        ...fit.skipped.map((x) => `${at(x.at)} ${R(was(x.at))} left sharp`),
      ];
      return lines.length ? noted(fit.shape, lines) : fit.shape;
    }
  });
}

/**
 * Why a fillet could not fit, when the reason is two selected edges too close together across a face they
 * share (a thin wall, a short step, two bosses side by side): their fillets would overlap. Null when it is not that;
 * `tangent` when the two fillets would exactly touch; `scale[i]` is what edge i's radius must shrink by to fit, `pairs` the [i, j] too close together.
 */
function crowdedEdges(shape, items, [things, size] = ['fillets', 'radius']) {
  if (items.length > 80) return null;   // ponytail: every pair is measured; past 80 edges the kernel's own words stand
  const matched = items.map((it) => ({ element: it.element, d: { center: it.at } }));
  const faces = brepEdgeFaces(shape, matched.map((m) => m.element)), r = items.map((it) => Math.max(...it.r)), scale = items.map(() => 1), pairs = [];
  let worst = null;
  for (let i = 0; i < matched.length; i++) for (let j = i + 1; j < matched.length; j++) {
    if (!r[i] || !r[j] || ![...faces[i]].some((f) => faces[j].has(f))) continue;
    let gap; try { gap = brepDistanceBetween(matched[i].element, matched[j].element); } catch { continue; }
    const need = r[i] + r[j];
    if (gap < 1e-6 || gap > need + 1e-9) continue;   // they meet at a corner, or there is room
    scale[i] = Math.min(scale[i], gap / need); scale[j] = Math.min(scale[j], gap / need); pairs.push([i, j]);
    if (!worst || gap / need < worst.gap / worst.need) worst = { gap, need, i, j };
  }
  if (!worst) return null;
  const at = (m) => `[${(m.d.center ?? []).map((c) => +c.toFixed(1))}]`, n = (v) => +v.toFixed(3);
  const tangent = worst.gap >= worst.need - 1e-9;
  return { tangent, scale, pairs, message: `the edges at ${at(matched[worst.i])} and ${at(matched[worst.j])} are ${n(worst.gap)} mm apart across the face between them, ` +
    `and their ${things} need ${tangent ? 'more than ' : ''}${n(worst.need)} mm — ` +
    (r[worst.i] === r[worst.j] ? `use a ${size} under ${n(worst.gap / 2)}` : 'reduce one of the two radii') + ', or leave one of the two edges out' };
}

/**
 * For a fillet or chamfer the kernel refused with no two edges crowding each other: the narrowest face beside a
 * selected edge, when it is narrower than the size asked (a 3 mm chamfer round the top of a 2 mm plate). A face's
 * width from an edge is the furthest any of its other edges gets from it. '' when every face has the room.
 */
function narrowFace(shape, items, thing) {
  if (items.length > 80) return '';   // ponytail: every edge of every neighbouring face is measured; past 80 edges the kernel's own words stand
  try {
    const faces = enumerate(shape, 'face'), beside = brepEdgeFaces(shape, items.map((it) => it.element));
    let worst = null;
    items.forEach((it, i) => {
      for (const f of beside[i]) {
        const width = Math.max(...faces[f].element.edges.map((e) => brepDistanceBetween(it.element, track(e))));
        if (width < Math.max(...it.r) - 1e-9 && (!worst || width < worst.width)) worst = { width, it };
      }
    });
    if (!worst) return '';
    const n = (v) => +v.toFixed(3);
    return `. Measured: the face beside the edge at [${(worst.it.at ?? []).map((c) => +c.toFixed(1))}] is ${n(worst.width)} mm across and the ${thing} asks ${n(Math.max(...worst.it.r))} mm of it — try under ${n(worst.width)} mm.`;
  } catch { return ''; }
}

/**
 * Chamfer the selected edges. `distance` is a number for a symmetric chamfer,
 * `{distances: [a, b], face: faceQuery}` for an asymmetric one (a is measured
 * on the selected face), or `{distance, angle, face}` for distance-and-angle.
 */
export function chamfer(shape, query, distance) {
  if (typeof distance === 'number' && distance <= 0) {
    throw new GraphError('Chamfer distance must be greater than zero');
  }
  return attempt('chamfer', () => {
    const s = borrow(shape, 'shape');
    const { finder, matched } = finderFor(query, s, 'chamfer');
    let config = distance;
    if (distance && typeof distance === 'object') {
      if (!distance.face) throw new GraphError('An asymmetric chamfer needs `face`: the query for the face its first distance is measured on');
      const { finder: faceFinder } = finderFor(distance.face, s, 'chamfer face');
      config = { ...distance, selectedFace: faceFinder };
      delete config.face;
    }
    try {
      return track(s.chamfer(config, finder));
    } catch (e) {
      // ponytail: only a plain distance is measured; an asymmetric or angled chamfer keeps the kernel's words
      if (typeof distance !== 'number') throw e;
      let failed = e;
      try { attempt('chamfer', () => { throw e; }); } catch (g) { failed = g; }   // the kernel's words, translated
      const items = matched.map((m) => ({ element: m.element, at: m.d.center, r: [distance, distance] }));
      let why = null;
      try { why = crowdedEdges(s, items, ['chamfers', 'distance']); } catch { /* the message stands as it was */ }
      throw new GraphError(failed.message + (why ? `. Measured: ${why.message}.` : narrowFace(s, items, 'chamfer')));
    }
  });
}

/**
 * Hollow the solid to a wall of `thickness`, removing the faces the query
 * selects. A null query shells it closed (a sealed void).
 */
export function shell(shape, query, thickness) {
  if (!thickness) throw new GraphError('Shell thickness cannot be zero');
  return attempt('shell', () => {
    const s = borrow(shape, 'shape');
    // resolved out here: inside the try, a query that matched nothing fell through to the fallback, which shelled the body closed
    const open = query == null ? null : finderFor(query, s, 'shell').finder;
    try {
      const out = track(open ? s.shell(thickness, open) : s.shell(thickness));
      // OCCT 8 calls a shell it could not build done and hands the body back as it was (OCCT 7 threw "command not done")
      const k = kernelOf(), same = (a, b) => Math.abs(a - b) <= 1e-9 * Math.abs(b);
      if (same(k.measureVolume(out), k.measureVolume(s)) && same(k.measureArea(out), k.measureArea(s))) {
        throw new GraphError('shell failed: the kernel could not hollow this and gave the body back as it was — the wall is probably thicker than the part, or a face cannot be offset');
      }
      return out;
    } catch (e) {
      let original = e;
      try { attempt('shell', () => { throw e; }); } catch (g) { original = g; }
      return shellByOffset(s, query, thickness, original);
    }
  });
}

/**
 * Shell the hard way, when OCCT's own shell refuses (it does on any loft
 * with corners): hollow with a whole-body offset, then open each chosen face
 * by pushing the cavity's matching face out through the wall. Only planar
 * faces can be opened this way, so anything else keeps the original error.
 */
function shellByOffset(s, query, thickness, original) {
  const inward = thickness > 0;
  const t = Math.abs(thickness);
  const opened = query == null ? [] : query.resolveOn(s);
  if (opened.some(({ d }) => d.kind !== 'PLANE' || !d.normal)) {
    throw new GraphError(`${original.message} — and the fallback (offset then open) can only open planar faces`);
  }
  const inner = inward ? offsetOf(s, -t, opened.map(({ d }) => d.normal)) : s;
  const outer = inward ? s : offsetOf(s, t);
  let result = track(outer.clone().cut(inner));
  for (const { d } of opened) {
    // The cavity face that sits under this one: same heading, nearest centre.
    const under = q.faces(inner).planar().facing(d.normal).all()
      .sort((a, b) => Math.hypot(...vsub(a.center, d.center)) - Math.hypot(...vsub(b.center, d.center)))[0];
    if (!under) throw new GraphError(`${original.message} — the fallback found no cavity face under the one to open`);
    const face = q.faces(inner).planar().facing(d.normal).resolveOn(inner).find((m) => m.d.i === under.i)?.element;
    const plug = brepFacePrism(face, vmul(d.normal, t + 0.01));
    result = track(result.cut(plug));
  }
  return result;
}

/** Build in a nested scope: fn's shape (or array of shapes) survives, every intermediate it made is freed at once. A sheet
 *  metal part leaves hundreds of MB of scraps behind; a cell with many parts runs out of kernel memory without this. */
export function scoped(fn) {
  const sc = beginBrepScope(); let out;
  try { out = fn(); } finally { sc.dispose(out); }
  return out;
}

export function translate(shape, [x, y, z]) {
  return attempt('translate', () => setParts(track(borrow(shape, 'shape').translate(x, y, z)), partsOf(shape)));   // a moved part keeps its name and colour
}

export function rotate(shape, angle, axis = [0, 0, 1], origin = [0, 0, 0]) {
  return attempt('rotate', () => setParts(track(borrow(shape, 'shape').rotate(angle, origin, axis)), partsOf(shape)));
}

export function scale(shape, factor, origin = [0, 0, 0]) {
  if (factor <= 0) throw new GraphError('Scale must be greater than zero');
  return attempt('scale', () => setParts(track(borrow(shape, 'shape').scale(factor, origin)), partsOf(shape)));
}

/** Mirror across a plane; `keep: true` fuses the mirror image onto the original, as Fusion's Mirror does. */
export function mirror(shape, plane = 'XY', origin = [0, 0, 0], { keep = false } = {}) {
  return attempt('mirror', () => {
    const image = track(borrow(shape, 'shape').mirror(plane, origin));
    return keep ? track(borrow(shape, 'shape').fuse(image)) : setParts(image, partsOf(shape));
  });
}

/** Merge coplanar faces and collinear edges (patterns and push-pulls leave seams behind). */
export function simplify(shape) {
  return brepSimplify(borrow(shape, 'shape'));
}

/** Rotate a shape so its +Z axis points along `dir` (no-op when dir is already +Z). */
function alignZ(shape, dir) {
  const n = Math.hypot(...dir);
  if (!(n > 0)) throw new GraphError('Direction cannot be [0, 0, 0]');
  const [x, y, z] = dir.map((c) => c / n);
  if (z > 1 - 1e-12) return shape;
  if (z < -1 + 1e-12) return track(shape.rotate(180, [0, 0, 0], [1, 0, 0]));
  const axis = [-y, x, 0]; // z × dir
  return track(shape.rotate((Math.acos(z) * 180) / Math.PI, [0, 0, 0], axis));
}

/**
 * Drill a hole into the solid from the point `at`, along `direction` (default
 * straight down: into a top face). `depth` omitted means through everything.
 * `counterbore: {diameter, depth}` and `countersink: {diameter, angle}` add
 * the recess at the surface, as Fusion's Hole does.
 */
export function hole(shape, at, diameter, {
  depth = null, direction = [0, 0, -1], counterbore = null, countersink = null,
} = {}) {
  if (!(diameter > 0)) throw new GraphError('Hole diameter must be greater than zero');
  return attempt('hole', () => {
    const s = borrow(shape, 'shape');
    const reach = depth ?? Math.hypot(...bbox(s).size) * 2;
    const lead = Math.max(1, reach * 0.01); // the tool starts above the surface so no face is coplanar
    const tools = [track(cylinder(diameter / 2, reach + lead).translateZ(-lead))];
    if (counterbore) {
      const { diameter: d, depth: cd } = counterbore;
      if (!(d > diameter && cd > 0)) throw new GraphError('counterbore needs diameter > hole diameter and depth > 0');
      tools.push(track(cylinder(d / 2, cd + lead).translateZ(-lead)));
    }
    if (countersink) {
      const { diameter: d, angle = 90 } = countersink;
      if (!(d > diameter && angle > 0 && angle < 180)) {
        throw new GraphError('countersink needs diameter > hole diameter and an angle in (0, 180)');
      }
      const cd = ((d - diameter) / 2) / Math.tan((angle * Math.PI) / 360);
      tools.push(track(cone(d / 2, diameter / 2, cd)));
      tools.push(track(cylinder(d / 2, lead).translateZ(-lead)));
    }
    // Tools are built drilling along +Z from z = 0; flip to drill along -Z, then aim and place.
    let tool = tools.reduce((acc, t) => track(acc.fuse(t)));
    tool = track(tool.rotate(180, [0, 0, 0], [1, 0, 0]));
    tool = alignZ(tool, direction.map((c) => -c));
    tool = track(tool.translate(...at));
    return track(s.cut(tool));
  });
}

/** `count` copies of the shape, each `step` further along, fused into one shape. */
export function linearPattern(shape, step, count) {
  if (!(Number.isInteger(count) && count >= 1)) throw new GraphError('linearPattern count must be a whole number ≥ 1');
  return attempt('linearPattern', () => {
    const s = borrow(shape, 'shape');
    let acc = s;
    for (let i = 1; i < count; i++) {
      acc = track(acc.fuse(track(s.clone().translate(...step.map((c) => c * i)))));
    }
    return acc;
  });
}

/** `count` copies spread over `angle` degrees about `axis` through `origin`, fused. */
export function circularPattern(shape, count, { axis = [0, 0, 1], origin = [0, 0, 0], angle = 360 } = {}) {
  if (!(Number.isInteger(count) && count >= 1)) throw new GraphError('circularPattern count must be a whole number ≥ 1');
  return attempt('circularPattern', () => {
    const s = borrow(shape, 'shape');
    const stepAngle = angle >= 360 ? 360 / count : angle / Math.max(1, count - 1);
    let acc = s;
    for (let i = 1; i < count; i++) {
      acc = track(acc.fuse(track(s.clone().rotate(stepAngle * i, origin, axis))));
    }
    return acc;
  });
}

/** Grow (or shrink, negative) every face by `distance`; Fusion's Offset Face on the whole body. */
export function offset(shape, distance) {
  return offsetOf(borrow(shape, 'shape'), distance);
}

/**
 * brepOffset, and when an inward offset leaves nothing, what on the part was too small for it: the part's own
 * thickness, or outside rounds (fillets, bosses) of a smaller radius, which an inward offset turns inside out.
 * A face is an outside round when its normal points away from the middle of its own box. `open` are the normals of
 * the faces a shell opens: the part needs one wall along that axis, not two.
 */
function offsetOf(s, distance, open = []) {
  try { return brepOffset(s, distance); } catch (e) {
    if (!(e instanceof GraphError && /left nothing/.test(e.message))) throw e;
    let hint = '', curved = true;
    try {
      const d = -distance, n = (v) => +v.toFixed(2), { size } = bbox(s);
      const walls = [0, 1, 2].map((k) => 2 - new Set(open.filter((v) => Math.abs(v[k]) > 0.99).map((v) => Math.sign(v[k]))).size);
      const room = size.map((c, k) => (walls[k] ? c / walls[k] : Infinity)), thin = Math.min(...room), k = room.indexOf(thin);
      if (d >= thin) hint = `. Measured: the part is ${size.map(n).join(' × ')} mm, so ${n(d)} mm in from ${walls[k] === 2 ? 'both sides' : 'one side'} leaves nothing along ${'xyz'[k]} — stay under ${n(thin)} mm.`;
      else {
        const faces = enumerate(s, 'face');
        curved = faces.some((f) => f.d.kind !== 'PLANE');
        // a round of exactly the distance collapses too (R2 corners, 2 mm in), so it is counted: the advice is a radius OVER the wall
        const rounds = faces.filter(({ element, d: f }) => {
          if (!(f.radius > 0 && f.radius < d + 1e-6 && (f.kind === 'CYLINDER' || f.kind === 'SPHERE'))) return false;   // ponytail: a torus (a fillet along a curved edge) has two radii and is not counted
          const at = element.pointOnSurface(0.5, 0.5), out = element.normalAt(at), mid = f.bbox.min.map((c, k) => (c + f.bbox.max[k]) / 2);
          const convex = vdot(vsub(at.toTuple(), mid), out.toTuple()) > 0;
          at.delete(); out.delete();
          return convex;
        }).map((e) => e.d).sort((a, b) => a.radius - b.radius);
        if (rounds.length) hint = `. Measured: ${rounds.length} rounded face${rounds.length === 1 ? '' : 's'} on the part ${rounds.length === 1 ? 'has' : 'have'} a radius ${rounds.at(-1).radius < d - 1e-6 ? 'under' : 'no larger than'} ${n(d)} mm (the smallest R${n(rounds[0].radius)}, at [${rounds[0].center.map(n).join(', ')}]) — shell or offset before rounding, or stay under ${n(rounds[0].radius)} mm.`;
      }
    } catch { /* the message stands as it was */ }
    // nothing measured: the usual cause, unless the part has no round on it to blame
    if (!hint && curved) hint = ' — a fillet with a radius no larger than the wall thickness is the usual one (shell BEFORE filleting, or fillet with a radius over the wall)';
    throw new GraphError(e.message + hint);
  }
}

/**
 * Draft the selected faces by `angle` degrees so the body tapers along `pull`
 * (the direction the part leaves the mould). Faces stay put on the neutral
 * plane, which passes through `neutralAt` — by default the face of the
 * bounding box that the pull direction points away from.
 */
export function draft(shape, query, angle, { pull = [0, 0, 1], neutralAt = null } = {}) {
  return attempt('draft', () => {
    const s = borrow(shape, 'shape');
    const matched = query.resolveOn(s);
    const bent = matched.find(({ d }) => d.kind !== 'PLANE');
    if (bent) throw new GraphError(`draft: face ${bent.d.i} is ${bent.d.kind}; only planar faces can be drafted`);
    const faces = finderFor(query, s, 'draft').elements;
    let at = neutralAt;
    if (!at) {
      const { min, max } = bbox(s);
      at = pull.map((c, i) => (c < 0 ? max[i] : min[i]));
    }
    return brepDraft(s, faces, angle, pull, at);
  });
}

/**
 * Fusion's Press Pull on planar faces: move the selected faces out by
 * `distance` (adding material) or in when negative (removing it).
 */
export function pushPull(shape, query, distance) {
  if (!distance) throw new GraphError('pushPull distance cannot be zero');
  return attempt('pushPull', () => {
    let s = borrow(shape, 'shape');
    const matched = query.resolveOn(s);
    if (!matched.length) throw new GraphError(`pushPull: ${query.expression} matched no faces.${query.whyEmpty(s)}`);
    for (const { element, d } of matched) {
      if (d.kind !== 'PLANE' || !d.normal) throw new GraphError('pushPull only moves planar faces; use offset() for a whole body');
      const prism = brepFacePrism(element, vmul(d.normal, distance));
      s = track(distance > 0 ? s.fuse(prism) : s.cut(prism));
    }
    return s;
  });
}

/** `count` copies spaced evenly along a path, each turned to follow it (`orient: false` keeps them upright). */
export function pathPattern(shape, path, count, { orient = true } = {}) {
  if (!(Number.isInteger(count) && count >= 1)) throw new GraphError('pathPattern count must be a whole number ≥ 1');
  return attempt('pathPattern', () => {
    const s = borrow(shape, 'shape');
    const first = brepPathAt(path, 0);
    let acc = s;
    for (let i = 1; i < count; i++) {
      const { point, tangent } = brepPathAt(path, i / (count - 1));
      let copy = track(s.clone().translate(...vsub(point, first.point)));
      if (orient) {
        const dot = Math.max(-1, Math.min(1, vdot(first.tangent, tangent)));
        const axis = vcross(first.tangent, tangent);
        if (Math.hypot(...axis) > 1e-9) copy = track(copy.rotate((Math.acos(dot) * 180) / Math.PI, point, axis));
      }
      acc = track(acc.fuse(copy));
    }
    return acc;
  });
}

/**
 * A thin wall along a path, `height` tall along `direction` and `thickness`
 * thick, fused onto the body — Fusion's Rib. The path is a list of [x,y,z]
 * points on the body (the rib's foot) or a path value.
 */
export function rib(shape, path, thickness, height, { direction = [0, 0, 1] } = {}) {
  if (!(thickness > 0 && height > 0)) throw new GraphError('rib needs thickness > 0 and height > 0');
  return attempt('rib', () => {
    const rc = kernelOf();
    const spine = Array.isArray(path) ? brepPolyline(path) : path;
    const profile = brepDrawingSketch(rc.drawRectangle(height, thickness).translate(height / 2, 0));
    const wall = brepSweep(profile, spine, { xDir: vnorm(direction) });
    return track(borrow(shape, 'shape').fuse(wall));
  });
}

/** Raise (or with `cut`, sink) a sketch profile from its plane into the body by `depth`. */
export function emboss(shape, sketch, depth, { cut = false } = {}) {
  if (!(depth > 0)) throw new GraphError('emboss depth must be greater than zero');
  return attempt('emboss', () => {
    const s = borrow(shape, 'shape');
    const relief = extrude(sketch, cut ? -depth : depth);
    return track(cut ? s.cut(relief) : s.fuse(relief));
  });
}

/**
 * Cut a modelled V thread into a cylindrical face — a boss (external) or a
 * hole (internal); which one is read by probing for material just outside the
 * face. `depth` defaults to the ISO 60° thread depth for the pitch, and the
 * thread runs the face's full length unless `length` says otherwise.
 *
 * Built as a TWIST EXTRUDE of the thread's cross-section, not as a groove
 * swept along a helix and booleaned against the cylinder: that boolean is a
 * helical surface–surface intersection the kernel takes minutes over, where
 * the twisted solid only ever meets the part on planar ends.
 */
export function thread(shape, query, pitch, { depth = null, lefthand = false, length = null } = {}) {
  if (!(pitch > 0)) throw new GraphError('thread pitch must be greater than zero');
  return attempt('thread', () => {
    const rc = kernelOf();
    const s = borrow(shape, 'shape');
    const matched = query.resolveOn(s);
    if (matched.length !== 1) throw new GraphError(`thread: the query must match exactly one cylindrical face (matched ${matched.length})`);
    const { element, d } = matched[0];
    const { origin, direction, radius } = brepAxisOfFace(element, d.radius);
    const h = depth ?? 0.6134 * pitch;
    if (!(h > 0 && h < radius)) throw new GraphError('thread depth must be positive and less than the radius');
    const onAxis = (p) => vadd(origin, vmul(direction, vdot(vsub(p, origin), direction)));
    // The face's extent along its axis. Its box's corners give it only when the axis runs along X, Y or Z: on a boss
    // tilted 45° they put the thread a radius past each end. Otherwise: points along the face's own edges.
    const read = (v) => { const out = [v.x, v.y, v.z]; v.delete?.(); return out; };
    const axial = direction.some((c) => Math.abs(c) > 1 - 1e-9) ? [d.bbox.min, d.bbox.max].map((p) => vdot(vsub(p, origin), direction))
      : element.edges.flatMap((e) => { track(e); return [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1].map((t) => vdot(vsub(read(e.pointAt(t)), origin), direction)); });
    const lo = Math.min(...axial), hi = Math.max(...axial);
    const start = Math.min(lo, hi);
    const span = length ?? Math.abs(hi - lo);
    if (!(span > 0)) throw new GraphError('thread: the face has no length along its axis');
    const p0 = vadd(origin, vmul(direction, start));
    // Boss or hole? Probe just outside the face radius, mid-span: material there means a hole.
    // A partial face's centre is off-axis and gives a radial inside its own arc; a full
    // cylinder's centre sits on the axis, and then any perpendicular will do.
    const centreRadial = vsub(d.center, onAxis(d.center));
    const radial = Math.hypot(...centreRadial) > 1e-6 ? vnorm(centreRadial)
      : vnorm(vcross(direction, Math.abs(direction[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
    const probeAt = vadd(vadd(p0, vmul(direction, span / 2)), vmul(radial, radius + 0.3 * h));
    const probe = track(track(rc.makeSphere(0.1 * h)).translate(...probeAt));
    let external = true;
    try { external = !(rc.measureVolume(track(s.clone().intersect(probe))) > 0); } catch { /* empty intersection */ }
    // Cross-section: radius varies as a ROUNDED wave over one turn — crest at the original
    // surface (nudged off it so no face is coincident), root `h` into the material. Rounded,
    // not a sharp V: the mesher puts a million triangles into one turn of a sharp crest and
    // runs out of memory on a bolt, where the rounded profile meshes in seconds. Real
    // threads round the crest and root anyway.
    const out = external ? 1 : -1;
    const root = radius - out * 0.05;
    const N = 48;
    const pts = Array.from({ length: N }, (_, i) => {
      const u = i / N; const a = 2 * Math.PI * u;
      const rr = root - out * h * (0.5 - 0.5 * Math.cos(a));
      return [rr * Math.cos(a), rr * Math.sin(a)];
    });
    pts.push(pts[0]);
    const drawing = track(rc.drawPointsInterpolation(pts));
    const TT = (label, fn) => { const t = Date.now(); const r = fn(); if (process.env.CADGANG_TIMING) console.error('thread', label, Date.now() - t, 'ms'); return r; };
    const along = (shape) => track(alignZ(track(shape), direction).translate(...p0));
    const twisted = (opts) => brepTwistedSolid({ drawing, p0, direction, span, pitch, lefthand, ...opts });
    // Every boolean that touches the twisted surface costs seconds, so the part only ever
    // meets it on planar caps and a plain cylinder: cut a band out of the part with an
    // ordinary cylinder, build the threaded solid from faces (no boolean), fuse it back.
    if (!external) {
      const rOut = radius + h + Math.max(0.1, 0.25 * h);
      const ring = TT('ring', () => twisted({ cylinderRadius: rOut, waveInside: true }));
      const widened = TT('widen bore', () => track(s.cut(along(cylinder(rOut, span)))));
      return TT('fuse ring', () => track(widened.fuse(ring)));
    }
    // A hollow boss keeps its bore: the ring's inner wall is the largest coaxial cylinder
    // inside the thread root, if the part has one within the band.
    const bore = q.faces(s).cylindrical().all()
      .filter((f) => f.radius != null && f.radius < radius - h)
      .filter((f) => distToAxisFromCenter(f, origin, direction) < 1e-3)
      .filter((f) => overlapsSpan(f.bbox, origin, direction, start, start + span))
      .map((f) => f.radius);
    const rIn = bore.length ? Math.max(...bore) : null;
    const solid = TT('twisted', () => twisted(rIn == null ? {} : { cylinderRadius: rIn }));
    const cutBand = TT('cut band', () => track(s.cut(along(cylinder(radius + 0.01, span)))));
    return TT('fuse', () => track(cutBand.fuse(solid)));
  });
}

/** Distance from a face's centre to the axis, measured perpendicular to it — 0 for a coaxial cylinder's centre. */
function distToAxisFromCenter(f, origin, direction) {
  const d = vsub(f.center, origin);
  const t = vdot(d, direction);
  return Math.hypot(...vsub(d, vmul(direction, t)));
}

/** Does the face's box reach into the axial range [lo, hi]? */
function overlapsSpan(bbox, origin, direction, lo, hi) {
  const zs = [bbox.min, bbox.max].map((p) => vdot(vsub(p, origin), direction));
  return Math.max(...zs) > lo + 1e-6 && Math.min(...zs) < hi - 1e-6;
}

/** A spring: a round (or 'square' / 'triangle') section of radius `sectionR` wound on a helix. */
export function coil(radius, pitch, height, sectionR, { section = 'circle', lefthand = false } = {}) {
  positive('coil', { radius, pitch, height, sectionR });
  if (!(sectionR < radius)) throw new GraphError('coil sectionR must be smaller than the coil radius');
  return attempt('coil', () => {
    const rc = kernelOf();
    const drawing = section === 'square' ? rc.drawRectangle(2 * sectionR, 2 * sectionR)
      : section === 'triangle' ? rc.drawPolysides(sectionR, 3)
      : rc.drawCircle(sectionR);
    return brepSweep(brepDrawingSketch(drawing), brepHelix(radius, pitch, height, { lefthand }), { frenet: true });
  });
}

/**
 * Cut the solid in two. By a plane — split(shape, origin, normal) — or by a
 * tool body — split(shape, tool) — returning `{ above, below }`: for a tool,
 * `above` is the part inside it. Either half may be empty.
 */
export function split(shape, origin, normal) {
  const checked = (halves, what) => {
    const empty = Object.entries(halves).filter(([, h]) => { try { return !(kernelOf().measureVolume(h) > 1e-9); } catch { return true; } });
    if (empty.length) throw new GraphError(`split: the ${what} does not cut the body (the '${empty[0][0]}' half is empty)`);
    return halves;
  };
  if (origin && typeof origin.clone === 'function') {
    return attempt('split', () => checked({
      above: track(borrow(shape, 'shape').intersect(borrow(origin, 'tool'))),
      below: track(borrow(shape, 'shape').cut(borrow(origin, 'tool'))),
    }, 'tool'));
  }
  return attempt('split', () => {
    const s = borrow(shape, 'shape');
    const L = Math.hypot(...bbox(s).size) * 2 + 1;
    const half = (sign) => {
      let b = track(kernelOf().makeBaseBox(4 * L, 4 * L, 2 * L)); // centred in xy, z from 0
      if (sign < 0) b = track(b.translateZ(-2 * L));
      b = alignZ(b, normal);
      return track(b.translate(...origin));
    };
    return checked({
      above: track(s.clone().intersect(half(1))),
      below: track(s.clone().intersect(half(-1))),
    }, 'plane');
  });
}

// -------------------------------------------------------------- sketch -> 3D

/**
 * Solve a sketch if it has not been solved, and hand back its profile.
 *
 * Solving on demand is deliberate: a cell program reads as "draw it, dimension
 * it, extrude it", and forcing an explicit `.solve()` in the middle adds a step
 * whose only job is to be forgotten. A sketch that was already solved is left
 * alone, so a caller who wants to inspect degrees of freedom first still can.
 */
function profileOf(sketch, opName) {
  if (!(sketch instanceof Sketch)) {
    throw new GraphError(`${opName} needs a sketch — build one with sk.sketch()`);
  }
  if (!sketch.report) sketch.solve();
  return { loops: sketch.loops(), plane: sketch.plane, offset: sketch.offset || 0 };
}

/** A solved sketch as a kernel sketch value on its own plane and offset. */
function placedProfile(sketch, opName, extraOffset = 0) {
  const { loops, plane, offset } = profileOf(sketch, opName);
  return brepSketchLoops(loops, plane, offset + extraOffset);
}

/**
 * Extrude a solved sketch along its plane normal.
 *
 * `symmetric: true` centres the solid on the sketch plane instead of growing
 * from it, and `offset` slides the profile along the normal before extruding —
 * the two things a prompt asks for that a sketch's own plane cannot say.
 */
export function extrude(sketch, distance, { symmetric = false, offset = 0, twist = 0, endScale = 1 } = {}) {
  return brepExtrude(placedProfile(sketch, 'extrude', offset), distance, symmetric, { twist, endScale });
}

/** Revolve a solved sketch about `axis` through `origin`, by `angle` degrees. */
const PLANE_NORMALS = { XY: [0, 0, 1], YX: [0, 0, -1], XZ: [0, -1, 0], ZX: [0, 1, 0], YZ: [1, 0, 0], ZY: [-1, 0, 0] };
const PLANE_X = { XY: [1, 0, 0], YX: [0, 1, 0], XZ: [1, 0, 0], ZX: [0, 0, 1], YZ: [0, 1, 0], ZY: [0, 0, 1] };   // each plane's own x, as the kernel lays a sketch on it

export function revolve(sketch, axis = [0, 0, 1], { offset = 0, origin = [0, 0, 0], angle = 360 } = {}) {
  // A profile revolved about an axis that is not in its plane sweeps a flat
  // disc of no volume — a wrong part that reads as a built one.
  const normal = typeof sketch?.plane === 'string' ? PLANE_NORMALS[sketch.plane] : sketch?.plane?.normal;
  if (normal && Math.abs(vdot(vnorm(normal), vnorm(axis))) > 1e-6) {
    throw new GraphError(
      `revolve: the sketch plane ${typeof sketch.plane === 'string' ? `'${sketch.plane}'` : ''} does not contain the axis [${axis}] — ` +
      'a profile revolved about z belongs on XZ or YZ (s.on(\'XZ\')), not XY'
    );
  }
  try {
    return brepRevolve(placedProfile(sketch, 'revolve', offset), axis, { origin, angle });
  } catch (e) {
    // The usual cause is a profile drawn whole, across the axis, so it would sweep through itself: say how far it reaches each side.
    // ponytail: corners, arc middles and circle quadrants only, and a plane object needs its xDir; anything else keeps the kernel's words
    const x = typeof sketch?.plane === 'string' ? PLANE_X[sketch.plane] : sketch?.plane?.xDir;
    if (!(e instanceof GraphError) || !(sketch instanceof Sketch) || !normal || !x) throw e;
    const y = vcross(vnorm(normal), vnorm(x)), across = vcross(vnorm(axis), vnorm(normal)), o = vsub(sketch.plane?.origin ?? [0, 0, 0], origin);
    const reach = sketch.loops().flatMap((l) => l.segments)
      .flatMap((g) => (g.type === 'circle' ? [[-1, 0], [1, 0], [0, -1], [0, 1]].map(([a, b]) => [g.center[0] + a * g.radius, g.center[1] + b * g.radius]) : [g.from, g.to, ...(g.mid ? [g.mid] : [])]))
      .map(([u, v]) => vdot(vadd(o, vadd(vmul(vnorm(x), u), vmul(y, v))), across));
    const lo = Math.min(...reach), hi = Math.max(...reach), n = (v) => +v.toFixed(2);
    if (!(lo < -1e-6 && hi > 1e-6)) throw e;
    throw new GraphError(`${e.message}. Measured: the profile reaches ${n(-lo)} mm to one side of the axis and ${n(hi)} mm to the other — a revolved profile stays on one side of its axis: draw only the half from the axis outward`);
  }
}

/** Loft through two or more sketches, each on its own plane and offset (`s.on('XY', 30)`). */
export function loft(sketches, { ruled = false } = {}) {
  if (!Array.isArray(sketches)) throw new GraphError('loft needs an array of sketches');
  try {
    return brepLoft(sketches.map((s) => placedProfile(s, 'loft')), { ruled });
  } catch (e) {
    // a section with a hole has no single wire, and the kernel says only that something was undefined
    const at = sketches.findIndex((s) => s instanceof Sketch && s.loops().length !== 1);
    if (at < 0) throw e;
    throw new GraphError(`loft: section ${at + 1} of ${sketches.length} has ${sketches[at].loops().length} closed loops, and a loft section is one loop — loft the outlines, then subtract a second loft or an extrude for the hole`);
  }
}

/** Sweep a sketch profile along a path from brep.polyline / brep.spline / brep.helix. */
export function sweep(sketch, path, options = {}) {
  return brepSweep(placedProfile(sketch, 'sweep'), path, options);
}

/** A round tube of `radius` along the path; `wall` > 0 hollows it to that wall thickness. */
export function pipe(path, radius, { wall = 0 } = {}) {
  if (!(radius > 0)) throw new GraphError('pipe radius must be greater than zero');
  if (wall < 0 || wall >= radius) throw new GraphError('pipe wall must be between 0 and the radius');
  return attempt('pipe', () => {
    const rc = kernelOf();
    const round = (r) => brepSweep(brepDrawingSketch(rc.drawCircle(r)), path);
    const outer = round(radius);
    return wall ? track(outer.cut(round(radius - wall))) : outer;
  });
}

// ------------------------------------------------------------------- paths

export const polyline = (points) => brepPolyline(points);
export const spline = (points) => brepSpline(points);
export const helix = (radius, pitch, height, options) => { positive('helix', { radius, pitch, height }); return brepHelix(radius, pitch, height, options); };

// ------------------------------------------------------------------- planes

/** A plane from an origin and normal (optional xDir picks the sketch's x axis). */
export function plane(origin, normal, xDir = null) {
  const n = vnorm(normal);
  if (xDir) {
    const x = vnorm(xDir);
    if (Math.abs(vdot(x, n)) > 1e-6) throw new GraphError('plane xDir must be perpendicular to the normal');
    return { origin: [...origin], normal: n, xDir: x };
  }
  return { origin: [...origin], normal: n };
}

/** The plane through three points; x runs from a to b. */
export function planeThrough(a, b, c) {
  const ab = vsub(b, a); const ac = vsub(c, a);
  const n = vcross(ab, ac);
  if (Math.hypot(...n) < 1e-9) throw new GraphError('planeThrough: the three points are collinear');
  return plane(a, n, ab);
}

/** Rotate a plane by `deg` about an axis through its origin (default: its own x axis) — Fusion's Plane at Angle. */
export function pivotPlane(pl, deg, axis = null) {
  const k = vnorm(axis || pl.xDir || vcross(pl.normal, Math.abs(pl.normal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
  return {
    origin: [...pl.origin],
    normal: vrot(pl.normal, k, deg),
    ...(pl.xDir ? { xDir: vrot(pl.xDir, k, deg) } : {}),
  };
}

/** The plane halfway between two parallel planar faces. */
export function midplane(shape, queryA, queryB) {
  const a = planeOf(shape, queryA);
  const b = planeOf(shape, queryB);
  if (Math.abs(Math.abs(vdot(a.normal, b.normal)) - 1) > 1e-6) throw new GraphError('midplane: the two faces are not parallel');
  return plane(vmul(vadd(a.origin, b.origin), 0.5), a.normal, a.xDir);
}

/** The axis of a cylindrical or conical face: {origin, direction, radius} — for revolve, circularPattern, or thread. */
export function axisOf(shape, query) {
  return attempt('axisOf', () => {
    const s = borrow(shape, 'shape');
    const { elements } = finderFor(query, s, 'axisOf');
    if (elements.length !== 1) throw new GraphError(`axisOf: the query matched ${elements.length} faces; it must match exactly one`);
    return brepAxisOfFace(elements[0]);
  });
}

/** The plane of one planar face, ready for `sketch.on(plane)`. */
export function planeOf(shape, query) {
  return attempt('planeOf', () => {
    const s = borrow(shape, 'shape');
    const { elements } = finderFor(query, s, 'planeOf');
    if (elements.length !== 1) {
      throw new GraphError(`planeOf: the query matched ${elements.length} faces; it must match exactly one`);
    }
    if (elements[0].geomType !== 'PLANE') throw new GraphError('planeOf: the face is not planar');
    return brepPlaneOfFace(elements[0]);
  });
}

// ----------------------------------------------------------------- measures

export function volume(shape) {
  return attempt('volume', () => kernelOf().measureVolume(requireSolid(shape, 'shape')));
}

export function area(shape) {
  return attempt('area', () => kernelOf().measureArea(requireSolid(shape, 'shape')));
}

/** Mass in grams for a density in g/cm³ (volumes are mm³). */
export function mass(shape, density) {
  if (!(density > 0)) throw new GraphError('mass needs a density in g/cm³');
  return (volume(shape) * density) / 1000;
}

/** Total length of the edges a query selects. */
export function length(shape, query) {
  return attempt('length', () => {
    const s = borrow(shape, 'shape');
    return finderFor(query, s, 'length').elements.reduce((t, e) => t + brepEdgeLength(e), 0);
  });
}

/** Volume shared by two bodies — 0 means no interference. One raw Common with oriented boxes, freed at
 *  once: a clash sweep makes dozens, and replicad's intersect() simplifies a result that is only measured
 *  (an imported caster against a wheel housing: 20 s that way, 5 s this way). */
export function interference(a, b) {
  return attempt('interference', () => brepCommonVolume(borrow(a, 'a'), borrow(b, 'b')));
}

/** Number of separate solid bodies in the result (1 for one connected part). */
export function bodies(shape) {
  return brepBodies(requireSolid(shape, 'shape'));
}

export function centroid(shape) {
  return brepCentroid(requireSolid(shape, 'shape'));
}

/** Exact closest distance between two shapes (0 when they touch or overlap). */
export function distance(a, b) {
  return brepDistanceBetween(requireSolid(a, 'a'), requireSolid(b, 'b'));
}

export function bbox(shape) {
  return attempt('bbox', () => {
    const { min, max } = tightBounds(requireSolid(shape, 'shape'));
    return { min, max, size: [0, 1, 2].map((k) => max[k] - min[k]) };
  });
}
