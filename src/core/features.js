/**
 * cadgang features — the holes of a shape, and the patterns they sit in.
 *
 * topology() lists faces. "Four M3 holes on a 40 mm square and one counterbore" is not in that list: a reader
 * has to piece it together from cylindrical faces, and gets it wrong. Here it is read off the B-rep instead:
 * each round face's kind, axis and radius from the kernel, and which faces meet along which edge.
 *
 * A hole is a full turn of cylinder or cone whose material is outside it, alone or stacked with others on one
 * axis (a counterbore, a countersink), open at one end or both. Whatever is not surely that is left out, because
 * a wrong feature misleads and a missing one does not: the faces are still listed.
 *
 * Not recognized, on purpose: a slot, a hole whose wall is in several faces (an imported part with its cylinders
 * cut in halves), a hole that breaks out of the side of the part, a floor with an island or another cut in it,
 * and patterns of holes that point different ways (radial holes round a tube stay single).
 */

import { faceGeometry, trackBrepShape } from './brep.js';

const TAU = 2 * Math.PI;
const TOL = 1e-4; // mm: what two numbers built from the same parameter differ by, with room
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const along = (o, d, t) => [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
const r4 = (n) => Math.round(n * 1e4) / 1e4 + 0; // + 0: never -0
const r4v = (v) => v.map(r4);
const read = (v) => { const out = [v.x, v.y, v.z]; v.delete?.(); return out; };
/** Whether a direction's largest component is positive: "up" its axis. */
const up = (v) => v[v.map(Math.abs).indexOf(Math.max(...v.map(Math.abs)))] > 0;

const OPEN = 1, FLOOR = 2, STEP = 3;

/** A round face as a hole's wall: its axis and the station and radius of both ends. Null for a boss, whose material is inside. */
function wallOf(face, kind) {
  try {
    const { uMin, uMax } = face.UVBounds, turn = uMax - uMin;
    const point = (u, v) => read(face.pointOnSurface(u, v));
    let { axis } = faceGeometry(face);
    // This kernel build hands back no axis for a cone: across a full turn, opposite points give the centre at each end.
    if (!axis && Math.abs(turn - TAU) < 1e-6) {
      const [c0, c1] = [0, 1].map((v) => { const a = point(0.25, v), b = point(0.75, v); return a.map((x, k) => (x + b[k]) / 2); });
      const length = Math.hypot(...sub(c1, c0));
      if (length > TOL) axis = { origin: c0, direction: sub(c1, c0).map((x) => x / length) };
    }
    if (!axis) return null;
    const { origin, direction } = axis;
    const station = (p) => { const a = dot(sub(p, origin), direction); return { a, r: Math.hypot(...sub(p, along(origin, direction, a))) }; };
    // The normal points out of the material: toward the axis on a hole's wall, away from it on a boss.
    const mid = point(0.5, 0.5);
    if (dot(read(face.normalAt()), sub(mid, along(origin, direction, station(mid).a))) >= 0) return null;
    // Where the wall ends along its axis: at its edges. A rim cut square is a circle, the same all the way round;
    // one cut at a slant or by a curved face is searched for the point furthest along (the face's own parameter
    // bounds overshoot there).
    let lo = null, hi = null;
    const reach = (s) => { if (!lo || s.a < lo.a) lo = s; if (!hi || s.a > hi.a) hi = s; return s; };
    for (const edge of face.edges) {
      trackBrepShape(edge);
      const on = (t) => station(read(edge.pointAt(t)));
      if (edge.geomType === 'LINE' || edge.geomType === 'CIRCLE') { reach(on(0)); reach(on(1)); continue; }
      const coarse = Array.from({ length: 17 }, (_, i) => reach(on(i / 16)).a);
      for (const sign of [1, -1]) {
        const best = coarse.reduce((m, a, i) => (sign * a > sign * coarse[m] ? i : m), 0);
        let [t0, t1] = [Math.max(0, (best - 1) / 16), Math.min(1, (best + 1) / 16)];
        for (let n = 0; n < 16; n++) {
          const m0 = t0 + (t1 - t0) / 3, m1 = t1 - (t1 - t0) / 3;
          if (sign * on(m0).a < sign * on(m1).a) t0 = m0; else t1 = m1;
        }
        reach(on((t0 + t1) / 2));
      }
    }
    if (!lo) return null;
    return { kind, origin, direction, turn, a: [lo.a, hi.a], r: [lo.r, hi.r], state: [0, 0], rims: [[], []], deep: [0, 0], more: [] };
  } catch {
    return null; // a face the kernel will not evaluate is not a hole anyone can vouch for
  }
}

/**
 * Every hole of a shape, from its enumerated faces and edges (query.js enumerate()):
 * { form, diameter, depth, through, at, axis, steps?, faces, edges }. `at` is the centre of the mouth and `axis`
 * points from there into the hole; `diameter` is its narrowest bore and `steps` run from the mouth inward.
 * `faces` are its walls, shoulders and floor, `edges` the rims it opens at.
 */
export function findHoles(faces, edges) {
  const walls = new Map();
  for (const { element, d } of faces) {
    const wall = d.kind === 'CYLINDER' || d.kind === 'CONE' ? wallOf(element, d.kind) : null;
    if (wall) walls.set(d.i, wall);
  }
  if (!walls.size) return [];

  // Which faces meet along which edge: a face's own edges, matched to the shape's by identity.
  const byHash = new Map();
  edges.forEach((e, i) => { const h = e.element.hashCode; byHash.set(h, [...(byHash.get(h) || []), i]); });
  const edgesOf = faces.map((f) => [...new Set(f.element.edges.map((x) => {
    trackBrepShape(x);
    return (byHash.get(x.hashCode) || []).find((i) => edges[i].element.isSame(x));
  }))].filter((i) => i !== undefined));
  const facesOf = edges.map(() => []);
  edgesOf.forEach((list, f) => list.forEach((i) => facesOf[i].push(f)));

  const away = (p, w) => { const d = sub(p, w.origin); return Math.hypot(...sub(d, along([0, 0, 0], w.direction, dot(d, w.direction)))); };
  const coaxial = (a, b) => Math.abs(dot(a.direction, b.direction)) > 1 - 1e-9 && away(b.origin, a) < TOL;
  // Which end of a wall an edge is at: the nearer one.
  const endOf = (w, e) => { const a = dot(sub(edges[e].d.center, w.origin), w.direction); return Math.abs(a - w.a[0]) <= Math.abs(a - w.a[1]) ? 0 : 1; };
  const mark = (w, k, state) => { w.state[k] = Math.max(w.state[k], state); };
  // A face that closes a hole or steps it down lies wholly inside the wall's radius and across the axis. Its edges
  // say so for a flat face; a ball drilled through has all its edges on the hole and its surface far outside.
  const within = (n, w, r) => edgesOf[n].every((e) => away(edges[e].d.start, w) <= r + TOL)
    && away(read(faces[n].element.pointOnSurface(0.5, 0.5)), w) <= r + TOL;
  const across = (n, w) => { const d = faces[n].d; return d.kind === 'SPHERE' || d.kind === 'TORUS' || (d.kind === 'PLANE' && d.normal && Math.abs(dot(d.normal, w.direction)) > 1 - 1e-4); }; // a descriptor's normal is rounded

  const parent = new Map([...walls.keys()].map((i) => [i, i]));
  const root = (i) => { while (parent.get(i) !== i) i = parent.get(i); return i; };

  for (const [f, w] of walls) {
    for (const e of edgesOf[f]) {
      const k = endOf(w, e), r = away(edges[e].d.start, w);
      // A rim runs round the axis, so its middle is near it. An edge whose middle is out at the wall is a window
      // where something crosses the hole part way along (or the wall's own seam), and is no end of it.
      if (away(edges[e].d.center, w) > 0.8 * r) continue;
      for (const first of facesOf[e]) {
        if (first === f) continue;
        if (!(walls.has(first) && coaxial(w, walls.get(first))) && !within(first, w, r)) {
          // The face beyond this rim spreads past the wall: the hole opens onto it.
          mark(w, k, OPEN); w.rims[k].push(e);
          continue;
        }
        // Inward from the rim: a floor, or shoulders down to a narrower wall on the same axis.
        const seen = new Set([f]), queue = [[first, e]], inner = [];
        let stepped = false;
        while (queue.length) {
          const [n, via] = queue.pop();
          if (seen.has(n)) continue;
          seen.add(n);
          const next = walls.get(n);
          if (next && coaxial(w, next)) { stepped = true; mark(next, endOf(next, via), STEP); parent.set(root(n), root(f)); continue; }
          if (!across(n, w) || !within(n, w, r)) { w.unsure = true; continue; } // an island, a cross hole through the floor
          inner.push(n);
          for (const e2 of edgesOf[n]) for (const m of facesOf[e2]) queue.push([m, e2]);
        }
        mark(w, k, stepped ? STEP : FLOOR);
        w.more.push(...inner);
        // A rounded or domed floor lies past the end of the wall: the hole is as deep as its floor.
        if (!stepped) for (const n of inner) for (const e2 of edgesOf[n]) for (const p of [edges[e2].d.start, edges[e2].d.end]) w.deep[k] = Math.max(w.deep[k], (k ? 1 : -1) * (dot(sub(p, w.origin), w.direction) - w.a[k]));
      }
    }
  }

  const stacks = new Map();
  for (const [f, w] of walls) { const at = root(f); stacks.set(at, [...(stacks.get(at) || []), { f, ...w }]); }
  const holes = [];
  for (const stack of stacks.values()) {
    const hole = holeOf(stack);
    if (hole) holes.push(hole);
  }
  return holes.sort((a, b) => a.faces[0] - b.faces[0]);
}

/** One hole from the walls stacked on its axis, or null when they do not add up to one. */
function holeOf(stack) {
  const { origin, direction } = stack[0];
  // Every wall on the first one's axis, low end first.
  const walls = stack.map((w) => {
    const flip = dot(w.direction, direction) < 0, shift = dot(sub(w.origin, origin), direction);
    const end = (k) => ({ a: shift + (flip ? -1 : 1) * (w.a[k] + (k ? 1 : -1) * w.deep[k]), r: w.r[k], state: w.state[k], rims: w.rims[k] });
    return { ...w, ends: flip ? [end(1), end(0)] : [end(0), end(1)] };
  }).sort((p, q) => p.ends[0].a - q.ends[0].a);
  if (walls.some((w) => w.unsure || Math.abs(w.turn - TAU) > 1e-6)) return null;
  // A cone that runs to its point has no rim there, and is closed.
  for (const w of walls) for (const e of w.ends) if (!e.state) { if (e.r > TOL) return null; e.state = FLOOR; }
  const low = walls[0].ends[0], high = walls[walls.length - 1].ends[1];
  // Between the two outer ends every wall hands on to the next.
  if (walls.flatMap((w) => w.ends).some((e) => e !== low && e !== high && e.state !== STEP)) return null;
  if (low.state === STEP || high.state === STEP || (low.state !== OPEN && high.state !== OPEN)) return null;
  const through = low.state === OPEN && high.state === OPEN;
  // The mouth: the open end, and of two the wider (the counterbore's side), and of two alike the one up the axes.
  const fromHigh = !through ? high.state === OPEN : Math.abs(high.r - low.r) > TOL ? high.r > low.r : up(direction);
  if (fromHigh) { walls.reverse(); for (const w of walls) w.ends.reverse(); }
  const mouth = walls[0].ends[0], far = walls[walls.length - 1].ends[1];
  const steps = walls.map((w) => {
    const [a, b] = w.ends, depth = Math.abs(b.a - a.a);
    return w.kind === 'CYLINDER' ? { diameter: r4(2 * a.r), depth: r4(depth) }
      : { diameter: r4(2 * a.r), to: r4(2 * b.r), depth: r4(depth), angle: r4((2 * Math.atan2(Math.abs(a.r - b.r), depth) * 360) / TAU) };
  });
  const bores = steps.filter((s) => s.to === undefined);
  const form = steps.length === 1 ? (bores.length ? 'simple' : 'taper')
    : steps.length === 2 && bores.length === 2 && steps[0].diameter > steps[1].diameter ? 'counterbore'
      : steps.length === 2 && bores[0] === steps[1] && steps[0].to === steps[1].diameter && steps[0].diameter > steps[0].to ? 'countersink'
        : 'stepped';
  return {
    form,
    diameter: Math.min(...(bores.length ? bores.map((s) => s.diameter) : steps.map((s) => Math.min(s.diameter, s.to)))),
    depth: r4(Math.abs(far.a - mouth.a)),
    through,
    at: r4v(along(origin, direction, mouth.a)),
    axis: r4v(direction.map((c) => (fromHigh ? -c : c))),
    ...(steps.length > 1 || !bores.length ? { steps } : {}),
    faces: [...new Set(walls.flatMap((w) => [w.f, ...w.more]))].sort((a, b) => a - b),
    edges: [...new Set([mouth, far].flatMap((e) => (e.state === OPEN ? e.rims : [])))].sort((a, b) => a - b),
  };
}

// ----------------------------------------------------------------- patterns

const near2 = (a, b) => Math.abs(a[0] - b[0]) <= 1e-3 && Math.abs(a[1] - b[1]) <= 1e-3;

/**
 * The largest regular arrangement among 2D points: a line of three or more at one pitch, a rectangular grid,
 * or a circle of three or more at even angles. { type, members (indices into pts), … } or null.
 * ponytail: every point is compared with every other, so ten thousand alike holes take seconds; a grid index if a part ever has them.
 */
function arrangement(pts, free) {
  if (free.length < 3) return null;
  // Each point's four nearest neighbours.
  const nearest = new Map(free.map((i) => [i, free.filter((j) => j !== i)
    .map((j) => [Math.hypot(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]), j]).sort((a, b) => a[0] - b[0]).slice(0, 4).map(([, j]) => j)]));
  const find = (p) => free.find((i) => near2(pts[i], p));

  // Rows: the pitch is a step many points take to a near neighbour. The few most taken are each tried, because
  // the nearest is not always along a row (a square of four with a fifth in its middle).
  const votes = [];
  for (const i of free) {
    for (const j of nearest.get(i).slice(0, 2)) {
      let v = [pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]];
      if (v[0] < -1e-3 || (Math.abs(v[0]) <= 1e-3 && v[1] < 0)) v = [-v[0], -v[1]];
      const seen = votes.find((s) => near2(s.v, v));
      if (seen) seen.n++; else votes.push({ v, n: 1 });
    }
  }
  let best = null;
  for (const { v: u } of votes.sort((a, b) => b.n - a.n).slice(0, 4)) {
    const pitch = Math.hypot(...u), ux = [u[0] / pitch, u[1] / pitch], uy = [-ux[1], ux[0]];
    const rows = [];
    for (const i of free) {
      if (find([pts[i][0] - u[0], pts[i][1] - u[1]]) !== undefined) continue;
      const row = [i];
      for (let k = 1, j; (j = find([pts[i][0] + k * u[0], pts[i][1] + k * u[1]])) !== undefined; k++) row.push(j);
      rows.push(row);
    }
    const long = rows.reduce((a, b) => (b.length > a.length ? b : a));
    if (long.length < 2) continue;
    // Rows as long as this one that start level with it, by how far across they sit.
    const rel = (row) => [pts[row[0]][0] - pts[long[0]][0], pts[row[0]][1] - pts[long[0]][1]];
    const level = rows.filter((row) => row.length === long.length && Math.abs(rel(row)[0] * ux[0] + rel(row)[1] * ux[1]) <= 1e-3)
      .map((row) => ({ row, t: rel(row)[0] * uy[0] + rel(row)[1] * uy[1] }));
    const gap = Math.min(...level.filter((l) => l.row !== long).map((l) => Math.abs(l.t)));
    const at = (t) => level.find((l) => Math.abs(l.t - t) <= 1e-3);
    const stack = [long];
    if (Number.isFinite(gap)) for (const side of [1, -1]) for (let k = 1, l; (l = at(side * k * gap)); k++) stack.push(l.row);
    const found = stack.length >= 2 ? { type: 'grid', members: stack.flat(), counts: [long.length, stack.length], pitch: [pitch, gap], along: [ux, uy] }
      : long.length >= 3 ? { type: 'line', members: long, pitch, along: [ux] } : null;
    if (found && found.members.length > (best?.members.length ?? 0)) best = found;
  }

  // A circle: through a point and two of its near neighbours (the very nearest may sit on another circle inside
  // this one), holding at least three points at even angles.
  for (const i of free) {
    const by = nearest.get(i);
    for (const [j, k] of by.flatMap((j, n) => by.slice(n + 1).map((k) => [j, k]))) {
      const [ax, ay] = pts[i], [bx, by2] = [pts[j][0] - ax, pts[j][1] - ay], [cx, cy] = [pts[k][0] - ax, pts[k][1] - ay];
      const d = 2 * (bx * cy - by2 * cx);
      if (Math.abs(d) < 1e-9) continue;
      const centre = [ax + (cy * (bx * bx + by2 * by2) - by2 * (cx * cx + cy * cy)) / d, ay + (bx * (cx * cx + cy * cy) - cx * (bx * bx + by2 * by2)) / d];
      const radius = Math.hypot(ax - centre[0], ay - centre[1]);
      const on = free.filter((m) => Math.abs(Math.hypot(pts[m][0] - centre[0], pts[m][1] - centre[1]) - radius) <= 1e-3);
      if (on.length < 3 || on.length <= (best?.members.length ?? 0)) continue;
      const angles = on.map((m) => Math.atan2(pts[m][1] - centre[1], pts[m][0] - centre[0])).sort((a, b) => a - b);
      const even = angles.every((a, n) => Math.abs(((angles[(n + 1) % on.length] - a + TAU) % TAU || TAU) - TAU / on.length) <= 1e-3 / radius);
      if (!even) continue;
      // Told from all its points, not the three it was found through: their rounding evens out.
      const mid = [0, 1].map((x) => on.reduce((s, m) => s + pts[m][x], 0) / on.length);
      best = { type: 'circle', members: on, diameter: (2 * on.reduce((s, m) => s + Math.hypot(pts[m][0] - mid[0], pts[m][1] - mid[1]), 0)) / on.length, centre: mid, along: [] };
    }
  }
  return best;
}

const MOST = 60; // entries listed: a part riddled with holes that fit no pattern is told how many more there are

/**
 * What topology() reports as `features`: the holes, with those alike and regularly placed folded into one entry
 * that carries `count` and `pattern` ({ type: 'line' | 'grid' | 'circle', … }). A pattern's `at` is its first hole
 * (a grid's corner: the others are `pitch` further along `along`), and its faces and edges are all its holes'.
 */
export function features(faces, edges) {
  const alike = new Map();
  for (const h of findHoles(faces, edges)) {
    const key = JSON.stringify([h.form, h.diameter, h.depth, h.through, h.steps, h.axis, Math.round(dot(h.at, h.axis) * 1e3)]);
    alike.set(key, [...(alike.get(key) || []), h]);
  }
  const holes = [];
  for (const group of alike.values()) {
    // The mouths lie in one plane across the axis: patterns are found in that plane.
    const axis = group[0].axis, ex = cross(axis, Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]), n = Math.hypot(...ex);
    const e1 = ex.map((c) => c / n), e2 = cross(axis, e1);
    const pts = group.map((h) => [dot(h.at, e1), dot(h.at, e2)]);
    const out3 = ([x, y]) => [0, 1, 2].map((k) => x * e1[k] + y * e2[k]);
    let free = group.map((_, i) => i);
    for (let found; (found = arrangement(pts, free));) {
      free = free.filter((i) => !found.members.includes(i));
      const members = found.members.map((i) => group[i]);
      // Directions are told up their axes, and the first hole is the one furthest back along them (a circle has
      // none, and keeps its lowest-numbered hole).
      const ways = found.along.map(out3).map((w) => (up(w) ? w : w.map((c) => -c)));
      const back = (h) => ways.reduce((s, w) => s + dot(h.at, w), 0);
      const first = members.reduce((a, b) => (back(b) < back(a) - 1e-6 ? b : a));
      const sum = members.reduce((s, h) => s.map((c, k) => c + h.at[k]), [0, 0, 0]);
      const centre = r4v(found.centre ? along(out3(found.centre), axis, dot(group[0].at, axis)) : sum.map((c) => c / members.length));
      holes.push({
        count: members.length,
        pattern: {
          type: found.type,
          ...(found.type === 'grid' && { counts: found.counts, pitch: r4v(found.pitch), along: ways.map(r4v) }),
          ...(found.type === 'line' && { pitch: r4(found.pitch), along: r4v(ways[0]) }),
          ...(found.type === 'circle' && { diameter: r4(found.diameter) }),
          centre,
        },
        ...group[0],
        at: first.at,
        faces: members.flatMap((h) => h.faces).sort((a, b) => a - b),
        edges: members.flatMap((h) => h.edges).sort((a, b) => a - b),
      });
    }
    holes.push(...free.map((i) => group[i]));
  }
  holes.sort((a, b) => a.faces[0] - b.faces[0]);
  return { holes: holes.slice(0, MOST), ...(holes.length > MOST && { more: holes.length - MOST }) };
}
