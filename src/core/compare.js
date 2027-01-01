/**
 * COMPARE: what changed between two revisions of a model, body by body.
 *
 * Both revisions come in as triangles, and two exports of one part need not share a tessellation, so no body is
 * known by its vertices or its triangle count. It is known by what its surface measures: volume, area, where it
 * sits (the centroid and the box) and how it lies (its second moments). Two bodies with the same measures are the
 * same body.
 *
 * The page imports this file too (web/compare.js, served at core/compare.js): no imports, no node.
 *
 * The list's shape follows angel291592/caddiff (Apache-2.0); no code of it is here.
 */

/**
 * How far two measures may sit apart and still be the same.
 *
 * Two meshes of one body agree triangle for triangle when both files came out of one exporter at one setting, and
 * then these numbers are all there is: what float32 coordinates and a STEP round trip cost. When they are not the
 * same mesh, each brings its own error: its facets cut the corners off its round faces, by an amount the mesh
 * itself shows (measureBody: sag, dVolume, dArea). That error, times `facets`, is added to the tolerance. So the
 * same STEP meshed fine and coarse comes back with nothing changed (test/compare.test.js holds that on the
 * fixtures, at deflections of 0.0002 and 0.004 of the model's size; the app's is 0.0008), while a flat-sided part
 * keeps the fine tolerance whatever its mesh.
 * A change smaller than this is not seen: a ⌀1 mm hole through a 100 × 100 × 5 plate moves its volume by 0.8 of
 * `volume`, and is caught by its area.
 *
 * Where it still reads "changed" for the same model at two deflections (11 of 922 bodies in two samples of STEP assemblies, at
 * 0.0002 against 0.004; none of 550 at 0.0008 against 0.00088): a flat sheet with a curved outline, which has no
 * round face to read the error from, and a mesh too coarse to follow its surface (a face the mesher dropped).
 * ponytail: the outline's own turning would cover the sheet, at the cost of an edge map for every body.
 */
export const TOL = {
  volume: 1e-4,    // of the larger volume
  area: 1e-4,      // of the larger area
  length: 5e-5,    // of the body's diagonal: its centroid, its box and its spread along each principal axis
  mm: 0.001,       // and never finer than this, in mm
  lie: 1e-3,       // of its second moments: the same shape in the same place, turned (about 0.06° on a long part)
  facets: 3,       // times the two meshes' own estimated error, when they are not the same mesh
  overlap: 0.5,    // two leftover bodies whose boxes share this much (intersection over union) are one body, changed
};

const UNNAMED = /^(body \d+)?$/;   // the importer's own "body 7" says where a solid came in the file, not what it is

/** An imported model ({positions, indices, bodies: [{first, count, name, path}], faces}, as importCadFile returns it) as bodies to compare. */
export function bodiesOf(model) {
  const bodies = model.bodies?.length ? model.bodies : [{ first: 0, count: model.indices.length / 3, name: '' }];
  const faces = model.faces ?? [];
  let f = 0;
  return bodies.map((b) => {
    let n = 0;
    while (f < faces.length && faces[f].first < b.first) f++;
    for (; f < faces.length && faces[f].first < b.first + b.count; f++) n++;
    return { name: b.name, path: b.path ?? [], positions: model.positions, normals: model.normals ?? null, indices: model.indices.subarray(b.first * 3, (b.first + b.count) * 3), faces: n || null };
  });
}

/** Eigenvalues (largest first) and unit eigenvectors of a symmetric 3×3 [xx, yy, zz, xy, xz, yz]: Jacobi turns. */
function eigen([xx, yy, zz, xy, xz, yz]) {
  const a = [[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]], v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 24; sweep++) {
    if (Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]) < 1e-14 * (Math.abs(a[0][0]) + Math.abs(a[1][1]) + Math.abs(a[2][2]) + 1e-300)) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (!a[p][q]) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]), t = Math.sign(th || 1) / (Math.abs(th) + Math.hypot(th, 1)), c = 1 / Math.hypot(t, 1), s = t * c;
      for (let k = 0; k < 3; k++) { const kp = a[k][p], kq = a[k][q]; a[k][p] = c * kp - s * kq; a[k][q] = s * kp + c * kq; }
      for (let k = 0; k < 3; k++) { const pk = a[p][k], qk = a[q][k]; a[p][k] = c * pk - s * qk; a[q][k] = s * pk + c * qk; }
      for (let k = 0; k < 3; k++) { const kp = v[k][p], kq = v[k][q]; v[k][p] = c * kp - s * kq; v[k][q] = s * kp + c * kq; }
    }
  }
  const e = [0, 1, 2].map((i) => ({ value: a[i][i], axis: [v[0][i], v[1][i], v[2][i]] })).sort((m, n) => n.value - m.value);
  const [x, y, z] = e.map((m) => m.axis);   // a right-handed set, so one set turns onto another without a mirror
  if (x[0] * (y[1] * z[2] - y[2] * z[1]) - x[1] * (y[0] * z[2] - y[2] * z[0]) + x[2] * (y[0] * z[1] - y[1] * z[0]) < 0) e[2].axis = z.map((c) => -c);
  return e;
}

/**
 * What one body measures, in the file's own frame and units (mm):
 *   volume, area; box [minx, miny, minz, maxx, maxy, maxz]; at: the centroid of its surface;
 *   spread: the RMS reach of its surface along its three principal axes, longest first, and axes: those axes;
 *   cov: the second moments themselves (per unit area), which turn when the body turns;
 *   lean: from the surface's centroid to the solid's. It turns with the body, and tells a part from itself flipped;
 *   tris, and how far these facets may sit from the round faces they stand for: `sag` mm at the worst facet,
 *   `dVolume` mm³ and `dArea` mm² over all of them.
 * The facets' error is read from `normals`, the surface's own normal at each vertex (the importer has them; a
 * flat face's are all one, so it has none). An edge e whose ends' normals differ by Δn is a chord sitting |e·Δn|/8
 * inside its arc; a facet stands off its surface by a third of its three chords' depths together, on average (exact
 * where the curvature is even), is shorter than the arc by Δn²/24 of itself, and the flat face past a chord (a
 * cylinder's end) is short a sliver ⅔ of the chord's depth.
 * Without normals a mesh is taken as it stands: sag, dVolume and dArea are 0.
 */
export function measureBody({ positions: p, indices: ix = null, normals: nr = null }) {
  const n = ix ? ix.length : p.length / 3, at = (i) => 3 * (ix ? ix[i] : i);
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let k = 0, o = at(i); k < 3; k++) { const v = p[o + k]; if (v < box[k]) box[k] = v; if (v > box[k + 3]) box[k + 3] = v; }
  if (!n) return { volume: 0, area: 0, box: [0, 0, 0, 0, 0, 0], at: [0, 0, 0], spread: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], cov: [0, 0, 0, 0, 0, 0], lean: [0, 0, 0], diag: 0, tris: 0, sag: 0, dVolume: 0, dArea: 0 };
  const diag = Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]);
  // Everything is summed about the box's centre: the same point in any tessellation, and near the numbers it sums.
  const o = [0, 1, 2].map((k) => (box[k] + box[k + 3]) / 2);
  let volume = 0, area = 0, sag = 0, dVolume = 0, dArea = 0;
  const vc = [0, 0, 0], ac = [0, 0, 0], m = [0, 0, 0, 0, 0, 0];   // m: xx yy zz xy xz yz
  for (let t = 0; t < n; t += 3) {
    const A = at(t), B = at(t + 1), C = at(t + 2);
    const ax = p[A] - o[0], ay = p[A + 1] - o[1], az = p[A + 2] - o[2];
    const bx = p[B] - o[0], by = p[B + 1] - o[1], bz = p[B + 2] - o[2];
    const cx = p[C] - o[0], cy = p[C + 1] - o[1], cz = p[C + 2] - o[2];
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay), ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az), nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const da = Math.hypot(nx, ny, nz) / 2, dv = (ax * nx + ay * ny + az * nz) / 6;   // the triangle, and the tetrahedron it makes with the centre
    const sx = ax + bx + cx, sy = ay + by + cy, sz = az + bz + cz;
    volume += dv; area += da;
    vc[0] += dv * sx / 4; vc[1] += dv * sy / 4; vc[2] += dv * sz / 4;
    ac[0] += da * sx / 3; ac[1] += da * sy / 3; ac[2] += da * sz / 3;
    const w = da / 12;   // ∫ x·y over a triangle = area/12 · (Σ xᵢyᵢ + Σxᵢ · Σyᵢ)
    m[0] += w * (ax * ax + bx * bx + cx * cx + sx * sx); m[1] += w * (ay * ay + by * by + cy * cy + sy * sy); m[2] += w * (az * az + bz * bz + cz * cz + sz * sz);
    m[3] += w * (ax * ay + bx * by + cx * cy + sx * sy); m[4] += w * (ax * az + bx * bz + cx * cz + sx * sz); m[5] += w * (ay * az + by * bz + cy * cz + sy * sz);
    if (!nr) continue;
    let deep = 0, turn2 = 0;
    for (const [U, V] of [[A, B], [B, C], [C, A]]) {
      const ux = nr[V] - nr[U], uy = nr[V + 1] - nr[U + 1], uz = nr[V + 2] - nr[U + 2], t2 = ux * ux + uy * uy + uz * uz;
      if (!(t2 > 1e-12)) continue;
      const across = Math.abs((p[V] - p[U]) * ux + (p[V + 1] - p[U + 1]) * uy + (p[V + 2] - p[U + 2]) * uz);
      deep += across / 8; turn2 = Math.max(turn2, t2); sag = Math.max(sag, across / 8);
      dArea += across * across / (12 * Math.sqrt(t2));
    }
    dVolume += da * deep / 3; dArea += da * turn2 / 24;
  }
  const flat = !(area > 0), c = flat ? [0, 0, 0] : ac.map((v) => v / area);
  const cov = flat ? [0, 0, 0, 0, 0, 0] : [m[0] / area - c[0] * c[0], m[1] / area - c[1] * c[1], m[2] / area - c[2] * c[2], m[3] / area - c[0] * c[1], m[4] / area - c[0] * c[2], m[5] / area - c[1] * c[2]];
  const e = eigen(cov);
  // An open surface (a sheet, a mesh with a hole) has no inside: its "volume" is small beside area × size and means nothing.
  const solid = Math.abs(volume) > 1e-6 * area * diag;
  return {
    volume: Math.abs(volume), area, box, diag, tris: n / 3, sag, dVolume, dArea,
    at: c.map((v, k) => v + o[k]),
    spread: e.map((x) => Math.sqrt(Math.max(0, x.value))), axes: e.map((x) => x.axis), cov,
    lean: solid ? vc.map((v, k) => v / volume - c[k]) : [0, 0, 0],
  };
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const near = (a, b, tol) => a.every((v, k) => Math.abs(v - b[k]) <= tol);
// What the two meshes' own facets may account for: nothing when they are one mesh, triangle for triangle (as many
// triangles, cutting the same corners: a count alone is not enough, two meshings of a small part can share it).
const oneMesh = (a, b) => a.tris === b.tris && Math.abs(a.sag - b.sag) <= 1e-4 * Math.max(a.sag, b.sag) && Math.abs(a.dVolume - b.dVolume) <= 1e-4 * Math.max(a.dVolume, b.dVolume);
const rough = (a, b, tol, what) => (oneMesh(a, b) ? 0 : tol.facets * (a[what] + b[what]));
// The volume a float32 coordinate's own rounding may move: one step of the number at the body's farthest coordinate, over
// its whole surface. Nothing on an ordinary part; on a pad 10 µm thick 50 mm from the origin it is more than `volume` allows,
// and the same pad placed by two routes (written out by the server, or the first copy carried to its place by the page) differs by it.
const grain = (a, b) => 2 ** -23 * Math.max(...a.box.map(Math.abs), ...b.box.map(Math.abs)) * Math.max(a.area, b.area);
const reach = (a, b, tol) => Math.max(tol.mm, tol.length * Math.max(a.diag, b.diag)) + rough(a, b, tol, 'sag');   // mm two lengths of these bodies may differ by

/** The same shape, wherever it sits and however it lies. */
export function sameShape(a, b, tol = TOL) {
  return Math.abs(a.volume - b.volume) <= tol.volume * Math.max(a.volume, b.volume) + rough(a, b, tol, 'dVolume') + grain(a, b)
    && Math.abs(a.area - b.area) <= tol.area * Math.max(a.area, b.area) + rough(a, b, tol, 'dArea')
    && near(a.spread, b.spread, reach(a, b, tol));
}
/** In the same place, lying the same way. */
export function samePlace(a, b, tol = TOL) {
  const r = reach(a, b, tol), s = Math.max(a.spread[0], b.spread[0]);
  return near(a.at, b.at, r) && near(a.box, b.box, r) && near(a.lean, b.lean, r) && near(a.cov, b.cov, tol.lie * s * s + 2 * s * rough(a, b, tol, 'sag'));
}

/**
 * Degrees the body turned between a and b (the same shape), or null when its own symmetry hides the turn: a ball,
 * a cube, and a rod turned about its own axis all measure the same before and after.
 * The principal axes give the turn up to a flip about each of them; `lean` picks the flip when the body has one
 * (it is not the same mirrored), and the smallest turn is taken when it has not.
 */
export function turnBetween(a, b, tol = TOL) {
  const r = reach(a, b, tol), gap = (i, j) => Math.abs(a.spread[i] - a.spread[j]) > 4 * r;
  const deg = (c) => +(Math.acos(Math.min(1, Math.max(-1, c))) * 180 / Math.PI).toFixed(2);
  const leans = len(a.lean) > 2 * r && len(b.lean) > 2 * r;
  const along = (u, w) => {   // between one axis before and after: the lean says which way each points, when it leans along it at all
    const c = dot(u, w), la = dot(a.lean, u), lb = dot(b.lean, w);
    return deg(Math.abs(la) > r && Math.abs(lb) > r ? c * Math.sign(la * lb) : Math.abs(c));
  };
  if (gap(0, 1) && gap(1, 2)) {
    // R = F·S·Eᵀ for the four ways S to point two of the axes back: the one that carries a's lean onto b's
    let best = null;
    for (const s of [[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]]) {
      const trace = [0, 1, 2].reduce((t, k) => t + s[k] * dot(a.axes[k], b.axes[k]), 0);   // tr(F·S·Eᵀ), axes as columns
      const carried = leans ? [0, 1, 2].reduce((t, k) => t + s[k] * dot(a.lean, a.axes[k]) * dot(b.lean, b.axes[k]), 0) / (len(a.lean) * len(b.lean)) : 0;
      const fit = Math.round(carried * 50) * 10 + trace;   // the lean first; where it cannot tell two apart, the smaller turn
      if (!best || fit > best.fit) best = { fit, trace };
    }
    return deg((best.trace - 1) / 2);
  }
  if (gap(0, 1)) return along(a.axes[0], b.axes[0]);   // a rod: its long axis
  if (gap(1, 2)) return along(a.axes[2], b.axes[2]);   // a disc: its thin axis
  return leans ? deg(dot(a.lean, b.lean) / (len(a.lean) * len(b.lean))) : null;
}

const r3 = (v) => +v.toFixed(3) || 0;   // no -0
const boxOverlap = (a, b) => {
  let inter = 1, va = 1, vb = 1;
  for (let k = 0; k < 3; k++) {
    const pad = 1e-6;   // a flat body has a box of no volume
    inter *= Math.max(0, Math.min(a[k + 3], b[k + 3]) - Math.max(a[k], b[k]) + pad); va *= a[k + 3] - a[k] + pad; vb *= b[k + 3] - b[k] + pad;
  }
  return inter / (va + vb - inter);
};

/**
 * Compare two revisions. `olds` and `news` are bodies: {name, path?, positions, indices?, faces?} (bodiesOf makes
 * them from an import; `faces` is the count of B-rep faces, when the file has them). A body with no `positions` is
 * taken as measured already ({name, faces?, ...measureBody(b)}): delta.js keeps an edit's "before" that way, not its mesh.
 *
 * Bodies are paired in this order, each pass taking the nearest pairs first from what the last left:
 *   1. the same name, shape and place                    → unchanged
 *   2. the same shape and place under another name       → renamed
 *   3. the same name and shape, somewhere else           → moved
 *   4. the same shape somewhere else, another name       → moved (and `was`, its old name)
 *   5. the same name, another shape                      → changed
 *   6. what is left, where two boxes mostly overlap, or each file is one body → changed
 * and the rest is removed (only in old) or added (only in new). A name the importer made up ("body 3") is no name:
 * such a body is paired by its shape alone, and is never "renamed".
 *
 * Returns { same, bodies: {old, new}, counts: {unchanged, renamed, moved, changed, added, removed}, changes, tolerances }.
 * Each change has `change`, `name` and the body's place in its file's list (`old`, `new`: 0-based), then
 *   moved:   by [dx, dy, dz] mm, distance mm, turned ° (null: the body's symmetry hides it)
 *   changed: volume {old, new, delta, percent} mm³, box {old, new, delta} as [minx, miny, minz, maxx, maxy, maxz] mm, faces {old, new} when they differ
 *   renamed: was
 *   added, removed: volume, box
 */
export function compareBodies(olds, news, tol = TOL) {
  const measured = (b) => ({ ...(b.positions ? measureBody(b) : b), name: b.name ?? '', path: (b.path ?? []).join('/'), faces: b.faces ?? null });
  const O = olds.map(measured), N = news.map(measured);
  const named = (b) => !UNNAMED.test(b.name);
  const freeO = new Set(O.keys()), freeN = new Set(N.keys()), pairs = [];

  const byName = new Map();
  N.forEach((b, j) => { if (named(b)) byName.set(b.name, [...(byName.get(b.name) ?? []), j]); });
  const byVolume = [...N.keys()].sort((i, j) => N[i].volume - N[j].volume);
  const sameName = (a) => (named(a) ? byName.get(a.name) ?? [] : []);
  const sameVolume = (a) => {   // every new body whose volume could be a's: a window of the sorted list (a fifth either way covers any mesh's error; sameShape decides)
    let lo = 0, hi = byVolume.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (N[byVolume[mid]].volume < a.volume * 0.8) lo = mid + 1; else hi = mid; }
    const out = [];
    for (let k = lo; k < byVolume.length && N[byVolume[k]].volume <= a.volume * 1.25; k++) out.push(byVolume[k]);
    return out;
  };
  // ponytail: nearest first, each old body offered its 8 nearest. A whole assembly shifted as one, full of identical
  // screws, can pair a screw with its neighbour's new place (both still read "moved"); find the common shift first if that bites.
  const pass = (kind, candidates, ok) => {
    const found = [];
    for (const i of freeO) {
      const mine = [];
      for (const j of candidates(O[i])) if (freeN.has(j) && ok(O[i], N[j])) mine.push([len(sub(O[i].at, N[j].at)) + (O[i].path === N[j].path ? 0 : 1e-6), i, j]);
      found.push(...mine.sort((a, b) => a[0] - b[0]).slice(0, 8));
    }
    for (const [, i, j] of found.sort((a, b) => a[0] - b[0])) if (freeO.has(i) && freeN.has(j)) { freeO.delete(i); freeN.delete(j); pairs.push({ kind, i, j }); }
  };
  const shape = (a, b) => sameShape(a, b, tol), still = (a, b) => shape(a, b) && samePlace(a, b, tol);
  pass('unchanged', sameName, still);
  pass('renamed', sameVolume, still);
  pass('moved', sameName, shape);
  pass('moved', sameVolume, shape);
  pass('changed', sameName, () => true);
  if (O.length === 1 && N.length === 1) pass('changed', () => [0], () => true);
  // ponytail: every leftover against every leftover. Two unrelated files of thousands of bodies skip this and read all removed, all added.
  else if (freeO.size * freeN.size <= 4e6) pass('changed', () => freeN, (a, b) => boxOverlap(a.box, b.box) >= tol.overlap);

  const counts = { unchanged: 0, renamed: 0, moved: 0, changed: 0, added: 0, removed: 0 }, changes = [];
  const where = (b) => (b.path ? { path: b.path } : {});
  const alone = (b) => ({ volume: r3(b.volume), box: b.box.map(r3) });
  for (const { kind, i, j } of pairs.sort((a, b) => a.j - b.j)) {
    const a = O[i], b = N[j], was = named(a) && named(b) && a.name !== b.name ? { was: a.name } : {};
    const change = kind === 'renamed' && !was.was ? 'unchanged' : kind;
    counts[change]++;
    if (change === 'unchanged') continue;
    const e = { change, name: b.name, ...where(b), ...was, old: i, new: j };
    if (change === 'moved') { const by = sub(b.at, a.at); Object.assign(e, { by: by.map(r3), distance: r3(len(by)), turned: turnBetween(a, b, tol) }); }
    if (change === 'changed') {
      e.volume = { old: r3(a.volume), new: r3(b.volume), delta: r3(b.volume - a.volume), percent: a.volume ? +(100 * (b.volume - a.volume) / a.volume).toFixed(2) : null };
      e.box = { old: a.box.map(r3), new: b.box.map(r3), delta: b.box.map((v, k) => r3(v - a.box[k])) };
      if (a.faces != null && b.faces != null && a.faces !== b.faces) e.faces = { old: a.faces, new: b.faces };
    }
    changes.push(e);
  }
  for (const j of freeN) { counts.added++; changes.push({ change: 'added', name: N[j].name, ...where(N[j]), new: j, ...alone(N[j]) }); }
  for (const i of freeO) { counts.removed++; changes.push({ change: 'removed', name: O[i].name, ...where(O[i]), old: i, ...alone(O[i]) }); }
  return { same: !changes.length, bodies: { old: O.length, new: N.length }, counts, changes, tolerances: tol };
}
