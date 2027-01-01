/**
 * MCP tools for the v2 cell document.
 *
 * The tool descriptions here are load-bearing. In v1 the modeling vocabulary was
 * discoverable at runtime — `cadgang_list_node_types` enumerated every block —
 * because the vocabulary WAS the ceiling. A cell writes JavaScript, so there is
 * no list to enumerate; the API reference below is how the vocabulary gets
 * taught, and it is the closest thing v2 has to a block palette.
 */

import { z } from 'zod';
import { ask } from '../ask.js';
import { SOFTGOODS_TOPICS } from './softgoods.js';

/** Vocabulary only some parts need, kept out of every turn's context: cadgang_reference serves it by topic. */
const CELL_TOPICS = {
  sheetmetal: `sm — sheet metal bent from one flat sheet, built to a shop's gauge table so the bends, reliefs and flat pattern are the
  shop's own. sm.gauge('scs-304', 0.060) is SendCutSend 304 stainless at .060 in (radius, bend deduction, min flange,
  max bend length, 30 x 44 in flat). sm.part(name, gauge, {hardware, round: 3}) then, in mm, outside sizes:
    .base(U, V)  the base rectangle, u along x, v along y of its own frame
    .flange('base.r', 25, {from, to, reverse, angle, inset})  a flange that high off edge b (v 0), t (v V), l (u 0) or r (u U), folded to the
      inside at 90° (angle: 45 leans it in as a chamfer; two chamfers meeting at a corner are mitred); flanges stack: 'base.r.t' is the
      tip of that flange, 'base.r.l' / '.r' its sides (a flange's b is its bend);
      reverse: true folds it the other way (Z bends), its height from the parent's inside face, and it may not meet another at a corner
      inset: the bend line that far in from the edge, on the straight side of a notch you cut away beyond it (a return along a cut edge); never closes a corner, so hold it off the notch's corners with from / to
    .cut('base', sm.rect(u0, v0, u1, v1, r), sm.circle(u, v, r), sm.slot(u0, v0, u1, v1, r), sm.poly(pts))  holes, in that panel's coordinates
    .window('base', [u0, v0, u1, v1], depth)  an opening whose four edges fold in as mitred flaps
    .at('base.b', [x, y, z], frame)  -> [u, v]: a point in the frame make() will get, in that panel's coordinates
    .pem('base.b', 'SP-M5-0', [u, v], {face: 'in'|'out'})  PEM hardware the shop presses in (sm.hardware lists the SKUs:
      SP nuts, SO4 standoffs, FH4 flush studs, metric); face: the side its body stands out of. Checked against the catalog's
      sheet range, K / N (hole centre to any cut edge or bend allowance area) and M (same SKU spacing); fused into the solid
    .countersink('base', 'M4', [u, v], {face})  a 90° metric countersink (draws the minor hole); SCS does these only in
      aluminium and plastics .125 to .750 in, depth under 60% of the sheet, parts 1 x 4 to 14 x 46 in
  sm.gauge('scs-5052', 0.187) is SendCutSend 5052 aluminium, flat parts only (no bend table yet).
    .make({origin, u, v, n})  folds it into a solid placed on that right handed frame (n the inside), checks the shop's
      rules (recorded like assert.*, a miss fails the cell) and keeps its flat for cadgang_cells_export format 'dxf'
  Where two flanges meet at a corner they close to the shop's gap (.015 in) with a round relief; a flange that stops
  mid edge gets a round ended relief slot; free outline corners are rounded by 'round'. A part made twice under one
  name counts as qty 2 in the export; the export lists each part's hardware by SKU. 90° bends only.`,
  plywood: `ply — flat parts cut from one plywood panel on a CNC router and slotted together (a stool, a shelf, a bench). Before
  writing any, ASK the person two things and never guess them: what their plywood measures with calipers (sold as 3/4 in, it is
  often 0.71 in; 18 mm is often 17.5), and the bit they will cut with (1/4 in is common). mm throughout: 25.4 to the inch.
  const s = ply.sheet({thickness: 0.71 * 25.4, bit: 6.35, fit, panel})  fit: what a slot has over the thickness (default 0.01 in,
    a hand fit); panel '2x4' | '4x4' | '4x8' (ft) or [x, y] mm, default the smallest of the three that holds every part.
    s.t is the thickness, s.slot the width of a slot that takes another part (t + fit): size every slot and mortise with it.
  ply.part(name, s) then, in the part's own flat coordinates (u along, v across, back face at w 0, top face at w t):
    .outline(shape)  ply.rect(u0, v0, u1, v1, r), ply.circle(u, v, r), ply.slot(u0, v0, u1, v1, r) or
      ply.poly([[u, v], ..., {through: [u, v], to: [u, v]}, ...])  (an object is an arc from the point before, through one point)
    .cut(...shapes)  through cuts: slots, mortises, holes, notches off an edge (a cut may run past the outline)
    .pocket(shape, depth)  a pocket into the top face
    .make({origin, u, n}, {qty})  the solid, the flat's u along u and its top face toward n (v is n x u: pick u and n so v runs the way
      the flat's v should), checked to fit a panel (recorded like assert.*), kept for the cut file. Call it once per part placed;
      the same part placed twice under one name is qty 2.
  Every inside corner a round bit can't reach (a slot's bottom, a mortise's corners, a pocket's) gets a dogbone, in the solid and the
  flat alike, so slots fit square parts. Name each part for what it is ('seat', 'leg_a'): the name is cut-file label and body name.
  cadgang_cells_export format 'dxf' writes each part and the cut file, <filename>_cutfile.dxf: every part on the panel a bit's width
  plus 1/8 in apart and 1/2 in in from the edge, turned by 90° steps; the person presses Cut file in the window for the same.
  Not done: grain direction, parts inside another's hole, tabs holding parts to the sheet, feeds and speeds (G-code is
  cadgang_gcode_layers, which asks).`,
  softgoods: `soft — softgoods the way CLO works a garment: pieces cut flat from fabric, sewn edge to edge, pinned to hardware and
  draped onto a body under gravity; each relaxed piece comes back as an exact B-spline face trimmed to its outline,
  the compound named per piece, and each piece's cutting pattern joins the DXF export (stitch line on STITCH, outline plus
  seam allowance on CUT, a tick across the allowance at each seam end on NOTCH, the grain line on GRAIN, and a label
  'name  cut N  fabric  W x H mm  allowance a' on TEXT). THE PATTERN IS THE DELIVERABLE: the sewer cuts from the DXF,
  so get names, quantities, allowances, notches and lengths right first; the drape is a rough picture of how the pieces
  sit (it settles to the rest shape; it is not an animation). mm throughout.
  soft.fabric('cordura-500d' | 'nylon-210d' | 'spacer-mesh' | 'eva-10mm' | {weight/arealDensity g/m², thickness mm, stretch/shear/bend 0..1, friction, damping 0..1, maxStretch %, tensile:{warp,weft} N/mm, shearRigidity N/mm, rigidity N·mm | {warp,weft}})
    tensile and shearRigidity are measured extensional stiffnesses solved as XPBD compliance (stable across solver iteration counts); rigidity is a MEASURED bending stiffness and replaces the bend factor: the fabric's weight in N/mm² times its bending length cubed (the
    bending length is half the overhang at which a strip droops 41.5°, ASTM D1388). A cantilever of it then droops what a beam does, so a
    panel holds or loses its shape as the real cloth would. Without it bend is a solver factor and the shape is only a picture.
  soft.avatar({chest: 1000, waist: 860, hip: 980, torso: 480, shoulders: 400, neck: 390, head: 230, arm: 300})  a mannequin to
    drape on (torso, neck, head, arms at the sides): circumferences and lengths, standing up z, hip at z 0, front toward +y,
    centred on x; translate it to where the wearer stands against the frame. A strap over the shoulder passes between
    the neck and the shoulder ball, about x = ±100 for 400 mm shoulders
  const g = soft.garment('harness') then
    g.piece(name, [[u, v], ...], fabric, {grid: 10, allowance: 10, pattern: name, grain: 0})  a closed outline in its own flat mm (u right, v up); grid
      is the solver's node spacing (finer is slower; 10 for straps, 15 to 20 for panels), allowance the seam allowance in the pattern,
      pattern a name shared by identical pieces (one DXF, cut N; a left and a right strap are one 'strap'), grain degrees off flat v
      .place(origin, u, v)  where the flat piece starts in 3D before it drapes: its (0, 0) at origin, u and v along those directions
      .along([[x, y, z], ...], {u, at})  or start it bent along a path: flat v runs along the path, flat u = at (default the
        middle) lies on it, u runs across along u. The right start for a strap: anchor, up the back, over the shoulder, down
      .pin([u, v], [x, y, z])  tack a pattern point to a world point (a bar tack, a rivet, a strap end on its frame anchor);
        pins hold the piece inextensible from there, so a strap between two pins hangs as it would
      .edge(i, j = i + 1)  the outline from point i to point j, for seams
    g.weight(name, [x, y, z], grams, {at, x, y})  a rigid block the cloth carries (a laptop in its sleeve, a bottle in a pocket), starting
      centred at 'at' with its sides along x and y: it falls with gravity, rests on the cloth and the body, and sinks until the cloth under
      it is taut (taut cloth holds any weight; bending holds only what its rigidity can). After make() it has at, axes, moved (mm), tilt
      (deg) and turn {deg, axis} about start: draw the thing with brep.rotate(block, w.turn.deg, w.turn.axis, w.start), then translate by at - start
    g.seam(a.edge(1), b.edge(3), {flip: false, ease: 0.03})  sew two edges start to start (flip runs the second backwards);
      their lengths must match within ease, recorded like assert.*
    g.make({body, gravity: [0, 0, -1], g: 9810, steps, dt, iterations, clearance: 0.5})  -> the garment as faces; body is the
      shape it must not pass through (the frame unioned with the avatar, or null to hang free). Records, like assert.* but
      without failing the cell: each seam's length match and the gap it left, each piece's worst stretch against its fabric's
      maxStretch (the solver itself leaves 1 to 4%, so read anything under 5% as flat), how far it settled, and the closest
      the cloth's surface comes to the body (ok when not inside it; the solver aims for the clearance asked and lands within a few tenths). g.timing then has {total ms, steps, nodes}.
  Pieces are faces, not solids: bbox, distance, area and STEP/STL export work; volume, mass and booleans do not. Start pieces
  near where they end up (a shoulder strap laid over the shoulder, not on the floor) — the drape is a relaxation, so a
  piece started far away or inside the body ends up somewhere strange. Set selfCollision:true for thickness-aware layer separation (slower). Darts and pleats are authored in the persistent softgoods document.`,
};

const CELL_API = `A cell program is ES-module source with exactly two exports:

  export const params = { w: 60, d: 40, h: 24, r: 3 };
  export default ({ p, brep, q, sk, assert, input, inputs, topology }) => {
    let s = brep.box(p.w, p.d, p.h);
    s = brep.fillet(s, q.edges(s).linear().along('z').expect(4), p.r);
    return brep.shell(s, q.faces(s).planar().facing('+z').expect(1), 2);
  };

A cell runs under a 20 s wall clock; one that genuinely needs longer (a big assembly) adds \`export const budget = 60\` (seconds, up to 120).

Hoist every number a human might want to turn into 'params'. Changing a param re-runs the program; it never re-prompts. The program MUST return a solid.

ARGUMENTS
  p        the current parameter values (numbers, strings, booleans only)
  input    the previous cell's solid — the running "that" ("subtract that from the body"). It is the cell just
           above whenever the program mentions input, so a side branch (a spring built beside the part) becomes the
           next cell's input unless that cell declares refs — name what you mean whenever the stack forks. A broken
           cell above only breaks the cells that read what it made: a program that never touches input still builds.
  inputs   results keyed by cell id, when the cell declares explicit refs
  sel      the user's picks, as ready-made queries — sel.lip goes straight into brep.chamfer(input, sel.lip, 2).
           Declare what you need with selections: {"lip": "edge"} and the cell parks until someone clicks
           (cadgang_cells_await_pick). Use this only when the reference genuinely needs a human; a written
           query is better whenever the geometry can describe itself.
  brep, q, sk, assert, topology  as below
  sm, soft  see MORE VOCABULARY

brep — every operation is a pure function: shape in, new shape out. Nothing is mutated, so a cell is math all the way down.
  primitives: box(sx,sy,sz,{center}) — by DEFAULT centred in X and Y and sitting on z=0 (center:'xy'); center:'xyz' centres
    it fully; center:'' puts a corner at the origin. cylinder(r,h,{center}) likewise sits on z=0 about the z axis; sphere(r);
    torus(majorR, minorR) about z; cone(r1, r2, h, {center}) — r2 = 0 for a point, r1 ≠ r2 for a frustum;
    coil(r, pitch, height, sectionR, {section:'circle'|'square'|'triangle', lefthand}) — a spring
  booleans: union/subtract/intersect(base, ...tools); interference(a, b) -> shared volume (0 = no clash).
    name(shape, 'caster wheel, rubber') names its solids in the STEP (and the viewer's MATERIALS look reads a material word in the name: steel, stainless, titanium, rubber, aluminum…;
    a #rrggbb in the name is that body's colour in the viewer, shown on plastic and other painted materials: 'knob, plastic #e4572e').
    compound(...shapes) keeps parts as SEPARATE bodies — an assembly, nothing fused: a lid seated on its body, a cap on a
    bottle. Measures report bodies = N and STEP writes N solids (union would fuse anything that touches).
    A union of bodies that do not touch is a MULTI-BODY result (a gap under 0.01 mm is a gap): measures report
    \`bodies\`, and assert.singleBody(shape) refuses it — write that assertion for any part meant to be one piece.
  sketch → solid: extrude(sketch, distance, {symmetric, offset, twist:deg, endScale}) — endScale 0.5 tapers to half size;
    revolve(sketch, axis=[0,0,1], {offset, origin, angle:360}); loft([sketchA, sketchB, ...], {ruled}) — put each
    section on its own plane/offset with s.on('XY', 30); a loft's side edges are splines even when straight, so query
    its corners with .ofLength(v, tol) or .near(...) rather than .linear(); sweep(sketch, path, {frenet, xDir, guide, transition}) — the
    profile is placed at the path's start, normal along the path, its own plane ignored; \`guide\` is a second path
    the profile keeps touching as it goes (a rail), so it tilts and slides to follow it; pipe(path, r, {wall});
    emboss(shape, sketch, depth, {cut}) — raise or sink a profile from its plane into the body;
    rib(shape, [[x,y,z],...]|path, thickness, height, {direction=[0,0,1]}) — a thin wall fused on: the path is the wall's
    FOOT line (put its points on the body), \`direction\` is the axis the wall stands up along, and the wall is a plain
    height×thickness rectangle swept along the path, not clipped to the body — size it to end inside the body
  paths (for sweep/pipe/pathPattern): polyline([[x,y,z],...]); spline([[x,y,z],...]) smooth through the points;
    helix(r, pitch, height, {center, axis, lefthand})
  hole(shape, [x,y,z], diameter, {depth (omit = through all), direction=[0,0,-1], counterbore:{diameter,depth},
    countersink:{diameter, angle:90}}) — Fusion's Hole: drill from a point on a face
  thread(shape, cylindricalFaceQuery, pitch, {length: AXIAL extent (default: the face's), depth: RADIAL groove depth
    (default ISO for the pitch — rarely set), lefthand}) — a modelled thread with a rounded profile; boss or hole is read
    from the face, and a hollow boss keeps its bore. Fast on solid geometry (~0.1 s); on a SHELLED part every boolean
    is slow (5–15 s), and any boolean AFTER the thread that touches it is slow too — so thread LAST, after patterns and
    decorations, and shell before threading or use length to keep the thread clear of curved inner surfaces.
  modifiers: fillet(shape, edgeQuery, radius | [start, end] | stops | fn(edge), {from, strict, local, runout, setback, reach}) —
    a radius can VARY along each seam (a seam = the edge plus the edges tangent to it): [start, end] runs from one to the
    other, and stops [[0, 2], [0.5, 6], [1, 2]] set it at places from 0 to 1 along the seam (in order; the kernel
    interpolates smoothly, so it can overshoot a little between far-apart stops). 0 / start is the seam's end nearer the
    point from (default: its lower end). A closed loop takes one radius or stops, not [start, end]. fn(edge) may return
    any of these. A FILLET FITS RATHER THAN FAILS: a radius of exactly half a thickness (a full round) builds; when two
    selected edges are too close for both radii, each keeps its radius and NARROWS only where the other is near (a wall
    fillet past a boss), or, where it is as tight all the way along, is built at what the gap allows; when the
    selection still will not build, each seam is filleted on
    its own, at half or a quarter of its radius if need be, or left sharp. Whenever an edge did not take the radius asked
    for, the cell's log carries a warning naming each such edge and what it got — READ IT, and change the radius or the
    selection if the fitted result is not what was meant. strict: true makes any of that an error instead (use it when
    the exact radius matters). Only when no edge can be filleted at all is it an error. On an imported body whose seams
    run into complicated corners there is also a LOCAL fillet (tried by itself; local: true goes straight there, local:
    false never does): each seam is filleted inside a tube cut out around it and fused back, stopping setback short of
    the seam's ends and fading to nothing over runout (default 3 × radius); one radius only; chamfer(shape, edgeQuery, distance | {distances:[a,b], face:faceQuery}
    | {distance, angle, face}); shell(shape, faceQuery|null, thickness) — POSITIVE hollows INWARD, negative grows outward,
    null query seals a void; shell BEFORE filleting whenever a fillet radius is not over the wall thickness (the inward offset
    collapses such a fillet and the shell fails); lofts and other cornered curved bodies shell by whole-body offset, which can only OPEN planar faces; offset(shape, distance) grows every face (negative shrinks);
    pushPull(shape, planarFaceQuery, distance) — Press Pull: move faces out (+) or in (−);
    draft(shape, faceQuery, deg, {pull=[0,0,1], neutralAt}) tapers faces for mould release, faces staying put on the
    neutral plane (default: the bottom along pull); split(shape, origin, normal) | split(shape, toolShape) -> {above, below};
    simplify(shape) merges coplanar faces and collinear edges a pattern or pushPull left behind
  patterns: linearPattern(shape, [dx,dy,dz], count); circularPattern(shape, count, {axis, origin, angle:360});
    pathPattern(shape, path, count, {orient:true}) — all return the copies FUSED: pattern a tool then subtract, a boss then union.
    mirror(shape, 'XY'|'XZ'|'YZ', origin, {keep:true}) — keep fuses the image onto the original, as Fusion's Mirror does
  placement: translate(shape,[x,y,z]); rotate(shape, deg, axis=[0,0,1], origin); scale(shape, factor, origin) (uniform only)
  construct: planeOf(shape, planarFaceQuery) -> {origin, normal, xDir} with origin at the face's CENTRE, so a sketch about
    (0,0) lands mid-face; plane(origin, normal, xDir?); planeThrough(a, b, c);
    pivotPlane(plane, deg, axis?) — plane at an angle; midplane(shape, faceQueryA, faceQueryB);
    axisOf(shape, cylindricalFaceQuery) -> {origin, direction, radius} for revolve / circularPattern / thread.
    A plane object goes straight into a sketch: sk.sketch().on(brep.planeOf(input, q.faces(input).planar().facing('+z').expect(1)))
  measures: volume(shape); area(shape); bbox(shape) -> {min,max,size}; bodies(shape) -> count of separate solids;
    centroid(shape) -> [x,y,z]; mass(shape, g/cm³) -> grams;
    distance(a, b) closest approach; length(shape, edgeQuery) total edge length
  importStep(file, {body}) — an exact solid from a STEP file in the project folder (path relative to it): body i in file
    scoped(fn) — build inside fn (one part: a sheet metal make, a union of many pieces) and keep only what it returns; the kernel's scraps go at once. Big cells need it, the kernel has ~3 GB.
    order, or every body as one compound. Parsed once per file; then edit it like anything built here (pushPull, split, subtract).
  NOT available (kernel build lacks the binding): delete/replace face, non-uniform scale, surface tools, text.

q — q.faces(shape) / q.edges(shape), then chain filters. A revolved line reads as cylindrical/conical and a shelled
  cylinder's inner wall as cylindrical, whatever OCCT calls the surface underneath.
  kinds: planar() cylindrical() conical() spherical() toroidal() | linear() circular() elliptical() | ofKind('PLANE',...)
  noSeams() for edges: a drilled hole (any round face) has a straight SEAM edge down its wall, which linear().along('z')
    counts with the real corners. Write q.edges(s).linear().along('z').noSeams() whenever the body has, or may later get, holes.
  direction: along('z'|'+x'|[0,0,1]) for edges; facing('+z', toleranceDeg=5) for faces (sign matters: '+z' is the top,
    'z' is both) — a drafted wall is a few degrees off its axis, so pass a wider tolerance or use .atExtreme()
  measure: ofLength(v,tol) ofArea(v,tol) ofRadius(v,tol) ofDiameter(v,tol) largerThan(v) smallerThan(v)
  place: near([x,y,z], dist) inBox([x,y,z],[x,y,z]) atExtreme('+z')
  holes({diameter, form, through}): the recognized holes (cadgang_cells_topology's features.holes) — for faces their
    walls, shoulders and floor, for edges the rims they open at: brep.chamfer(s, q.edges(s).holes({diameter: 3.2}).expect(8), 0.3)
  combine: either(s => s.linear(), s => s.circular()) exclude(s => s.facing('-z')) where(d => d.area > 10)
  finish: expect(n) — ASSERT the count and carry on; count(); one(); all(); explain()
  Kinds in topology and descriptors: PLANE CYLINDER CONE SPHERE TORUS, then BSPLINE_SURFACE / OFFSET_SURFACE for the rest.

Always end a query with .expect(n). A query that matches an unexpected number of entities then fails the cell loudly instead of quietly building a different part. A query that matches nothing is always an error.

sk — 2D sketches under constraint, for profiles a primitive cannot express. sk.sketch() starts an empty one;
  sk.saved() returns the sketch stored on THIS cell — the one the user DRAWS AND DRAGS in the canvas. Constraints and
  s.on(plane) the CODE adds to it apply when the cell builds and are NOT written back to the stored sketch (the canvas
  stays the human's); a drawn sketch is on XY unless the draw or the code says otherwise;
  sk.hasSaved() tests for it. A cell whose code calls sk.saved() gets a drawing canvas in the transcript,
  whether or not a sketch is stored yet, and the user draws lines, rectangles, circles and arcs into it there.
  So when the profile is a shape someone should draw rather than describe — an outline, a bracket, a cam —
  write the cell around sk.saved() with NO sketch and say so in the prompt, instead of inventing coordinates.
  Their gestures are stored as constrained geometry (a snapped corner becomes one shared point, a near-level
  line becomes horizontal), so the profile they draw survives the parameter changes you write.
  They can also DIMENSION on that canvas, and a dimension's value may be the NAME OF ONE OF THIS CELL'S PARAMS —
  so declare the params you want them to drive (\`export const params = { width: 40 }\`) even when the program
  never reads them itself. A dimension typed as 'width' binds the drawn geometry to that slider forever after.
  geometry: point(x,y,{fixed}) -> index; anchor(x,y) a pinned point (every sketch wants at least one);
    line(a,b) / circle(c, r) / arc(c, a, b) counter-clockwise from a to b — a, b, c are POINT INDICES from point()/anchor(),
    never coordinates; each returns an entity index;
    rectangle(x1,y1,x2,y2) -> four already-squared lines; polygon(cx,cy,sides,r) -> lines, equal-sided;
    slot(x1,y1,x2,y2,r) -> [line, arc, line, arc], tangent and parallel; on(plane, offset=0) sets the plane — a name
    ('XY'|'XZ'|'YZ'|'YX'|'ZX'|'ZY') or a brep.planeOf(...) object — and slides it along the normal
  constraints: coincident(p,p) horizontal(line) vertical(line) distance(line,v) distance(p,p,v)
    distanceX(p,p,v) distanceY(p,p,v) — SIGNED, b minus a; radius(e,v) diameter(e,v) equal(e,f)
    parallel(e,f) perpendicular(e,f) angle(e,f,degrees) tangent(line|curve, curve) pointOn(p,e) concentric(e,f)
  Any dimension value may be a NUMBER or the NAME OF A PARAM as a string: s.distance(l, 'width') follows the slider.
    That is the whole point of a sketch over a point list — write the intent, not the coordinates.
  solve({params}) returns {converged, dof, redundant, iterations}; brep.extrude/revolve solve it for you if you did not.
    Starting coordinates only need to be roughly right — the solver pulls them onto the dimensions, and a rough
    pose is what picks between the two answers a tangency or a mirror has. So for TANGENT ARCS start close: put the
    arc's centre and ends near where they belong, or the solver keeps a wrong branch (a huge arc, a crossed loop).
    Solved positions are persisted, so a parameter round-trip can settle on a different valid branch; write queries
    that survive that (.atExtreme, .near, .largerThan) rather than exact lengths.
  Sketch geometry must form CLOSED loops. Nesting is read from containment: a loop inside the boundary is a hole,
    a loop inside a hole is an island, and so on.
  dof > 0 means the sketch is under-constrained: it built, but the solver chose the free part of the shape for you —
  possibly on the FIRST solve, not only after a parameter change — so an under-constrained hook can come out a wedge
  that satisfies every constraint you wrote. Aim for dof 0, and look at the preview whenever dof is not. 'redundant' means you said something twice; harmless but noise.

assert — machine-checkable intent. Each one MEASURES, records the number in the transcript, and throws if it misses.
  ok(cond, msg); volumeUnder(shape, mm³); volumeOver(shape, mm³); fitsIn(shape, [x,y,z])
  minWall(shape, mm) — thinnest wall anywhere, by casting rays into the solid from all over its surface. SAMPLED:
    biased low by tessellation (safe direction), and a thin spot smaller than the sample spacing can hide.
  clearance(shape, queryA, queryB, mm) — exact closest approach between two sets of faces or edges; both queries are
    resolved on \`shape\`, so union the parts first and write queries that pick each part's faces on the combined body.
  watertight(shape) — the mesh that would be exported is closed. Judged on the tessellation, which is what ships.
  singleBody(shape) — the result is ONE connected solid, not a compound of parts that never met.

MORE VOCABULARY — three more arguments a cell can take, each with its own reference. Read it with cadgang_reference {topic}
BEFORE writing code that uses one: that is one call, and a guessed signature costs more turns than that.
  sm    topic 'sheetmetal'  a part bent from one flat sheet to a shop's gauge table (SendCutSend): base, flanges, cuts,
                            PEM hardware, countersinks, the shop's rules checked, and its flat pattern for the DXF export
  ply   topic 'plywood'     plywood parts slotted together for a CNC router, and their cut file
  soft  topic 'softgoods'   garments and bags as cell code: pieces cut flat from fabric, sewn edge to edge, pinned to
                            hardware and draped on a body under gravity

ASSERTION CELLS — add a cell with kind: 'assert' and its program states claims instead of building geometry.
  export default ({ assert, input }) => { assert.minWall(input, 1.5); assert.watertight(input); };
  It passes 'input' straight through, so it can sit anywhere in the stack without becoming a link in the chain.
  A failed assertion fails the DOCUMENT, not the stack: the geometry still builds and still renders (looking at the
  part is how you fix it), but STEP export REFUSES until it passes or the assertion cell is deleted.
  Claims run as ordinary statements, so the first failure stops the ones after it in the SAME cell — put
  independent claims in separate cells if you want to see all of them at once.
  Write assertions for the things the prompt implied but the code cannot show: a wall that must survive a
  parameter change, a clearance a part is built to, a volume budget. That is the loop closing.

The program runs in an isolated realm: no filesystem, network, timers, or process, and a wall-clock budget. Standard JS (Math, Array, loops, functions) is available, so arrays of holes, patterns and derived dimensions are ordinary code. console.log(...) works: each line lands in the cell's \`logs\` in cadgang_cells_evaluate — the way to inspect a plane object, a bbox, or a count while authoring.

LIVE AUTHORING — the user watches the Cells page while you work. Build in visible, meaningful steps: one cell for each feature or part the user may want to review or steer (base form, shell, openings, bosses, pattern, fillets, checks). Add each step (its answer carries the evaluation; look: true adds the picture) before continuing. Never build a whole model in private code or one giant cell and reveal it only at the end. If a step will take time, add its cell first so its prompt appears before compiling it. The page automatically follows this session's project and refreshes after every committed cell change.

THE AUTHORING LOOP — ONE CALL PER STEP. cadgang_cells_add, _update and _compile answer with the evaluation
(every broken cell, this cell's logs and checks, failing assertions, volume/area/bbox) and, with look: true, a
rendered picture. Do NOT follow them with cadgang_cells_evaluate or cadgang_cells_render: that is two wasted
turns the user sits through. To change existing code send 'edits' (find-and-replace), never the whole program again.
  1. cadgang_cells_add with the prompt and the code; look: true when the shape is worth seeing
  2. cadgang_cells_topology — read the real faces and edges, when the next step needs to pick some
  3. cadgang_cells_query — confirm a query catches what you meant, when it is not obvious
  4. cadgang_cells_add the next operation, or cadgang_cells_compile with edits to fix this one
  5. (the answer already says whether every cell is 'ok' and 'assertionsPass' is true)
  6. cadgang_cells_render only for another angle
  7. add an assertion cell for what the prompt promised, so the next parameter change re-checks it
  8. cadgang_cells_robustness once the part is whole: every parameter nudged down and up, the ones that break it named`;

/**
 * What cadgang_cells_add's description carries. Claude Code cuts an MCP tool description short (near 4,000 characters
 * when the tools are loaded up front, as cadgang_cells_ask loads them; near 16,000 through tool search), and for
 * months that cut fell in the middle of CELL_API: no session ever saw the queries' filters, assert, or the authoring
 * loop. So the description is this card, sized to arrive whole, and the reference is one cadgang_reference call.
 * test/mcp-module.test.js holds every description under the cut.
 */
// Said by the tools that edit a cell: the delta is only worth its tokens if the model reads the flag. Not in cadgang_cells_add's
// description, which is full (Claude Code cuts one near 4,000 characters, test/mcp-module.test.js): there the 'expect' argument says it.
const DELTA = `The answer's 'delta' lists the bodies of the output this edit changed, one line each (volume and box, a move, added, removed), and counts the rest. Its 'alsoChanged' are changed bodies the edit was not aimed at: any body not named for the edited cell or, with 'expect', not named there. Read it on every edit; if one of them should have stayed as it was, fix the edit before building on it.`;

const CELL_CARD = `A cell program is ES-module source with exactly two exports. Millimetres.

  export const params = { w: 60, d: 40, h: 24, r: 3 };
  export default ({ p, brep, q, sk, assert, input, inputs }) => {
    let s = brep.box(p.w, p.d, p.h);
    s = brep.fillet(s, q.edges(s).linear().along('z').expect(4), p.r);
    return brep.shell(s, q.faces(s).planar().facing('+z').expect(1), 2);
  };

Hoist every number a human might turn into params. The program MUST return a solid. input is the previous cell's solid; inputs.<id> is a cell named in refs; a program that mentions neither starts a new part.

THE EVERYDAY CARD. brep ops are pure: shape in, new shape out.
  box(sx,sy,sz,{center}) is centred in x and y and sits on z=0 (center:'xyz' centres it fully, '' puts a corner at the origin); cylinder(r,h,{center}) likewise, about z; cone(r1,r2,h); sphere(r); torus(R,r)
  union / subtract / intersect(base, ...tools); compound(...shapes) keeps separate bodies; name(shape, 'lid, aluminum')
  hole(shape, [x,y,z], diameter, {depth (omit = through), direction=[0,0,-1], counterbore:{diameter,depth}, countersink:{diameter,angle:90}}) drills from the point along direction: put the point ON the face it enters (the top face, for the default)
  fillet(shape, edgeQuery, r); chamfer(shape, edgeQuery, d); shell(shape, faceQuery, t) hollows inward and opens the queried faces
  translate(shape,[x,y,z]); rotate(shape, deg, axis=[0,0,1], origin); mirror(shape,'XY'|'XZ'|'YZ', origin, {keep:true})
  linearPattern(shape,[dx,dy,dz],count); circularPattern(shape,count,{axis,origin,angle:360}): the copies come back FUSED, so pattern a tool and then subtract it
  extrude(sketch, distance); revolve(sketch, axis=[0,0,1]). A sketch: const s = sk.sketch().on('XY'|'XZ'|'YZ', offset); then, as separate statements (they return indices, not the sketch, so do not chain them), s.rectangle(x1,y1,x2,y2), s.polygon(cx,cy,sides,r) with r to the corners, s.slot(x1,y1,x2,y2,r), s.circle(s.point(x,y), r). Loops must close; a loop inside a loop is a hole.
  volume(shape); bbox(shape) -> {min,max,size}; console.log(...) lands in the cell's logs
  q.edges(s) / q.faces(s), then filters: linear() circular() planar() cylindrical(); along('z'); facing('+z'); ofRadius(v) ofLength(v); near([x,y,z], dist); atExtreme('+z'); noSeams() (a hole's wall has a straight seam edge that linear().along('z') counts). ALWAYS end a query with .expect(n): a wrong count then fails loudly instead of building another part.

EVERYTHING ELSE is in cadgang_reference {topic: 'cells'}: loft, sweep, pipe, thread, rib, draft, split, pushPull, offset, variable fillets, construction planes, paths, sketch lines, arcs and constraints, dimensions that follow params, sketches the user draws, every q filter, assert.* and assertion cells, importStep, sel (the user's picks), and the caveats of the ops above. Read it once before writing anything this card does not spell out: that is one call, and a guessed signature costs more turns than that. Topics sheetmetal (sm), plywood (ply), softgoods (soft).

ONE CALL PER STEP. cadgang_cells_add, _update and _compile answer with the evaluation (broken cells, logs, volume, area, bbox) and, with look: true, a picture: do not follow them with cadgang_cells_evaluate or cadgang_cells_render. Fix or change a cell's code with cadgang_cells_compile {id, edits: [{old, new}]}, never the whole program again (cadgang_cells_update marks it hand-edited, and it then needs a compile anyway). The user watches the stack build, so give each feature or part they may want to steer its own cell.`;

const CELL_STATUS = `Cell status: 'ok' (code matches prompt) | 'stale' (prompt edited past the code) | 'diverged' (code hand-edited past the prompt) | 'awaiting_pick' (needs a user selection). Evaluation failure is reported by cadgang_cells_evaluate, not stored on the cell — as is 'failed', which is an assertion cell whose claim missed, and 'skipped', an assertion cell not run because checks are off (the checks arg).`;

/** A topology answer over this many characters opens with how to ask for less of it. */
const TOPOLOGY_LONG = 20000;

/**
 * Register the cell tools.
 *
 * `call`, `ok` and `fail` are the same HTTP and result helpers the v1 tools use,
 * passed in rather than duplicated.
 */
export function registerCellTools(server, { call, ok, fail, base, headers }) {
  const paramValue = z.union([z.number(), z.string(), z.boolean()]);

  /** A PNG route as base64. (`call` reads JSON only.) */
  async function png(route, notes) {
    const res = await fetch(`${base}/api${route}`, { headers });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `CADgang API error (HTTP ${res.status})`);
    if (notes && res.headers.get('x-render-note')) notes.push(decodeURIComponent(res.headers.get('x-render-note')));   // what was cut and numbered
    return Buffer.from(await res.arrayBuffer()).toString('base64');
  }

  /**
   * What an edit did, in the same answer as the edit: the stack evaluated (every broken cell, the
   * edited cell's logs and checks, failing assertions, measures) and, with look, the picture. One
   * round trip instead of edit → evaluate → render, each of which is a model turn.
   */
  const AFTER = {
    evaluate: z.boolean().optional().describe('false: return at once without evaluating (default true: the answer carries the evaluation, so no cadgang_cells_evaluate call is needed)'),
    look: z.union([z.boolean(), z.object({ yaw: z.number().optional(), pitch: z.number().optional() })]).optional()
      .describe('true: also return a rendered picture of the result (no cadgang_cells_render call needed); {yaw, pitch} picks the view'),
    done: z.array(z.string()).optional()
      .describe("Ids of the user's notes (markups) this change answers: marked done once the cell evaluates ok, so no cadgang_markup_done call is needed. Left open if it fails."),
    expect: z.array(z.string()).optional()
      .describe("Names of the bodies this edit is meant to change, e.g. ['lid', 'gasket'] (default: the bodies named for the edited cell). The answer's 'delta' lists every body of the output that changed, and the ones not named here under 'alsoChanged': read that on every edit. Pass it when other bodies are meant to follow the edit (shared dimensions, a part the fasteners sit on) or the cell's bodies carry other names; [] says no body should change."),
  };
  /** Before an edit: the server notes the output as it stands, to tell the delta from (no build; an older server has no such route, and then there is no delta). */
  const baseline = () => call('/cells/baseline', { method: 'POST' }).catch(() => null);
  const deltaQuery = (id, expect) => `&delta=1&edited=${encodeURIComponent(id)}${expect ? `&expect=${encodeURIComponent(JSON.stringify(expect))}` : ''}`;
  async function after(result, id, { evaluate = true, look, done, expect } = {}) {
    if (!evaluate && !look && !done?.length) return ok(result);
    const out = { cell: { id: result.id, status: result.status, params: result.params } }, content = [];   // not the code back again: Claude just wrote it
    if (evaluate) {
      try {
        let ev = await call(`/cells/evaluate?stopOnError=0${deltaQuery(id, expect)}`);
        const delta = ev.delta;   // of the output, so from this run and not the cell's own below
        if (id && !ev.order.includes(id)) ev = await call(`/cells/evaluate?stopOnError=0&cell=${encodeURIComponent(id)}`);   // off the output's chain: evaluate it itself
        const tell = (c) => c.id === id || c.status !== 'ok' || c.logs?.length;
        out.evaluation = {
          shown: ev.shown,
          ok: ev.cells.filter((c) => !tell(c)).map((c) => c.id),
          cells: ev.cells.filter(tell).map((c) => ({ id: c.id, status: c.status, ms: c.ms, ...(c.error && { error: c.error }), ...(c.logs?.length && { logs: c.logs }), ...(c.checks?.length && { checks: c.checks }) })),
          assertionsPass: ev.assertionsPass,
          failing: ev.assertions.filter((a) => !a.ok),
          measures: ev.measures,
        };
        if (delta !== undefined) out.delta = delta;
      } catch (e) { out.evaluation = { error: e.message }; }
    }
    if (done?.length) {   // the note goes green when its change is on screen, not before
      const mine = out.evaluation?.cells?.find((c) => c.id === result.id);
      try { out.notes = !evaluate || mine?.status === 'ok' || out.evaluation?.ok?.includes(result.id) ? await call('/view/markup/done', { method: 'POST', body: { ids: done } }) : { done: [], left: 'open: the cell did not evaluate ok' }; }
      catch (e) { out.notes = { error: e.message }; }
    }
    if (look) {
      const qs = new URLSearchParams({ yaw: String(look.yaw ?? -35), pitch: String(look.pitch ?? 25), width: '640', height: '480' });
      try { content.push({ type: 'image', data: await png(`/cells/preview.png?${qs}`), mimeType: 'image/png' }); }
      catch (e) { out.look = `No picture: ${e.message}`; }
    }
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }, ...content], structuredContent: out };
  }

  /** Find-and-replace edits on a cell's code: a one-line change costs one line of output, not the whole program again. */
  const EDITS = z.array(z.object({ old: z.string(), new: z.string() })).optional()
    .describe("Find-and-replace edits applied in order to the cell's CURRENT code, instead of resending the whole program in 'code'. Each 'old' must occur exactly once. Use this for any change smaller than a rewrite — it is much faster.");
  async function editedCode(id, edits) {
    let code = (await call('/cells/document')).cells.find((c) => c.id === id)?.code;
    if (code == null) throw new Error(`Cell '${id}' has no code to edit`);
    for (const e of edits) {
      const n = code.split(e.old).length - 1;
      // The code as it stands rides on the error: an edit written from memory of an older version is put right in the next call, with no read between.
      if (n !== 1) throw new Error(`edit 'old' must occur exactly once in cell '${id}', found ${n}: ${JSON.stringify(e.old.slice(0, 80))}. Nothing was changed. The cell's code now:\n${code.length > 30000 ? '(long: cadgang_cells_get with this id)' : code}`);
      code = code.replace(e.old, () => e.new);
    }
    return code;
  }

  const sketchSchema = z.object({
    plane: z.union([
      z.enum(['XY', 'XZ', 'YZ', 'YX', 'ZX', 'ZY']),
      z.object({ origin: z.array(z.number()).length(3), normal: z.array(z.number()).length(3), xDir: z.array(z.number()).length(3).optional() }),
    ]).optional().describe("A named plane, or a {origin, normal, xDir?} object such as brep.planeOf returns"),
    offset: z.number().optional().describe('Distance along the plane normal'),
    points: z.array(z.object({ x: z.number(), y: z.number(), fixed: z.boolean().optional() })),
    entities: z.array(z.object({
      type: z.enum(['line', 'circle', 'arc']),
      a: z.number().int().optional(),
      b: z.number().int().optional(),
      c: z.number().int().optional(),
      r: z.number().optional(),
    })),
    constraints: z.array(z.object({ type: z.string() }).passthrough()),
  }).describe('A stored sketch the user can drag: points, entities and constraints. Read it back with sk.saved(). Omit it and the canvas starts empty for them to draw into, which is the right move when the profile is theirs to shape. Omit both this and sk.saved() when the program builds its own sketch with sk.sketch(): the usual case.');

  server.registerTool(
    'cadgang_reference',
    {
      title: 'Read a part of the cell or softgoods reference',
      description: `The reference. A tool's description carries only its everyday card (cadgang_cells_add for cells, cadgang_softgoods_set and cadgang_softgoods_trim for softgoods); this is the rest. Read a topic once per session, before writing what uses it.

Topics:
  - cells: every brep operation with its options and caveats, the q filters, sketches and constraints (sk), assert and assertion cells, the authoring loop
  - sheetmetal: sm, parts bent from one flat sheet to a shop's gauge table
  - plywood: ply, flat plywood parts slotted together and their cut file for a CNC router
  - softgoods: soft, garments and bags as cell code
  - softgoods-design: the whole format cadgang_softgoods_set writes (seam spans, measurements, grades, the avatar, bodies, physics, the draped result)
  - softgoods-trims: every spec key of each kind of trim, and what the exports gain`,
      inputSchema: { topic: z.enum(['cells', ...Object.keys(CELL_TOPICS), ...Object.keys(SOFTGOODS_TOPICS)]) },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ topic }) => ({ content: [{ type: 'text', text: topic === 'cells' ? CELL_API : CELL_TOPICS[topic] || SOFTGOODS_TOPICS[topic] }] })
  );

  // Not offered to the Claude that cadgang_cells_ask itself starts (src/ask.js sets CADGANG_NO_ASK).
  if (!process.env.CADGANG_NO_ASK) server.registerTool(
    'cadgang_cells_ask',
    {
      title: 'Model it where the user can watch the code being written',
      description: `Hand a modelling job to a second Claude that the user can WATCH WRITE: the Cells pane shows each cell's code appearing character by character as it is generated, then the build, then the part. Your own cadgang_cells_add calls reach the pane only once you have finished writing them, so with those the user sees nothing while you type.

Use it when the user wants to watch the work happen ("show me", "let me watch", "live", "realtime"), for a new part or a self-contained change. The other Claude knows nothing of this conversation and sees only the cell document: write the brief as a complete specification — dimensions, features, which existing cells to change, what to check. It answers with a short summary; read the result with cadgang_cells_get or look with cadgang_cells_render.

It costs a few seconds of start-up, so for one small edit your own cadgang_cells_update with 'edits' is quicker.

Args:
  - brief: the whole job, in words
  - continue: true to carry on the previous ask in this folder (it remembers what it built and why)`,
      inputSchema: { brief: z.string().describe('The complete specification of what to model or change'), continue: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ brief, continue: more }) => {
      try { return ok(await ask(brief, { rest: more ? ['-c'] : [] })); } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_get',
    {
      title: 'Get the cadgang cell document',
      description: `Return the v2 cell document: the ordered stack of cells with each one's prompt, code, params, refs, selections and status, plus the output cell and revision.

A document is an ordered stack, not a free graph. A cell with no 'refs' consumes the previous cell's result. Explicit refs may only point BACKWARDS, which is what makes cycles impossible.

${CELL_STATUS}`,
      inputSchema: { id: z.string().optional().describe('Only this cell: much less to read than the whole document when one cell is all you need') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      try {
        const doc = await call('/cells/document');
        if (!id) return ok(doc);
        const cell = doc.cells.find((c) => c.id === id);
        return cell ? ok({ revision: doc.revision, cell }) : fail(new Error(`No cell '${id}': the document has ${doc.cells.map((c) => c.id).join(', ')}`));
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_add',
    {
      title: 'Add a cell to the cadgang cell stack',
      description: `Append a cell: a natural-language prompt plus the geometry program it compiles to. The prompt is the source of record and the code is a LOCKFILE: geometry never regenerates from a prompt on its own.

id is the part's name, which the user sees and later cells refer to. Name what it IS ('battery_lid', 'm3_boss_array', 'usb_c_cutout'), never 'cell_3', 'part', 'body' or 'box'.

${CELL_CARD}`,
      inputSchema: {
        id: z.string().describe("The part's descriptive name, e.g. 'battery_lid' (never generic like 'cell_3' or 'part')"),
        prompt: z.string().optional().describe('What this cell does, in words'),
        code: z.string().optional().describe('The cell program'),
        refs: z.array(z.string()).optional().describe('Cell ids consumed (default: the previous cell)'),
        params: z.record(paramValue).optional(),
        selections: z.record(z.enum(['face', 'edge'])).optional().describe('Picks the user must make'),
        sketch: sketchSchema.optional(),
        kind: z.enum(['model', 'assert']).optional()
          .describe("'assert' makes this a check that fails the document rather than a step that builds geometry"),
        at: z.number().int().optional().describe('Insert position'),
        compiledBy: z.string().optional().describe('Model that authored the code'),
        ...AFTER,
        checks: z.boolean().optional().describe("false: skip the assertion cells (the clash checks) on every evaluate and render from now on — for a quick edit to one part (a fillet, a hole, a dimension) where the checks cost more than the edit. true runs them again. Exports always run them, and 'assertionsPass' is false while they are off."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ checks, evaluate, look, done, expect, ...args }) => {
      try {
        if (checks !== undefined) await call('/cells/document/checks', { method: 'POST', body: { on: checks } });
        await baseline();
        return after(await call('/cells', { method: 'POST', body: args }), args.id, { evaluate, look, done, expect });
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_update',
    {
      title: 'Edit a cell',
      description: `Change a cell's params, prompt, refs, or code.

Use this for PARAMETERS — that is the whole point of hoisting them. Changing a param re-runs the committed program and leaves the cell 'ok'; turning a knob is not a change of intent.

Editing 'prompt' here marks the cell 'stale' and does NOT touch the geometry. Editing 'code' here marks it 'diverged'. To change what the part IS, edit the prompt and then call cadgang_cells_compile with the new code — that is the only route back to 'ok', and it records the provenance.

${DELTA}

${CELL_STATUS}`,
      inputSchema: {
        id: z.string().describe('Cell id'),
        params: z.record(paramValue).optional().describe('Parameter values to change'),
        prompt: z.string().optional().describe('New prompt (marks the cell stale)'),
        code: z.string().optional().describe('New code (marks the cell diverged)'),
        edits: EDITS,
        ...AFTER,
        refs: z.array(z.string()).optional().describe('Cells consumed; must point backwards'),
        selections: z.record(z.enum(['face', 'edge'])).optional(),
        sketch: sketchSchema.optional(),
        kind: z.enum(['model', 'assert']).optional(),
        checks: z.boolean().optional().describe("false: skip the assertion cells (the clash checks) on every evaluate and render from now on — for a quick edit to one part (a fillet, a hole, a dimension) where the checks cost more than the edit. true runs them again. Exports always run them, and 'assertionsPass' is false while they are off."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ id, checks, evaluate, look, done, expect, edits, ...body }) => {
      try {
        if (checks !== undefined) await call('/cells/document/checks', { method: 'POST', body: { on: checks } });
        if (edits?.length) body.code = await editedCode(id, edits);
        await baseline();
        return after(await call(`/cells/${encodeURIComponent(id)}`, { method: 'PATCH', body }), id, { evaluate, look, done, expect });
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_compile',
    {
      title: 'Commit a recompiled cell',
      description: `Replace a cell's program with code you generated from its prompt, and record that the two now agree.

This is the only path back to status 'ok'. It is deliberately separate from cadgang_cells_update because the difference between "regenerated from the prompt" and "someone edited the code by hand" is exactly the provenance the lockfile exists to record.

Params the new program still declares keep whatever value the user had dialled in; params it dropped are removed.

${DELTA}

The everyday cell API is in cadgang_cells_add's description; cadgang_reference {topic: 'cells'} is the whole of it.`,
      inputSchema: {
        id: z.string().describe('Cell id'),
        code: z.string().optional().describe("The recompiled program, whole. For a small change send 'edits' instead."),
        edits: EDITS,
        ...AFTER,
        prompt: z.string().optional().describe('Prompt this code was compiled from'),
        params: z.record(paramValue).optional().describe('Values to carry over'),
        compiledBy: z.string().optional().describe("Model that authored it, e.g. 'claude-opus-5'"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ id, evaluate, look, done, expect, edits, ...body }) => {
      try {
        if (edits?.length) body.code = await editedCode(id, edits);
        if (body.code == null) throw new Error("cadgang_cells_compile needs 'code' or 'edits'");
        await baseline();
        return after(await call(`/cells/${encodeURIComponent(id)}/compile`, { method: 'POST', body }), id, { evaluate, look, done, expect });
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_delete',
    {
      title: 'Delete a cell',
      description: `Remove a cell from the stack. Refused while a later cell references it — rewire that cell first.

The stack is evaluated after, and the answer says which cells no longer build ('broken'). ${DELTA}`,
      inputSchema: { id: z.string().describe('Cell id'), evaluate: AFTER.evaluate, expect: AFTER.expect },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ id, evaluate = true, expect }) => {
      try {
        await baseline();
        const out = await call(`/cells/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (evaluate) try {
          const ev = await call(`/cells/evaluate?stopOnError=0${deltaQuery(id, expect)}`);
          const broken = ev.cells.filter((c) => c.status !== 'ok' && c.status !== 'skipped').map((c) => ({ id: c.id, status: c.status, error: c.error }));
          if (broken.length) out.broken = broken;
          if (ev.delta !== undefined) out.delta = ev.delta;
        } catch { /* the last cell went: nothing is left to evaluate */ }
        return ok(out);
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_topology',
    {
      title: 'Read the topology of a cell result',
      description: `Return every face and edge of a cell's solid with the properties a query filters on — this is how you SEE the model.

  features.holes: the holes read from those faces, so you need not piece them together: form (simple, counterbore, countersink, taper, stepped), diameter (the narrowest bore), depth, through, at (centre of the mouth: the open end, the wider one, else the +x/+y/+z one), axis (from there into the hole), steps from the mouth inward when it has several, and its face and rim-edge numbers. Holes alike and evenly placed are ONE entry with count and pattern — line (pitch, along), grid (counts, pitch, along) or circle (bolt-circle diameter), each with centre — and 'at' is then its first hole. Only what is surely a hole is listed: no slot, no boss, no partial round, no hole cut in halves. A query picks them with .holes({diameter, form, through}).
  faces, one per line: i (its number), surface kind, area, center, normal, radius, bbox, anchor
  edges, one per line: i, curve kind, length, center, start, end, direction, radius, closed, seam, bbox, anchor
  A field that does not apply is left out (a plane has no radius, an arc no direction).
  bodies (an assembly): each body's name and the first and last of its face and edge numbers
  measures: volume, surface area, bounding box

Read this before writing a query, and again after an operation to confirm it did what you meant. Note the numbers are positional and change as the model changes — never reference geometry by number. Turn what you learn here into a QUERY (cadgang_cells_query), which survives a parameter change.

An assembly's answer is long. Ask for less, the numbers staying the same: one body, one list, or both.

Args:
  - cell: cell id (defaults to the output/last cell)
  - body: only this body's faces, edges and holes: a name from 'bodies' (or the start of one), or its place in that list counting from 0
  - only: 'faces', 'edges' or 'holes': that list alone`,
      inputSchema: { cell: z.string().optional(), body: z.union([z.string(), z.number()]).optional(), only: z.enum(['faces', 'edges', 'holes']).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ cell, body, only }) => {
      try {
        const qs = new URLSearchParams(Object.entries({ cell, body, only }).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]));
        const t = await call(`/cells/topology?${qs}`);
        // A face or an edge is one line, without what is the same on every line ('type') or does not apply (null): indented
        // as the other answers are, fourteen bodies were 255,000 characters, most of them spaces.
        const slim = (list) => list?.map((d) => Object.fromEntries(Object.entries(d).filter(([k, v]) => v !== null && k !== 'type')));
        const out = { ...t, ...(t.faces && { faces: slim(t.faces) }), ...(t.edges && { edges: slim(t.edges) }) };
        const rows = (v) => (Array.isArray(v) && v.length ? `[\n${v.map((x) => JSON.stringify(x)).join(',\n')}\n]` : JSON.stringify(v));
        const text = (o) => `{\n${Object.entries(o).map(([k, v]) => `${JSON.stringify(k)}: ${rows(v)}`).join(',\n')}\n}`;
        const size = text(out).length;
        const all = size > TOPOLOGY_LONG ? { note: `This answer is ${size} characters. To read less, with the same numbers: ${t.bodies && !body ? `body (one of 'bodies': ${t.bodies.map((b) => b.name).join('; ')}), ` : ''}${only ? '' : "only: 'faces', 'edges' or 'holes', "}or cadgang_cells_query for the faces or edges one query keeps.`, ...out } : out;
        return { content: [{ type: 'text', text: text(all) }], structuredContent: all };
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_query',
    {
      title: 'Test a geometry query against a cell result',
      description: `Resolve a query expression against a cell's solid and report what it catches, WITHOUT changing the document.

Use this before every fillet, chamfer, or shell. Confirming an expression selects the four vertical edges and not twelve is the difference between generated geometry you can trust and generated geometry you are hoping about.

The expression is ordinary cell-language JavaScript with 'q' and 'shape' in scope, so what you test here is exactly what you paste into the cell:

  q.edges(shape).linear().along('z')
  q.faces(shape).planar().facing('+z')
  q.edges(shape).circular().ofRadius(3).near([0, 0, 24], 5)

Returns the resolved expression, the match count, and a descriptor for each match.

Args:
  - expression: the query
  - cell: cell id to resolve against (defaults to the output/last cell)`,
      inputSchema: {
        expression: z.string().describe("e.g. q.edges(shape).linear().along('z')"),
        cell: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try { return ok(await call('/cells/query', { method: 'POST', body: args })); } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_evaluate',
    {
      title: 'Run the cell stack and report',
      description: `Evaluate the stack and report per-cell status, console output and timing, plus the final volume, area and bounding box. No geometry payload — this is the cheap "did my edit work" call.

Also returns 'assertions' (every claim any cell made, with the number it measured) and 'assertionsPass'. A cell whose status is 'failed' is an assertion cell whose claim missed: the geometry still built, but exports refuse until it passes.

Only the cells the target actually consumes are run, so an abandoned branch costs nothing.

Args:
  - cell: evaluate up to this cell (defaults to the output/last cell)
  - stopOnError: false walks the whole stack and reports every broken cell in one pass instead of one round trip per failure (default true)`,
      inputSchema: {
        cell: z.string().optional(),
        stopOnError: z.boolean().default(true),
        checks: z.boolean().optional().describe("false: skip the assertion cells (the clash checks) on every evaluate and render from now on — for a quick edit to one part (a fillet, a hole, a dimension) where the checks cost more than the edit. true runs them again. Exports always run them, and 'assertionsPass' is false while they are off."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ cell, stopOnError, checks }) => {
      try {
        if (checks !== undefined) await call('/cells/document/checks', { method: 'POST', body: { on: checks } });
        const qs = new URLSearchParams();
        if (cell) qs.set('cell', cell);
        if (stopOnError === false) qs.set('stopOnError', '0');
        return ok(await call(`/cells/evaluate${qs.size ? `?${qs}` : ''}`));
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_robustness',
    {
      title: 'Find the parameters that break the part',
      description: `Which numbers can a person drag without breaking the part? Each numeric parameter of each cell is nudged down and up, one at a time, and the document is evaluated with that one change on a copy: the document, its history and the window are not touched, and nothing is kept of the trials.

The answer leads with the count ("3 of 14 parameters are brittle") and then one line per nudge that broke something:
  - fails: a cell that built no longer does, with the kernel's error and its hint. The cell named is the one that failed, often a later cell than the one the parameter belongs to (a selection with .expect(n) that now catches other edges, a check that no longer holds).
  - builds, but: the body count changed, a closed void appeared inside a body (a hole that no longer reaches the outside), the output is empty or no longer valid, or a cell logged a warning it did not log before (a fillet fitted smaller, a cut that removed nothing).
Then 'Does nothing' (the output is the same with the parameter nudged either way: unused, or its use is clamped away), 'Fine' in one line (with the face count where a nudge changed it: worth a look when it was not meant to), 'Skipped' (booleans, strings, a value of 0, the limits of assertion cells) and 'Not reached' when the time ran out.

Fix what is brittle in the code (derive the fillet from the wall, select by what the feature is and not where it happens to sit, clamp a value to what fits), then run it again. A nudge is one full evaluation of the cells below the parameter, so name cells to keep it short on a slow document.`,
      inputSchema: {
        cells: z.array(z.string()).optional().describe('Only the parameters of these cells (default: every cell)'),
        percent: z.number().gt(0).lt(100).optional().describe('How far to nudge each way, in percent of the value (default 10)'),
        whole: z.array(z.string()).optional().describe("Parameters that are counts ('n' or 'cell.n'): moved by one each way, never below 1. A parameter carries no type, so a count not named here is nudged to a fraction like any dimension."),
        seconds: z.number().min(0).max(240).optional().describe('Stop starting new nudges after this long (default 60); the rest are listed as not reached'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ cells, percent, whole, seconds }) => {
      try {
        const qs = new URLSearchParams();
        if (cells?.length) qs.set('cells', cells.join(','));
        if (percent != null) qs.set('percent', percent);
        if (whole?.length) qs.set('whole', whole.join(','));
        if (seconds != null) qs.set('seconds', seconds);
        return { content: [{ type: 'text', text: (await call(`/cells/robustness${qs.size ? `?${qs}` : ''}`)).summary }] };   // the words are the answer
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_render',
    {
      title: 'Render a preview of the cell stack',
      description: `Raymarch the cell stack server-side and return a shaded PNG so you can SEE the geometry. Use after edits to verify visually — topology tells you what is there, this tells you whether it looks right.

Args:
  - cell: cell to render (defaults to the output/last cell)
  - yaw: orbit angle in degrees around Z (default -35)
  - pitch: elevation in degrees (default 25; 90 = top view)
  - width/height: image size in px
  - section: cut the picture open to see inside (a pocket, a wall's thickness, a counterbore, how a lid seats): {axis: 'x'|'y'|'z', at: mm along that axis (default: the middle of the part), keep: '+'|'-' the side left standing (default: the one away from the camera)}. Cut material is hatched, one tone per body.
  - labels: 'faces', 'edges' or 'both' draws on each face or edge in view its 'i' from cadgang_cells_topology of the same cell (faces black on white, edges white on black), so you can tell which face in the picture is face 14. The answer counts the ones too small to number; a larger picture numbers more.`,
      inputSchema: {
        cell: z.string().optional(),
        yaw: z.number().min(-360).max(360).default(-35),
        pitch: z.number().min(-89).max(89).default(25),
        width: z.number().int().min(64).max(1280).default(640),
        height: z.number().int().min(64).max(960).default(480),
        section: z.object({ axis: z.enum(['x', 'y', 'z']), at: z.number().optional(), keep: z.enum(['+', '-']).optional() }).optional(),
        labels: z.enum(['faces', 'edges', 'both']).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ cell, yaw, pitch, width, height, section, labels }) => {
      try {
        const qs = new URLSearchParams({
          yaw: String(yaw), pitch: String(pitch), width: String(width), height: String(height),
        });
        if (cell) qs.set('cell', cell);
        if (section) { qs.set('section', section.axis); if (section.at != null) qs.set('at', String(section.at)); if (section.keep) qs.set('keep', section.keep); }
        if (labels) qs.set('labels', labels);
        const notes = [`Rendered ${width}x${height} preview (yaw ${yaw}°, pitch ${pitch}°).`];
        return {
          content: [
            { type: 'image', data: await png(`/cells/preview.png?${qs}`, notes), mimeType: 'image/png' },
            { type: 'text', text: notes.join(' ') },
          ],
        };
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_await_pick',
    {
      title: 'Wait for the user to pick geometry',
      description: `List the picks still waiting on a human, optionally blocking until one is made.

Some references genuinely need a person: "fillet THAT edge." Declare the need when you author the cell — cadgang_cells_add with selections: {"lip": "edge"} — and the cell parks in 'awaiting_pick'. The web UI at /cells then prompts the user to click, and this tool is how you find out they have.

Each pending entry names the cell, the selection, the type wanted, and 'source' — the cell whose geometry the user will be clicking on, which is the picking cell's input.

What gets stored is a query plus an anchor (kind, position as a fraction of the part's bounding box, measure, heading) — never an index. So the pick survives a later parameter change, and when it genuinely cannot be re-found the cell asks to be picked again rather than operating on the wrong entity.

In the cell program the pick arrives as 'sel.<name>', an ordinary query:
  export default ({ brep, sel, input }) => brep.chamfer(input, sel.lip, 2);

Args:
  - waitSeconds: block up to this long (max 60) and return the moment a pick is made. 0 returns immediately. Returns timedOut: true if nobody picked — tell the user what you are waiting for rather than looping.`,
      inputSchema: {
        waitSeconds: z.number().min(0).max(60).default(0),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ waitSeconds }) => {
      try {
        const qs = waitSeconds ? `?wait=${waitSeconds}` : '';
        return ok(await call(`/cells/pending${qs}`));
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_pick',
    {
      title: 'Make a pick on the user\'s behalf',
      description: `Resolve a declared selection yourself, by naming the face or edge from cadgang_cells_topology.

Prefer letting the user click — a selection exists because the reference needed a human. Use this when the topology makes the answer unambiguous, or when the user has described the entity clearly enough in words that you can identify it in the topology listing.

The index is the 'i' field from cadgang_cells_topology on the SOURCE cell (the picking cell's input — cadgang_cells_await_pick reports which that is). It is resolved immediately and never stored; what gets stored is the anchor.

Args:
  - cell: the cell with the declared selection
  - name: the selection name
  - index: the face/edge index from topology of the source cell
  - type: 'face' or 'edge' (defaults to what the selection declared)`,
      inputSchema: {
        cell: z.string(),
        name: z.string(),
        index: z.number().int().min(0),
        type: z.enum(['face', 'edge']).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ cell, name, index, type }) => {
      try {
        return ok(await call(
          `/cells/${encodeURIComponent(cell)}/selections/${encodeURIComponent(name)}`,
          { method: 'POST', body: { index, type } }
        ));
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_history',
    {
      title: 'Version history of the cell stack',
      description: `List the versions of the cell document, or fetch one version with its rendered look.

Versions are made automatically: a structural edit (cell added/removed/moved, code, prompt, sketch, selections, output) becomes a version ~1.5 s after the burst settles; parameter scrubs become one version once the knobs have been idle 20 s; a revert or an explicit save is a version at once. Each carries an AUTO annotation written from the diff ("changed params (h 10 → 20) on 'body'; volume +100%, size z +10") plus any note you or the user added, the measures, and a PNG. They live in <project>/cadgang/history/.

Use it to tell the user what changed between two states, to find the version they liked ("the one before the lid got taller"), and before a revert.

Args:
  - n: a version number — returns that version in full with its image. Omit to list.
  - limit: with no n, how many of the newest versions to list (default 20).`,
      inputSchema: { n: z.number().int().positive().optional(), limit: z.number().int().min(1).max(200).default(20) },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ n, limit }) => {
      try {
        if (n === undefined) {
          const { dir, versions } = await call('/cells/history');
          return ok({ dir, total: versions.length, versions: versions.slice(-limit) });
        }
        const { snapshot, ...v } = await call(`/cells/history/${n}`);
        const content = [{ type: 'text', text: JSON.stringify({ ...v, cells: snapshot.cells.map((c) => ({ id: c.id, kind: c.kind, prompt: c.prompt, params: c.params })) }, null, 2) }];
        const img = await fetch(`${base}/api/cells/history/${n}.png`, { headers });
        if (img.ok) content.push({ type: 'image', data: Buffer.from(await img.arrayBuffer()).toString('base64'), mimeType: 'image/png' });
        return { content };
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_attach',
    {
      title: 'Show a file beside the cells',
      description: `Attach a file to the cell document: the viewer draws it with the model, placed where you say, and the kernel never loads it. For what is too big or too rough to be cells: a PCB's detailed STEP (Flamingo's STEP HD: thousands of bodies, part models that are triangle meshes), a scan, a vendor's model. It opens with the document from then on and reloads when the file changes. No cell sees it, so no check or interference test covers it: model as cells what must be checked. Returns the document's attachments.

Args:
  - file: STEP, IGES, STL, OBJ, GLB…, relative to the project folder or absolute
  - at: [x, y, z] mm, where the file's origin goes (default 0, 0, 0)
  - rot: degrees about x, then y, then z, before the move (a board mounted face down: [180, 0, 0])
  - replaces: words from the names of the cells' bodies this file draws in full (['thumbwheel', 'USB-C receptacle']): the viewer unticks those stand-ins so the part is not drawn twice; the cells and their checks keep them
  - remove: take the file off instead`,
      inputSchema: { file: z.string(), at: z.array(z.number()).length(3).optional(), rot: z.array(z.number()).length(3).optional(), replaces: z.array(z.string()).optional(), remove: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (body) => { try { return ok(await call('/cells/document/attachments', { method: 'POST', body })); } catch (e) { return fail(e); } }
  );

  server.registerTool(
    'cadgang_cells_save_version',
    {
      title: 'Save a version now, or annotate one',
      description: `Make a version of the current stack right now with a note, or add/replace the note on an existing version.

Do this at milestones the autosave policy cannot know about — "the bracket the user approved", "before trying the thinner wall" — and to write down WHY a change was made next to the automatic WHAT. Returns the version.

Args:
  - note: the annotation
  - n: an existing version to annotate instead of saving a new one`,
      inputSchema: { note: z.string().max(2000), n: z.number().int().positive().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ note, n }) => {
      try {
        if (n !== undefined) return ok(await call(`/cells/history/${n}/note`, { method: 'POST', body: { note } }));
        return ok(await call('/cells/history', { method: 'POST', body: { note } }));
      } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_revert',
    {
      title: 'Revert the stack to a version',
      description: `Restore the whole cell stack to version n. One undo step; also recorded as a new version ("reverted to #n"), so nothing is ever lost — reverting is itself revertible.

Look at the version first (cadgang_cells_history with n) unless the user named it.`,
      inputSchema: { n: z.number().int().positive() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ n }) => {
      try { return ok(await call(`/cells/history/${n}/revert`, { method: 'POST', body: {} })); } catch (e) { return fail(e); }
    }
  );

  // cadgang_screen lives in index.js (the viewer version, with feedback counts); the cell copy was a duplicate registration that crashed the server.

  // cadgang_markup_clear lives in index.js as well; one registration or the SDK throws at start.

  server.registerTool(
    'cadgang_cells_propose',
    {
      title: 'Propose options for the user to pick from',
      description: `Show the user 2–8 alternative versions of one cell side by side — each rendered, measured, viewable in 3D — and let THEM choose. Nothing changes in the stack until they pick.

Use it when a prompt has real design latitude ("a handle", "some way to mount this", "rounder"): write each option as a complete cell program (same shape as cadgang_cells_add: export default ({ brep, p, input, ... }) => ...), give each a short label that says what is different, and propose. Then call cadgang_cells_await_choice to learn which one they took. An option that fails to build comes back with its error so you can fix it and propose again; the user cannot pick a broken one.

Args:
  - cell: the cell to replace (its code/prompt/params become the chosen option). Omit to add a NEW cell with the chosen option (give it the id in 'cell' if you want one — if that id does not exist yet, it is created).
  - options: [{label, prompt?, code, params?}]`,
      inputSchema: {
        cell: z.string().optional(),
        options: z.array(z.object({
          label: z.string().max(80), prompt: z.string().optional(), code: z.string().optional().describe('Omit to keep the cell\'s code and change only params'), params: z.record(z.any()).optional(),
        })).min(2).max(8),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ cell, options }) => {
      try { return ok(await call('/cells/options', { method: 'POST', body: { cell, options } })); } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_await_choice',
    {
      title: 'Wait for the user to choose an option',
      description: `Block up to waitSeconds (max 60) until the user chooses one of the proposed options or dismisses the set. Returns the set with 'chosen' (the index) once picked, set: null if dismissed, timedOut: true if neither happened — then tell the user what you are waiting for rather than looping.`,
      inputSchema: { waitSeconds: z.number().min(0).max(60).default(30) },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ waitSeconds }) => {
      try { return ok(await call(`/cells/options${waitSeconds ? `?wait=${waitSeconds}` : ''}`)); } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_cells_export',
    {
      title: 'Export the cell stack',
      description: `Write the cell stack's solid to <filename>.step (or .stl) in the project folder and return the path. format 'dxf' instead writes the flat pattern of every sheet metal part (sm.part(...).make()) and every softgoods piece (soft.garment(...).make()) the stack makes, one <filename>_<part>.dxf each: outline and holes on layer CUT, bend lines dashed on BEND, stitch lines on STITCH with seam notches on NOTCH, grain on GRAIN and the cut label on TEXT, mm. Plywood parts (ply.part(...).make()) get a <filename>_<part>.dxf each too, and their cut file: every part laid out on a panel, <filename>_cutfile.dxf (one a panel when they take more), with the panel on SHEET, outsides on CUT_OUTSIDE, holes and slots on CUT_HOLES, pockets on POCKET_<depth>mm and names on LABEL. Give the cut file's path to cadgang_gcode_layers for G-code.

STEP is the default: cells are exact B-rep the whole way through, so the file reopens in Fusion, SolidWorks or OnShape as editable geometry rather than a faceted import. STL is for printing: the same solid tessellated (fine, scaled to the part).

Args:
  - filename: base name, no extension. Name the part: 'wink_battery_lid', not 'part', 'export' or 'model'
  - cell: cell to export (defaults to the output/last cell)
  - format: 'step' (default) | 'stl' | 'dxf' (sheet metal flats, softgoods patterns, plywood parts and their cut file)`,
      inputSchema: {
        filename: z.string().regex(/^[\w.-]+$/, 'Use letters, digits, dot, dash, underscore only'),
        cell: z.string().optional(),
        format: z.enum(['step', 'stl', 'dxf']).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ filename, cell, format = 'step' }) => {
      try {
        const qs = new URLSearchParams({ file: filename });
        if (cell) qs.set('cell', cell);
        const res = await fetch(`${base}/api/cells/export/${format}?${qs}`, { headers });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `cadgang API error (HTTP ${res.status})`);
        }
        if (format === 'dxf') return ok(await res.json());
        const bytes = (await res.arrayBuffer()).byteLength;
        return ok({
          savedTo: res.headers.get('x-saved-to'),
          bytes,
          format: format === 'stl' ? 'binary STL (tessellated)' : 'STEP AP214 (exact B-rep)',
        });
      } catch (e) { return fail(e); }
    }
  );

  const vec3 = z.array(z.number()).length(3);
  const region = {
    box: z.array(vec3).length(2).optional().describe('[[x,y,z],[x,y,z]]: two opposite corners'),
    cylinder: z.object({ from: vec3, to: vec3, radius: z.number().positive() }).optional().describe('everything within radius of the segment from..to: a bore, a pin, a boss'),
  };
  server.registerTool(
    'cadgang_fea',
    {
      title: 'Stress analysis (FEA) of one body',
      description: `Linear static stress analysis of ONE body under ONE load case, and the stress map as pictures. Use it to size a part: run it, thicken or fillet where it is red, thin where it is blue, run it again.

The body is cut into equal cubes of 'size' mm (voxels) and solved as 8-node elements; no mesher. Units: mm, N, MPa. Answers with peakStress and p99 (von Mises, MPa; both leave out the elements touching a fixed node, where a rigid hold makes stress meaningless), peakAt, maxDisp (mm), safetyFactor (yield / peak, when material.yield is given), and one picture per view with the colour scale. It also writes, in <project>/cadgang/fea/: <name>.ply (the body coloured by stress: open it with cadgang_open to show the user), <name>-<n>.png and <name>.json.

READ THE RESULT AS A FIRST PASS, NOT A CERTIFICATE. The voxel surface is stair-stepped, so the peak is noisy: compare p99 as well, and compare designs at the SAME size and scale. A wall wants 3 or more voxels through it. Contact is not modelled: a load pulls on its region as hard as it pushes. Halve 'size' once to see whether the numbers hold (each halving costs about 16x the time; 30k elements solve in seconds, 300k in minutes).

Args:
  - cell: the cell holding the body (default: the output cell)
  - body: its name there, or the start of it ('hub right'); needed when the cell has several bodies
  - size: voxel edge in mm
  - material: { E (MPa), nu (default 0.33), yield (MPa, optional) } — give the numbers; nothing is assumed
  - fixed: regions whose nodes are held rigid ({box} or {cylinder}); a region reaches half a voxel past its surface
  - loads: regions with a force [fx,fy,fz] in N spread over their nodes. 'at' is the point the force really acts at (a pole's tip, a lever's end): the moment it makes about the region is applied too. 'moment' [mx,my,mz] N·mm adds a pure couple.
  - scale: MPa at the red end (default: the peak) — set it to compare two designs on one scale
  - views: [{yaw, pitch}] (default two, front and back)
  - name: file name for the outputs (default: the body's name)`,
      inputSchema: {
        cell: z.string().optional(),
        body: z.string().optional(),
        size: z.number().positive(),
        material: z.object({ E: z.number().positive(), nu: z.number().min(0).max(0.49).optional(), yield: z.number().positive().optional() }),
        fixed: z.array(z.object(region)).min(1),
        loads: z.array(z.object({ ...region, force: vec3, at: vec3.optional(), moment: vec3.optional() })).min(1),
        scale: z.number().positive().optional(),
        views: z.array(z.object({ yaw: z.number(), pitch: z.number() })).max(6).optional(),
        name: z.string().regex(/^[\w.-]+$/).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const { images = [], ...summary } = await call('/cells/fea', { method: 'POST', body: args });
        return { content: [...images.map((data) => ({ type: 'image', data, mimeType: 'image/png' })), { type: 'text', text: JSON.stringify(summary, null, 2) }] };
      } catch (e) { return fail(e); }
    }
  );
}
