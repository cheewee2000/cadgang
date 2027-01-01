/** Explode vectors: a pin in a bore, a pocketed magnet, a lid on a box, a slide in a channel, a loose part, a path through another body. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { explodeOffsets, explodeSteps } from '../web/explode.js';

const box = (w, h, d, x, y, z) => { const g = new THREE.BoxGeometry(w, h, d); g.translate(x, y, z); return new THREE.Mesh(g); };
const dir = (m) => m.userData.offset.clone().normalize().toArray().map((v) => Math.round(v * 100) / 100 + 0);

test('magnet in a pocket leaves by the open axis, riding on the block; a loose part goes radially', () => {
  const block = merged([box(7, 20, 10, 23.5, 0, 0), box(7, 20, 10, 36.5, 0, 0), box(6, 7, 10, 30, 6.5, 0), box(6, 7, 10, 30, -6.5, 0), box(6, 6, 6, 30, 0, -2)]);
  const magnet = box(4, 4, 3, 30, 0, 3);
  const loose = box(10, 10, 10, -30, 0, 0);
  explodeOffsets([block, magnet, loose], new THREE.Vector3());
  assert.equal(magnet.userData.parent, block);
  assert.deepEqual(dir(magnet), [0, 0, 1]);
  assert.equal(loose.userData.parent, null);
  assert.deepEqual(dir(loose), [-1, 0, 0]);
});

test('a lid resting on a box lifts perpendicular to the mating plane, not radially', () => {
  const body = box(20, 20, 10, 0, 0, 0);
  const lid = box(20, 20, 2, 0, 0, 6);
  explodeOffsets([body, lid], new THREE.Vector3(8, 8, -3));
  assert.deepEqual(dir(lid), [0, 0, 1]);
  assert.equal(lid.userData.parent, body);   // and goes where the box goes
});

test('a slide between two walls moves along the channel and rides on the rail', () => {
  const rail = merged([box(2, 20, 4, -3, 0, 0), box(2, 20, 4, 3, 0, 0), box(8, 20, 1, 0, 0, -2.5)]);
  const slide = box(3.9, 6, 4, 0, 0, 0);
  explodeOffsets([rail, slide], new THREE.Vector3());
  assert.deepEqual(dir(slide), [0, 1, 0]);
  assert.equal(slide.userData.parent, rail);
});

test('a pin in a bore slides along the shared axis, out of the freer end, riding on the housing', () => {
  // housing: a Y-axis tube r 3..10, 20 long, with a wall closing the -Y end; pin r 2.9, 24 long, in the bore
  const tube = (r, h) => new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 48, 1, true));
  const ring = (ri, ro, y) => { const g = new THREE.RingGeometry(ri, ro, 48); g.rotateX(-Math.PI / 2); g.translate(0, y, 0); return new THREE.Mesh(g); };
  const housing = merged([tube(3, 20), tube(10, 20), ring(3, 10, 10), ring(0, 10, -10)]);
  const pin = merged([tube(2.9, 24), ring(0, 2.9, 12), ring(0, 2.9, -12)]);
  pin.geometry.translate(0, 2, 0);
  explodeOffsets([housing, pin], new THREE.Vector3(6, -40, 6));   // radial from here would be a diagonal
  assert.deepEqual(dir(pin), [0, 1, 0]);
  assert.equal(pin.userData.parent, housing);
});

test('a thread in its tap drill (pin wider than the through hole) still pairs with the bore and leaves by the open side, not toward a far wall', () => {
  const tube = (r, h) => new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 48, 1, true));
  const ring = (ri, ro, y) => { const g = new THREE.RingGeometry(ri, ro, 48); g.rotateX(-Math.PI / 2); g.translate(0, y, 0); return new THREE.Mesh(g); };
  const housing = merged([tube(3, 20), tube(10, 20), ring(3, 10, 10), ring(3, 10, -10), box(40, 2, 40, 0, 30, 0)]);   // through hole r 3, a wall beyond the +Y end
  const pin = merged([tube(3.3, 24), ring(0.5, 3.3, 12), ring(0.5, 3.3, -12)]);   // r 3.3: its teeth sit in the wall and meet the hole's lip (caps ringed: a fan from the centre is half degenerate triangles, which the stride sampler lands on)
  pin.geometry.translate(0, 2, 0);
  explodeOffsets([housing, pin], new THREE.Vector3(6, -40, 6));
  assert.deepEqual(dir(pin), [0, -1, 0]);
  assert.equal(pin.userData.parent, housing);
});
test('a radial path through another body is replaced by a clear one', () => {
  // a U-shaped frame whose far wall crosses the cube's radial
  const frame = merged([box(4, 80, 40, 0, 0, 0), box(4, 80, 40, 22, 0, 0)]);
  const cube = box(2, 2, 2, 15, 0, 0);
  explodeOffsets([frame, cube], new THREE.Vector3(11, 0, 0));   // the frame is centred: it stays; the cube's radial runs into its far wall
  assert.deepEqual(dir(cube), [0, 1, 0]);
});

test('facing pockets: a magnet rides the part whose pocket holds it, and leaves toward the other part', () => {
  // two blocks stacked along Y, each with a Y-axis pocket at the interface, a magnet in each; the pockets share one axis line
  // faces wind outward like a real solid: a bore's wall faces in, a pocket floor faces the opening
  const tube = (r, h, y, bore = false) => { const g = new THREE.CylinderGeometry(r, r, h, 48, 1, true); if (bore) g.scale(-1, 1, 1); g.translate(0, y, 0); return new THREE.Mesh(g); };
  const disc = (r, y, facing) => { const g = new THREE.CircleGeometry(r, 48); g.rotateX(facing > 0 ? -Math.PI / 2 : Math.PI / 2); g.translate(0, y, 0); return new THREE.Mesh(g); };
  const slab = (y0, y1) => { const g = new THREE.BoxGeometry(30, y1 - y0, 30); g.translate(0, (y0 + y1) / 2, 0); return new THREE.Mesh(g); };
  const lower = merged([slab(-20, 0), tube(3, 4, -2, true), disc(3, -4, +1)]);   // pocket y -4..0, open at y = 0
  const upper = merged([slab(0, 20), tube(3, 4, 2, true), disc(3, 4, -1)]);      // pocket y 0..4, open at y = 0
  const magLow = merged([tube(2.9, 3, -2.5), disc(2.9, -4, -1), disc(2.9, -1, +1)]);
  const magUp = merged([tube(2.9, 3, 2.5), disc(2.9, 1, -1), disc(2.9, 4, +1)]);
  explodeOffsets([lower, upper, magLow, magUp], new THREE.Vector3(10, 0, 10));
  assert.equal(magLow.userData.parent, lower);
  assert.equal(magUp.userData.parent, upper);
  assert.deepEqual(dir(magLow), [0, 1, 0]);
  assert.deepEqual(dir(magUp), [0, -1, 0]);
});

test('a screw whose shank fills its standoff leaves by the head end; a standoff between board and lid separates along the stack', () => {
  // board, tube standoff r 0.8..2 on it, lid with a 2.4 mm clearance hole resting on the standoff, pan-head screw on the lid:
  // shank r 1 (wider than the bore, as threads are modelled) down the standoff, head r 2.1. One ray from the screw's
  // centre threaded the bore and called "down" free; the probe from its head says otherwise.
  const tube = (r, h, z, bore = false) => { const g = new THREE.CylinderGeometry(r, r, h, 48, 1, true); if (bore) g.scale(-1, 1, 1); g.rotateX(Math.PI / 2); g.translate(0, 0, z); return new THREE.Mesh(g); };
  const disc = (ri, ro, z, up) => { const g = new THREE.RingGeometry(ri, ro, 48); if (!up) g.rotateX(Math.PI); g.translate(0, 0, z); return new THREE.Mesh(g); };
  const board = box(30, 30, 1, 0, 0, 0.5);
  const standoff = merged([tube(2, 6, 4), tube(0.8, 6, 4, true), disc(0.8, 2, 7, true), disc(0.8, 2, 1, false)]);
  const lid = merged([box(13.8, 30, 1.5, -8.1, 0, 7.75), box(13.8, 30, 1.5, 8.1, 0, 7.75), box(2.4, 13.8, 1.5, 0, -8.1, 7.75), box(2.4, 13.8, 1.5, 0, 8.1, 7.75)]);
  const screw = merged([tube(1, 7.5, 4.75), disc(0, 1, 1, false), tube(2.1, 1, 9), disc(1, 2.1, 8.5, false), disc(0, 2.1, 9.5, true)]);
  explodeOffsets([lid, board, standoff, screw], new THREE.Vector3(12, 0, 6));
  assert.deepEqual(dir(screw), [0, 0, 1]);
  assert.equal(screw.userData.parent, lid);   // rides the lid its head bears on, not the standoff (which leaves the other way)
  assert.equal(Math.abs(dir(standoff)[2]), 1);   // along the stack, not sideways
});

/** One mesh from several, remembering each input as a B-rep face. */
function merged(meshes) {
  const pos = [], faces = []; let first = 0;
  for (const m of meshes) {
    const a = m.geometry.toNonIndexed().getAttribute('position').array;
    pos.push(...a); faces.push({ first, count: a.length / 9 }); first += a.length / 9;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  const mesh = new THREE.Mesh(g); mesh.userData.faces = faces;
  return mesh;
}

// ---- joints as hints, and the order of removal

const hint = (type, axis, parent = null) => ({ type, axis: new THREE.Vector3(...axis), parent });

test('a slider joint explodes along its own axis, and rides on its parent', () => {
  const plate = box(40, 40, 4, 0, 0, 0);
  const slide = box(6, 6, 6, -30, 0, 0);   // radially it would leave along -x
  explodeOffsets([plate, slide], new THREE.Vector3(), new Map([[slide, hint('slider', [0, 0, 1], plate)]]));
  const d = dir(slide);
  assert.equal(d[0] + 0, 0); assert.equal(d[1] + 0, 0); assert.equal(Math.abs(d[2]), 1);
  assert.equal(slide.userData.parent, plate);
});

test('a screw leaves by the end of its axis with more room', () => {
  const lid = box(40, 40, 2, 0, 0, 0);
  const screw = box(4, 4, 10, 0, 0, 7);   // a head side that is clear, above a lid it threads into
  explodeOffsets([lid, screw], new THREE.Vector3(), new Map([[screw, hint('screw', [0, 0, 1], lid)]]));
  assert.deepEqual(dir(screw), [0, 0, 1]);
  explodeOffsets([lid, screw], new THREE.Vector3(), new Map([[screw, hint('screw', [0, 0, -1], lid)]]));   // the axis the other way round: same end
  assert.deepEqual(dir(screw), [0, 0, 1]);
});

test('a fixed joint has no travel of its own: the part goes where its parent goes', () => {
  const orb = box(20, 20, 20, 30, 0, 0);
  const dot = box(2, 2, 2, 30, 10, 0);
  const far = box(10, 10, 10, -30, 0, 0);
  explodeOffsets([orb, dot, far], new THREE.Vector3(), new Map([[dot, { type: 'fixed', axis: new THREE.Vector3(0, 0, 1), parent: orb }]]));
  assert.equal(dot.userData.parent, orb);
  assert.equal(dot.userData.offset.length(), 0);
});

test('a joint parent loop is cut: no part ends up riding itself', () => {
  const a = box(10, 10, 10, 20, 0, 0), b = box(10, 10, 10, -20, 0, 0);
  explodeOffsets([a, b], new THREE.Vector3(), new Map([[a, hint('revolute', [0, 0, 1], b)], [b, hint('revolute', [0, 0, 1], a)]]));
  assert.ok(!(a.userData.parent === b && b.userData.parent === a));
});

test('a part waits for what stands in its way: the stages put it after the part that moves off first', () => {
  // three blocks in a row with gaps; the middle one is forced along +x (a slider), into the right one, which leaves that way itself
  const a = box(10, 10, 10, 0, 0, 0), b = box(10, 10, 10, 14, 0, 0), c = box(10, 10, 10, 28, 0, 0);
  explodeOffsets([a, b, c], new THREE.Vector3(14, 0, 0), new Map([[b, hint('slider', [1, 0, 0])]]));
  assert.equal(c.userData.stage, 0);
  assert.equal(a.userData.stage, 0);
  assert.equal(b.userData.stage, 1);
});

test('parts with a clear way out all come off together (one stage)', () => {
  const a = box(10, 10, 10, -30, 0, 0), b = box(10, 10, 10, 30, 0, 0);
  explodeOffsets([a, b], new THREE.Vector3());
  assert.deepEqual([a.userData.stage, b.userData.stage], [0, 0]);
});

test('a ball joint leaves by the open side of its socket', () => {
  // a cup open to +z: a floor and four walls; a ball (a box here) sits in it
  const cup = merged([box(24, 24, 2, 0, 0, -7), box(2, 24, 14, -11, 0, 0), box(2, 24, 14, 11, 0, 0), box(20, 2, 14, 0, -11, 0), box(20, 2, 14, 0, 11, 0)]);
  const ball = box(8, 8, 8, 0, 0, 0);
  explodeOffsets([cup, ball], new THREE.Vector3(0, 0, -20), new Map([[ball, { type: 'ball', axis: new THREE.Vector3(0, 0, 1), origin: new THREE.Vector3(0, 0, 0), parent: null }]]));
  const d = ball.userData.offset.clone().normalize();
  assert.ok(d.z > 0.95, `out of the open top, got ${d.toArray()}`);
});

// ---- rules read off the solver's own trace: the direction each body's rule gave it, before the rounds re-aim a blocked part

const tube = (r, h) => new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 48, 1, true));
const ring = (ri, ro, y, down = false) => { const g = new THREE.RingGeometry(ri, ro, 48); g.rotateX(down ? Math.PI / 2 : -Math.PI / 2); g.translate(0, y, 0); return new THREE.Mesh(g); };
function ruleDirs(bodies, centre) {
  const lines = [], err = console.error, env = process.env.EXPLODE_TRACE;
  console.error = (s) => lines.push(String(s)); process.env.EXPLODE_TRACE = '1';
  try { explodeOffsets(bodies, centre); } finally { console.error = err; if (env === undefined) delete process.env.EXPLODE_TRACE; else process.env.EXPLODE_TRACE = env; }
  return Object.fromEntries(lines.filter((l) => l.startsWith('[round 0]')).map((l) => [l.slice(10, 34).trim(), l.match(/dir (\S+)/)[1].split(',').map(Number)]));
}

test('a thread held a hair either way in its housing is a tie: it leaves by the radial, not by the bigger hair', () => {
  // a bore r 3 closed at both ends by lips (r 1.5): the pin r 2.9 sits 0.01 under the top lip and 0.02 over the bottom one
  const housing = merged([tube(3, 20), tube(10, 20), ring(1.5, 10, 10, true), ring(1.5, 10, -10)]);
  const pin = merged([tube(2.9, 19.97), ring(2, 2.9, 9.985), ring(2, 2.9, -9.985, true)]); pin.geometry.translate(0, 0.005, 0);
  housing.userData.name = 'housing'; pin.userData.name = 'pin';
  assert.deepEqual(ruleDirs([housing, pin], new THREE.Vector3(0, -40, 0)).pin, [0, 1, 0]);   // the radial points +y
});

test('a part off in a later round ends beyond one that left the same way before it', () => {
  // a tray (floor and four walls up to z 8), a lid resting on the walls, a block on the floor under it: the lid comes off
  // first, the block after it the same way, and the block's own travel would park it inside the lid
  const tray = merged([box(40, 40, 2, 0, 0, -1), box(2, 40, 8, -19, 0, 4), box(2, 40, 8, 19, 0, 4), box(36, 2, 8, 0, -19, 4), box(36, 2, 8, 0, 19, 4)]);
  const lid = new THREE.Mesh(new THREE.BoxGeometry(40, 40, 1, 8, 8, 1).translate(0, 0, 8.5)), block = box(10, 10, 7, 0, 0, 3.5);   // the lid subdivided: its samples land on the thin walls
  explodeOffsets([tray, lid, block], new THREE.Vector3(0, 0, 3));
  assert.ok(lid.userData.stage < block.userData.stage);
  const end = (m, low) => { m.geometry.computeBoundingBox(); let z = low ? m.geometry.boundingBox.min.z : m.geometry.boundingBox.max.z; for (let x = m; x; x = x.userData.parent) z += 2 * x.userData.offset.z; return z; };
  assert.ok(end(lid, true) >= end(block, false), `lid bottom ${end(lid, true)} under the block's top ${end(block, false)}`);
});

test('the solve taken a step at a time lands where the solve at once does, and writes the bodies only in its last step', () => {
  // the tray, lid and block above: two rounds, a part pushed on after them
  const make = () => [merged([box(40, 40, 2, 0, 0, -1), box(2, 40, 8, -19, 0, 4), box(2, 40, 8, 19, 0, 4), box(36, 2, 8, 0, -19, 4), box(36, 2, 8, 0, 19, 4)]), new THREE.Mesh(new THREE.BoxGeometry(40, 40, 1, 8, 8, 1).translate(0, 0, 8.5)), box(10, 10, 7, 0, 0, 3.5)];
  const whole = make(), paced = make(), centre = new THREE.Vector3(0, 0, 3);
  explodeOffsets(whole, centre);
  let steps = 0;
  for (const _ of explodeSteps(paced, centre)) { steps++; assert.ok(paced.every((m) => m.userData.offset === undefined), 'a body written before the solve was done'); }
  assert.ok(steps > 3 * paced.length, `${steps} steps: a page could not draw between them`);
  const out = (bodies) => bodies.map((m) => [...m.userData.offset.toArray(), bodies.indexOf(m.userData.parent), m.userData.stage]);
  assert.deepEqual(out(paced), out(whole));
  assert.ok(paced.every((m) => !m.geometry.boundsTree), 'the ray trees the solver built are still on the bodies');
});

test('where the bodies stand while the solve runs does not matter: it reads their geometry at rest', () => {
  // the page solves with the parts pulled apart, posed by a joint or dragged aside, and goes on moving them between steps.
  // The board, standoff, lid and screw above, and a second standoff that is a repeat (the first one's geometry, its own place).
  const tube = (r, h, z, bore = false) => { const g = new THREE.CylinderGeometry(r, r, h, 48, 1, true); if (bore) g.scale(-1, 1, 1); g.rotateX(Math.PI / 2); g.translate(0, 0, z); return new THREE.Mesh(g); };
  const disc = (ri, ro, z, up) => { const g = new THREE.RingGeometry(ri, ro, 48); if (!up) g.rotateX(Math.PI); g.translate(0, 0, z); return new THREE.Mesh(g); };
  const make = () => {
    const standoff = merged([tube(2, 6, 4), tube(0.8, 6, 4, true), disc(0.8, 2, 7, true), disc(0.8, 2, 1, false)]);
    const twin = new THREE.Mesh(standoff.geometry); twin.userData.faces = standoff.userData.faces; twin.userData.home = new THREE.Matrix4().makeTranslation(-8, 0, 0);
    return [merged([box(13.8, 30, 1.5, -8.1, 0, 7.75), box(13.8, 30, 1.5, 8.1, 0, 7.75), box(2.4, 13.8, 1.5, 0, -8.1, 7.75), box(2.4, 13.8, 1.5, 0, 8.1, 7.75)]), box(30, 30, 1, 0, 0, 0.5), standoff,
      merged([tube(1, 7.5, 4.75), disc(0, 1, 1, false), tube(2.1, 1, 9), disc(1, 2.1, 8.5, false), disc(0, 2.1, 9.5, true)]), twin];
  };
  const shove = (m, k) => { m.position.set(5 * k + 1, -3, 7 - k); m.quaternion.setFromAxisAngle(new THREE.Vector3(1, 2, 3).normalize(), 0.4 + k); m.updateMatrixWorld(true); };
  const out = (bodies) => bodies.map((m) => [...m.userData.offset.toArray(), bodies.indexOf(m.userData.parent), m.userData.stage]);
  const rest = make(), moved = make(), centre = new THREE.Vector3(12, 0, 6);
  explodeOffsets(rest, centre);
  moved.forEach(shove);   // off rest before the first step, and shoved again after every step
  let k = 0; for (const _ of explodeSteps(moved, centre)) shove(moved[k % moved.length], ++k);
  assert.deepEqual(out(moved), out(rest));
  assert.ok(rest.slice(2).every((m) => m.userData.offset.z !== 0 && m.userData.parent), 'the fixture no longer exercises bores and rides');
});

test('a block in the corner of a tray comes out of the open top: each way out is probed for itself', () => {
  // it touches the floor and one wall, so its rule points between the two, and the rounds ask the tray about every
  // axis in turn. Only up is clear: a probe answered from another direction's would send it into a wall.
  const tray = merged([box(40, 40, 2, 0, 0, -1), box(2, 40, 20, -19, 0, 10), box(2, 40, 20, 19, 0, 10), box(36, 2, 20, 0, -19, 10), box(36, 2, 20, 0, 19, 10)]);
  const block = box(6, 6, 6, -15, 0, 3);
  explodeOffsets([tray, block], new THREE.Vector3(0, 0, 10));
  assert.deepEqual(dir(block), [0, 0, 1]);
});

test('three of one part in a stack: the last bit of their vertices does not decide where they go', () => {
  // copies of a part are the same size but for rounding; which of two came out a hair bigger used to pick what each rode on
  const nudge = (m, s) => { const p = m.geometry.getAttribute('position').array, bits = new Int32Array(p.buffer); for (let i = 0; i < p.length; i++) if (p[i]) bits[i] += ((i * s + s) % 3) - 1; };   // one float32 step up, down or none
  const solved = (s) => {
    const bodies = [box(60, 40, 2, 100.3, 50.7, -1), ...[0, 1, 2].map((k) => box(6, 6, 4, 82.3, 50.7, 2 + 4 * k))];
    if (s) bodies.slice(1).forEach((b, k) => nudge(b, s + k));
    explodeOffsets(bodies, new THREE.Vector3(100.3, 50.7, 0));
    return bodies.map((m) => [bodies.indexOf(m.userData.parent), m.userData.stage, ...m.userData.offset.toArray().map((v) => Math.round(v * 10) / 10 + 0)]);
  };
  const exact = solved(0);
  for (let s = 1; s < 12; s++) assert.deepEqual(solved(s), exact, `noise ${s}`);
});

test('a bushing in each end of a bore, 15 m from the origin: each leaves by its own end as it does at the origin', () => {
  // out there a float32 step is a micron, and a thin ring's fitted axis leans by it: measured from the origin, that
  // lean moved the ring's ends off the bore it sits in
  const tube = (r, h, z, bore = false) => { const g = new THREE.CylinderGeometry(r, r, h, 48, 1, true); if (bore) g.scale(-1, 1, 1); g.rotateX(Math.PI / 2); g.translate(0, 0, z); return new THREE.Mesh(g); };
  const disc = (ri, ro, z, up) => { const g = new THREE.RingGeometry(ri, ro, 48); if (!up) g.rotateX(Math.PI); g.translate(0, 0, z); return new THREE.Mesh(g); };
  const bushing = (z, lean) => { const m = merged([tube(2, 0.5, 0), tube(1.5, 0.5, 0, true), disc(1.5, 2, 0.25, true), disc(1.5, 2, -0.25, false)]); m.geometry.rotateY(lean * Math.PI / 180); m.geometry.translate(0, 0, z); return m; };   // modelled a hair off square
  const solved = (at) => {
    const bodies = [merged([tube(5, 6, 4), tube(2, 6, 4, true), disc(2, 5, 7, true), disc(2, 5, 1, false)]), bushing(6.75, 0.4), bushing(1.25, -0.4)];
    for (const m of bodies) m.geometry.translate(...at);
    explodeOffsets(bodies, new THREE.Vector3(12, 0, 6).add(new THREE.Vector3(...at)));
    return bodies.slice(1).map((m) => [bodies.indexOf(m.userData.parent), m.userData.stage, Math.round(dir(m)[2])]);   // what it rides, when it goes, up or down
  };
  assert.deepEqual(solved([0, 0, 0]), [[0, 0, 1], [0, 0, -1]]);   // top one up, bottom one down, both riding the block, both at once
  assert.deepEqual(solved([15207.3, 4123.1, 41.7]), solved([0, 0, 0]));
});
