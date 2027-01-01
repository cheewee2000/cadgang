import * as THREE from 'three';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { cylinderFit } from './measure.js';
import { atRest, restBox } from './cadbuf.js';   // a repeated part's geometry is the first one's: read at rest, it is this part's own

/**
 * Explode vectors. radialOffsets is the instant default: out from the assembly centre.
 * explodeOffsets solves, per body, against the bodies at least as big as it (a part sits in or on
 * something bigger, never the other way round):
 *   - coaxial with a cylinder of another body (a pin in a bore, a bearing in a housing): along the
 *     shared axis, out of the freer end, riding on that body
 *   - touching walls on both sides of an axis with one axis fully open: a channel, slide along it
 *   - touching another body on a plane: away from it, perpendicular (sandwiched: along the stack)
 *   - the radial path blocked within the part's own size: a pocket, out by the clearest axis
 *   - otherwise radial
 * then a second pass turns any vector whose travel would run into a body that is not moving out
 * of its way onto the clearest of the candidates. Sets body.userData.offset, .parent and .stage.
 *
 * Joints say how the parts are assembled, and win over what the shapes suggest. `hints` maps a body to
 * { type, axis, origin, parent } from its joint (axis and origin in the same frame as the geometry, parent a body or null):
 *   - screw / slider / cylindrical: out along the joint axis, the end with more room, and no other way
 *   - ball: out of the open side of its socket (the directions from its pivot with nothing in the way)
 *   - fixed to a parent: no travel of its own, it goes where its parent goes
 *   - any joint with a parent: the body rides on that parent
 * Then each part gets a stage: a part waits for whatever stands in its way at rest, so the slider takes the
 * outer parts off first and the ones under them after. Parts with a clear path are all stage 0.
 * Cost is one cylinder fit per B-rep face and a dozen rays per body: run it on load for small
 * files, behind a button for large ones.
 */
const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map((d) => new THREE.Vector3(...d));
const axisOf = (d) => (Math.abs(d.x) > 0.5 ? 0 : Math.abs(d.y) > 0.5 ? 1 : 2);

export function radialOffsets(bodies, centre) {
  for (const m of bodies) {
    m.userData.stage = 0;
    m.geometry.computeBoundingBox();
    m.userData.offset = restBox(m).getCenter(new THREE.Vector3()).sub(centre);
    m.userData.parent = null;
  }
}

/** The cylinders among a body's B-rep faces: axis, centre c, radius, span, and how far each way along the axis from c (t0, t1). */
export function cylinders(m) {
  const faces = m.userData.faces; if (!faces) return [];
  const pos = m.geometry.getAttribute('position'), idx = m.geometry.index?.array, rest = atRest(m);
  const out = [];
  for (const f of faces) {
    if (f.count < 6) continue;
    const tris = [], centroid = new THREE.Vector3(), tmp = new THREE.Vector3(); let area = 0;
    for (let t = f.first; t < f.first + f.count; t++) {
      const v = (k) => rest(new THREE.Vector3().fromBufferAttribute(pos, idx ? idx[3 * t + k] : 3 * t + k));
      const tri = new THREE.Triangle(v(0), v(1), v(2)); const a = tri.getArea(); if (!a) continue;
      tris.push(tri); area += a; centroid.addScaledVector(tri.getMidpoint(tmp), a);
    }
    if (tris.length < 6) continue;
    centroid.divideScalar(area);
    const n0 = tris[0].getNormal(new THREE.Vector3());
    if (tris.every((t) => t.getNormal(tmp).dot(n0) > 0.9998)) continue;   // planar
    // Fitted about the face's own centroid: the fit squares its numbers, and a 1 mm pin 100 mm from the origin came out
    // a cylinder or not, and with another axis, by the last bit of its vertices.
    for (const t of tris) { t.a.sub(centroid); t.b.sub(centroid); t.c.sub(centroid); }
    const c = cylinderFit(tris, ZERO);
    if (!c || c.span <= Math.PI / 3) continue;
    c.c.add(centroid); c.p.add(centroid);   // t0 and t1 stay measured from c, along the axis
    out.push(c);
  }
  return out;
}

const AXIAL = new Set(['screw', 'slider', 'cylindrical']), ZERO = new THREE.Vector3();

export function explodeOffsets(bodies, centre, hints) { for (const _ of explodeSteps(bodies, centre, hints)); }

/** The same solve a step at a time: a body's fits, its tree, its rule, its way out in a round. A page runs a few
 *  milliseconds of it a frame and stays live while a big assembly is worked out. The bodies are written only by the last step. */
export function* explodeSteps(bodies, centre, hints = new Map()) {
  const pick = function* (list, keep) { const out = []; for (const P of list) { if (keep(P)) out.push(P); yield; } return out; };   // list.filter(keep), a step a part
  const ray = new THREE.Raycaster(), ix = new Map(bodies.map((m, i) => [m, i]));   // a body's place in the list: looked up in every loop below
  // TIES. The same part comes with its numbers a float32 step apart (a repeat drawn from the first one's geometry, or
  // written out in its own place; two exports of one design), and a solve that let that step choose between two equal
  // gaps or two equal sizes sent the part somewhere else. Within `fuzz` (a couple of dozen such steps at the model's reach:
  // a quarter of it still let the step decide on a real assembly, twice it read 0.1 mm as nothing 30 m from the origin) two
  // lengths are the same length, and what then decides does not round: the order of the bodies, or the rule's next test.
  const fuzz = 2e-6 * bodies.reduce((far, m) => { const b = restBox(m); return Math.max(far, ...b.min.toArray().map(Math.abs), ...b.max.toArray().map(Math.abs)); }, 0);
  const info = [];
  for (const m of bodies) {
    yield;
    m.geometry.computeBoundingBox();
    const b = restBox(m);
    const half = b.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    // Surface sample: a triangle's midpoint and its outward normal. Probes only cast from faces that lead the
    // travel; a face swept along its own plane (a bore wall sliding on its pin) is not in the way of anything.
    // ponytail: sample by triangle stride — dense fillets get more probes than flat faces; a thin flange with
    // two triangles may get none
    const pos = m.geometry.getAttribute('position'), idx = m.geometry.index?.array, nTri = (idx ? idx.length : pos.count) / 3, rest = atRest(m);
    const step = Math.max(1, Math.floor(nTri / 64)), pts = [], tri = new THREE.Triangle();
    for (let t = 0; t < nTri; t += step) {
      const v = (k) => rest(new THREE.Vector3().fromBufferAttribute(pos, idx ? idx[3 * t + k] : 3 * t + k));
      tri.set(v(0), v(1), v(2));
      const n = tri.getNormal(new THREE.Vector3()); if (!n.lengthSq()) continue;
      if (2 * tri.getArea() <= fuzz * Math.max(tri.a.distanceTo(tri.b), tri.b.distanceTo(tri.c), tri.c.distanceTo(tri.a))) continue;   // a sliver no thicker than the rounding: which way it faces is noise
      pts.push({ p: tri.getMidpoint(new THREE.Vector3()), n });
    }
    info.push({ c: b.getCenter(new THREE.Vector3()), half, r: half.length(), cyl: cylinders(m), pts });
  }
  // Rays test front faces only, whatever material the viewer draws the bodies with (double-sided
  // shading would make every wall hit from both sides): probe meshes over the same geometry.
  // A BVH per body (indirect: the index, and so the B-rep face ranges, stay as they are). Without one every ray
  // walked every triangle: a 200k-triangle STL opened with a 90-part STEP took over three minutes.
  // Built fresh each solve: a turn of the model rewrites the geometry, and a kept tree would answer for the old pose.
  // (The viewer keeps one per body for its own rays and drops it on a turn, so one that is there is current.)
  const made = bodies.filter((m) => !m.geometry.boundsTree);
  for (const m of made) { m.geometry.boundsTree ??= new MeshBVH(m.geometry, { indirect: true }); yield; }   // once for the repeated parts that share it
  // A repeated part's probe stands where the part does: the rays, and the points they hit, are in the model's frame either way.
  const probeOf = (m, mat) => { const p = Object.assign(new THREE.Mesh(m.geometry, mat), { raycast: acceleratedRaycast, body: m }), H = m.userData.home; if (H) { p.matrixAutoUpdate = false; p.matrix.copy(H); p.matrixWorld.copy(H); } return p; };
  const probe = bodies.map((m) => probeOf(m));
  const extOf = (half, v) => Math.abs(v.x) * half.x + Math.abs(v.y) * half.y + Math.abs(v.z) * half.z;   // half-extent along unit v
  // Probe body i's travel along d: a ray from each of its sampled surface points, front faces only, the
  // nearest hit as the gap to the first thing it would run into. One ray from the centre saw through
  // every hole on the axis — a screw's threaded its own standoff and the shell's clearance hole and called
  // "down" free where the head lands on the standoff. Origins start a hair behind the surface so a face
  // resting on another registers as a touch, not a miss.
  // skip(h): hits to look past (the lip of a hole whose pin is bigger than it)
  // lead: how square a face must face d to probe (flat faces only: 0.9)
  // Can no ray along d from inside body i's box reach body j's box? j wholly behind i, or the two boxes apart on an
  // axis square to d (each world axis with its part along d taken off). Exact: every probe starts inside i's box.
  const WORLD = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)], rel = new THREE.Vector3(), u = new THREE.Vector3();
  const outOfReach = (i, j, d, pad) => {
    const A = info[i], B = info[j];
    rel.subVectors(B.c, A.c);
    if (rel.dot(d) + extOf(B.half, d) < -extOf(A.half, d) - pad) return true;
    for (const e of WORLD) {
      u.copy(e).addScaledVector(d, -e.dot(d)); if (u.lengthSq() < 1e-12) continue;
      u.normalize();
      if (Math.abs(rel.dot(u)) > extOf(A.half, u) + extOf(B.half, u) + pad) return true;
    }
    return false;
  };
  const hitFrom = (i, d, among, skip, lead = 0.3) => {
    d = d.clone().normalize();
    const { c, r, pts } = info[i], eps = 1e-3 * r;
    // 2.2 million rays on a 168-body assembly, most of them at bodies the part could never reach: those are not cast
    const meshes = []; for (const b of among) { const j = ix.get(b); if (!outOfReach(i, j, d, 4 * eps)) meshes.push(probe[j]); }
    if (!meshes.length) return null;
    let min = Infinity; const near = [];
    for (const { p, n } of pts) {
      if (n.dot(d) < lead) continue;   // not a leading face
      // a hair behind the surface along the travel, and a hair inward: a point on a neighbour's edge must not
      // graze its side face (a lid's rim ran along the box's side and read as "walled")
      const o = p.clone().addScaledVector(d, -eps); if (o.distanceToSquared(c) > eps * eps) o.add(c.clone().sub(o).setLength(eps));
      ray.set(o, d);
      let first = Infinity;   // this ray's first hit, and any other body's surface lying on it
      for (const h of ray.intersectObjects(meshes, false)) {
        if (h.distance > Math.min(first, min) + fuzz) break;
        if (skip && skip(h)) continue;
        first = Math.min(first, h.distance); min = Math.min(min, h.distance); near.push(h);
      }
      ray.far = min + fuzz;   // only a hit as near can count: the rays after it look no further
    }
    ray.far = Infinity;
    if (min === Infinity) return null;
    // the nearest; of several as near (a part resting on two bodies at once), the first in the list of bodies
    let object = null; for (const h of near) if (h.distance <= min + fuzz && !(ix.get(object) < ix.get(h.object.body))) object = h.object.body;
    return { gap: Math.max(0, min - eps), object };
  };
  // Contact probes, double-sided: an outward ray from just under a face meets a back face first when that face sits
  // inside another body (a head in its countersink, a thread in its tap drill), a front face within a touch when it rests on one.
  const probe2 = bodies.map((m) => probeOf(m, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })));
  // The body a pin's shoulder bears on as it leaves along d: its faces looking back (n·d < -0.3) that rest on or sit in a
  // body other than the housing. A screw rides the lid under its head, not the standoff it threads into — riding the
  // standoff, which leaves the other way, it would sink with the board instead of coming out of the lid.
  const bearing = (i, d, housing) => {
    const { r, pts } = info[i], eps = 1e-3 * r; let best = -1;
    for (const { p, n } of pts) {
      if (n.dot(d) > -0.3) continue;
      ray.set(p.clone().addScaledVector(n, -eps), n);
      const h = ray.intersectObjects(probe2, false).find((h) => h.object !== probe2[i]);
      if (!h) continue;
      const j = probe2.indexOf(h.object);
      const H = bodies[j].userData.home, fn = H ? h.face.normal.clone().transformDirection(H) : h.face.normal;   // the face's normal is in its geometry's frame
      if (j === housing || (fn.dot(n) < 0 && h.distance > 0.1 * r + eps)) continue;   // a front face beyond a touch: not resting on it
      if (best < 0 || info[j].r > info[best].r + fuzz || (j < best && info[j].r >= info[best].r - fuzz)) best = j;   // the biggest; of equals, the first
    }
    return best < 0 ? null : bodies[best];
  };
  // The open side of a socket: of 96 directions from the pivot, the ones with nothing within three radii of the
  // part (its own and what is fixed to it excluded), averaged. None open: the one with the most room.
  const carriedBy = (m) => bodies.filter((b) => { for (let x = hints.get(b)?.parent, n = 0; x && n <= bodies.length; x = hints.get(x)?.parent, n++) if (x === m) return true; return false; });
  const openSide = (i, pivot) => {
    const skip = new Set([bodies[i], ...carriedBy(bodies[i])]), meshes = probe2.filter((_, j) => !skip.has(bodies[j])), reach = 3 * info[i].r;
    const sum = new THREE.Vector3(); let best = null;
    for (let k = 0; k < 96; k++) {
      const y = 1 - (2 * k + 1) / 96, rr = Math.sqrt(1 - y * y), a = k * 2.399963229728653;
      const d = new THREE.Vector3(Math.cos(a) * rr, y, Math.sin(a) * rr);
      ray.set(pivot, d);
      const gap = ray.intersectObjects(meshes, false)[0]?.distance ?? Infinity;
      if (gap > reach) sum.add(d);
      if (!best || gap > best.gap) best = { d, gap };
    }
    return sum.lengthSq() > 1e-9 ? sum.normalize() : best.d;
  };
  const plan = [];
  for (const [i, m] of bodies.entries()) { yield; plan.push((() => {
    const { c, half, r } = info[i];
    const radial = c.clone().sub(centre);
    const bigger = bodies.filter((o, j) => j !== i && info[j].r >= r - fuzz);
    const hit = (d) => hitFrom(i, d, bigger);
    const ext = (d) => extOf(half, d);
    const free = (d) => hit(d)?.gap ?? Infinity;
    const len = (d) => Math.max(Math.abs(radial.dot(d.clone().normalize())), 2 * ext(d));
    const rideOn = (o) => { const j = ix.get(o); return info[j].r > r + fuzz || j < i ? o : null; };   // no cycles: bigger, ties by order
    const P = { m, i, radial, ext, len, free, hit, cands: [], dir: null, parent: null };
    // what its joint says comes before anything the shape suggests
    const H = hints.get(m);
    if (H?.type === 'fixed' && H.parent) { P.fixed = true; return P; }   // no travel of its own: it rides its parent
    if (H?.type === 'ball') {   // out of the open side of its socket; it may still be turned onto anything clear
      P.dir = openSide(i, H.origin ?? c);
      P.cands.push(P.dir, ...DIRS);
      P.joint = true;
      return P;
    }
    if (H && AXIAL.has(H.type)) {
      const plus = H.axis.clone().normalize(), minus = plus.clone().negate(), fp = free(plus), fm = free(minus);
      const away = c.clone().sub(H.parent ? info[bodies.indexOf(H.parent)]?.c ?? centre : centre).dot(plus);   // the side of its parent it already sits on
      P.dir = fp > fm + fuzz ? plus : fm > fp + fuzz ? minus : away >= -fuzz ? plus : minus;
      P.cands.push(P.dir, P.dir.clone().negate());   // and no other way: the joint cannot move off its axis
      P.joint = true;
      return P;
    }
    // shared cylinder axes with bigger bodies: candidates first, and the rule of first resort
    for (const a of info[i].cyl) for (const j of bodies.keys()) {
      if (j === i || info[j].r < r - fuzz) continue;
      for (const b of info[j].cyl) {
        // the hole may be smaller than the pin: a thread's major in its tap drill (M8 in 7.65), a press fit
        if (Math.abs(a.axis.dot(b.axis)) < 0.999 || b.r < 0.75 * a.r - fuzz || b.r > 1.25 * a.r + fuzz) continue;
        const off = a.c.clone().sub(b.c); off.addScaledVector(b.axis, -off.dot(b.axis));
        if (off.length() > 0.02 * a.r + 1e-6) continue;   // not on the same line
        // on the line, but is it in THIS bore? the two must overlap along the axis (the facing pocket of
        // another part shares the line and touches, but does not overlap)
        // (each cylinder's ends are measured from its own centre: measured from the origin, a hair's tilt of a thin ring's
        // axis moved them by more than the ring is long)
        const flip = a.axis.dot(b.axis) < 0, at = a.c.clone().sub(b.c).dot(b.axis), a0 = at + (flip ? -a.t1 : a.t0), a1 = at + (flip ? -a.t0 : a.t1);
        if (Math.min(a1, b.t1) - Math.max(a0, b.t0) < 0.1 * (a1 - a0)) continue;
        // which end is open: ask the body that owns the bore alone (a blind pocket's floor blocks one way;
        // whatever else sits in front of the opening is moving out of the way itself)
        const plus = a.axis.clone(), minus = a.axis.clone().negate();
        // a pin bigger than its hole (a thread) is already past the lip; its teeth hitting the lip's ring is not a wall
        const lip = (h) => { const q = h.point.clone().sub(b.c); q.addScaledVector(b.axis, -q.dot(b.axis)); const rr = q.length(); return rr > 0.98 * b.r && rr < 1.05 * a.r; };
        const own = (d) => hitFrom(i, d, [bodies[j]], lip)?.gap ?? Infinity;
        const fp = own(plus), fm = own(minus);
        const tie = Math.abs(fp - fm) < 0.1 * a.r;   // blocked a hair either way (thread flanks interlocking): neither end is freer
        const d = !tie && fp > fm ? plus : !tie && fm > fp ? minus : (radial.dot(plus) >= -fuzz ? plus : minus);
        P.cands.push(plus, minus);
        if (!P.dir) {
          // its way out blocked on contact by something bigger (an SMT nut on its board): held there, it rides that
          // and lifts off it, the way a part leaves the face it sits on. A flat face on it: a countersunk head only
          // grazes its countersink, and comes out of it.
          const front = hitFrom(i, d, bigger.filter((o) => o !== bodies[j]), undefined, 0.9), held = front && front.gap <= 1e-3 * r;
          P.dir = held ? d.clone().negate() : d; P.parent = rideOn(held ? front.object : bearing(i, d, j) ?? bodies[j]); P.housing = bodies[j]; P.lip = lip;
        }
      }
    }
    // a ring on a smaller shaft (a washer under a screw head: wider than the screw, so the loop above never
    // paired them): along the shaft, out the freer end. Thin along the axis only — a standoff is not a ring.
    if (!P.dir) for (const a of info[i].cyl) {
      if (2 * ext(a.axis) > 2 * a.r) continue;
      const shaft = [...bodies.keys()].some((j) => j !== i && info[j].r < r - fuzz && info[j].cyl.some((b) => {
        if (Math.abs(a.axis.dot(b.axis)) < 0.999 || b.r < 0.75 * a.r - fuzz || b.r > 1.25 * a.r + fuzz) return false;
        const off = a.c.clone().sub(b.c); off.addScaledVector(b.axis, -off.dot(b.axis));
        if (off.length() > 0.02 * a.r + 1e-6) return false;
        const t = info[i].c.clone().sub(info[j].c).dot(a.axis);   // through it: the shaft body reaches past the ring both ways
        return Math.abs(t) + ext(a.axis) < extOf(info[j].half, a.axis) - fuzz;
      }));
      if (!shaft) continue;
      const plus = a.axis.clone(), minus = a.axis.clone().negate(), fp = free(plus), fm = free(minus);
      P.dir = fp > fm + fuzz ? plus : fm > fp + fuzz ? minus : (radial.dot(plus) >= -fuzz ? plus : minus);
      P.cands.push(plus, minus);
      break;
    }
    P.cands.push(...DIRS);
    if (P.dir) return P;
    // ponytail: one ray per direction from the centre; sample the surface if thin parts slip through
    const rays = DIRS.map((d) => { const h = hit(d); return { d, h, free: h ? h.gap : Infinity, touch: !!h && h.gap <= 0.1 * r }; });
    const touching = rays.filter((x) => x.touch);
    // walls on both sides of an axis, both of ONE body: a slot. Two different bodies either side is a stack
    // (a standoff between the board and the lid), and a stack separates along its axis, not sideways.
    const walled = [0, 1, 2].some((a) => { const w = touching.filter((x) => axisOf(x.d) === a); return w.length === 2 && w[0].h.object === w[1].h.object; });
    const open = [0, 1, 2].filter((a) => rays.filter((x) => axisOf(x.d) === a).every((x) => x.free > 2 * r));
    if (walled && open.length === 1) {
      const a = open[0];
      P.dir = new THREE.Vector3().setComponent(a, radial.getComponent(a) < -fuzz ? -1 : 1);
      P.parent = rideOn(touching[0].h.object);
      return P;
    }
    const exits = rays.filter((x) => x.free > 2 * r);
    if (walled && exits.length === 1) {   // a blind channel, or a bore the cylinder fit did not pair: out its one open end
      P.dir = exits[0].d;
      P.parent = rideOn(touching[0].h.object);
      return P;
    }
    if (touching.length) {
      const v = new THREE.Vector3();
      for (const x of touching) v.sub(x.d);
      if (v.lengthSq() === 0) { const a = axisOf(touching[0].d); v.setComponent(a, radial.getComponent(a) < -fuzz ? -1 : 1); }
      P.dir = v.normalize();
      P.parent = rideOn(touching[0].h.object);   // a part rests on what it touches and moves with it: a screw head on a lid that slides away
      P.leave = touching.find((x) => x.d.dot(P.dir) < -0.5)?.h.object;   // what it backs away from
      return P;
    }
    const block = radial.lengthSq() > 1e-12 && hit(radial);
    if (block && block.gap <= 2 * r) {
      const best = rays.reduce((a, b) => (b.free > a.free + fuzz ? b : a));
      if (best.free > 2 * r) { P.dir = best.d; P.parent = rideOn(block.object); P.radialLen = Math.max(radial.length(), 2 * r); return P; }
    }
    P.dir = radial.lengthSq() ? radial.clone().normalize() : null;   // the central body stays
    P.radialLen = radial.length(); P.fallback = true;
    return P;
  })()); }
  // A joint's parent is what a body rides on (unless that would make a loop: A on B on A).
  const planOf = new Map(plan.map((P) => [P.m, P]));
  for (const P of plan) {
    const host = hints.get(P.m)?.parent;
    if (!host || !planOf.has(host)) continue;
    let loop = false;
    for (let x = planOf.get(host), n = 0; x && n <= plan.length; x = x.parent && planOf.get(x.parent), n++) if (x === P) { loop = true; break; }
    if (!loop) P.parent = host;
  }
  for (const P of plan) P.offset = P.dir ? P.dir.clone().multiplyScalar(P.radialLen ?? P.len(P.dir)) : new THREE.Vector3();
  // A body backing away from what it rests against takes what rides on it out of that body too: a board under a
  // cover went its own thickness, and the parts on it stayed in the cover's pockets. Far enough that each rider,
  // with its own travel, clears the far face of the body left behind. Only a body wholly behind it: a part leaving
  // a shell through its side wall would cross the whole shell to its far wall.
  const span = (i, d) => { const c = info[i].c.dot(d), e = extOf(info[i].half, d); return [c - e, c + e]; };
  for (const P of plan) {
    if (!P.leave || !P.dir) continue;
    const d = P.dir.clone().normalize(), top = span(ix.get(P.leave), d)[1];
    if (top > span(P.i, d)[1] + 1e-6) continue;
    let need = P.offset.length();
    for (const R of plan) {
      const rel = new THREE.Vector3(); let x = R;   // R's travel relative to P, through its chain of rides
      for (let n = 0; x && x !== P && n < plan.length; x = x.parent && planOf.get(x.parent), n++) rel.add(x.offset);
      if (x !== P) continue;
      need = Math.max(need, top - span(R.i, d)[0] - rel.dot(d));
    }
    P.offset.setLength(need);
  }
  // The order the parts come off, and each part's way out judged in that order. A part is taken apart against only
  // what is still in the assembly: what came off before it is gone, and what rides a part that came off went with it,
  // as a sub-assembly (the board out of the shell with its components on it; then each component off the board, judged
  // against the board and the components still on it). Each round takes every part whose own travel is clear of the
  // rest of its assembly at rest; the parts of a round move together, so one blocked by another of its round that is
  // not blocked back waits a round (two in each other's way go together: a cover and the board it hides). A round with
  // nothing clear re-aims what is left onto the clearest of its candidates against what remains; failing that, the
  // roomiest way, stopping short of the hit.
  // does Q ride on P (through any chain)? its position is then P's plus its own, and that own travel is Q's to clear
  // (what a part rides is settled by here: its chain is walked once, and asked of a million times on a board of 2,000 parts)
  const chain = new Map();
  const ridesOn = (Q, P) => { let up = chain.get(Q); if (!up) { chain.set(Q, up = new Set()); const seen = new Set(); for (let x = Q; x && x.parent && !seen.has(x); x = planOf.get(x.parent)) { seen.add(x); up.add(x.parent); } } return up.has(P.m); };
  const off = new Set();   // taken off already
  // the assembly P is in: its nearest ancestor that came off (P sits on it still), or null for the main one
  const space = (P) => { const seen = new Set(); for (let x = P.parent && planOf.get(P.parent); x && !seen.has(x); x = x.parent && planOf.get(x.parent)) { seen.add(x); if (off.has(x)) return x; } return null; };
  // clearance of P moving by `v` from rest among `among`, of which those in `moving` travel at the same time (relative
  // motion) and the rest stand still. The smallest gap left along the path (negative: they meet before the end of the
  // travel) and what closes it.
  // P's probe of Q along a direction is asked again every round, and nothing it reads moves during a solve: each is
  // cast once (3 of 4 were repeats, and the rays were nearly all of the solve). The same direction to the last bit, or
  // it is cast again: the answers are the ones every call would have had.
  const memo = plan.map(() => new Map()), unit = new THREE.Vector3();
  const probed = (P, Q, rel) => {
    unit.copy(rel).normalize();
    let list = memo[P.i].get(Q.i); if (!list) memo[P.i].set(Q.i, list = []);
    let e = list.find((e) => e.x === unit.x && e.y === unit.y && e.z === unit.z);
    if (!e) list.push(e = { x: unit.x, y: unit.y, z: unit.z, h: hitFrom(P.i, rel, [Q.m], Q.m === P.housing ? P.lip : undefined) });
    return e.h;
  };
  const clearance = (P, v, among, moving) => {
    let worst = Infinity, by = null;
    for (const Q of among) {
      if (P.joint && Q.m === hints.get(P.m)?.parent) continue;   // along its joint axis a part is free of what it is jointed to: that is the joint
      if (Q === P || ridesOn(Q, P)) continue;
      const rel = moving.has(Q) ? v.clone().sub(Q.offset) : v.clone(); if (rel.length() < 0.1 * v.length()) continue;   // same way, a tenth of the drift: not a collision
      if (info[P.i].c.distanceTo(info[Q.i].c) > info[P.i].r + info[Q.i].r + 2 * rel.length()) continue;
      const h = probed(P, Q, rel); if (!h) continue;
      const g = h.gap - 2 * rel.length(); if (g < worst - fuzz) { worst = g; by = Q; }
    }
    return { worst, by };
  };
  const take = (P, d, len) => { P.dir = d; P.offset = d.clone().multiplyScalar(len); };
  // P's clearest candidate against `among` at rest: taken when it is clear. With `settle`, nothing clear takes the
  // roomiest way and stops where it would hit (a knob in its slot), or its joint's way (a snap-fit, a thread).
  // How far P must travel along d to be out of `among` altogether: its near face past the far edge of everything else.
  const reach = (P, d, among) => { let top = -Infinity; for (const Q of among) if (Q !== P && !ridesOn(Q, P)) top = Math.max(top, span(Q.i, d)[1]); return Math.max(0, top - span(P.i, d)[0]); };
  // With `out`, a candidate counts only when it takes P clear out of its assembly (the knob out of its slot, not along
  // it): judged over that whole reach, while the offset stays the rule's length.
  const reaim = (P, among, settle, out = false) => {
    let best = null, far = null; const none = new Set();
    const want = P.fallback ? new THREE.Vector3() : P.dir.clone().normalize();   // plain radial is no rule: no pull
    for (const d of P.cands) {
      const len = P.len(d), v = d.clone().multiplyScalar(out ? Math.max(len, reach(P, d, among) / 2) : len);
      // clearest; ties toward what the rules wanted (a lens along its thread), then the shorter trip (a part boxed in
      // under a wall slid 27 mm along its board toward the radial), then the radial. Capped: Infinity plus a tie-break
      // is Infinity, and the first axis in the list won (a button above the board went sideways).
      const clear = Math.min(clearance(P, v, among, none).worst, 1e6), score = clear + 1e-3 * d.dot(want) - 1e-6 * len + 1e-8 * d.dot(P.radial);
      // gap: how far it could go before hitting. ponytail: the radial term is a knife edge kept as it was (a screw under
      // a sweeping sub-board stays out along its axis by it)
      const c = { d, score, len, gap: clear + 1e-3 * d.dot(P.radial) + 2 * len };
      if (!best || score > best.score) best = c;
      if (!far || c.gap > far.gap) far = c;
    }
    if (best && best.score >= -fuzz) { if (!best.d.equals(P.dir)) take(P, best.d, best.len); return true; }
    if (!settle) return false;
    if (P.joint) take(P, P.dir, P.len(P.dir));
    else if (far && far.gap > 0) take(P, far.d, Math.min(far.len, far.gap / 2));
    return true;
  };
  for (const P of plan) P.stage = 0;
  const left = new Set(plan.filter((P) => P.dir && P.offset.length()));
  // what is still in P's assembly: everything not yet off (the parts that never move too), plus the part it sits on
  const amongOf = (P) => { const A = space(P), out = plan.filter((Q) => !off.has(Q) && space(Q) === A); if (A) out.push(A); return out; };
  for (let s = 0; left.size; s++) {
    const none = new Set();
    // A part comes off when its rule's direction takes it clear out of its assembly; one whose way is blocked waits
    // for what blocks it to come off first (a standoff waits for the board under it: it does not slip out sideways).
    // A plain radial is no rule: that part goes when its own travel is clear, and is never re-aimed out.
    const out = (P) => clearance(P, P.dir.clone().multiplyScalar(Math.max(P.offset.length(), reach(P, P.dir, amongOf(P)) / 2)), amongOf(P), none).worst >= -fuzz;
    // a direction between the axes (away from two touches at once) is a guess: of its candidates, the clearest way out
    let ready = yield* pick(left, (P) => (P.fallback ? clearance(P, P.offset, amongOf(P), none).worst >= -fuzz : Math.max(...P.dir.toArray().map(Math.abs)) < 0.95 ? reaim(P, amongOf(P), false, true) : out(P)));
    // nothing can come off: whatever can leave along another candidate does; else what is clear for its own travel
    // (a knob free to move in its slot); else the clearest candidate for its own travel; else the roomiest, stopping short
    if (!ready.length) ready = yield* pick(left, (P) => !P.fallback && reaim(P, amongOf(P), false, true));
    if (!ready.length) ready = yield* pick(left, (P) => clearance(P, P.offset, amongOf(P), none).worst >= -fuzz);
    if (!ready.length) ready = yield* pick(left, (P) => reaim(P, amongOf(P), false));
    if (!ready.length) ready = yield* pick(left, (P) => reaim(P, amongOf(P), true));
    // moving together: one blocked by another of the round waits, unless they block each other
    const set = new Set(ready), blocked = new Map();
    for (const P of ready) { blocked.set(P, clearance(P, P.offset, ready.filter((Q) => space(Q) === space(P)), set)); yield; }
    const now = ready.filter((P) => { const b = blocked.get(P); return b.worst >= -fuzz || !b.by || blocked.get(b.by)?.by === P; });
    if (globalThis.process?.env?.EXPLODE_TRACE) for (const P of left) { const b = clearance(P, P.offset, amongOf(P), none); console.error(`[round ${s}] ${P.m.userData.name?.slice(0, 24).padEnd(24)} in ${space(P)?.m.userData.name?.slice(0, 12) ?? 'main'} dir ${P.dir.toArray().map((v) => v.toFixed(2))} len ${P.offset.length().toFixed(1)} ${set.has(P) ? (now.includes(P) ? 'GOES' : 'waits (round-mate ' + blocked.get(P).by?.m.userData.name?.slice(0, 20) + ')') : 'blocked by ' + b.by?.m.userData.name?.slice(0, 24) + ' at ' + b.worst.toFixed(1)}`); }
    for (const P of now.length ? now : ready) { P.stage = Math.min(s, 5); P.round = s; left.delete(P); off.add(P); }
  }
  // A part that comes off with others riding on it takes them clear out of the assembly: far enough that each rider's
  // own travel, away from it, still ends outside what it left (the board out of the shell's back by more than its
  // components lift off it). Riders through any chain; the travel only ever grows.
  for (const A of plan) {
    yield;
    if (!A.dir || !A.offset.length()) continue;
    const riders = plan.filter((R) => ridesOn(R, A)); if (!riders.length) continue;
    const d = A.offset.clone().normalize(), others = plan.filter((Q) => Q !== A && !riders.includes(Q));
    let top = -Infinity, low = span(A.i, d)[0], back = 0;
    for (const Q of others) top = Math.max(top, span(Q.i, d)[1]);
    for (const R of riders) { low = Math.min(low, span(R.i, d)[0]); back = Math.max(back, -2 * R.offset.dot(d)); }
    if (top === -Infinity) continue;
    const need = (top - low + back) / 2;
    if (need > A.offset.length()) A.offset.setLength(need);
  }
  // A stack: a part that came off in a later round runs along the way an earlier part left, and would end inside it
  // (parts off earlier count as gone in the rounds). Walking from the last round back, each earlier part in the later
  // one's path goes on until it ends a thickness of the later part beyond it. Positions at full explode, through the chain of rides.
  const world = (P) => { const v = new THREE.Vector3(); for (let x = P, n = 0; x && n <= plan.length; x = x.parent && planOf.get(x.parent), n++) v.addScaledVector(x.offset, 2); return v; };
  const stacks = (P) => P.dir && P.offset.length() && !P.fallback && P.round !== undefined;
  for (const P of plan.filter(stacks).sort((a, b) => b.round - a.round)) {
    yield;
    const wp = world(P), d = wp.clone().normalize(), a = axisOf(d);
    for (const Q of plan) {
      if (!stacks(Q) || Q.settled || Q.round >= P.round || ridesOn(P, Q) || ridesOn(Q, P)) continue;
      const wq = world(Q), along = Q.offset.clone().normalize().dot(d);
      if (along < 0.95 || wq.clone().normalize().dot(d) < 0.95) continue;
      // across the way: their boxes at full explode overlap on the other two axes
      const cp = info[P.i].c.clone().add(wp), cq = info[Q.i].c.clone().add(wq), hp = info[P.i].half, hq = info[Q.i].half;
      if ([0, 1, 2].some((k) => k !== a && Math.abs(cp.getComponent(k) - cq.getComponent(k)) >= hp.getComponent(k) + hq.getComponent(k) - 1e-3 * info[P.i].r)) continue;
      if (span(Q.i, d)[1] + wq.dot(d) <= span(P.i, d)[0]) continue;   // parked behind where P starts: not in its way
      const need = span(P.i, d)[1] + wp.dot(d) + 2 * extOf(hp, d) - (span(Q.i, d)[0] + wq.dot(d));
      if (need <= 0) continue;
      const grown = Q.offset.clone().setLength(Q.offset.length() + need / 2 / along);
      // and only if that longer way is no worse: pushed on through something else, it would trade one collision for another
      const still = plan.filter((X) => X !== Q && !(X.round < Q.round)), was = clearance(Q, Q.offset, still, new Set()).worst, now = clearance(Q, grown, still, new Set()).worst;
      if (now < 0 && now < was - 1e-6) continue;
      // and so must what rides it: pushed on, its riders go with it (screws on a gear through the plate below)
      if (plan.some((R) => ridesOn(R, Q) && clearance(R, R.offset.clone().add(grown), still, new Set()).worst < Math.min(0, clearance(R, R.offset.clone().add(Q.offset), still, new Set()).worst - 1e-6))) continue;
      Q.offset.copy(grown);
    }
  }
  for (const P of plan) { P.m.userData.offset = P.offset; P.m.userData.parent = P.parent; P.m.userData.stage = P.stage; }
  for (const m of made) delete m.geometry.boundsTree;   // the viewer's own trees stay
}
