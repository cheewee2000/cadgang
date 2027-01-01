/**
 * A drawing's layer given a thickness: its closed outlines become a solid sheet, an outline inside another a hole in it
 * (and one inside that an island), as a laser or a router leaves the part. The sheet grows down from the drawing, so its top
 * face is the drawing's own plane and the other layers' lines (an engraving) lie on it.
 *
 * ponytail: straight down only, one thickness to a layer; a pocket or a bevel is CAD's job.
 */
import * as THREE from 'three';

/**
 * A length as someone types it, in mm: 1/4", 1 1/2 in, .25in, 6 mm, 6. A number alone is in `units` ('mm' or 'in'); a
 * fraction alone is inches, since nobody measures a sheet as 1/4 mm. Empty is 0 (no thickness). Not a length: null.
 */
export function parseLength(text, units = 'mm') {
  const s = String(text).trim().toLowerCase().replace(/[”″“]|''/g, '"').replace(/(\d),(\d)/g, '$1.$2');
  if (!s) return 0;
  const m = /^(?:(\d+)[\s-]+)?(?:(\d+)\s*\/\s*(\d+)|(\d*\.?\d+|\d+\.))\s*("|in|inch|inches|mm|cm)?$/.exec(s);
  if (!m || (m[1] && !m[2]) || +m[3] === 0) return null;
  const v = (+m[1] || 0) + (m[2] ? m[2] / m[3] : +m[4]), unit = m[5] ?? (m[2] ? 'in' : units);
  return v * (unit === 'mm' ? 1 : unit === 'cm' ? 10 : 25.4);
}

/**
 * A layer's line segments (x, y, z, x, y, z …, mm, flat in z) as a solid `mm` thick.
 * → { positions, normals, faces: [{ first, count }] (in triangles), edges (the outlines, for the edge overlay), outlines, open, tangled }
 *   open: lines that close no outline, so they have no thickness; tangled: shapes whose outlines cross themselves or another's, whose solid is a guess.
 * → { error } in words when there is nothing to thicken.
 */
export function thicken(lines, mm) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 2; i < lines.length; i += 3) { lo = Math.min(lo, lines[i]); hi = Math.max(hi, lines[i]); }
  if (hi - lo > 1e-3) return { error: 'its lines are not all in one flat plane' };
  // the same line drawn twice (a shape copied onto itself) would close on itself at once: keep one
  const seen = new Set(), segs = [], key = (x, y) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`;
  for (let i = 0; i + 5 < lines.length; i += 6) {
    const a = key(lines[i], lines[i + 1]), b = key(lines[i + 3], lines[i + 4]), k = a < b ? `${a};${b}` : `${b};${a}`;
    if (a !== b && seen.has(k)) continue;   // (a speck of a line is kept: dropped, it can leave its outline open)
    seen.add(k); segs.push([[lines[i], lines[i + 1]], [lines[i + 3], lines[i + 4]]]);
  }
  const loops = [], open = [];
  for (const path of chain(segs)) for (const p of path.closed ? apart(path.pts) : [path.pts]) (path.closed ? loops : open).push(p);
  const shapes = loops.map(straighten).filter((p) => p.length > 2 && Math.abs(area(p)) > 1e-4).map((pts) => ({ pts: area(pts) < 0 ? pts.reverse() : pts, box: boxOf(pts), area: Math.abs(area(pts)), in: 0, holes: [] }));
  if (!shapes.length) return { error: 'it has no closed outline' };

  // how many outlines each one is inside: even is a part, odd is a hole in the smallest one around it
  shapes.sort((a, b) => b.area - a.area);
  shapes.forEach((s, i) => {
    for (let j = i - 1; j >= 0; j--) {
      const o = shapes[j];
      if (s.box[0] < o.box[0] || s.box[1] < o.box[1] || s.box[2] > o.box[2] || s.box[3] > o.box[3] || !within(s.pts, o.pts)) continue;
      s.in++; s.around ??= o;
    }
  });
  const solids = shapes.filter((s) => s.in % 2 === 0);
  for (const s of shapes) if (s.in % 2) s.around.holes.push(s);

  const pos = [], nrm = [], faces = [], edges = [], top = lo, bot = lo - mm;
  const tri = (a, b, c, na, nb, nc) => { pos.push(...a, ...b, ...c); nrm.push(...na, ...nb, ...nc); };
  const face = (f) => { const first = pos.length / 9; f(); faces.push({ first, count: pos.length / 9 - first }); };
  for (const s of solids) {
    const rings = [s, ...s.holes].map((r) => r.pts.map(([x, y]) => new THREE.Vector2(x, y))), all = rings.flat();
    const tris = THREE.ShapeUtils.triangulateShape(rings[0], rings.slice(1));
    for (const t of tris) {   // each wound anticlockwise, so the top looks up
      const [a, b, c] = t.map((i) => all[i]), d = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
      if (d < 0) t.reverse();
    }
    const up = [0, 0, 1], down = [0, 0, -1];
    face(() => { for (const [a, b, c] of tris) tri([all[a].x, all[a].y, top], [all[b].x, all[b].y, top], [all[c].x, all[c].y, top], up, up, up); });
    face(() => { for (const [a, b, c] of tris) tri([all[c].x, all[c].y, bot], [all[b].x, all[b].y, bot], [all[a].x, all[a].y, bot], down, down, down); });
    for (const r of [s, ...s.holes]) wall(r === s ? r.pts : [...r.pts].reverse());
  }
  /** The sides under one outline, the solid on its left: a face to each smooth run (a circle is one, a square four), its normals eased round the curve. */
  function wall(pts) {
    const n = pts.length, at = (i) => pts[(i + n) % n];
    const out = pts.map((p, i) => { const q = at(i + 1), l = Math.hypot(q[0] - p[0], q[1] - p[1]); return [(q[1] - p[1]) / l, (p[0] - q[0]) / l, 0]; });   // each side's way out
    const sharp = pts.map((_, i) => { const a = out[(i + n - 1) % n], b = out[i]; return a[0] * b[0] + a[1] * b[1] < SMOOTH; });
    const ease = (i) => { const a = out[(i + n - 1) % n], b = out[i % n], x = a[0] + b[0], y = a[1] + b[1], l = Math.hypot(x, y); return [x / l, y / l, 0]; };
    const start = Math.max(0, sharp.indexOf(true));
    for (let k = 0; k < n;) {
      face(() => {
        do {
          const i = (start + k) % n, [x0, y0] = at(i), [x1, y1] = at(i + 1), n0 = sharp[i] ? out[i] : ease(i), n1 = sharp[(i + 1) % n] ? out[i] : ease(i + 1);
          tri([x0, y0, bot], [x1, y1, bot], [x1, y1, top], n0, n1, n1);
          tri([x0, y0, bot], [x1, y1, top], [x0, y0, top], n0, n1, n0);
          edges.push(x0, y0, top, x1, y1, top, x0, y0, bot, x1, y1, bot);
          if (sharp[i]) edges.push(x0, y0, top, x0, y0, bot);
          k++;
        } while (k < n && !sharp[(start + k) % n]);
      });
    }
  }
  // a line that closes nothing stays drawn, on the top face
  for (const p of open) for (let i = 0; i + 1 < p.length; i++) edges.push(p[i][0], p[i][1], top, p[i + 1][0], p[i + 1][1], top);
  return { positions: new Float32Array(pos), normals: new Float32Array(nrm), faces, edges: new Float32Array(edges), outlines: shapes.length, open: open.length, tangled: crossed(shapes) };
}

const SMOOTH = Math.cos(25 * Math.PI / 180);   // a corner sharper than this is an edge, as on any mesh (view.js creaseEdges)
const area = (p) => { let a = 0; for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += p[j][0] * p[i][1] - p[i][0] * p[j][1]; return a / 2; };
const boxOf = (p) => p.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
/** Is outline p inside outline o? Most of its corners say so: one that sits on o could say either. */
function within(p, o) {
  let yes = 0, n = 0;
  for (let k = 0; k < p.length; k += Math.max(1, Math.floor(p.length / 9))) {
    const q = p[(k + 1) % p.length], x = (p[k][0] + q[0]) / 2, y = (p[k][1] + q[1]) / 2;   // a side's middle, clear of shared corners
    let c = false;
    for (let i = 0, j = o.length - 1; i < o.length; j = i++) if ((o[i][1] > y) !== (o[j][1] > y) && x < (o[j][0] - o[i][0]) * (y - o[i][1]) / (o[j][1] - o[i][1]) + o[i][0]) c = !c;
    n++; if (c) yes++;
  }
  return yes * 2 > n;
}
/** How many outlines cross themselves or another one: each side against those in the same squares of a grid. */
function crossed(shapes) {
  const sides = shapes.flatMap((s) => s.pts.map((p, i) => [p, s.pts[(i + 1) % s.pts.length], s])), bad = new Set(), grid = new Map();
  const all = shapes.map((s) => s.box).reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
  const cell = Math.max(all[2] - all[0], all[3] - all[1]) / Math.max(1, Math.min(400, Math.sqrt(sides.length)));
  const turn = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  for (const [a, b, s] of sides) {
    const box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])].map((v, i) => Math.floor((v - all[i % 2]) / cell));
    for (let x = box[0]; x <= box[2]; x++) for (let y = box[1]; y <= box[3]; y++) {
      const k = x * 1e4 + y, here = grid.get(k) ?? grid.set(k, []).get(k);
      for (const [c, d, o] of here) if (!(bad.has(s) && bad.has(o)) && turn(a, b, c) * turn(a, b, d) < -1e-9 && turn(c, d, a) * turn(c, d, b) < -1e-9) { bad.add(s); bad.add(o); }
      here.push([a, b, s]);
    }
  }
  return bad.size;
}
/** A loop that passes through one of its own corners again (two shapes touching there) as the loops it is made of. */
function apart(pts) {
  const out = [], path = [], at = new Map();
  for (const p of pts) {
    if (at.has(p)) { const loop = path.splice(at.get(p)); for (const q of loop) at.delete(q); out.push(loop); }
    at.set(p, path.length); path.push(p);
  }
  return [...out, path].filter((l) => l.length > 2);
}
/** Without the points that lie on a straight run: the triangles skip them, and a side with a point its face lacks is a crack. */
function straighten(pts) {
  const out = [];
  const on = (a, p, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy); return l < 1e-9 || Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / l < 1e-4; };
  pts.forEach((p, i) => { if (!on(out.at(-1) ?? pts.at(-1), p, pts[(i + 1) % pts.length])) out.push(p); });
  return out;
}

/** Segments → paths: chains from loose ends first, then the loops that are left. Ends within 0.01 mm meet. */
export function chain(segs, tol = 0.01) {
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
