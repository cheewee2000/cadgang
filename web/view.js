/**
 * CADgang · view — the fast file viewer.
 *
 * No document, no cells, no kernel on this page: a file comes in (drop, ⌘O, or
 * the macOS shell handing over a Finder path), it becomes one BufferGeometry,
 * and the GPU does the rest. Mesh formats parse here with three.js loaders;
 * B-rep formats go to the server, which tessellates with OpenCascade and
 * streams typed arrays back. Edges on a B-rep are the true face borders
 * (triangles on either side belong to different faces), not a crease
 * threshold guess.
 */

import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { attachOrbitInput } from './orbitinput.js';
import { orbitBudget } from './budget.js';
import { createMarkup } from './markup.js';
import { parseDxf } from './dxf.js';
import { parseAi, aiNote } from './ai.js';
import { parseLength, thicken } from './thickness.js';
import { creaseEdges } from './edges.js';
import { readCad, subGeometry, atToMatrix, flatCad, fromRest, atRest, restBox } from './cadbuf.js';
import { explodeSteps, radialOffsets, cylinders } from './explode.js';
import { normalizeJoint, solvePoses, sweepJoints, valueRange, clampValue, limitsText, pitchFor, turns, eulerOf, planeAxes, JOINT_LABEL } from './joints.js';
import { renderDrawing } from './drawing.js';
import { createMeasure, cylinderFit, sphereFit } from './measure.js';
import { NURBSCurve } from 'three/addons/curves/NURBSCurve.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MATERIALS, materialOf, pickMaterial, pickedMaterial, materialFor, nameFinish } from './materials.js';
import { silhouetteEdges, silhouetteFor } from './silhouette.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { createViewCube } from './viewcube.js';
import { createScaleRef } from './scaleref.js';
import { createTriad } from './triad.js';
import { createPlanes } from './planes.js';
import { turnAbout as turnOrbit, yawPitchOf, offsetOf } from './orbitmath.js';
import { createSoftGrab } from './softgrab.js';
import { TIPS, pickTip } from './tips.js';
import { createCompare } from './compare.js';
import { reviewReport } from './report.js';
import { partsList, partsTsv } from './bom.js';
import { recentLabel } from './recent.js';

const $ = (s) => document.querySelector(s);
const ui = { edges: true, wire: false, grid: true, ruler: false, units: 'mm', look: 'shaded', ortho: false, flat: false, color: false, mode: 'explode' };   // mode: what a drag and the right-click menu do to a part: 'explode' slides it out, 'joint' moves it on its joint // flat: a 2D drawing is open
const section = { plane: new THREE.Plane(new THREE.Vector3(0, 0, -1), 0), axis: '', flip: 1 };
const PROJECT_EXT = /\.cadgang$/i;
const CAD_EXT = /\.(step|stp|iges|igs|brep)$/i;
const LIVE_EXT = /\/cadgang\/cells\.json$/;   // a project's cell document: the window shows the model live, and redraws on every change Claude commits

let statusTimer = null;
function say(text, isError = false, keep = false) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('err', isError);
  clearTimeout(statusTimer);
  if (text && !isError && !keep) statusTimer = setTimeout(() => { el.textContent = ''; }, 4000);
}

// Loading bar. The native importer says where it is as it goes (progressReal); the bar is then its count. Until it
// speaks, and for a load that never does (a mesh file, the WASM importer, an import kept from last time), the bar
// runs on the clock against how long this file took last time (kept per name); a file never seen before gets a
// sliding bar.
const LOAD_KEY = 'cadgang-load-ms';
const loadTimes = (() => { try { return JSON.parse(localStorage.getItem(LOAD_KEY) || '{}'); } catch { return {}; } })();
let progressTimer = null, progressName = null, progressStage = '';
function progressStart(name, label = `loading ${name}…`) {
  const el = $('#progress'), bar = el.querySelector('.track > div'), est = loadTimes[name], t0 = performance.now();
  progressName = name; progressStage = '';
  el.querySelector('span').textContent = label;
  el.hidden = false; el.classList.toggle('guess', !est); bar.style.width = est ? '0%' : '';   // no inline width on the sliding bar: it beat the stylesheet's, and the bar slid at no width
  clearInterval(progressTimer);
  progressTimer = setInterval(() => {
    const ms = performance.now() - t0;
    if (est && !progressStage) bar.style.width = `${Math.min(95, 100 * ms / est)}%`;
    // a long import (healing a hard STEP takes a minute) counts up, so it does not look stuck
    if (ms >= 3000 || progressStage) el.querySelector('span').textContent = [`${label}${progressStage && ` ${progressStage}`}`, ...(ms >= 3000 ? [`${Math.floor(ms / 1000)} s`] : [])].join(progressStage ? ' · ' : ' ');
  }, 100);
}
// What the importer is doing, and the share of the bar each stage gets. Within a stage the bar moves by the importer's
// own count of parts. ponytail: fixed shares, and parts are not equal (one hard part can be most of a stage): the bar
// is true about the stage and the count, not about the time left. Shares from this file's last import if that matters.
const STAGES = { parse: ['reading', 0, 0.15], transfer: ['building parts', 0.15, 0.8], mesh: ['meshing', 0.8, 1] };
function progressReal({ name, stage, fraction }) {
  const el = $('#progress'), s = STAGES[stage];
  if (!s || name !== progressName || el.hidden) return;
  const counted = stage !== 'parse';   // the STEP text is read in one call that says nothing until it is done: the bar slides
  progressStage = counted ? `${s[0]} ${Math.round(fraction * 100)}%` : s[0];
  el.classList.toggle('guess', !counted);
  el.querySelector('.track > div').style.width = counted ? `${100 * (s[1] + (s[2] - s[1]) * fraction)}%` : '';
}
function progressEnd(name, ms) {
  clearInterval(progressTimer); progressName = null;
  const el = $('#progress'), bar = el.querySelector('.track > div'); el.classList.remove('guess'); bar.style.width = '100%';
  setTimeout(() => { el.hidden = true; bar.style.width = '0%'; }, 300);
  if (name && ms) { loadTimes[name] = ms; try { localStorage.setItem(LOAD_KEY, JSON.stringify(loadTimes)); } catch {} }
}

// ----------------------------------------------------------------- viewport

const viewport = $('#viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', stencil: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.localClippingEnabled = true;
viewport.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const persp = new THREE.PerspectiveCamera(40, 1, 0.1, 1e6);
const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -1e6, 1e6);
let camera = persp;
const key = new THREE.DirectionalLight(0xfffdf8, 2.4);
key.position.set(60, -80, 120);
const fill = new THREE.DirectionalLight(0xf3e9d8, 0.9);
fill.position.set(-90, 50, -30);
const ambient = new THREE.AmbientLight(0xffffff, 1.15), hemi = new THREE.HemisphereLight(0xffffff, 0xdedbd4, 0.6);
scene.add(key, fill, ambient, hemi);

/** Render presets. Every mesh carries its own instance so per-mesh flags (flat, wire, clipping) never leak. */
const PRESETS = {
  shaded: () => new THREE.MeshStandardMaterial({ color: 0xb9b8b3, metalness: 0.25, roughness: 0.5 }),
  metal: () => new THREE.MeshStandardMaterial({ color: 0xcfd0d2, metalness: 0.95, roughness: 0.28 }),
  plastic: () => new THREE.MeshStandardMaterial({ color: 0xe8e4dc, metalness: 0, roughness: 0.65 }),
  glass: () => new THREE.MeshPhysicalMaterial({ color: 0xdfe8ee, metalness: 0, roughness: 0.05, transmission: 0.9, thickness: 0, transparent: true, opacity: 0.6 }),
  xray: () => new THREE.MeshBasicMaterial({ color: 0x2f5d8a, transparent: true, opacity: 0.18, depthWrite: false }),
  normals: () => new THREE.MeshNormalMaterial(),
  materials: null,   // per body, from what it is made of: materialFor (materials.js)
};
const SOLID_LOOKS = new Set(['shaded', 'metal', 'plastic']);
// See-through bodies and the user's colours: styleMesh reads both (the selection draws its own overlay).
// A colour the user gave a body, kept per file by body name (like the material picks); the solid looks and MATERIALS show it.
const TINT_KEY = 'cadgang-tints';
let tints = {};
try { tints = JSON.parse(localStorage.getItem(TINT_KEY)) || {}; } catch {}
// Each window read the whole list when it opened and wrote the whole list back: a colour set in one window was erased by
// the next change in another. A window writes its own files' entries into what is stored now, and follows the others'.
const saveByFile = (key, mine) => {
  try {
    const all = JSON.parse(localStorage.getItem(key)) || {};
    for (const f of new Set(model.children.map((m) => m.userData.file))) { if (mine[f]) all[f] = mine[f]; else delete all[f]; }
    localStorage.setItem(key, JSON.stringify(all));
  } catch {}
};
window.addEventListener('storage', (e) => {
  const mine = e.key === TINT_KEY ? tints : e.key === FINISH_KEY ? finishes : null;
  if (!mine) return;
  try {
    const all = JSON.parse(e.newValue) || {}, open = new Set(model.children.map((m) => m.userData.file));
    for (const f of Object.keys(mine)) if (!open.has(f) && !(f in all)) delete mine[f];
    for (const [f, v] of Object.entries(all)) if (!open.has(f)) mine[f] = v;
  } catch {}
});
const saveTints = () => saveByFile(TINT_KEY, tints);
// A finish the user gave a body (matte, satin, gloss, polished), kept the same way: how rough it renders.
// Brushed, bead blast, 3D printed and laser cut sheet have a grain as well: RENDER in the Mac app draws it at its true size (render.swift grain); elsewhere they are a roughness.
// A body whose name states one of those (materials.js nameFinish) has it until the user picks another.
const FINISHES = { matte: { label: 'Matte', rough: 0.75 }, satin: { label: 'Satin', rough: 0.45 }, gloss: { label: 'Gloss', rough: 0.2 }, polished: { label: 'Polished', rough: 0.06 },
  brushed: { label: 'Brushed', rough: 0.4, grain: 1 }, blasted: { label: 'Bead blast', rough: 0.6, grain: 2 }, printed: { label: '3D printed', rough: 0.5, grain: 4 }, lasercut: { label: 'Laser cut sheet', rough: 0.42, grain: 5 }, tumbled: { label: 'Tumbled', rough: 0.5, grain: 6 } };
const FINISH_KEY = 'cadgang-finishes';
let finishes = {};
try { finishes = JSON.parse(localStorage.getItem(FINISH_KEY)) || {}; } catch {}
const saveFinishes = () => saveByFile(FINISH_KEY, finishes);
// One hue per body or layer when COLOR is on; golden-ratio spacing keeps any count apart.
const partColor = (i) => new THREE.Color().setHSL((i * 0.618034) % 1, 0.6, 0.5);
function styleMesh(m) {
  const i = model.children.indexOf(m);
  if (m.isLine) {   // a drawing keeps its ink unless coloured by layer
    m.material.color.copy(ui.color ? partColor(i) : lineColor(m.userData.color));
    m.material.clippingPlanes = section.axis && bbox ? [section.plane] : [];
    return;
  }
  // one material per finish: a body from a multi-material glTF mesh keeps a group per finish (userData.groups)
  const mats = (m.userData.groups ?? [m.userData]).map((src) => {
    const mat = ui.look === 'materials' ? materialFor(THREE, m, src) : PRESETS[ui.look]();
    if (ui.color && mat.color) mat.color.copy(partColor(i));
    // the file's own colour (a STEP part's material) on the solid looks; COLOR still overrides it
    else if (src.color && SOLID_LOOKS.has(ui.look)) mat.color.setRGB(...src.color, THREE.SRGBColorSpace);
    if (!ui.color && src.pbr && SOLID_LOOKS.has(ui.look)) Object.assign(mat, src.pbr);
    const tint = src.tint || m.userData.tint;
    if (!ui.color && tint && mat.color && (SOLID_LOOKS.has(ui.look) || ui.look === 'materials')) mat.color.setRGB(...tint, THREE.SRGBColorSpace);
    const fin = src.finish || m.userData.finish || nameFinish(m.userData.name)?.key;
    if (fin && FINISHES[fin] && 'roughness' in mat && (SOLID_LOOKS.has(ui.look) || ui.look === 'materials')) { mat.roughness = FINISHES[fin].rough; if (FINISHES[fin].grain) mat.userData.grain = FINISHES[fin].grain; }
    if (m.userData.opacity < 1 && SOLID_LOOKS.has(ui.look)) Object.assign(mat, { transparent: true, opacity: m.userData.opacity, depthWrite: false });
    if (src.clear && SOLID_LOOKS.has(ui.look)) Object.assign(mat, { transparent: true, opacity: Math.min(mat.opacity, 0.3), depthWrite: false });   // a part the file says is clear (glTF transmission) is seen through on the solid looks too
    if (m.userData.ghost) Object.assign(mat, { transparent: true, opacity: Math.min(mat.opacity, 0.15), depthWrite: false, transmission: 0 });
    if (m.userData.map && !ui.color && 'map' in mat && (SOLID_LOOKS.has(ui.look) || ui.look === 'materials')) { mat.map = m.userData.map; mat.color?.set(0xffffff); }
    if (m.geometry.getAttribute('color') && !ui.color && 'vertexColors' in mat && (SOLID_LOOKS.has(ui.look) || ui.look === 'materials')) { mat.vertexColors = true; mat.color?.set(0xffffff); if ('metalness' in mat) mat.metalness = 0; }   // a mesh with a colour at each vertex (a PLY scan, an FEA stress map) shows it
    if (m.userData.glow && !m.userData.map && !ui.color && 'emissive' in mat && (SOLID_LOOKS.has(ui.look) || ui.look === 'materials')) mat.emissive.copy(mat.color).multiplyScalar(m.userData.glow);   // a lamp's lens: lit in every solid look
    mat.side = section.axis && bbox ? THREE.FrontSide : THREE.DoubleSide;
    mat.flatShading = !!m.userData.flat;
    // WIRE is a CAD wireframe: the model's real edges (a B-rep's face borders, a mesh's creases) with the
    // surfaces left out, not every triangle; a body too big for an edge overlay falls back to its triangles.
    const lines = ui.wire && !!m.userData.edges;
    mat.wireframe = ui.wire && !lines;
    if (lines) Object.assign(mat, { colorWrite: false, depthWrite: false });   // still there to pick, hover and measure
    if (m.userData.layer) Object.assign(mat, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });   // the other layers' lines lie on its top face: they win
    mat.clippingPlanes = section.axis && bbox ? [section.plane] : [];
    return mat;
  });
  for (const x of [].concat(m.material ?? [])) x.dispose();
  m.material = m.userData.groups ? mats : mats[0];
  m.renderOrder = m.userData.ghost ? 2 : 0;   // see-through bodies draw after the solid ones
  if (m.userData.cap) paintCap(m);   // its cut face follows its colour
}
const eachMat = (m, f) => { for (const x of [].concat(m.material)) f(x); };
const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x2f5d8a, transparent: true, opacity: 0.85 });
const model = new THREE.Group();     // meshes
const edges = new THREE.Group();     // their edge overlays
scene.add(model, edges);
let grid = null;
let bbox = null;
let joints = [];   // see JOINTS: the bodies that move on an axis
let states = [];   // see STATES: saved positions of every part, recalled by name
const INSTANCES = new URLSearchParams(location.search).get('instances') === '0' ? '' : '&instances=1';   // a CAD file's repeated parts come once (web/cadbuf.js); ?instances=0 has every body written out
let sources = [];   // what each open file loaded as: [{name, cad, buffer}] (CAD tessellated), for Share to web and project files
let lights = [];   // a glTF's lamps (KHR_lights_punctual), file frame: {pos, dir, color, cos: [outer, inner]}, for the Metal render

// CLOTH: a softgoods drape's pieces, pressed on and dragged in joint mode, are pulled by the hand and fall back into their
// drape (web/softgrab.js runs the cloth solver on the open design). The session lasts while the file and its turn do.
let soft = null;
function endSoft() { soft?.dispose(); soft = null; }
function pullCloth(e, c) {
  if (!c.on && Math.hypot(e.clientX - drag.downX, e.clientY - drag.downY) < 4) return;   // a click selects, as on any part
  const local = (p) => p.clone().applyMatrix4(c.body.matrixWorld.clone().invert());
  if (!c.on) {
    c.on = true;
    // the solver's frame (mm, z up, the body facing -y) is the glTF's (x, z, -y), then the file's turn
    soft ??= createSoftGrab({ bodies: new Map(model.children.filter((m) => m.userData.soft).map((m) => [m.userData.name, m])), mmPerUnit: c.body.userData.soft, say,
      file: subject.split('|').find((s) => s.includes('/') && s.split('/').pop() === c.body.userData.file) || '',
      drop: (m) => { setBodyVisible(m, false); syncRows(); },
      toFile: new THREE.Matrix4().makeRotationFromQuaternion(rot).multiply(new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1)),
      adopt: (m) => { if (m.userData.edges) { edges.remove(m.userData.edges); m.userData.edges.geometry.dispose(); m.userData.edges = null; } if (m.userData.sil?.line) { m.remove(m.userData.sil.line); m.userData.sil.line.geometry.dispose(); } delete m.userData.sil; } });
    soft.ready.catch(() => { soft = null; });
    soft.grab(local(c.point));
  }
  const r = renderer.domElement.getBoundingClientRect(), to = new THREE.Vector3();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  if (raycaster.ray.intersectPlane(c.plane, to)) soft.drag(local(to));   // the hand moves in the screen's plane through where it took hold
}

function clearModel() {
  endSoft();
  compare.drop();   // its stand-ins point at the bodies that are going
  budget.reset();   // the next file is timed afresh
  // An attached file's parts are kept for the next reload (attachedParts), and the turn was baked into their
  // numbers (bakeRot): put them back in the file's frame, or the reload turns them a second time.
  if (rot.w < 1 - 1e-9 && attachedParts.size) {
    const back = new THREE.Matrix4().makeRotationFromQuaternion(rot).invert();
    moveRest(model.children, back);
  }
  for (const g of [model, edges]) {
    for (const o of g.children) { o.geometry?.dispose(); o.userData.sil?.line?.geometry.dispose(); if (o.material !== edgeMaterial) for (const x of [].concat(o.material ?? [])) x.dispose?.(); }
    g.clear();
  }
  bbox = null;
  sources = []; lights = []; loadNotes = []; thickSaid = '';
  joints = []; renderJoints();
  states = []; renderStates();
  selected.clear(); paintSelection();
  rot.identity();
  setRender(false);
  ui.flat = false; $('#sideBtn').hidden = true;
  selected.clear(); treeRoot = null;
  $('#bodies').replaceChildren(); $('#bodies').hidden = true;
  $('#explode').value = 0;
}

/**
 * Face-border edges from a tessellation that knows its B-rep faces: an edge two
 * faces share, or an edge only one triangle uses (vertices are welded per
 * surface normal, so a sharp border is an open edge on both sides).
 */
function faceBorderEdges(pos, idx, faces) {
  const faceOf = new Uint32Array(idx.length / 3);
  faces.forEach((f, fi) => faceOf.fill(fi, f.first, f.first + f.count));
  const seen = new Map(); // edge key -> face id of the first triangle that used it, -1 once a second triangle has
  const out = [];
  const n = pos.length / 3;
  const push = (a, b) => out.push(pos[3 * a], pos[3 * a + 1], pos[3 * a + 2], pos[3 * b], pos[3 * b + 1], pos[3 * b + 2]);
  for (let t = 0; t < idx.length; t += 3) {
    const f = faceOf[t / 3];
    for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + ((e + 1) % 3)];
      const k = a < b ? a * n + b : b * n + a;
      const prev = seen.get(k);
      if (prev === undefined) seen.set(k, f);
      else { if (prev >= 0 && prev !== f) push(a, b); seen.set(k, -1); }
    }
  }
  for (const [k, f] of seen) if (f >= 0) push(Math.floor(k / n), k % n);
  return new Float32Array(out);
}

// Rays (hover, snaps, measure, picks) go through a BVH per body: a board's half-million triangles
// took ~50 ms a ray walked one by one, and a snap checks up to a dozen. Indirect, so the index and
// the B-rep face ranges stay as they are. Built on a body's first ray (and again after a turn
// rewrote its geometry or the explode solver dropped it), and ahead of time just after a load.
function bodyRaycast(raycaster, hits) {
  const g = this.geometry, tris = (g.index ? g.index.count : g.getAttribute('position').count) / 3;
  if (!g.boundsTree && tris > 2000) g.boundsTree = new MeshBVH(g, { indirect: true });
  acceleratedRaycast.call(this, raycaster, hits);
}
function warmRays() {
  const todo = model.children.filter((m) => m.isMesh && !m.geometry.boundsTree);
  const step = () => { const m = todo.shift(); if (!m) return; if (m.parent && !m.geometry.boundsTree) bodyRaycast.call(m, new THREE.Raycaster(new THREE.Vector3(1e9, 1e9, 1e9), new THREE.Vector3(0, 0, 1)), []); setTimeout(step, 0); };
  setTimeout(step, 200);   // one body per tick, after the first frame is up
}

// An inside-out mesh (negative volume: a mirrored Blender object, a flipped export) has front and
// back swapped, so the section cap painted its outside dark and left the cut hollow. Turn it right
// side out once, here: reverse each triangle, then point the normals the way the winding now does.
function rightSideOut(geo) {
  const p = geo.getAttribute('position'), nr = geo.getAttribute('normal'), ix = geo.index, n = ix ? ix.count : p.count;
  const at = (k) => (ix ? ix.getX(k) : k), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  let vol = 0, agree = 0;
  for (let k = 0; k + 2 < n; k += 3) {
    a.fromBufferAttribute(p, at(k)); b.fromBufferAttribute(p, at(k + 1)); c.fromBufferAttribute(p, at(k + 2));
    vol += a.dot(new THREE.Vector3().crossVectors(b, c));
    if (nr) agree += c.sub(a).cross(b.sub(a)).dot(a.fromBufferAttribute(nr, at(k)));   // >0: normal opposes the winding
  }
  if (vol >= 0) return;
  if (ix) for (let k = 0; k + 2 < n; k += 3) { const t = ix.getX(k + 1); ix.setX(k + 1, ix.getX(k + 2)); ix.setX(k + 2, t); }
  else for (const attr of Object.values(geo.attributes)) for (let k = 0; k + 2 < n; k += 3)
    for (let d = 0; d < attr.itemSize; d++) { const t = attr.getComponent(k + 1, d); attr.setComponent(k + 1, d, attr.getComponent(k + 2, d)); attr.setComponent(k + 2, d, t); }
  if (nr && agree < 0) for (let i = 0; i < nr.count; i++) nr.setXYZ(i, -nr.getX(i), -nr.getY(i), -nr.getZ(i));
}

// REPEATED PARTS (web/cadbuf.js has the whole of it): a body with userData.home draws the first one's geometry from its own
// place. Its matrix is its pose (position, quaternion, as for every body) × home.
function homed(o, home) { o.userData.home = home; o.updateMatrix = updateHomed; return o; }
function updateHomed() { THREE.Object3D.prototype.updateMatrix.call(this); this.matrix.multiply(this.userData.home); }
/** A body's box where it is now (exploded, jointed, moved): its rest box under its pose. */
function boxNow(m) { m.updateWorldMatrix(false, false); return restBox(m).clone().applyMatrix4(fromRest(m)); }
const modelBox = () => model.children.reduce((b, m) => b.union(boxNow(m)), new THREE.Box3());
/** Move these bodies' rest place by M (a turn of the model): each geometry once, and a repeated part's home about it. Returns the geometries. */
function moveRest(ms, M, before) {
  const back = M.clone().invert(), seen = new Set();
  for (const m of ms) {
    for (const g of [m.geometry, m.userData.edges?.geometry]) { if (!g || seen.has(g)) continue; seen.add(g); before?.(g); g.applyMatrix4(M); delete g.boundsTree; }   // its ray tree answers for the old place: every caller, so a tree that is there is current
    if (m.userData.home) { m.userData.home.premultiply(M).multiply(back); m.userData.restBox = null; }
  }
  return seen;
}
const edgeGeos = new WeakMap();   // a body's edge lines → their geometry: a repeated part's lines are the first one's array, so one geometry draws them all

function addMesh(geo, { edgeLines, faces, flat = false, name = '', file = '', path = [], color = null, pbr = null, groups = null, material = '', opacity = 1, map = null, clear = null, glow = 0, soft = 0, home = null } = {}) {
  if (!home) rightSideOut(geo);   // a repeated part: the first one has turned the geometry they share
  if (!geo.getAttribute('normal')) geo.computeVertexNormals();
  const m = new THREE.Mesh(geo);
  if (home) homed(m, home);
  m.raycast = bodyRaycast;
  m.userData.flat = flat;
  m.userData.file = file;
  m.userData.name = name || `body ${model.children.length + 1}`;
  m.userData.path = path;     // the STEP assembly groups above it, outermost first
  m.userData.color = color;   // the file's colour for it [r, g, b] 0..1, or null
  m.userData.pbr = pbr;       // the file's roughness/metalness, or null
  m.userData.groups = groups; // [{color, pbr}] per geometry group: one body, several finishes (glTF multi-material mesh)
  m.userData.material = material;   // the file's own material name ("Steel - Satin"), shown after the body's name
  m.userData.opacity = opacity;     // the file's transparency (a STEP's SURFACE_STYLE_TRANSPARENT)
  m.userData.map = map;             // the file's image texture, drawn on every solid look
  m.userData.clear = clear;         // the file's transmission and IOR (a clear part): MATERIALS and RENDER show it
  m.userData.glow = glow;           // and how much it lights itself (RENDER)
  m.userData.soft = soft;           // cloth of a softgoods drape (its texture scale, mm a unit): joint mode pulls it (web/softgrab.js)
  m.userData.tint = tints[file]?.[m.userData.name] ?? null;   // the user's colour for it, kept from last time
  for (const [i, g] of (groups ?? []).entries()) { g.tint = tints[file]?.[`${m.userData.name}#${i}`] ?? null; g.finish = finishes[file]?.[`${m.userData.name}#${i}`] ?? null; }   // and for each of its finishes
  m.userData.finish = finishes[file]?.[m.userData.name] ?? null;   // and the finish
  m.userData.faces = faces;   // B-rep face ranges, when the importer knew them: picked by measure
  model.add(m);
  styleMesh(m);               // after add: the part colour is its index in the model
  // Crease edges on an arbitrary mesh are a guess; over a million triangles the
  // guess costs seconds and reads as noise, so skip it there.
  // ponytail: no edge LOD — a budget cut-off, add decimation if assemblies need outlines.
  const tris = (geo.index ? geo.index.count : geo.getAttribute('position').count) / 3;
  const at = geo.getAttribute('position'), plain = at.array instanceof Float32Array && !at.isInterleavedBufferAttribute && !at.normalized && at.itemSize === 3;   // creaseEdges reads the numbers themselves
  const lines = home ? edgeLines : edgeLines ?? (tris >= 1_000_000 ? null : plain ? creaseEdges(at.array, geo.index?.array ?? null, 25) : new THREE.EdgesGeometry(geo, 25).getAttribute('position').array);
  if (lines?.length) {
    let eg = edgeGeos.get(lines);
    if (!eg) { eg = new THREE.BufferGeometry(); eg.setAttribute('position', new THREE.BufferAttribute(lines, 3)); edgeGeos.set(lines, eg); }
    const l = new THREE.LineSegments(eg, edgeMaterial);
    if (home) homed(l, home);
    l.renderOrder = 1;
    edges.add(l);
    m.userData.edges = l;
    if (ui.wire) styleMesh(m);   // styled before it had edges: now the wireframe can be them
  }
  return m;
}

/** A drawing's layer: line segments in the page's ink (a DXF), or in the file's own colour (an .ai). Measure, markup and section see it like a body. */
function addLines(positions, name, color = null, file = '') {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: inkColor() }));
  l.userData.name = name;
  l.userData.file = file;
  l.userData.color = color;
  l.renderOrder = 1;   // over the top face of a layer with a thickness, which is in the same plane
  model.add(l);
  styleMesh(l);
}
const inkColor = () => (document.documentElement.dataset.theme === 'dark' ? 0xffffff : 0x000000);
/** A line in the file's own colour [r, g, b], moved off the paper's when it would not show: black is the ink, white is grey, a deep blue is lighter on dark. */
function lineColor(rgb) {
  if (!rgb || Math.max(...rgb) < 0.2) return new THREE.Color(inkColor());
  const lum = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2], k = Math.min(1, 0.6 / lum), up = inkColor() && lum < 0.35 ? (0.35 - lum) / (1 - lum) : 0;
  return new THREE.Color().setRGB(...rgb.map((c) => c * k + (1 - c * k) * up), THREE.SRGBColorSpace);
}
const addPart = (p, name) => (p.lines ? addLines(p.lines, p.name || name, p.color, name) : addMesh(p.geo, { ...p, name: p.name || name, file: name }));
let loadNotes = [];   // what the files on screen hold that is not drawn (parseMesh's note), said under the Bodies list: the status line is overwritten and, on a laptop, too short
/** Add one file's parts. A part the file says stays on another (rides: a PCB's parts, pads and silk on its board)
 *  is tied to that body: EXPLODE moves it with its carrier and never on its own (applyExplode, movers). */
function addParts(parts, name) {
  if (parts.note) loadNotes.push(parts.note);
  const made = parts.map((p) => addPart(p, name));
  parts.forEach((p, i) => { if (p.rides != null && p.rides !== i && made[i] && made[p.rides]) made[i].userData.carrier = made[p.rides]; });
}
const movers = () => model.children.filter((m) => !m.userData.carrier);   // the bodies EXPLODE plans: all but those tied to a carrier
/** Move a part that has just been read to where its document attaches it ({at: mm, rot: degrees about x, then y, then z}). */
function placePart(p, { at = [0, 0, 0], rot = [0, 0, 0] }) {
  const m = new THREE.Matrix4().compose(new THREE.Vector3(...at), new THREE.Quaternion().setFromEuler(new THREE.Euler(...rot.map((d) => d * Math.PI / 180), 'ZYX')), new THREE.Vector3(1, 1, 1));
  if (p.home) { p.home.premultiply(m).multiply(m.clone().invert()); return; }   // a repeated part: its geometry and its lines are the first one's, and move with that one
  for (const k of ['position', 'normal']) { const a = p.geo?.getAttribute(k); if (a && !a.isInterleavedBufferAttribute) a.array = a.array.slice(); }   // a mesh file's numbers can be the file's own bytes, which Share and Save keep as read
  p.geo?.applyMatrix4(m);
  for (const a of [p.lines, p.edgeLines]) if (a) new THREE.BufferAttribute(a, 3).applyMatrix4(m);
}

// THICKNESS: a drawing's layer (DXF, .ai) as a sheet. Its closed outlines become a solid (thickness.js) that takes the layer's
// place in the model, so it has a material, a weight, a section and measurable faces like any body; no thickness puts the
// lines back. userData.layer keeps the lines, in the file's frame. Saved with the file by layer name (parts '@thick'), so a
// drawing saved again in Illustrator comes back with its thicknesses, and in projects and undo (snap).
const isLayer = (m) => m.isLine || !!m.userData.layer;
const thickOf = (m) => m.userData.layer?.mm ?? 0;
const thickWord = (m) => { const mm = thickOf(m); return !mm ? 'flat' : ui.units === 'in' ? `${+(mm / 25.4).toFixed(4)} in` : `${+mm.toFixed(3)} mm`; };
let thickSaid = '';   // why the last thickness asked for was not made, under the Bodies list
/** One layer's body for another, in its place: solid when mm > 0, its lines when 0. Returns why not, if it can't. */
function swapLayer(m, mm) {
  const u = m.userData, turn = new THREE.Matrix4().makeRotationFromQuaternion(rot), turned = rot.w < 1 - 1e-9;
  const put = (a) => { if (turned) new THREE.BufferAttribute(a, 3).applyMatrix4(turn); return a; };
  let lines = u.layer?.lines ?? m.geometry.getAttribute('position').array;
  if (!u.layer && turned) new THREE.BufferAttribute(lines = lines.slice(), 3).applyMatrix4(turn.clone().invert());
  const solid = mm > 0 ? thicken(lines, mm) : null;
  if (solid?.error) return solid.error;
  // the file's own numbers again: an attached drawing's are kept for its next reload (attachedParts)
  if (!u.layer && turned) { const own = m.geometry.getAttribute('position').array; own.set(lines); lines = own; }
  const i = model.children.indexOf(m);
  highlightBody(null);
  model.remove(m);
  if (u.edges) { edges.remove(u.edges); u.edges.geometry.dispose(); }
  u.sil?.line?.geometry.dispose();
  m.geometry.dispose(); eachMat(m, (x) => x.dispose());
  const color = u.layer ? u.layer.color : u.color;
  if (solid) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(put(solid.positions), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(put(solid.normals), 3));
    // black lines are ink, not a black part
    addMesh(geo, { edgeLines: put(solid.edges), faces: solid.faces, name: u.name, file: u.file, color: color && Math.max(...color) >= 0.2 ? color : null });
  } else addLines(put(lines.slice()), u.name, color, u.file);
  const n = model.children.pop();
  model.children.splice(i, 0, n);   // visibility, colours and undo go by a body's place in the list
  if (solid) n.userData.layer = { mm, lines, color, open: solid.open, tangled: solid.tangled };
  for (const k of ['label', 'axis', 'pull', 'exTo', 'place', 'fixStage', 'rides', 'carrier']) if (u[k] != null) n.userData[k] = u[k];
  for (const o of model.children) if (o.userData.carrier === m) o.userData.carrier = n;
  if (selected.delete(m)) selected.add(n);
  n.geometry.computeBoundingBox();
  n.visible = m.visible; if (n.userData.edges) n.userData.edges.visible = m.visible;
  n.userData.ghost = u.ghost && !n.isLine;
  styleMesh(n);
  return '';
}
/** Give layers their thickness: [[layer, mm], …]. A drawing that stops being flat turns to show it (not when `still`: a reload keeps the camera). */
function setThickness(list, { still = false } = {}) {
  const no = [];
  let some = false;
  for (const [m, mm] of list) {
    if (Math.abs(thickOf(m) - mm) < 1e-6) continue;
    const why = swapLayer(m, mm);
    if (why) no.push(`${nameOf(m)} stays flat: ${why}`); else some = true;
  }
  thickSaid = no.join(' · ');
  if (some) {
    const flat = ui.flat;
    bbox = new THREE.Box3(); for (const m of model.children) bbox.union(restBox(m));   // restBox: a repeated part's own geometry box is not where it sits
    modelFacts(bbox.getSize(new THREE.Vector3()));
    placeGrid(); scaleRef.place(); planes.render();
    if (ui.flat ? !flat : flat && !still) { setView(ui.flat ? 3 : 7); fit(); }
  }
  listBodies();
  if (!some) return;
  applyExplode(); warmRays(); setupSection(); paintSelection();
  measure.invalidate(); saveParts(); rerender();
  setTimeout(postBodies, 600); postSnapshot();
}
/** What the Bodies list says under itself about the layers with a thickness. */
const thickNotes = () => [thickSaid, ...model.children.flatMap((m) => {
  const { open = 0, tangled = 0 } = m.userData.layer ?? {};
  return [open && `${nameOf(m)}: ${open} open line${open > 1 ? 's have' : ' has'} no thickness`, tangled && `${nameOf(m)}: ${tangled} shape${tangled > 1 ? 's' : ''} cross each other or themselves, so the solid and its weight are a guess`];
})].filter(Boolean);
/** Type a layer's thickness in its row; with more layers selected, it is theirs too. */
function startThickness(m) {
  const all = () => (selected.has(m) && selected.size > 1 ? [...selected].filter(isLayer) : [m]);
  const give = (text) => {
    const mm = parseLength(text, ui.units);
    if (mm == null) { thickSaid = `“${text}” is not a thickness: type 1/4", 6 mm or 0.25 in, or nothing for flat`; listBodies(); return; }
    setThickness(all().map((x) => [x, mm])); commit();
  };
  const el = [...document.querySelectorAll('#bodies .thick-word')].find((e) => e._body === m);
  if (!el || el.offsetParent === null) {   // not in the list (a folded panel): ask
    const v = prompt(`Thickness of ${nameOf(m)} (1/4", 6 mm; empty: flat)`, thickOf(m) ? thickWord(m) : '');
    if (v != null) give(v);
    return;
  }
  const input = Object.assign(document.createElement('input'), { type: 'text', value: thickOf(m) ? thickWord(m) : '', placeholder: '1/4" 6 mm', className: 'body-rename thick-input' });
  const was = input.value;
  let done = false;
  const finish = (ok) => { if (done) return; done = true; const v = input.value; input.replaceWith(el); if (ok && v !== was) give(v); };
  for (const t of ['click', 'pointerdown', 'dblclick']) input.addEventListener(t, (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
  el.replaceWith(input);
  input.focus(); input.select();
}
const thickState = () => Object.fromEntries([...bodyKeys()].filter(([m]) => thickOf(m)).map(([m, k]) => [k, +thickOf(m).toFixed(6)]));
const applyThick = (map, how) => { const keys = bodyKeys(); setThickness(model.children.filter(isLayer).map((m) => [m, map[keys.get(m)] ?? 0]), how); };

// ------------------------------------------------------------------- bodies
//
// One mesh per body (a STEP assembly, a multi-body compound). The panel lists
// them with a checkbox each; EXPLODE slides every body out from the assembly
// centre along its own offset (explode.js: a pocketed part leaves along the
// pocket's axis). Hiding a body hides its edges and its section cap.

/** Fill the bodies panel; returns a note when a later file repeated a body and it was unticked. */
/**
 * PLANES in the feature tree, at the top as SolidWorks has them: Front, Top, Right and your own, each with
 * its tick (show / hide). Right-click a plane to show or hide it, rename it, change its offset, flip it to
 * the other side, or delete it (yours only); double-click a name of your own to rename it.
 */
let planesFolded = false;
function paintPlaneRows() {
  const panel = $('#bodies');
  if (!panel || !panel.querySelector('.bodies-head')) return;
  panel.querySelector(':scope > .planes-group')?.remove();
  const list = planes.list();
  const box = Object.assign(document.createElement('div'), { className: 'group planes-group' });
  const head = Object.assign(document.createElement('label'), { className: 'group-row' });
  const fold = Object.assign(document.createElement('button'), { className: 'ghost fold', textContent: planesFolded ? '+' : '−', title: planesFolded ? 'Unfold' : 'Fold' });
  const inner = Object.assign(document.createElement('div'), { className: 'group-body', hidden: planesFolded });
  fold.addEventListener('click', (e) => { e.preventDefault(); planesFolded = !planesFolded; inner.hidden = planesFolded; fold.textContent = planesFolded ? '+' : '−'; });
  head.append(fold, Object.assign(document.createElement('span'), { textContent: `Planes (${list.length})`, title: 'Reference planes: tick to show, right-click to edit' }));
  for (const p of list) {
    const row = Object.assign(document.createElement('label'), { className: 'plane-row' });
    const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: p.on });
    cb.addEventListener('change', () => planes.set(p.id, { on: cb.checked }));
    row.classList.toggle('sel', p.id === planes.selected);
    const nm = Object.assign(document.createElement('span'), { className: 'plane-name', textContent: p.name, title: `${p.name}\nClick: select it${p.kind === 'base' ? '' : ' (the triad moves it)'} · Right-click: show, hide${p.kind === 'base' ? '' : ', rename, edit, delete'}` });
    const kind = Object.assign(document.createElement('span'), { className: 'plane-kind', textContent: p.kind === 'base' ? 'through the centre' : p.kind === 'offset' ? (p.name.startsWith(`${p.base} `) ? '' : `${p.base} ${p.offset >= 0 ? '+' : '−'}${fmtLen(Math.abs(p.offset))}`) : p.kind === 'placed' ? 'placed by hand' : 'on a face' });   // an offset plane's own name already says it
    nm.addEventListener('click', (e) => { e.preventDefault(); selectPlane(p.id === planes.selected ? null : p.id); });   // a click on the name selects, not ticks
    if (p.kind !== 'base') nm.addEventListener('dblclick', (e) => { e.preventDefault(); editPlane(row, p, 'name'); });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault(); e.stopPropagation();
      showItems(e.clientX, e.clientY, [
        { head: p.name },
        { label: p.on ? 'Hide' : 'Show', run: () => planes.set(p.id, { on: !p.on }) },
        ...(p.kind === 'base' ? [] : [
          { label: 'Rename…', run: () => editPlane(row, p, 'name') },
          ...(p.kind === 'offset' ? [{ label: 'Edit offset…', run: () => editPlane(row, p, 'offset') }] : []),
          { label: 'Flip to the other side', run: () => planes.set(p.id, { flip: true }) },
          { sep: true },
          { label: 'Delete', run: () => { planes.remove(p.id); say(`${p.name} deleted`); } },
        ]),
      ]);
    });
    row.append(cb, nm, kind);
    inner.append(row);
  }
  box.append(head, inner);
  panel.querySelector('.bodies-head').after(box);
}
/** Edit a plane's name or offset in its row: Enter keeps it, Esc leaves it as it was. */
function editPlane(row, p, what) {
  const input = Object.assign(document.createElement('input'), what === 'name'
    ? { type: 'text', value: p.name, className: 'body-rename' }
    : { type: 'number', step: 'any', value: String(p.offset), className: 'body-rename plane-offset', title: 'Offset in mm from the model\'s centre (negative: the other way)' });
  const target = row.querySelector(what === 'name' ? '.plane-name' : '.plane-kind');
  let done = false;
  const finish = (ok) => {
    if (done) return; done = true;
    if (ok) planes.set(p.id, what === 'name' ? { name: input.value } : { offset: parseFloat(input.value) });
    else paintPlaneRows();
  };
  for (const t of ['click', 'pointerdown', 'dblclick']) input.addEventListener(t, (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
  target.replaceChildren(input);
  input.focus(); input.select();
}
function listBodies() {
  const panel = $('#bodies');
  highlightBody(null);
  panel.replaceChildren(bodiesHead());
  panel.hidden = !model.children.length;   // one body still lists it, and the Planes folder above it (hidden under 2 bodies until 2026-10-24)
  panel.classList.toggle('many', model.children.length > 500);   // rows off screen skip layout (style.css)
  // A body a later file repeats (the leg file opened over the bench that already holds the leg) would
  // draw twice in the same place and fight triangle by triangle: the same box to a micron → untick it.
  // (Not the vertex count: the standalone leg tessellates to 4041 vertices, the one in the bench to 3629.)
  const sig = (m) => { const b = restBox(m); return [...b.min.toArray(), ...b.max.toArray()].map((v) => +v.toFixed(3)).join(); };
  // A body of the cells that an attached file draws in full (its `replaces` words): unticked, kept for the checks. Before the repeats, so the file's own body is not unticked as a repeat of its stand-in.
  for (const m of model.children) {
    const r = m.isMesh && !m.userData.dup && replaced.find((r) => r.file !== m.userData.file && r.words.some((w) => m.userData.name.toLowerCase().includes(w)));
    if (r) { setBodyVisible(m, false); m.userData.dup = `drawn by ${r.file}`; }
  }
  // The file's body that stands where a replaced stand-in stood (the detailed board on the board plate: the same box)
  // goes where that stand-in goes when the assembly explodes, and what rides it follows (addParts, applyExplode).
  if (replaced.length) {
    const stood = new Map(model.children.filter((m) => m.isMesh && m.userData.dup?.startsWith('drawn by ')).map((m) => [sig(m), m]));
    for (const m of model.children) { const o = m.isMesh && !m.userData.dup && !m.userData.carrier && replaced.some((r) => r.file === m.userData.file) && stood.get(sig(m)); if (o) m.userData.carrier = o; }
  }
  const first = new Map(), dups = [];
  for (const m of model.children) {
    if (!m.isMesh || m.userData.dup) continue;
    const o = first.get(sig(m));
    if (o && o.userData.file !== m.userData.file) { setBodyVisible(m, false); m.userData.dup = `repeats ${o.userData.name} of ${o.userData.file}`; dups.push(`${m.userData.file} repeats ${o.userData.name} of ${o.userData.file}: unticked`); }
    else if (!o) first.set(sig(m), m);
  }
  // Explode vectors: radial at once; the solver (cylinders, contacts, collisions) runs for files small enough
  // (solvable), where its rays and fits do not take seconds.
  solving = solveDue = null;   // a solve under way was of the bodies as they were before this load
  radialOffsets(movers(), bbox.getCenter(new THREE.Vector3()));
  $('#resetBtn').hidden = model.children.length < 2;
  // The solver's rays and fits took 1.1 s of a 1.25 s load on a 168-body assembly, all before the model was drawn
  // once. It runs after the first frame, a few milliseconds at a time (solveExplode, paced): the radial vectors above serve until it lands.
  if (solvable()) {
    const loaded = model.children[0];
    const due = solveDue = (paced) => { solveDue = null; if (model.children[0] === loaded) try { solveExplode(paced); } catch (e) { console.error(e); } };   // a newer load has its own
    if (+$('#explode').value > 0) solveDue(); else requestAnimationFrame(() => setTimeout(() => { if (solveDue === due) due(true); }, 0));   // already pulled apart: the parts must not jump a second later
  }
  // Rows nest under the file's assembly groups (STEP): a group row folds, ticks all it holds, and solos on a click.
  const root = { name: '', kids: new Map(), bodies: [], parent: null };
  for (const m of model.children) {
    let node = root;
    for (const g of m.userData.path ?? []) { if (!node.kids.has(g)) node.kids.set(g, { name: g, kids: new Map(), bodies: [], parent: node }); node = node.kids.get(g); }
    node.bodies.push(m);
  }
  // Like items: a crowded group gathers three or more bodies of one stem (every copy of one capacitor)
  // into a group of their own; names that still repeat in a group get _1, _2… so each row is its own.
  (function tidy(node) {
    node.kids.forEach(tidy);
    if (node.bodies.length > 12) {
      const byStem = new Map();
      for (const m of node.bodies) { const k = stem(m.userData.name); if (!byStem.has(k)) byStem.set(k, []); byStem.get(k).push(m); }
      for (const [k, group] of byStem) {
        if (!k || group.length < 3 || group.length === node.bodies.length || node.kids.has(k)) continue;
        node.kids.set(k, { name: k, kids: new Map(), bodies: group, parent: node });
        node.bodies = node.bodies.filter((m) => !group.includes(m));
      }
    }
    const seen = new Map(), n = new Map();
    for (const m of node.bodies) seen.set(m.userData.name, (seen.get(m.userData.name) ?? 0) + 1);
    for (const m of node.bodies) {
      m.userData.node = node;
      m.userData.num = seen.get(m.userData.name) > 1 ? n.set(m.userData.name, (n.get(m.userData.name) ?? 0) + 1).get(m.userData.name) : 0;
    }
  })(root);
  treeRoot = root;
  const under = (node) => [...node.bodies, ...[...node.kids.values()].flatMap(under)];
  const see = (onclick) => Object.assign(document.createElement('button'), { className: 'ghost see', textContent: '◐', title: 'Transparent (T)', onclick: (e) => { e.preventDefault(); onclick(); } });
  const gap = root.kids.size || model.children.some((o) => (o.userData.groups?.length ?? 0) > 1);   // once, not per row
  const render = (node, into, depth) => {
    for (const [g, kid] of node.kids) {
      const box = document.createElement('div'); box.className = 'group';
      const row = document.createElement('label'); row.className = 'group-row';
      const fold = document.createElement('button'); fold.className = 'ghost fold';
      const inner = document.createElement('div'); inner.className = 'group-body'; inner.hidden = depth > 0;
      const paint = () => { fold.textContent = inner.hidden ? '+' : '−'; fold.title = inner.hidden ? 'Unfold' : 'Fold'; };
      fold.addEventListener('click', (e) => { e.preventDefault(); inner.hidden = !inner.hidden; paint(); });
      paint();
      const members = under(kid);
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 'group-cb';
      cb.addEventListener('change', () => { for (const m of members) setBodyVisible(m, cb.checked); syncRows(); });
      cb._members = members;
      const nm = document.createElement('span'); nm.textContent = `${g} (${members.length})`;
      nm.title = `${nm.textContent}\nClick: only this group · Shift-click: add its bodies to the selection`;   // the whole name, when the row cuts it short
      nm.addEventListener('click', (e) => {
        e.preventDefault();
        if (e.shiftKey || e.metaKey || e.ctrlKey) { selectBodies(members, members.every((o) => selected.has(o)) ? 'toggle' : 'add'); return; }
        isolate(members);
        syncRows();
      });
      row.append(fold, cb, nm, see(() => { const on = !members.every((m) => m.userData.ghost); for (const m of members) setBodyGhost(m, on); syncRows(); }));
      kid.row = row; row._members = members;
      box.append(row, inner);
      into.appendChild(box);
      render(kid, inner, depth + 1);
    }
    for (const m of node.bodies) {
      const row = document.createElement('label');
      if (m.userData.dup) row.title = m.userData.dup;
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 'body-cb'; cb.checked = m.visible;
      cb._body = m;
      cb.addEventListener('change', () => { setBodyVisible(m, cb.checked); syncRows(); });
      const nm = document.createElement('span'); nm.className = 'body-name'; nm._body = m; nm.textContent = labelOf(m);
      nm.title = `${labelOf(m)}\nClick: only this body · Shift-click: add it to the selection`;   // the whole name, when the row cuts it short
      nm.addEventListener('click', (e) => {
        e.preventDefault();
        if (e.shiftKey || e.metaKey || e.ctrlKey) { selectBodies([m], 'toggle'); return; }
        isolate([m]);
        selectBodies([m], 'set');
        syncRows();
      });
      m.userData.row = row;
      row.addEventListener('pointerenter', () => highlightBody(m));
      row.addEventListener('pointerleave', () => highlightBody(null));
      // a part with several finishes (a glTF mesh, one per material) opens to a row for each
      const finishes = (m.userData.groups ?? []).filter((g) => g.name || g.color);
      const subs = finishes.length > 1 && document.createElement('div');
      if (subs) {
        subs.className = 'finish-rows'; subs.hidden = true;
        const fold = Object.assign(document.createElement('button'), { className: 'ghost fold', textContent: '+', title: 'Its finishes' });
        fold.addEventListener('click', (e) => { e.preventDefault(); subs.hidden = !subs.hidden; fold.textContent = subs.hidden ? '+' : '−'; });
        row.append(fold);
        for (const g of finishes) {
          const r2 = document.createElement('div'); r2.className = 'finish-row'; r2._body = m; r2._group = g;
          const fn = Object.assign(document.createElement('span'), { className: 'fname', textContent: g.name || 'finish', title: `${g.name || 'finish'}\nClick: select this finish · Shift-click: add its body to the selection` });
          fn.addEventListener('click', (e) => { e.preventDefault(); const add = e.shiftKey || e.metaKey || e.ctrlKey; selectBodies([m], add ? 'toggle' : 'set', add ? null : g); });
          r2.append(fn, matWord(m, g), Object.assign(document.createElement('span'), { className: 'bits' }));
          subs.append(r2);
        }
      } else if (gap) row.append(Object.assign(document.createElement('span'), { className: 'fold-gap' }));   // aligns with the +/−
      const pick = matWord(m);
      const edit = Object.assign(document.createElement('span'), { className: 'body-edit', textContent: '✎', title: 'Rename this body' });
      edit.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); startRename(m); });
      const tag = Object.assign(document.createElement('span'), { className: 'mat-tag' }); tag._body = m;   // material · finish · colour (paintFinishes)
      tag.append(pick, Object.assign(document.createElement('span'), { className: 'bits' }));
      const thick = isLayer(m) && Object.assign(document.createElement('button'), { className: 'ghost thick-word', textContent: thickWord(m), title: 'Its thickness: click to type one (1/4", 6 mm), empty for flat' });
      if (thick) { thick._body = m; thick.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); startThickness(m); }); }
      row.append(cb, nm, ...(thick ? [thick] : []), tag, edit, see(() => { setBodyGhost(m, !m.userData.ghost); syncRows(); }));
      into.appendChild(row);
      if (subs) into.appendChild(subs);
    }
  };
  render(root, panel, 0);
  const all = document.createElement('button'); all.className = 'ghost bodies-all'; all.textContent = 'SHOW ALL'; all.title = 'Show every body';
  all.addEventListener('click', () => {
    for (const m of model.children) setBodyVisible(m, true);
    syncRows();   // body ticks on, group ticks full (not half)
  });
  panel.querySelector('.bodies-tools').prepend(all);   // in the header, beside the fold button
  const notes = [...loadNotes, ...thickNotes()];
  if (notes.length) panel.append(Object.assign(document.createElement('div'), { className: 'bodies-note', textContent: notes.join(' · ') }));
  paintPlaneRows();
  syncRows();
  paintRows();
  requestAnimationFrame(fitNames);
  return dups.join(' · ');
}
/**
 * The rows' columns: material, finish and colour each as wide as its widest entry, so every row has them
 * in the same place and none is ever cut short. As the panel narrows the space between them shrinks
 * (14px down to 4px), then the name gives way: one line, cut with … (its tip has the whole name).
 */
function fitNames() {
  const panel = $('#bodies');
  if (!panel || panel.hidden || panel.classList.contains('min')) return;
  // a list's own width is its longest option's; what shows is the chosen one, so that is what is measured
  const probe = Object.assign(document.createElement('span'), { style: 'position:absolute;visibility:hidden;white-space:nowrap;left:-9999px' });
  document.body.append(probe);
  // Read every row first, then measure each distinct word once per kind of element: a probe write
  // between layout reads re-laid the whole panel per row, minutes on a 14k-body PCB.
  const widest = (sel) => {
    const words = new Map();   // tag + classes -> {cs, texts}
    for (const el of panel.querySelectorAll(sel)) {
      if (el.closest('[hidden]')) continue;   // in a folded folder (not offsetParent: that lays out every row)
      const key = el.tagName + el.className;   // rows' styles come from their classes: one getComputedStyle per kind, not per row
      if (!words.has(key)) { const cs = getComputedStyle(el); words.set(key, { cs: { font: cs.font, letterSpacing: cs.letterSpacing, textTransform: cs.textTransform, fontStyle: cs.fontStyle, pad: parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) }, texts: new Set() }); }
      words.get(key).texts.add(el.tagName === 'SELECT' ? el.selectedOptions[0]?.textContent ?? '' : el.textContent);
    }
    let w = 0;
    for (const { cs, texts } of words.values()) {
      for (const k of ['font', 'letterSpacing', 'textTransform', 'fontStyle']) probe.style[k] = cs[k];
      for (const t of texts) { probe.textContent = t; w = Math.max(w, Math.ceil(probe.getBoundingClientRect().width + cs.pad) + 1); }
    }
    return w;
  };
  panel.style.setProperty('--mat-w', `${widest('.mat-tag select.mat-word')}px`);
  panel.style.setProperty('--fin-w', `${widest('.mat-tag .fin-word, .mat-tag .fin')}px`);
  probe.remove();
  panel.style.setProperty('--col-gap', `${Math.round(Math.min(14, Math.max(4, (panel.clientWidth - 380) / 12)))}px`);
}
new ResizeObserver(() => { clearTimeout(fitNames.t); fitNames.t = setTimeout(fitNames, 60); }).observe($('#bodies'));
/**
 * The panel's title row: − folds it to just the title, + brings it back. The grip on the
 * panel's right edge drags the width of the whole left column, so Section, Bodies and Joints stay
 * one width (CSS resize had an invisible corner and no touch).
 * Both are remembered per browser.
 */
const BODIES_KEY = 'cadgang.bodies';
// A phone, or a tablet held upright (the iOS app): the Bodies, Joints and States lists start folded, so the model shows. Whoever unfolds one keeps it so.
const PHONE = matchMedia('(pointer: coarse) and (max-width: 1100px), (pointer: coarse) and (max-height: 500px)').matches;
function bodiesHead() {
  const panel = $('#bodies'), column = panel.parentElement;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(BODIES_KEY) || '{}'); } catch {}
  if (saved.width) column.style.width = `${saved.width}px`;
  panel.classList.toggle('min', !!(saved.min ?? PHONE));
  const head = document.createElement('div'); head.className = 'bodies-head';
  const btn = document.createElement('button'); btn.className = 'ghost fold';   // at the left, like every other panel's fold
  const paint = () => { const min = panel.classList.contains('min'); btn.textContent = min ? '+' : '−'; btn.title = min ? 'Show the bodies' : 'Fold the list'; };
  btn.addEventListener('click', () => { panel.classList.toggle('min'); paint(); saveBodies(); });
  paint();
  // On the column's right edge, not inside the panel: inside, it scrolled away with a long list and sat under its scrollbar.
  column.querySelector(':scope > .bodies-grip')?.remove();
  const grip = document.createElement('div'); grip.className = 'bodies-grip'; grip.title = 'Drag to set the width';
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    grip.setPointerCapture(e.pointerId);
    const x0 = e.clientX, w0 = column.offsetWidth;
    const move = (ev) => { column.style.width = `${Math.min(innerWidth * 0.7, Math.max(120, w0 + ev.clientX - x0))}px`; };
    const up = () => {
      for (const [t, f] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) grip.removeEventListener(t, f);
      saveBodies();
    };
    grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
  });
  const tools = document.createElement('span'); tools.className = 'bodies-tools';   // SHOW ALL, at the right
  head.append(btn, Object.assign(document.createElement('span'), { textContent: 'BODIES', style: 'flex: 1' }), tools);
  column.append(grip);
  return head;
}
function saveBodies() {
  const panel = $('#bodies'), column = panel.parentElement;
  try { localStorage.setItem(BODIES_KEY, JSON.stringify({ min: panel.classList.contains('min'), width: column.style.width ? column.offsetWidth : null })); } catch {}
}

/** Solve the explode vectors from the bodies at rest, then put the explode back. */
// Is the assembly small enough to solve without being asked? The solver's time goes with the square of the bodies
// (168 bodies 0.6 s, 235 bodies 1.2 s, 817 bodies 15 s), hardly with their triangles (123 bodies of 416,000 triangles: 0.4 s).
// ponytail: under 300,000 triangles always solves, as it did before the count of bodies was looked at; hundreds of small bodies under that still wait.
function solvable() {
  const all = movers().filter((m) => m.isMesh), n = all.length;   // a board's parts ride it: thousands of them are not the solver's, nor is a drawing's layer of lines
  if (n < 2) return false;
  const tris = all.reduce((t, m) => t + (m.geometry.index ? m.geometry.index.count : m.geometry.getAttribute('position').count) / 3, 0);
  return tris <= 300000 || (n <= 300 && tris <= 2000000);   // past two million triangles the trees the rays walk take seconds to build
}
let solveDue = null;   // a solve that has not landed: put off until a load's first frame, or under way. Anything that needs the vectors now calls it, and it is finished on the spot
let solving = null;    // the solve under way (explodeSteps): a newer one, or a load, takes its place
// `paced`: a few milliseconds of the solve at a time, so the window answers while a big assembly is worked out (a 116-part
// assembly of 1.5 million triangles froze it for 6.7 s). The solver reads the bodies at rest and writes them only in its last step, so the page goes on
// as it is until then, on the radial vectors. `note`: what to say when it lands.
function solveExplode(paced = false, note) {
  const t0 = performance.now();
  // Solve in the file's own frame: the probes run along x, y and z, and a model turned 45° has no faces on them.
  // The offsets turn back with the geometry. (All at once: the model stands un-turned until it is done.)
  const q = rot.clone(), turned = q.w < 1 - 1e-9;
  if (turned) bakeRot(new THREE.Quaternion());
  const loaded = model.children[0], sig = hintSig();
  const steps = solving = explodeSteps(movers().filter((m) => m.isMesh), bbox.getCenter(new THREE.Vector3()), jointHints());   // lines have no faces for its rays
  const run = (ms) => {
    if (solving !== steps) return;   // a newer solve has taken over
    if (model.children[0] !== loaded) { solving = null; return; }   // so has a newer file
    try { for (const end = performance.now() + ms; !steps.next().done;) if (performance.now() >= end) return void setTimeout(run, 0, ms); } catch (e) { solving = solveDue = null; throw e; }
    solving = solveDue = null;
    for (const m of model.children) { m.position.set(0, 0, 0); m.quaternion.identity(); m.updateMatrixWorld(true); }
    solvedFor = sig;
    if (turned) bakeRot(q);
    applyExplode();
    warmRays();   // the solver dropped the ray trees it built: the big bodies get theirs back before the first hover asks
    say(note ?? `explode vectors solved in ${Math.round(performance.now() - t0)} ms`);
  };
  solveDue = () => run(Infinity);
  run(paced && !turned ? 10 : Infinity);
}
// The joints tell the solver how the parts go together: a screw leaves along its axis, a fixed part goes with its parent.
let solvedFor = '[]', solveTimer = null;
function jointHints() {
  const byKey = new Map([...bodyKeys()].map(([m, k]) => [k, m])), out = new Map();
  for (const j of joints) {
    const m = byKey.get(j.body);
    if (m && !out.has(m)) out.set(m, { type: j.type, axis: new THREE.Vector3(...j.axis), origin: new THREE.Vector3(...j.origin), parent: (j.parent && byKey.get(j.parent)) || null });
  }
  return out;
}
const hintSig = () => JSON.stringify(joints.map((j) => [j.body, j.parent, j.type, j.axis]));
/** New joints change how the parts should explode: solve again, quietly, when the model is small enough to do it on load. */
function resolveForJoints() {
  clearTimeout(solveTimer);
  if (!solvable() || hintSig() === solvedFor) return;
  solveTimer = setTimeout(() => { try { solveExplode(true, 'explode re-solved from the joints'); } catch {} }, 250);
}
// For a headless drive or a console: what the solver decided.
window.cadgangExplode = () => (solveDue?.(), model.children).map((m) => ({ name: m.userData.name, offset: m.userData.offset?.toArray().map((v) => +v.toFixed(2)), rides: m.userData.parent?.userData.name ?? null, stage: m.userData.stage ?? 0, axis: m.userData.axis ?? null, pull: m.userData.pull == null ? null : +m.userData.pull.toFixed(2), fixStage: m.userData.fixStage ?? null, at: m.position.toArray().map((v) => +v.toFixed(1)), box: (({ min, max }) => [...min.toArray(), ...max.toArray()].map((v) => +v.toFixed(1)))(boxNow(m)) }));
/** Body ticks in model order (a group tree renders them out of order). */
const bodyBoxes = () => { const by = new Map([...$('#bodies').querySelectorAll('input.body-cb')].map((cb) => [cb._body, cb])); return model.children.map((m) => by.get(m)).filter(Boolean); };
/** Ticks follow the bodies: a group is ticked when all of it shows, half when some does. */
/** A body's volume in mm³: the signed volume of its triangles, so a closed shell's own (an open one's is a guess). Cached. */
function volumeOf(m) {
  if (m.userData.vol != null) return m.userData.vol;
  const g = m.geometry, P = g.getAttribute('position'), I = g.index, n = I ? I.count : P.count;
  const rest = atRest(m), A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();   // where the body is: an open shell's guess depends on it
  let v = 0;
  for (let t = 0; t < n; t += 3) {
    const a = I ? I.getX(t) : t, b = I ? I.getX(t + 1) : t + 1, c = I ? I.getX(t + 2) : t + 2;
    rest(A.fromBufferAttribute(P, a)); rest(B.fromBufferAttribute(P, b)); rest(C.fromBufferAttribute(P, c));
    const ax = A.x, ay = A.y, az = A.z, bx = B.x, by = B.y, bz = B.z, cx = C.x, cy = C.y, cz = C.z;
    v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return (m.userData.vol = Math.abs(v) / 6);
}
/** Grams of bodies, from each one's volume and its material's density. */
const gramsOf = (ms) => ms.reduce((w, m) => w + (m.isLine ? 0 : (volumeOf(m) / 1000) * (MATERIALS[materialOf(m)]?.density ?? 1.2)), 0);
const fmtMass = (g) => (g >= 453.592 ? `${(g / 453.592).toFixed(2)} lbs` : `${g.toFixed(g < 10 ? 2 : 1)} g`);   // grams up to a pound, then pounds
/** The bottom bar's weight: the shown bodies, by the material each has; with a selection, its share too. */
function paintWeight() {
  const el = $('#weight');
  if (!el) return;
  const shown = model.children.filter((m) => m.visible && !m.isLine);
  if (!shown.length) { el.textContent = ''; return; }
  const by = new Map();
  for (const m of shown) { const k = materialOf(m); by.set(k, (by.get(k) ?? 0) + gramsOf([m])); }
  const total = gramsOf(shown), picked = sel().filter((m) => m.visible && !m.isLine);
  el.textContent = `≈ ${picked.length ? `${fmtMass(gramsOf(picked))} of ` : ''}${fmtMass(total)}`;
  el.title = `Estimated weight of the shown bodies, from each body's volume and its material's density${picked.length ? ' (first: the selection)' : ''}:\n`
    + [...by].sort((a, b) => b[1] - a[1]).map(([k, g]) => `${MATERIALS[k]?.label ?? k} (${MATERIALS[k]?.density ?? 1.2} g/cm³): ${fmtMass(g)}`).join('\n');
}

function syncRows() {
  paintFinishes();
  for (const cb of $('#bodies').querySelectorAll('input.body-cb')) {
    const m = cb._body, row = cb.closest('label');
    cb.checked = m.visible;
    row.classList.toggle('ghosted', !!m.userData.ghost);
    row.classList.toggle('sel', selected.has(m));
  }
  for (const row of $('#bodies').querySelectorAll('label.group-row')) {
    if (!row._members) continue;   // the Planes folder holds no bodies
    row.classList.toggle('ghosted', row._members.every((m) => m.userData.ghost));
    row.classList.toggle('sel', row._members.every((m) => selected.has(m)));
  }
  for (const cb of $('#bodies').querySelectorAll('input.group-cb')) {
    const on = cb._members.filter((m) => m.visible).length;
    cb.checked = on === cb._members.length; cb.indeterminate = on > 0 && on < cb._members.length;
  }
}
/** The tick of each body row takes its colour when COLOR is on. */
function paintRows() {
  bodyBoxes().forEach((cb, i) => { cb.style.accentColor = ui.color ? `#${partColor(i).getHexString()}` : ''; });
}
/**
 * Hovering a body draws a thick outline round its outer silhouette, over everything, so the row
 * can be matched to its part even when it is buried inside the assembly. The body is stamped
 * into the stencil, then copies nudged a few pixels each way paint only outside the stamp.
 * Children of the body, so they ride the explode; they share the geometry and die on leave.
 */
let hoverOverlay = [];
let hovered = null;
const OUTLINE_PX = 3;
/** The body under the mouse: its overlay, and its row in the bodies list (or the folded group row that holds it). */
function hoverBody(m) {
  if (m === hovered) return;
  hovered = m;
  highlightBody(m);
  for (const r of $('#bodies').querySelectorAll('.hover')) r.classList.remove('hover');
  let row = m && bodyBoxes().find((cb) => cb._body === m)?.closest('label');
  // up one folder at a time: from a group's own row, closest('.group') is that same group, so climb via the folder body it sits in
  while (row && !row.offsetParent) row = row.closest('.group-body')?.closest('.group')?.querySelector(':scope > .group-row');
  if (!row) return;
  row.classList.add('hover');
  // out of sight: bring it to the top of the list, not the bottom edge where it's easy to miss
  const box = $('#bodies'), r = row.getBoundingClientRect(), b = box.getBoundingClientRect();
  if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - 4;
}
function highlightBody(m) {
  for (const o of hoverOverlay) { o.parent?.remove(o); o.material.dispose(); }
  hoverOverlay = [];
  if (!m) return;
  const opts = { color: 0xff5a1f, depthTest: false, depthWrite: false, clippingPlanes: section.axis && bbox ? [section.plane] : [] };
  const add = (o, order) => { o.renderOrder = order; o.raycast = () => {}; m.add(o); hoverOverlay.push(o); };   // never a measure or markup target
  if (m.isLine) return add(new THREE.LineSegments(m.geometry, new THREE.LineBasicMaterial(opts)), 10);
  // Section caps leave the stencil at 0 (renderOrder 2), so ref 1 is free by now.
  add(new THREE.Mesh(m.geometry, new THREE.MeshBasicMaterial({ ...opts, side: THREE.DoubleSide, colorWrite: false,
    stencilWrite: true, stencilRef: 1, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp })), 10);
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4;
    const mat = new THREE.MeshBasicMaterial({ ...opts, side: THREE.DoubleSide,
      stencilWrite: true, stencilRef: 1, stencilFunc: THREE.NotEqualStencilFunc });
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uNudge = { get value() { const c = renderer.domElement; return new THREE.Vector2(Math.cos(a) * 2 * OUTLINE_PX / c.clientWidth, Math.sin(a) * 2 * OUTLINE_PX / c.clientHeight); } };
      sh.vertexShader = 'uniform vec2 uNudge;\n' + sh.vertexShader.replace('#include <project_vertex>', '#include <project_vertex>\ngl_Position.xy += uNudge * gl_Position.w;');
    };
    add(new THREE.Mesh(m.geometry, mat), 11);
  }
}
function setBodyVisible(m, on) {
  m.visible = on;
  if (m.userData.edges) m.userData.edges.visible = on;
  if (!on && selected.delete(m)) paintSelection();
  measure.invalidate();
}
/** Show only these bodies, and turn the view about them: the orbit's centre moves to what is left on screen (where they are now, exploded or not). */
function isolate(members) {
  for (const o of model.children) setBodyVisible(o, members.includes(o));
  const b = new THREE.Box3(); for (const m of members) b.union(boxNow(m));
  if (!b.isEmpty()) { b.getCenter(orbit.target); rerender(); }
}

// SELECTION: shift- or ⌘-click a part, shift-drag a window over several, or shift-click names in the list, then hide,
// show, isolate or give them a material together (the bar over the viewport; H hides, ⇧H shows all, Esc clears).
// A plain click selects one part, a click on nothing clears. A window takes the parts it holds whole.
const selected = new Set();
let subSel = null;   // one finish of the one selected body (a second click on it, or its row): the bar's colour and material go to it alone
const selOverlays = new Map();   // body → its tint
function paintSelection() {
  if (subSel && !(selected.size === 1 && [...selected][0].userData.groups?.includes(subSel))) subSel = null;   // its body left the selection, or the file reloaded
  for (const [m, o] of selOverlays) if (!selected.has(m) || !model.children.includes(m) || o._g !== subSel) { o.parent?.remove(o); [o.material].flat().forEach((x) => x.dispose()); selOverlays.delete(m); }
  for (const m of selected) {
    if (selOverlays.has(m) || !model.children.includes(m)) continue;
    const opts = { color: 0x1d6bff, transparent: true, opacity: m.isLine ? 1 : 0.32, depthTest: false, depthWrite: false, clippingPlanes: section.axis && bbox ? [section.plane] : [] };
    const o = m.isLine ? new THREE.LineSegments(m.geometry, new THREE.LineBasicMaterial(opts)) : new THREE.Mesh(m.geometry, new THREE.MeshBasicMaterial({ ...opts, side: THREE.DoubleSide }));
    o.renderOrder = 9; o.raycast = () => {};   // never a measure or markup target
    o._g = subSel;
    if (subSel) o.material = m.userData.groups.map((x) => (x === subSel ? o.material : new THREE.MeshBasicMaterial({ visible: false })));   // light that finish's faces only
    m.add(o); selOverlays.set(m, o);
  }
  for (const cb of bodyBoxes()) cb.closest('label')?.classList.toggle('sel', selected.has(cb._body));
  for (const r of document.querySelectorAll('.bodies .finish-row')) r.classList.toggle('sel', r._group === subSel);
  const n = selected.size;
  $('#selBar').hidden = !n;
  const tools = $('#markupTools');   // under the Measure / markup row, right-aligned with it
  if (n && tools) $('#selBar').style.top = `${tools.offsetTop + tools.offsetHeight + 6}px`;
  $('#selCount').textContent = n === 1 ? labelOf([...selected][0]) + (subSel ? ` · ${subSel.name || 'finish'}` : '') : `${n} selected`;   // one: its name; more: how many
  $('#selCount').title = [...selected].map(labelOf).join('\n');
  if (n) { const first = [...selected][0], c = $('#selColor'); if (c && !first.isLine) c.style.background = c.dataset.hex = hexOfRGB(finishFacts(first, subSel ?? first.userData).color); }   // the colour they have, as the row shows it
  paintWeight();
}
/** mode: 'set' replaces the selection, 'add' joins it, 'toggle' flips each one. */
/** Select a plane (null: none), as a part is selected: parts drop out, the tree row and the square light up, the triad moves it (Q). */
function selectPlane(id) {
  if (selected.size) selectBodies([], 'set');
  planes.select(id);
  if (id && planes.list().find((p) => p.id === id)?.kind === 'base') say(`${planes.list().find((p) => p.id === id).name} stays through the centre: the triad moves an offset plane or one of your own`);
}
function selectBodies(list, mode = 'set', g = null) {
  if (list.length && planes.selected) planes.select(null);   // a part or a plane, not both
  if (mode === 'set') selected.clear();
  for (const m of list) { if (mode === 'toggle' && selected.has(m)) selected.delete(m); else selected.add(m); }
  subSel = g && selected.size === 1 && [...selected][0].userData.groups?.includes(g) ? g : null;
  paintSelection();
}
// The parts in a window, seen from here: dragged left→right, those whose whole outline lies inside it; right→left
// (`crossing`), any part with a vertex in it, as in a CAD "crossing" select.
function bodiesInWindow(x0, y0, x1, y1, crossing = false) {
  const r = renderer.domElement.getBoundingClientRect(), out = [], v = new THREE.Vector3(), [lx, hx] = [Math.min(x0, x1), Math.max(x0, x1)], [ly, hy] = [Math.min(y0, y1), Math.max(y0, y1)];
  const at = (M, x, y, z) => { v.set(x, y, z).applyMatrix4(M).project(camera); const px = r.left + ((v.x + 1) / 2) * r.width, py = r.top + ((1 - v.y) / 2) * r.height; return v.z < 1 && px >= lx && px <= hx && py >= ly && py <= hy; };
  camera.updateMatrixWorld();
  for (const m of model.children) {
    if (!m.visible) continue;
    m.updateMatrixWorld(true);
    if (crossing) {
      const pos = m.geometry.getAttribute('position'), step = Math.max(1, Math.floor(pos.count / 600));
      for (let i = 0; i < pos.count; i += step) if (at(m.matrixWorld, pos.getX(i), pos.getY(i), pos.getZ(i))) { out.push(m); break; }
      continue;
    }
    const b = restBox(m), M = fromRest(m);
    let inside = true;
    for (let i = 0; i < 8 && inside; i++) inside = at(M, i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z);
    if (inside) out.push(m);
  }
  return out;
}
const eachSelected = (f) => { for (const m of selected) f(m); syncRows(); commit(); };
function hideSelected() {
  if (!selected.size && planes.selected) { planes.set(planes.selected, { on: false }); planes.select(null); return; }   // the selected plane, when no part is (select(null) repaints the tree and commits)
  eachSelected((m) => setBodyVisible(m, false));
}
function showAllBodies() { for (const m of model.children) setBodyVisible(m, true); syncRows(); commit(); }
const selActions = {
  hide: hideSelected,
  show: () => eachSelected((m) => setBodyVisible(m, true)),
  only: () => { if (!selected.size) return say('select a part first'); isolate([...selected]); syncRows(); commit(); },   // nothing selected hides nothing
  clear: () => selectBodies([], 'set'),
};
for (const b of document.querySelectorAll('[data-sel]')) b.addEventListener('click', () => selActions[b.dataset.sel]());
for (const [k, d] of Object.entries(MATERIALS)) $('#selMaterial').append(new Option(d.label, k));
$('#selMaterial').addEventListener('change', (e) => {
  const key = e.target.value;
  if (!key) return;
  for (const m of selected) pickMaterial(m, key, subSel);
  if (ui.look !== 'materials') { $('#look').value = 'materials'; $('#look').dispatchEvent(new Event('change', { bubbles: true })); }   // a material only shows under that look
  for (const m of selected) styleMesh(m);
  paintFinishes();
  rerender();
  say(`${selected.size} bod${selected.size === 1 ? 'y' : 'ies'}: ${MATERIALS[key].label.toLowerCase()}`);
  e.target.value = '';
});

function setBodyGhost(m, on) {
  if (m.isLine || !!m.userData.ghost === on) return;
  m.userData.ghost = on;
  styleMesh(m);
  buildCaps();
}

const stem = (n) => String(n).replace(/(\s*\(\d+\)|[_\s-]\d+)$/, '');   // "CAP_3" → "CAP", "Lead (2)" → "Lead"
/** A row reads "name_n · material": the body's name, its number when the name repeats in its group, the file's material. */
function labelOf(m) {
  // a name the user gave (Rename) is theirs as it stands; the file's name gets its _n when it repeats
  return m.userData.label || m.userData.name.replace(/_part$/, '') + (m.userData.num ? `_${m.userData.num}` : '');   // _part: cadquery's leaf suffix
}
// What a body is made of, as its row says it: material · finish · colour. A STEP or glTF that names
// its finish ("Plastic - Matte (White)", Fusion's appearance names) is read word for word; otherwise
// the finish comes from how rough and metallic it renders and the colour is named from its RGB.
const COLOR_NAMES = [['White', [0.95, 0.95, 0.94]], ['Light grey', [0.78, 0.78, 0.78]], ['Grey', [0.5, 0.5, 0.5]], ['Dark grey', [0.25, 0.25, 0.25]], ['Black', [0.06, 0.06, 0.06]],
  ['Red', [0.8, 0.12, 0.1]], ['Orange', [0.95, 0.5, 0.1]], ['Yellow', [0.95, 0.85, 0.15]], ['Green', [0.15, 0.6, 0.2]], ['Teal', [0.1, 0.55, 0.55]], ['Blue', [0.15, 0.3, 0.8]],
  ['Navy', [0.08, 0.12, 0.35]], ['Purple', [0.5, 0.2, 0.6]], ['Pink', [0.95, 0.5, 0.7]], ['Brown', [0.45, 0.28, 0.15]], ['Tan', [0.82, 0.7, 0.5]], ['Gold', [0.88, 0.72, 0.36]]];
const colorName = (rgb) => COLOR_NAMES.reduce((b, [n, c]) => { const d = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2; return d < b.d ? { n, d } : b; }, { n: '', d: Infinity }).n;
const hexRGB = (h) => [(h >> 16) & 255, (h >> 8) & 255, h & 255].map((v) => v / 255);
const finishWord = (name, rough, metal) => {
  const w = /polish|mirror/i.test(name) ? 'Polished' : /gloss/i.test(name) ? 'Gloss' : /satin|brush/i.test(name) ? 'Satin' : /matte|flat/i.test(name) ? 'Matte' : /anodi/i.test(name) ? 'Anodized' : /oxide/i.test(name) ? 'Oxide' : '';
  if (w || rough == null) return w;
  return rough < 0.15 ? 'Polished' : rough < 0.35 ? (metal ? 'Polished' : 'Gloss') : rough < 0.55 ? 'Satin' : 'Matte';
};
/** One finish of a body (its own, or a glTF group's): { name, finish, color: [r,g,b], colorText }. */
function finishFacts(m, src = m.userData) {
  const def = MATERIALS[materialOf(m, src !== m.userData ? src : null)];
  const name = src.name ?? m.userData.material ?? '';
  const fileName = src === m.userData ? m.userData.material || '' : name;
  const rough = src.pbr?.roughness ?? def?.rough, metal = (src.pbr?.metalness ?? def?.metal ?? 0) > 0.5;
  const tint = src.tint || m.userData.tint;
  const rgb = tint || src.color || m.userData.color || (def ? hexRGB(def.color) : [0.73, 0.72, 0.7]);
  const named = /\(([^()]+)\)\s*$/.exec(fileName)?.[1];   // Fusion: "Plastic - Matte (White)"
  return { name: fileName, finish: finishWord(fileName, rough, metal), color: rgb, colorText: (!tint && named && !/\d/.test(named)) ? named : colorName(rgb) || 'Colour' };
}
/** A body's finish as its row says it: its faces' when they differ ("3 finishes"), the one chosen for it, the one its name gives. */
function rowFinish(m) {
  const groups = m.userData.groups?.filter((g) => g.name) ?? [];
  const f = groups.length > 1 ? { ...finishFacts(m, groups[0]), finish: `${groups.length} finishes` } : finishFacts(m, groups[0] ?? m.userData);
  if (m.userData.finish) f.finish = FINISHES[m.userData.finish].label;
  else if (nameFinish(m.userData.name)) f.finish = FINISHES[nameFinish(m.userData.name).key].label;
  return f;
}
/** The parts list (a bill of materials) of the selection, or of what is shown, on the clipboard. */
function copyPartsList() {
  const ms = (selected.size ? sel() : model.children).filter((m) => m.visible && !m.isLine);
  if (!ms.length) return say('nothing shown to list', true);
  const rows = partsList(ms.map((m) => {
    const name = labelOf(m), f = rowFinish(m);
    return { name, part: m.userData.label || stem(m.userData.name.replace(/_part$/, '')), material: MATERIALS[materialOf(m)]?.label ?? materialOf(m), finish: f.finish, color: f.colorText, grams: gramsOf([m]) };
  }));
  copyText(partsTsv(rows));
  say(`parts list copied: ${rows.length} ${rows.length === 1 ? 'line' : 'lines'} for ${ms.length} ${ms.length === 1 ? 'body' : 'bodies'}. Paste it into a spreadsheet`);
}
const hexOfRGB = (rgb) => `#${new THREE.Color().setRGB(...rgb, THREE.SRGBColorSpace).getHexString(THREE.SRGBColorSpace)}`;
/**
 * The colour menu a swatch opens: the colours the model already uses (each body's, as its row shows it), then
 * Other…, the system picker. pick(rgb) runs live as a colour is tried; done() once it is chosen.
 */
let colorMenuEl = null;
const closeColorMenu = () => { colorMenuEl?.remove(); colorMenuEl = null; };
document.addEventListener('pointerdown', (e) => { if (colorMenuEl && !colorMenuEl.contains(e.target)) closeColorMenu(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && colorMenuEl) { e.stopPropagation(); closeColorMenu(); } }, true);
function openColorMenu(anchor, current, pick, done) {
  closeColorMenu();
  const used = new Map();   // hex → name
  for (const m of model.children) {
    if (m.isLine) continue;
    for (const src of m.userData.groups?.length ? m.userData.groups : [m.userData]) { const f = finishFacts(m, src); used.set(hexOfRGB(f.color), f.colorText); }
  }
  const menu = colorMenuEl = Object.assign(document.createElement('div'), { className: 'color-menu' });
  menu.append(Object.assign(document.createElement('div'), { className: 'color-menu-head', textContent: 'In this model' }));
  const grid = Object.assign(document.createElement('div'), { className: 'color-menu-grid' });
  for (const [hex, name] of [...used].slice(0, 40)) {
    const b = Object.assign(document.createElement('button'), { className: 'color-chip' + (hex === current ? ' on' : ''), title: `${name} ${hex}` });
    b.style.background = hex;
    b.addEventListener('click', () => { pick(rgbOf(hex)); done(); closeColorMenu(); });
    grid.append(b);
  }
  const other = Object.assign(document.createElement('button'), { className: 'ghost color-other', textContent: 'Other…', title: 'Choose any colour' });
  const input = Object.assign(document.createElement('input'), { type: 'color', value: current || '#888888', className: 'color-other-input' });
  input.addEventListener('input', () => pick(rgbOf(input.value)));
  input.addEventListener('change', () => { done(); closeColorMenu(); });
  // the picker sits over the button, unseen, so the click that opens it is the user's own (a scripted click() does not open WebKit's)
  const wrap = Object.assign(document.createElement('div'), { className: 'color-other-wrap' }); wrap.append(other, input);
  menu.append(grid, wrap);
  document.body.append(menu);
  const r = anchor.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  menu.style.top = `${r.bottom + 4 + h > innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4}px`;
}

/** The finish · swatch part of a row, after its material word; for a body (m), finish and colour are lists to change. */
/**
 * A row's list holds only its current choice until it is opened: two lists of 14 options on each of a
 * PCB's 14k rows were 400k of its 560k nodes, and styling them the first time took 9 s.
 */
function lazyOptions(sel, all) {
  const fill = () => { if (sel._full) return; sel._full = true; const v = sel.value; sel.replaceChildren(...all()); sel.value = v; };
  for (const ev of ['pointerdown', 'focus', 'keydown']) sel.addEventListener(ev, fill);
}
function choose(sel, value, label) {
  if (![...sel.options].some((o) => o.value === value)) { if (sel._full) sel.append(new Option(label, value)); else sel.replaceChildren(new Option(label, value)); }
  sel.value = value;
}
/** The material word of a body, or of one of its finishes (g): a list that reads as text; a choice shows under the MATERIALS look, so it switches to it. */
function matWord(m, g = null) {
  const pick = document.createElement('select'); pick.className = 'ghost mat-word';
  lazyOptions(pick, () => Object.entries(MATERIALS).map(([k, d]) => new Option(d.label, k)));
  pick.addEventListener('pointerdown', (e) => e.stopPropagation());
  pick.addEventListener('click', (e) => e.stopPropagation());
  pick.addEventListener('change', () => {
    pickMaterial(m, pick.value, g);
    if (ui.look !== 'materials') { $('#look').value = 'materials'; $('#look').dispatchEvent(new Event('change', { bubbles: true })); }
    styleMesh(m); paintFinishes(); rerender(); commit();
  });
  return pick;
}
/** The finish word and colour swatch of a body (m), or of one of its finishes (g): lists to change them. Without m, plain text. */
function finishBits(f, m = null, g = null) {
  const frag = document.createDocumentFragment();
  if (m) {
    const cur = g ? g.finish : m.userData.finish;
    const fin = Object.assign(document.createElement('select'), { className: 'fin-word', title: 'Its finish: click to change it' });
    lazyOptions(fin, () => [new Option(f.finish || 'Finish', ''), ...Object.entries(FINISHES).map(([k, d]) => new Option(d.label, k))]);
    choose(fin, cur ?? '', cur ? FINISHES[cur].label : f.finish || 'Finish');
    if (!cur) fin.options[0].textContent = f.finish || 'Finish';   // the file's (or the material's) until one is chosen
    for (const ev of ['pointerdown', 'click']) fin.addEventListener(ev, (e) => e.stopPropagation());
    fin.addEventListener('change', () => { setFinish([m], fin.value || null, g); commit(); });
    const sw = Object.assign(document.createElement('button'), { type: 'button', className: 'swatch-pick', title: `${hexOfRGB(f.color)}: click to change the colour` });
    sw.style.background = hexOfRGB(f.color);
    sw.addEventListener('pointerdown', (e) => e.stopPropagation());
    sw.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openColorMenu(sw, hexOfRGB(f.color), (rgb) => { setTint([m], rgb, g); rerender(); paintFinishes(); paintSelection(); }, () => commit()); });
    frag.append(fin, sw);
    return frag;
  } else {
    frag.append(Object.assign(document.createElement('span'), { className: 'fin', textContent: f.finish || '' }));   // there even when empty: it holds the column
    const sw = Object.assign(document.createElement('span'), { className: 'swatch', title: hexOfRGB(f.color) }); sw.style.background = hexOfRGB(f.color);
    frag.append(sw);
  }
  return frag;
}
/** The user's finish for these bodies (null: back to the file's). */
function setFinish(ms, key, g = null) {
  for (const m of ms) {
    const f = (finishes[m.userData.file] ??= {}), groups = m.userData.groups ?? [];
    const put = (k, v) => { if (v) f[k] = v; else delete f[k]; };
    if (g) { g.finish = key; put(`${m.userData.name}#${groups.indexOf(g)}`, key); }
    else { m.userData.finish = key; put(m.userData.name, key); groups.forEach((x, i) => { x.finish = null; put(`${m.userData.name}#${i}`, null); }); }   // the whole body: its finishes follow
    styleMesh(m);
  }
  saveFinishes(); paintFinishes(); rerender();
}
function paintFinishes() {
  paintWeight();
  for (const el of document.querySelectorAll('#bodies .mat-tag')) {
    const m = el._body, sel = el.querySelector('select.mat-word'), picked = pickedMaterial(m);
    choose(sel, materialOf(m), MATERIALS[materialOf(m)]?.label ?? materialOf(m));
    const guess = !picked && !m.userData.material && !(m.userData.groups ?? []).some((g) => g.name);
    sel.classList.toggle('guess', guess);
    sel.title = guess ? 'A guess from its name (the file names no material): click to choose one' : picked ? 'Your choice: click to change it' : `The file says ${m.userData.material || 'its finishes'}: click to choose another`;
    const f = rowFinish(m);
    const bits = el.querySelector('.bits');
    if (bits.contains(document.activeElement)) continue;   // a list or picker open in it: leave it be
    bits.replaceChildren(finishBits(f, m));
  }
  for (const r of document.querySelectorAll('#bodies .finish-row')) {
    const m = r._body, g = r._group, sel = r.querySelector('select.mat-word'), picked = pickedMaterial(m, g);
    choose(sel, materialOf(m, g), MATERIALS[materialOf(m, g)]?.label ?? materialOf(m, g));
    sel.classList.toggle('guess', !picked && !g.name);
    sel.title = picked ? 'Your choice for this finish: click to change it' : `${g.name ? `The file says ${g.name}` : 'As its body'}: click to choose a material for this finish alone`;
    const bits = r.querySelector('.bits');
    if (!bits.contains(document.activeElement)) bits.replaceChildren(finishBits(finishFacts(m, g), m, g));
  }
  fitNames();   // a new word can widen its column
}
/** The body under the pointer: visible, on the kept side of a section, solid ones before see-through ones. */
function bodyAt(e) {
  const r = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const hits = raycaster.intersectObjects(model.children.filter((m) => m.visible && m.isMesh), false)
    .filter((h) => !section.axis || section.plane.distanceToPoint(h.point) >= -1e-6);
  return (hits.find((h) => !h.object.userData.ghost) ?? hits[0])?.object ?? null;
}
const rgbOf = (hex) => { const o = {}; new THREE.Color().setStyle(hex, THREE.SRGBColorSpace).getRGB(o, THREE.SRGBColorSpace); return [o.r, o.g, o.b].map((v) => +v.toFixed(3)); };
/** The user's colour for these bodies (null: back to the file's). */
function setTint(ms, rgb, g = null) {
  for (const m of ms) {
    const f = (tints[m.userData.file] ??= {}), groups = m.userData.groups ?? [];
    const put = (k, v) => { if (v) f[k] = v; else delete f[k]; };
    if (g) { g.tint = rgb; put(`${m.userData.name}#${groups.indexOf(g)}`, rgb); }
    else { m.userData.tint = rgb; put(m.userData.name, rgb); groups.forEach((x, i) => { x.tint = null; put(`${m.userData.name}#${i}`, null); }); }   // the whole body: its finishes follow
    styleMesh(m);
  }
  saveTints();
}

// Our additions on the selection: T makes it transparent; a colour for it (every solid look); the tree's folders read it too.
let treeRoot = null;   // the list's tree
const sel = () => [...selected];
const under = (node) => [...node.bodies, ...[...node.kids.values()].flatMap(under)];
function ghostSelected() { const on = !sel().every((m) => m.userData.ghost); for (const m of sel()) setBodyGhost(m, on); syncRows(); commit(); }
const BODY_CMDS = [
  { key: 't', label: 'Selected transparent', run: ghostSelected, on: () => selected.size && sel().every((m) => m.userData.ghost) },
  { key: 's', label: 'Show only selected', run: () => selActions.only() },
  { key: 'q', label: 'Move triad', run: () => setTriad(!triadOn), on: () => triadOn },
];
// the selection bar gets Transparent, and a colour with its reset
{
  const bar = $('#selBar'), clear = bar.querySelector('[data-sel="clear"]');
  const btn = (text, title, run) => { const b = Object.assign(document.createElement('button'), { className: 'ghost', textContent: text, title }); b.addEventListener('click', run); return b; };
  const color = Object.assign(document.createElement('button'), { type: 'button', id: 'selColor', className: 'sel-swatch', title: 'Give them a colour (every solid look)' });
  color.addEventListener('click', () => openColorMenu(color, color.dataset.hex, (rgb) => { setTint(sel(), rgb, subSel); rerender(); paintFinishes(); color.style.background = color.dataset.hex = hexOfRGB(rgb); }, () => commit()));   // the rows' swatches and colour names follow
  const reset = btn('↺', "Back to the file's colour", () => { setTint(sel(), null, subSel); rerender(); paintFinishes(); paintSelection(); commit(); });
  bar.insertBefore(btn('Transparent', 'Make them transparent (T)', ghostSelected), clear);
  const tb = btn('Triad', 'Move triad on the selection: arrows slide it along x, y, z, rings turn it (⇧ snaps). Q', () => setTriad(!triadOn)); tb.classList.add('triad-toggle');
  bar.insertBefore(tb, clear);
  bar.insertBefore(btn('Reset move', 'Put the selected parts back where the file put them', () => resetPlacement()), clear);
  bar.insertBefore(color, clear); bar.insertBefore(reset, clear);
}
// A body's explode vector at full slider: the solver's offset, or along the axis the
// user chose for it (`${sign}${axis}`, right-click menu), at least a body-length
// long so a part the solver left put still moves. Every part travels the slider's fraction of its
// maximum travel: twice the solver's offset, or userData.pull (world units) once a drag pushed it
// further. Dragging a part IS the slider with that part as the handle: the whole model follows so
// each part sits at the same fraction of its own maximum; dragged past its maximum, the part's
// maximum grows to where it is (and the slider pins at 100). With the slider at 100, a drag moves that part
// alone and where it is let go is its maximum, nearer or further. RESET forgets maxima and axes.
// (v0.14.16: before, a drag pinned only that part at a fixed spot and the rest stayed put.)
// userData.axis: a world unit vector [x, y, z] picked off a face (v0.14.10), or a `${sign}${axis}`
// string from the old menu (still honoured when a saved view carries one).
function explodeVec(m) {
  const o = m.userData.offset ?? new THREE.Vector3();
  const a = m.userData.axis;
  if (!a) return o.clone();
  const len = Math.max(o.length(), restBox(m).getSize(new THREE.Vector3()).length());
  if (Array.isArray(a)) return new THREE.Vector3().fromArray(a).normalize().multiplyScalar(len);
  return new THREE.Vector3().setComponent('xyz'.indexOf(a[1]), a[0] === '-' ? -len : len);
}
// PICK EXPLODE DIRECTION: from a part's right-click menu. The pointer then shows the normal of
// the face under it as an arrow on the model; a click takes that normal as the part's explode
// direction (world), right-click or Esc backs out. Faces of any body count — you may want a
// part to leave along a neighbour's face — but the arrow sits where you point, so what you get is
// never in doubt (the old ±X/±Y/±Z menu was: which way is +Y on a turned part?).
let pickAxis = null;
const axisArrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(), 1, 0xd11d1d, 0.25, 0.12);
axisArrow.visible = false; axisArrow.renderOrder = 6;
axisArrow.line.material.depthTest = axisArrow.cone.material.depthTest = false;
// A ring on the face around the pointer: the arrow alone vanishes when the face looks straight at you.
const axisRing = new THREE.Mesh(new THREE.RingGeometry(0.8, 1, 48), new THREE.MeshBasicMaterial({ color: 0xd11d1d, side: THREE.DoubleSide, depthTest: false }));
axisRing.renderOrder = 6;
axisArrow.add(axisRing);   // rides the arrow: the ring geometry's +Z follows the arrow's direction below
axisRing.rotation.x = Math.PI / 2;   // ArrowHelper points along its local +Y; a RingGeometry faces +Z
scene.add(axisArrow);
function faceAt(e) {   // the body face under the pointer (caps and clipped-away faces skipped), with its world normal
  const r = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const h = raycaster.intersectObjects(model.children, true).find((h) => h.face && model.children.includes(h.object) && h.object.visible && (!section.axis || section.plane.distanceToPoint(h.point) > -1e-6));
  return h ? { body: h.object, faceIndex: h.faceIndex, point: h.point, normal: h.face.normal.clone().transformDirection(h.object.matrixWorld).normalize() } : null;
}
function startPickAxis(m) {
  pickAxis = { m };
  renderer.domElement.classList.add('picking');
  say(`${nameOf(m)}: click a face to explode along its normal · Esc cancels`);
}
function endPickAxis() { pickAxis = null; axisArrow.visible = false; renderer.domElement.classList.remove('picking'); }
function setPartAxis(m, n) {
  m.userData.axis = n.toArray().map((v) => +v.toFixed(4));
  m.userData.pull = undefined;
  applyExplode(); commit();
  say(`${nameOf(m)} explodes along (${m.userData.axis.map((v) => v.toFixed(2)).join(', ')})`);
}
// Does the vector move the body at all? The base part's radial offset is a rounding away from zero.
const moves = (m, v) => v.length() > 0.01 * restBox(m).getSize(new THREE.Vector3()).length();
// Stages (the solver's order of removal): a part waits for what stands in its way, so the slider's first stretch moves the
// outer parts and the next the ones under them. Part of stage s of S has its own slice of the slider.
// A stage saved with the file's explode edits (parts[key].stage, e.g. an assembly order written by a CAD script) beats the
// solver's, and that part moves along its own axis alone, not riding a parent, unless the plan says what it rides
// (parts[key].rides = the carrier's key): then it travels with that carrier first and leaves it at its own stage.
const stageOf = (m) => m.userData.fixStage ?? m.userData.stage ?? 0;
const stageCount = () => 1 + Math.max(0, ...model.children.map(stageOf));
const stageFrac = (m, k, S = stageCount()) => (S < 2 ? k : THREE.MathUtils.clamp(k * S - stageOf(m), 0, 1));
const maxTravel = (m) => m.userData.pull ?? explodeVec(m).length() * 2;   // the solver's full travel is twice its offset
// The user's explode edits (axis, maximum travel) are saved per file and come back on load and on a
// re-export, by body name: `${name}#${n}` for the n-th body of that name.
// RENAME: a body shows its label if the user gave it one, else its file name. Keys (joints, marks, explode edits)
// stay on the file name, so renaming never breaks them; the label is saved with the file (parts '@names') and in projects.
const nameOf = (m) => m.userData.label || m.userData.name.replace(/_part$/, '');   // cadquery's leaf suffix
const labelOfKey = (key) => { const m = bodyOfKey(key); return m ? nameOf(m) : key.replace(/#0$/, ''); };
function refreshNames() {
  for (const el of document.querySelectorAll('#bodies .body-name')) if (!el.querySelector('input')) { el.textContent = labelOf(el._body); el.title = `${el.textContent}\nClick: only this body · Shift-click: add it to the selection`; }
  renderJoints();
}
function renameBody(m, label) {
  label = label.trim();
  m.userData.label = label && label !== m.userData.name.replace(/_part$/, '') ? label : undefined;
  refreshNames(); saveParts(); postBodies(); commit();
}
function applyNames(map) {
  const keys = bodyKeys();
  for (const m of model.children) m.userData.label = map?.[keys.get(m)] || undefined;
  refreshNames();
}
function loadNames() {
  const s = subject;
  api(`/parts?subject=${encodeURIComponent(s)}`).then((d) => {
    const names = d.parts?.['@names'] ?? {}, thick = d.parts?.['@thick'] ?? {};
    if (s !== subject) return;
    if (JSON.stringify(thick) !== JSON.stringify(thickState())) { applyThick(thick); commit(); }   // a thickness given in another window
    if (JSON.stringify(names) === JSON.stringify(namesOf())) return;
    applyNames(names); commit();
  }).catch(() => {});
}
const namesOf = () => (model.children.some((m) => m.userData.label) ? Object.fromEntries([...bodyKeys()].filter(([m]) => m.userData.label).map(([m, k]) => [k, m.userData.label])) : {});
function startRename(m) {
  const el = [...document.querySelectorAll('#bodies .body-name')].find((e) => e._body === m);
  if (!el || el.offsetParent === null) {   // not in the list (folded group, hidden panel): ask
    const v = prompt(`Rename ${nameOf(m)}`, nameOf(m));
    if (v != null) renameBody(m, v);
    return;
  }
  const input = Object.assign(document.createElement('input'), { type: 'text', value: nameOf(m), className: 'body-rename' });
  let done = false;
  const finish = (ok) => { if (done) return; done = true; const v = input.value; input.remove(); if (ok) renameBody(m, v); else refreshNames(); };
  for (const t of ['click', 'pointerdown', 'dblclick']) input.addEventListener(t, (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
  el.replaceChildren(input);
  input.focus(); input.select();
}
const partKey = (m) => { const all = model.children; return `${m.userData.name}#${all.filter((o, i) => o.userData.name === m.userData.name && i < all.indexOf(m)).length}`; };
let partsReady = false, partsSaved = '{}', partsTimer = null;
function partsState() {
  const out = {};
  for (const m of model.children) if (m.userData.axis || m.userData.pull != null || m.userData.exTo || m.userData.place || m.userData.fixStage != null || m.userData.rides) out[partKey(m)] = { axis: m.userData.axis ?? null, pull: m.userData.pull ?? null, ...(m.userData.exTo && { exTo: m.userData.exTo.toArray().map((v) => +v.toFixed(4)) }), ...(m.userData.place && { place: placeArr(m) }), ...(m.userData.fixStage != null && { stage: m.userData.fixStage }), ...(m.userData.rides && { rides: m.userData.rides }) };
  if (rot.w < 1 - 1e-9) out['@rot'] = rotArr();   // the axes and marks above are in this turned frame
  const names = namesOf();
  if (Object.keys(names).length) out['@names'] = names;
  const thick = thickState();
  if (Object.keys(thick).length) out['@thick'] = thick;
  return out;
}
function saveParts() {
  if (!partsReady || !subject) return;
  const json = JSON.stringify(partsState());
  if (json === partsSaved) return;
  partsSaved = json;
  clearTimeout(partsTimer);
  const s = subject;   // the file this edit was made on: the window may show another by the time the timer fires (a follower, an open pushed by Claude)
  partsTimer = setTimeout(() => api('/parts', { method: 'PUT', body: { subject: s, parts: JSON.parse(json), from: clientId } }).catch((e) => say(e.message, true)), 300);
}
function loadParts() {
  if (fromBundle) {   // a project file is the truth: it brings its own explode edits, turn and names, and they replace what the server remembered for it
    partsReady = true; partsSaved = '';   // the next change (apply() runs right after this) writes them back
    return;
  }
  partsReady = false;
  const s = subject;
  api(`/parts?subject=${encodeURIComponent(s)}`).then((d) => {
    if (s !== subject) return;
    const r = d.parts?.['@rot'];
    if (r) { bakeRot(new THREE.Quaternion().fromArray(r)); history.list = []; history.i = -1; queueMicrotask(commit); }   // undo never goes back past the saved turn
    if (d.parts?.['@thick']) { applyThick(d.parts['@thick'], { still: loadKept }); history.list = []; history.i = -1; queueMicrotask(commit); }
    if (d.parts?.['@names']) { applyNames(d.parts['@names']); history.list = []; history.i = -1; queueMicrotask(commit); }
    const keys = bodyKeys();   // every key at once: partKey per body searched all the bodies for each (14,000 bodies: a second on every load)
    for (const m of model.children) { const p = d.parts?.[keys.get(m)]; if (p) { m.userData.axis = p.axis || undefined; m.userData.pull = p.pull ?? undefined; m.userData.exTo = p.exTo ? new THREE.Vector3(...p.exTo) : undefined; m.userData.place = placeOf(p.place); m.userData.fixStage = p.stage ?? undefined; m.userData.rides = p.rides || undefined; } }
    partsSaved = JSON.stringify(partsState()); partsReady = true;
    applyExplode();
  }).catch(() => { partsReady = true; });
}
/**
 * A part moved with the triad keeps that as its placement, userData.place = { t, q }: turned by q about its
 * own centre, then moved by t, before any explode or joint. The matrix that does it, in the model's frame.
 */
const restCentre = (m) => restBox(m).getCenter(new THREE.Vector3());
function placeMatrix(m) {
  const pl = m.userData.place;
  if (!pl) return new THREE.Matrix4();
  const c = restCentre(m);
  return new THREE.Matrix4().compose(c.clone().add(pl.t).sub(c.clone().applyQuaternion(pl.q)), pl.q, new THREE.Vector3(1, 1, 1));
}
/** Set a part's placement from a matrix of the placeMatrix kind (identity drops it). */
function setPlaceMatrix(m, M) {
  const P = new THREE.Vector3(), Q = new THREE.Quaternion(), S = new THREE.Vector3();
  M.decompose(P, Q, S);
  const c = restCentre(m), t = P.sub(c).add(c.clone().applyQuaternion(Q));
  m.userData.place = t.lengthSq() < 1e-12 && Math.abs(Q.w) > 1 - 1e-12 ? undefined : { t, q: Q };
}
const placeArr = (m) => (m.userData.place ? [...m.userData.place.t.toArray(), ...m.userData.place.q.toArray()].map((v) => +v.toFixed(6)) : null);
const placeOf = (a) => (a ? { t: new THREE.Vector3(a[0], a[1], a[2]), q: new THREE.Quaternion(a[3], a[4], a[5], a[6]) } : undefined);

function applyExplode() {
  const k = ui.mode === 'joint' ? 0 : parseFloat($('#explode').value) / 100;   // in joint mode the assembly is together: only joints move parts
  if (k > 0) solveDue?.();   // pulled apart while the solve is still under way: it is finished first, so the parts go where they will stay
  const done = new Set(), stages = stageCount();   // counted once: counted per body it was every body squared on each slider step and drag move (5,000 loose parts: 150 ms)
  const place = (m) => {   // the explode offset; a pocketed part rides on the body its pocket is in
    const at = m.userData.exPos ??= new THREE.Vector3();
    if (done.has(m)) return at;
    done.add(m);
    if (m.userData.carrier) return at.copy(place(m.userData.carrier));   // tied to its carrier (a part on its PCB): it goes where that goes, and nowhere else
    const v = explodeVec(m), len = v.length();
    at.copy(v).multiplyScalar(len ? (maxTravel(m) * stageFrac(m, k, stages)) / len : 0);
    if (m.userData.parent && m.userData.fixStage == null) at.add(place(m.userData.parent));
    else if (m.userData.rides) { const r = bodyOfKey(m.userData.rides); if (r && r !== m) at.add(place(r)); }   // a saved plan's subassembly: it goes where its carrier goes, then its own stage moves it off
    if (m.userData.exTo) at.addScaledVector(m.userData.exTo, stageFrac(m, k, stages));   // where it was dragged while exploded: it explodes to there
    return at;
  };
  for (const m of model.children) place(m);
  // A joint's pose (a turn about its axis, a slide) goes on top of the explode offset.
  poses = joints.length ? solvePoses(joints) : new Map();
  const keys = poses.size ? bodyKeys() : null;
  const P = new THREE.Vector3(), Q = new THREE.Quaternion(), S = new THREE.Vector3();
  for (const m of model.children) {
    const w = keys && poses.get(keys.get(m));
    m.position.copy(m.userData.exPos);
    if (w) { w.decompose(P, Q, S); m.position.add(P); m.quaternion.copy(Q); } else m.quaternion.identity();
    if (m.userData.place) {   // moved with the triad: that placement first, then the joint's pose, then the explode
      const M = (w ? w.clone() : new THREE.Matrix4()).multiply(placeMatrix(m));
      M.decompose(P, Q, S); m.position.copy(m.userData.exPos).add(P); m.quaternion.copy(Q);
    }
    const e = m.userData.edges;
    if (e) { e.position.copy(m.position); e.quaternion.copy(m.quaternion); }
  }
  measure.invalidate();
  saveParts();
  drawJointLinks();
}
$('#explode').addEventListener('input', applyExplode);

// JOINT LINKS: for a moment after a joint is made, and while the pointer is on the Joints panel, each joint
// shows what it joins: a line from the moving part's centre to the joint, an arrow along its axis, and a line
// on to the part that carries it (none to the ground). Drawn over everything, redrawn as parts move.
const jointLinks = new THREE.Group();
jointLinks.renderOrder = 6;
scene.add(jointLinks);
let linksUntil = 0, linksHover = false, linksTimer = null;
function showJointLinks(ms) {
  linksUntil = performance.now() + ms;
  clearTimeout(linksTimer); linksTimer = setTimeout(drawJointLinks, ms + 20);
  drawJointLinks();
}
// LIMITS: a joint that moves on one value (a slider's travel, a turn) also shows that value's range: a dashed
// track along the axis or round it, with a handle at min and at max (solid when set, faint when free). Drag a
// handle to set that limit, double-click it to free it. In Joint mode the joint last driven keeps them showing.
const LIMITED = { slider: 'lin', revolute: 'ang', screw: 'ang', cylindrical: 'ang', planar: 'ang' };
let limitHandles = [];   // [{ j, which, p: world point }] as drawn
let lastJoint = null;   // the joint last made or driven: its limits stay up in Joint mode, a drag on its part drives it
function limitFrame(j, m, F, base, size) {   // the joint's axis now, and for a turn the arm its angle 0 points along
  const o = new THREE.Vector3(...j.origin).applyMatrix4(F).add(base), n = new THREE.Vector3(...j.axis).transformDirection(F).normalize();
  if (LIMITED[j.type] !== 'ang') return { o, n };
  const c = restCentre(m);
  if (j.align) c.applyMatrix4(new THREE.Matrix4().fromArray(j.align));
  const arm = c.applyMatrix4(F).add(base).sub(o); arm.addScaledVector(n, -arm.dot(n));
  const r = Math.max(arm.length(), size * 0.06);
  return { o, n, r, d0: arm.lengthSq() > 1e-9 ? arm.normalize() : planeAxes(n.toArray())[0] };
}
// Where the handles sit: the limits, and for a free end of a turn 270° from the other (a full ±360° would put
// both on one spot); a free end of a travel at the panel slider's span.
function limitRange(j, size) {
  if (LIMITED[j.type] !== 'ang') return valueRange(j, size);
  const lo = j.min ?? (j.max != null ? j.max - 270 : j.value - 135);
  return [lo, j.max ?? lo + 270];
}
function limitPoint(j, f, v) {
  if (!f.d0) return f.o.clone().addScaledVector(f.n, v);
  const p = f.o.clone().addScaledVector(f.d0.clone().applyAxisAngle(f.n, THREE.MathUtils.degToRad(v)), f.r);
  return j.type === 'screw' ? p.addScaledVector(f.n, (j.pitch * v) / 360) : p;
}
function drawJointLinks() {
  for (const c of [...jointLinks.children]) { jointLinks.remove(c); c.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); }); }
  limitHandles = [];
  const all = linksHover || performance.now() < linksUntil;
  // ticked joints: all of them in Joint mode or while the panel is pointed at; an unticked one never
  const shown = all || ui.mode === 'joint' ? joints.filter((j) => !j.hide) : [];
  if (!shown.length) return;
  const size = bbox ? bbox.getSize(new THREE.Vector3()).length() : 100;
  const mat = () => Object.assign(new THREE.LineDashedMaterial({ color: 0xd11d1d, dashSize: size * 0.012, gapSize: size * 0.008, depthTest: false, transparent: true }));
  const centre = (m) => boxNow(m).getCenter(new THREE.Vector3());
  for (const j of shown) {
    const m = bodyOfKey(j.body), p = j.parent && bodyOfKey(j.parent);
    if (!m) continue;
    const F = poses.frames?.get(j.id) || IDENT, base = m.userData.exPos ?? new THREE.Vector3();
    const o = new THREE.Vector3(...j.origin).applyMatrix4(F).add(base), n = new THREE.Vector3(...j.axis).transformDirection(F);
    const pts = [centre(m), o, ...(p ? [centre(p)] : [])];
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat());
    line.computeLineDistances(); line.renderOrder = 6;
    const len = size * 0.06, arrow = new THREE.ArrowHelper(n, o, len, 0xd11d1d, len * 0.25, len * 0.12);
    arrow.line.material.depthTest = arrow.cone.material.depthTest = false; arrow.renderOrder = 6;
    jointLinks.add(line, arrow);
    if (!LIMITED[j.type]) continue;
    const f = limitFrame(j, m, F, base, size), [lo, hi] = limitRange(j, size);
    const steps = f.d0 ? Math.min(384, Math.ceil(Math.abs(hi - lo) / 5)) : 1;
    const track = new THREE.Line(new THREE.BufferGeometry().setFromPoints(Array.from({ length: steps + 1 }, (_, i) => limitPoint(j, f, lo + ((hi - lo) * i) / steps))), mat());
    track.computeLineDistances(); track.renderOrder = 6;
    jointLinks.add(track);
    for (const which of ['min', 'max']) {
      // a square stop across the motion at each end: across the axis for a travel, across the arc for a turn
      const at = which === 'min' ? lo : hi, pt = limitPoint(j, f, at);
      const across = f.d0 ? limitPoint(j, f, at + 0.5).sub(limitPoint(j, f, at - 0.5)).normalize() : f.n;
      const dot = new THREE.Mesh(new THREE.PlaneGeometry(size * 0.014, size * 0.014), new THREE.MeshBasicMaterial({ color: 0xd11d1d, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: j[which] == null ? 0.35 : 1 }));
      dot.position.copy(pt); dot.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), across); dot.renderOrder = 7;
      jointLinks.add(dot);
      limitHandles.push({ j, which, p: pt });
    }
  }
}
function limitAt(e) {   // the handle within 10 px of the pointer, nearest first
  const r = renderer.domElement.getBoundingClientRect();
  let best = null, bd = 10;
  for (const h of limitHandles) {
    const s = h.p.clone().project(camera), d = Math.hypot(r.left + (s.x + 1) / 2 * r.width - e.clientX, r.top + (1 - s.y) / 2 * r.height - e.clientY);
    if (s.z < 1 && d < bd) { bd = d; best = h; }
  }
  return best;
}
function dragLimit(e, h) {   // the pointer's ray onto the joint's axis (a travel) or its plane (a turn)
  const { j, which } = h, m = bodyOfKey(j.body);
  if (!m) return;
  const size = bbox ? bbox.getSize(new THREE.Vector3()).length() : 100;
  const f = limitFrame(j, m, poses.frames?.get(j.id) || IDENT, m.userData.exPos ?? new THREE.Vector3(), size);
  const r = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const { origin: ro, direction: rd } = raycaster.ray;
  let v;
  if (!f.d0) {   // the closest point on the axis line to the ray
    const w = ro.clone().sub(f.o), b = f.n.dot(rd), den = 1 - b * b;
    if (den < 1e-6) return;
    v = (f.n.dot(w) - b * rd.dot(w)) / den;
  } else {
    const p = raycaster.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(f.n, f.o), new THREE.Vector3());
    if (!p) return;
    const a = p.sub(f.o);
    const deg = THREE.MathUtils.radToDeg(Math.atan2(f.d0.clone().cross(a).dot(f.n), f.d0.dot(a)));
    const was = limitRange(j, size)[which === 'min' ? 0 : 1];
    v = deg + 360 * Math.round((was - deg) / 360);   // the turn nearest the one it had: a screw's limit can be turns away
  }
  v = Math.round(v * 10) / 10;
  if (which === 'min' && j.max != null) v = Math.min(v, j.max);
  if (which === 'max' && j.min != null) v = Math.max(v, j.min);
  j[which] = v; j.value = clampValue(j, j.value); lastJoint = j.id;
  syncJointRow(j); applyExplode(); saveJoints();
}
$('#joints').addEventListener('pointerenter', () => { linksHover = true; drawJointLinks(); });
$('#joints').addEventListener('pointerleave', () => { linksHover = false; drawJointLinks(); });

// ROTATE turns the whole model about the origin, a step at a time. The turn is baked into every body's
// geometry, so the grid, section axes, views and floor read the new way up; what rides on the model turns
// with it (explode vectors and axes, marks, dims), so nothing loses its place. It is saved with the file's
// explode edits (parts['@rot']) and in the view state, so reloads, undo and shared links keep it.
const rot = new THREE.Quaternion();   // the file's frame → what is on screen
const rotArr = () => rot.toArray().map((v) => +v.toFixed(6));
/** Put the geometry (and the solver's offsets) at turn `q`; returns the delta applied. */
function bakeRot(q) {
  if (solving) solveDue();   // a solve under way reads the geometry this rewrites: it lands first
  endSoft();   // the cloth session maps the solver to the old turn: the next pull starts one from the cloth as it lies
  const d = q.clone().multiply(rot.clone().invert());
  const M = new THREE.Matrix4().makeRotationFromQuaternion(d);
  for (const g of moveRest(model.children, M, (g) => {
    for (const a of [g.attributes.position, g.attributes.normal]) if (a && sources.some((f) => f.buffer === a.array.buffer)) a.array = a.array.slice();   // never turn the bytes Share to web and project files send
  })) g.computeBoundingBox();
  for (const m of model.children) {
    delete m.geometry.boundsTree;   // its ray tree answers for the old pose: rebuilt on the next ray
    if (m.userData.sil?.line) { m.remove(m.userData.sil.line); m.userData.sil.line.geometry.dispose(); }
    delete m.userData.sil;          // the silhouette candidates were in the old pose too
    m.userData.offset?.applyQuaternion(d);
    m.userData.exTo?.applyQuaternion(d);   // where it was dragged while exploded turns with it
    if (m.userData.place) { m.userData.place.t.applyQuaternion(d); m.userData.place.q.premultiply(d).multiply(d.clone().invert()); }   // and so does a triad placement
  }
  rot.copy(q);
  bbox = new THREE.Box3(); for (const m of model.children) bbox.union(restBox(m));
  placeGrid(); scaleRef.place(); setupSection(); applyExplode(); planes.render();
  return d;
}
function turnModel(q) {
  if (!bbox) return;
  const d = bakeRot(q);
  const turn = (v) => new THREE.Vector3().fromArray(v).applyQuaternion(d).toArray().map((x) => +x.toFixed(6));
  // every [x, y, z] in a mark or a dim is a point or a direction about the same origin: both just turn
  const walk = (o) => (Array.isArray(o) ? (o.length === 3 && o.every(Number.isFinite) ? turn(o) : o.map(walk)) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, walk(v)])) : o);
  for (const m of model.children) {
    const a = m.userData.axis;
    if (a) m.userData.axis = turn(Array.isArray(a) ? a : [0, 1, 2].map((j) => (j === 'xyz'.indexOf(a[1]) ? (a[0] === '-' ? -1 : 1) : 0)));
  }
  setJoints(walk(joints));   // origins and axes turn with the geometry
  orbit.target.applyQuaternion(d);   // keep looking at the same spot on the part
  const marks = walk(markup.items); markup.load(marks); markupChanged(marks);
  measure.load(walk(measure.dims));
  setTimeout(postBodies, 300);
}
const rotStep = () => THREE.MathUtils.degToRad(+$('#rotStep').value);
for (const b of document.querySelectorAll('[data-rot]')) b.addEventListener('click', (e) =>
  turnModel(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3().setComponent('xyz'.indexOf(b.dataset.rot), 1), e.shiftKey ? -rotStep() : rotStep()).multiply(rot)));
$('#rotReset').addEventListener('click', () => turnModel(new THREE.Quaternion()));
// ← → nudge the explode 1%; held, they scrub it at a steady rate (key repeat is too jumpy) until let go.
const scrub = { dir: 0, raf: 0 };
function scrubExplode(dir) {
  setExplode(+$('#explode').value + dir);
  scrub.dir = dir; cancelAnimationFrame(scrub.raf);
  const t0 = performance.now();
  let last = t0 + 250;   // a tap is a nudge; scrubbing starts after a beat
  const tick = (t) => {
    if (!scrub.dir) return;
    if (t > last) { setExplode(+$('#explode').value + scrub.dir * 40 * (t - last) / 1000); last = t; }
    scrub.raf = requestAnimationFrame(tick);
  };
  scrub.raf = requestAnimationFrame(tick);
}
window.addEventListener('keyup', (e) => { if (scrub.dir && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { scrub.dir = 0; commit(); } });
window.addEventListener('blur', () => { scrub.dir = 0; });
function setExplode(v) { if (ui.mode === 'joint') setMode('explode'); $('#explode').value = Math.max(0, Math.min(100, v)); applyExplode(); }
$('#resetBtn').addEventListener('click', () => { for (const m of model.children) { m.userData.axis = undefined; m.userData.pull = undefined; m.userData.exTo = undefined; } applyExplode(); say('explode positions reset'); });

let loadMs = 0, loadKept = false;   // how long the last load took, and whether it kept the camera (a reload of the file on screen)
/** The model's size, counts and weight in the bottom bar, and whether it is a flat drawing. */
function modelFacts(size) {
  let tris = 0, verts = 0, segs = 0;
  for (const m of model.children) {
    const g = m.geometry, n = g.index ? g.index.count : g.getAttribute('position').count;
    verts += g.getAttribute('position').count;
    if (m.isLine) segs += n / 2; else tris += n / 3;
  }
  $('#measures').textContent = $('#measures').title = $('#measures').dataset.box = `BOUNDING BOX ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)}`;   // data-box: what measure.js puts back when the last dimension goes
  paintWeight();
  $('#stats').textContent = $('#stats').title = `${model.children.length} BOD${model.children.length === 1 ? 'Y' : 'IES'} · ${segs ? `${segs.toLocaleString()} SEGS · ` : ''}${tris ? `${tris.toLocaleString()} TRIS · ` : ''}${verts.toLocaleString()} VERTS · ${loadMs} MS`;
  // A flat drawing is read from above and handled like paper: pan, turn in quarters, flip over.
  ui.flat = size.z < 1e-9; $('#sideBtn').hidden = !ui.flat;
}
function finishLoad(name, ms, keep = false) {
  const box = modelBox();
  if (box.isEmpty()) { say(`${name}: nothing to show`, true); return; }
  bbox = box;
  measure.clear();
  history.list = []; history.i = -1; queueMicrotask(commit);
  loadMs = ms; loadKept = keep;
  $('#fileName').textContent = name;
  document.title = `CADgang · ${name}`;
  modelFacts(box.getSize(new THREE.Vector3()));
  $('#drop').hidden = true; $('#loadError').textContent = '';
  placeGrid();
  scaleRef.place();
  planes.load();   // this file's planes, sized to it
  const dups = listBodies();
  warmRays();
  setupSection();
  if (!keep) { if (ui.flat) setView('3'); fit(); }   // a reload of a changed file keeps the camera
  edges.visible = ui.edges || ui.wire;   // the wireframe is the edges
  say(dups ? `${name} in ${ms} ms · ${dups}` : `${name} in ${ms} ms`);
  loadParts();
  if (!fromBundle) { loadMarkup(true); loadJoints(true); loadDisplay(); }   // a bundle brings its own markups and joints, and its display settings come after its state (loadBundle)
  setTimeout(postBodies, 600);
  postSnapshot();
}

// Units for the grid and the ruler: mm, or inches (the grid then steps in ⅛, ¼, ½, 1 … inches).
const UNIT_MM = { mm: 1, in: 25.4 };
let gridStep = 0;   // the grid's spacing in mm: what ⇧ snaps a dragged part to
const fmtLen = (mm) => (ui.units === 'in' ? `${(mm / 25.4).toFixed(3)} in` : `${mm.toFixed(2)} mm`);

// RULER: the grid's scale along its front (X) and left (Y) edges, in the chosen unit, counting from 0 at the
// grid crossing on the model's front left corner, + one way and − the other: a tick on every grid line, a
// longer one with its number every few (about ten an edge).
let ruler = null;
function placeRuler(gridStepMM, gridDivs, x0, y0, z, ox = x0, oy = y0) {
  if (ruler) { scene.remove(ruler); ruler.traverse((o) => { o.geometry?.dispose(); o.material?.map?.dispose(); o.material?.dispose(); }); ruler = null; }
  // A tick on every grid line; a number about ten times an edge (mm), or at every inch (in: every
  // other ½" line, or every few inches on a big grid).
  const unit = UNIT_MM[ui.units], extent = gridStepMM * gridDivs;
  const stepU = gridStepMM / unit, stepMM = gridStepMM, divs = gridDivs;
  const perInch = ui.units === 'in' ? Math.round(1 / stepU) : 0;
  const every = perInch ? perInch * Math.max(1, Math.ceil(divs / perInch / 12)) : Math.max(1, Math.ceil(divs / 10));
  const ink = document.documentElement.dataset.theme === 'dark' ? '#d8d8d4' : '#55544f';
  const g = new THREE.Group(), segs = [], span = extent;
  const dec = Math.max(0, Math.min(4, Math.ceil(-Math.log10(stepU * every) + 1e-9)));
  const th = stepMM * Math.min(every, 4) * 0.13;   // label height: small, a fraction of the labelled spacing
  const label = (text, x, y, align) => {
    const c = document.createElement('canvas'), ctx = c.getContext('2d'), px = 36;
    ctx.font = `${px}px "Space Mono", monospace`;
    c.width = Math.ceil(ctx.measureText(text).width + 8); c.height = px + 8;
    ctx.font = `${px}px "Space Mono", monospace`; ctx.fillStyle = ink; ctx.textBaseline = 'middle'; ctx.textAlign = 'center'; ctx.fillText(text, c.width / 2, c.height / 2);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, depthTest: false, transparent: true }));
    const w = th * c.width / c.height;
    sp.scale.set(w, th, 1);
    sp.position.set(align === 'right' ? x - w / 2 : x, y, z); sp.renderOrder = 3;
    g.add(sp);
  };
  segs.push(x0, y0, z, x0 + span, y0, z, x0, y0, z, x0, y0 + span, z);   // the two edges
  const ix = Math.round((ox - x0) / stepMM), iy = Math.round((oy - y0) / stepMM);   // the lines through the origin
  const num = (n) => (n < 0 ? '−' : '') + (Math.abs(n) * stepU).toFixed(dec);
  const mod = (a, b) => ((a % b) + b) % b;
  for (let i = 0; i <= divs; i++) {
    const x = x0 + i * stepMM, y = y0 + i * stepMM;
    const mx = mod(i - ix, every) === 0, my = mod(i - iy, every) === 0;
    segs.push(x, y0, z, x, y0 - th * (mx ? 0.9 : 0.45), z, x0, y, z, x0 - th * (my ? 0.9 : 0.45), y, z);
    if (mx) label(num(i - ix), x, y0 - th * 0.9 - th * 0.7);              // under the front edge
    if (my) label(num(i - iy), x0 - th * 0.9 - th * 0.25, y, 'right');    // left of the left edge
  }
  label(ui.units, x0 + span + th * 1.2, y0 - th * 0.9 - th * 0.7);
  const lines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(segs, 3)), new THREE.LineBasicMaterial({ color: ink }));
  lines.renderOrder = 3;
  g.add(lines);
  g.traverse((o) => { o.raycast = () => {}; });   // never a pick
  g.visible = ui.ruler;
  scene.add(ruler = g);
}

function placeGrid() {
  if (grid) { scene.remove(grid); grid.geometry.dispose(); grid = null; }
  if (!bbox) { if (ruler) { scene.remove(ruler); ruler = null; } return; }
  const size = bbox.getSize(new THREE.Vector3());
  const span = Math.max(size.x, size.y) * 2 || 100;
  // inches: a line every ½" and a darker one every inch (a whole number of inches, so they line up);
  // a very large model steps in whole inches instead. mm: a power of ten, as always.
  const inch = ui.units === 'in', PER_INCH = 2;
  const sub = inch && span / (25.4 / PER_INCH) <= 400;
  const step = inch ? (sub ? 25.4 / PER_INCH : 25.4) : Math.pow(10, Math.floor(Math.log10(span / 10)));
  gridStep = step;
  let divs = Math.max(2, Math.round(span / step));
  divs = Math.ceil(divs / (sub ? 2 * PER_INCH : 2)) * (sub ? 2 * PER_INCH : 2);   // even, in lines and in inches: one runs through the middle
  grid = new THREE.GridHelper(divs * step, divs, 0xbdbdbd, 0xe3e3e3);
  if (sub) {   // the inch lines, over the halves (a child: it rides the grid's turn and place)
    const major = new THREE.GridHelper(divs * step, divs / PER_INCH, 0xa9a9a6, 0xa9a9a6);
    major.position.y = 1e-4 * step;
    grid.add(major);
  }
  grid.rotation.x = Math.PI / 2;            // the part's Z is up
  // A grid line crosses at the model's lower left corner seen from the top (its front left), and the ruler
  // counts from there. The grid sits as near centred on the model as that allows: its middle a whole number of
  // (inch) lines from the corner, with an even count of them, so a line runs through the middle and the corner.
  const ox = bbox.min.x, oy = bbox.min.y, big = sub ? step * PER_INCH : step;
  const snap = (c, o) => o + Math.round((c - o) / big) * big;
  grid.position.set(snap((bbox.min.x + bbox.max.x) / 2, ox), snap((bbox.min.y + bbox.max.y) / 2, oy), bbox.min.z - step * 0.01); // a hair under a flat drawing
  grid.visible = ui.grid;
  scene.add(grid);
  placeRuler(step, divs, grid.position.x - divs * step / 2, grid.position.y - divs * step / 2, grid.position.z, ox, oy);
}

// ------------------------------------------------------------------- camera

const orbit = { yaw: -0.6, pitch: 0.5, dist: 160, target: new THREE.Vector3() };

// Full scale: 1 mm of the model is 1 mm on the glass. Only the Mac shell knows how big a point of this screen is, so the
// button asks it and it answers cadgangFullScale(mm per point). Ortho goes on: in perspective only one depth could be true.
// ponytail: the display's own word for its size is trusted; a ruler calibration when a monitor turns out to lie.
const fullBtn = $('#fullBtn');
let fullMm = 0;   // mm per CSS px of the screen the window was on when 1:1 was last asked for
const fullDist = () => viewport.clientHeight * fullMm / (2 * Math.tan(THREE.MathUtils.degToRad(persp.fov / 2)));
const isFull = () => ui.ortho && fullMm > 0 && Math.abs(orbit.dist / fullDist() - 1) < 1e-3;   // a zoom or a resize ends it
const fullScale = () => window.webkit?.messageHandlers?.cadgang?.postMessage({ cmd: 'fullScale' });
window.cadgangFullScale = (mmPerPx) => {
  if (!(mmPerPx > 0)) return say('this screen does not say how big it is', true);
  fullMm = mmPerPx; setOrtho(true); orbit.dist = fullDist();
};
fullBtn.hidden = !window.webkit?.messageHandlers?.cadgang;
fullBtn.addEventListener('click', fullScale);

function applyCamera() {
  fullBtn.classList.toggle('on', isFull());
  const cp = Math.cos(orbit.pitch), sp = Math.sin(orbit.pitch);
  camera.position.set(
    orbit.target.x + orbit.dist * cp * Math.sin(orbit.yaw),
    orbit.target.y - orbit.dist * cp * Math.cos(orbit.yaw),
    orbit.target.z + orbit.dist * sp
  );
  camera.up.set(-sp * Math.sin(orbit.yaw), sp * Math.cos(orbit.yaw), cp);   // follows the orbit: no pole, no limit
  camera.lookAt(orbit.target);
  if (camera === persp) {
    camera.near = Math.max(orbit.dist / 1000, 0.01);
    camera.far = orbit.dist * 100;
  } else {
    // Same framing as the perspective view at this distance: the visible half-height at the target.
    const h = orbit.dist * Math.tan(THREE.MathUtils.degToRad(persp.fov / 2));
    camera.top = h; camera.bottom = -h; camera.left = -h * persp.aspect; camera.right = h * persp.aspect;
    camera.near = -orbit.dist * 100; camera.far = orbit.dist * 100;
  }
  camera.updateProjectionMatrix();
}

/** Fit the selection if there is one, else what shows; the whole model only when nothing shows. */
function fit(only = null) {   // only: a box to fit instead (COMPARE frames a change)
  if (!bbox) return;
  const b = only?.isBox3 ? only.clone() : new THREE.Box3();   // what is on screen now, exploded or not
  if (!only?.isBox3) {
    for (const m of selected.size ? selected : model.children.filter((o) => o.visible)) b.union(boxNow(m));
    if (b.isEmpty()) b.copy(modelBox());
    const ref = scaleRef.box(); if (ref) b.union(ref);   // and the thing beside it for scale
  }
  b.getCenter(orbit.target);
  const r = b.getSize(new THREE.Vector3()).length() / 2;
  const half = THREE.MathUtils.degToRad(persp.fov / 2);   // up and down; a window taller than wide (a phone upright) sees less across than that
  orbit.dist = r / Math.sin(Math.min(half, Math.atan(Math.tan(half) * persp.aspect))) * 1.1;
}

const VIEWS = { 1: [0, 0], 2: [Math.PI, 0], 3: [0, Math.PI / 2 - 1e-4], 4: [0, -Math.PI / 2 + 1e-4], 5: [Math.PI / 2, 0], 6: [-Math.PI / 2, 0], 7: [-0.6, 0.5] };
function setView(n) { const v = VIEWS[n]; if (v) { orbit.yaw = v[0]; orbit.pitch = v[1]; } }

let drag = null;
/** Turn the view about a point (null: the orbit's centre): what was pressed on stays put (orbitmath.js). */
const turnAbout = (pivot, dyaw, dpitch) => turnOrbit(THREE, orbit, pivot, dyaw, dpitch);
function pan(dx, dy) {
  const k = orbit.dist * 0.0015;
  const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
  const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
  orbit.target.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
}
// Fingers (an iPad): one turns, two pinch-zoom and pan. The pencil never gets here — markup takes it.
const touches = new Map();   // pointerId → last {x, y} of each finger down
const pair = () => { const [a, b] = [...touches.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
for (const t of ['gesturestart', 'gesturechange', 'gestureend'])   // WebKit's own pinch would zoom a second time
  renderer.domElement.addEventListener(t, (e) => { if (touches.size) { e.preventDefault(); e.stopImmediatePropagation(); } }, { capture: true });
renderer.domElement.addEventListener('pointerdown', (e) => {
  if (pickPlane) {   // a new plane on the face clicked; anything else backs out
    const done = pickPlane; endPickPlane();
    const h = e.button === 0 && faceAt(e);
    if (h) { done(h.point, h.normal); say('plane added'); } else say('no face there: no plane');
    return;
  }
  if (pickJoint) { e.stopPropagation(); if (e.button === 0) pickJointFace(e); else endPickJoint(); return; }   // a new joint: left takes faces, anything else backs out (and the click that opens its type menu must not reach the document, which closes menus)
  const lim = e.button === 0 && limitAt(e);
  if (lim) { drag = { id: e.pointerId, x: e.clientX, y: e.clientY, downX: e.clientX, downY: e.clientY, limit: lim }; renderer.domElement.setPointerCapture(e.pointerId); return; }
  if (pickAxis) {   // picking an explode direction: left takes the face under the pointer, anything else backs out
    if (e.button === 0) { const h = faceAt(e); if (h) setPartAxis(pickAxis.m, h.normal); }
    endPickAxis();
    return;
  }
  const th = e.button === 0 && triad.hit(e);
  if (th) {   // the triad: an arrow slides the selection along its axis, a ring turns it about the triad's centre
    const origin = triad.group.position.clone(), axis = th.axis.clone();
    const ref = new THREE.Vector3(axis.y, axis.z, axis.x);   // a direction square to the axis (x → y, y → z, z → x): where a ring's angle counts from
    const from = th.kind === 'move' ? triad.along(e, origin, axis) : th.kind === 'plane' ? triad.on(e, origin, axis) : triad.angle(e, origin, axis, ref);
    if (from != null) {
      const bodies = sel().filter((m) => m.isMesh), plane = !bodies.length && planes.selected ? { id: planes.selected, start: planes.pose(planes.selected) } : null;   // no parts: the selected plane
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, downX: e.clientX, downY: e.clientY, triad: { kind: th.kind, key: th.key, axis, origin, ref, from, bodies, plane, starts: bodies.map((m) => placeMatrix(m)) } };
      renderer.domElement.setPointerCapture(e.pointerId);
      return;
    }
  }
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    renderer.domElement.setPointerCapture(e.pointerId);
    if (touches.size > 1) { drag = null; return; }
  }
  // Bambu Studio mouse in Explode mode: left drag rotates about the point pressed on, right or wheel drag pans,
  // the wheel zooms to the pointer; ⌥-drag on a part slides it along its explode axis. Shift-drag is a window
  // select, shift-click adds a part. Joint mode: a drag drives the part's joint, as before.
  if (e.button === 1) e.preventDefault();
  const tooling = measure.on || !!$('[data-tool].on');   // a markup or measure tool owns shift
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, pan: e.button === 2 || e.button === 1 || (e.shiftKey && tooling), downX: e.clientX, downY: e.clientY, click: e.button === 0 };
  if (e.button === 0 && e.shiftKey && !tooling && e.pointerType !== 'touch') drag.marquee = true;
  const slide = ui.scroll === 'trackpad' ? !e.altKey : e.altKey;   // trackpad scheme: a plain drag slides the part along its axis, ⌥ places it freely; mouse: the other way round
  if (e.button === 0 && !e.shiftKey && !measure.on && onCap(e)) drag.sect = sectionScreenAxis(e);
  else if (e.button === 0 && !e.shiftKey && !measure.on && e.pointerType !== 'touch') {
    const hit = model.children.length > 1 ? partAt(e) : null;   // one body is not an assembly: a drag on it orbits, but it still hovers, selects and takes the right-click menu
    const j = ui.mode === 'joint' && hit && (e.metaKey ? jointOf(hit.body) : drivingJoint(hit.body));   // ⌘: the part's own joint offset, even on a rigid one
    if (ui.mode === 'joint' && !j && hit?.body.userData.soft) drag.cloth = { body: hit.body, point: hit.point.clone(), plane: new THREE.Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()), hit.point) };   // cloth: the hand takes hold of it
    else if (ui.mode === 'joint') { if (j && !(e.metaKey && j.type === 'ball')) drag.joint = { j, offset: e.metaKey, m: bodyOfKey(j.body), hit: hit.body, local: hit.point.clone().applyMatrix4(hit.body.matrixWorld.clone().invert()) }; }   // joint mode: a jointed part turns or slides on its joint, anything else orbits
    else if (hit && slide) {
      solveDue?.();   // the part slides along its solved way, not the stand-in
      const v = explodeVec(hit.body), full = +$('#explode').value >= 100;
      // fully exploded, a part in a selection carries the others: each slides the same distance along its own axis
      const group = full && selected.has(hit.body) && selected.size > 1 ? [...selected].filter((m) => m.isMesh && moves(m, explodeVec(m))) : null;
      if (moves(hit.body, v)) drag.part = { m: hit.body, full, group, ...screenAxis(hit.point, v.normalize()) };
    }
  }
  // Exploded, a part pressed on and dragged moves in the screen's plane (up and down too): the selection when the
  // part is in it, else that part alone. The move is part of its explode: the slider brings it home at 0 and back
  // out to where it was put. ⇧ snaps to grid steps. Assembled, a drag rotates as always.
  if (e.button === 0 && !slide && !e.shiftKey && !drag.sect && !drag.part && !measure.on && !ui.flat && e.pointerType !== 'touch' && ui.mode !== 'joint' && !$('[data-tool].on')) {
    const m = bodyAt(e), h = m && hitAt(e);
    if (m && h) {
      const bodies = selected.has(m) ? sel() : [m];
      const k = parseFloat($('#explode').value) / 100, fracs = bodies.map((b) => stageFrac(b, k));
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()), h);
      if (fracs.some((f) => f > 0.02)) drag.move = { m, bodies, plane, fracs, from: h.clone(), startEx: bodies.map((b) => b.userData.exTo?.clone() ?? new THREE.Vector3()) };
    }
  }
  if (!drag.pan && !drag.sect && !drag.part && !drag.move && !drag.marquee && !drag.joint && !drag.cloth && !ui.flat) drag.pivot = hitAt(e);   // orbit about what was pressed on
  renderer.domElement.setPointerCapture(e.pointerId);
});
renderer.domElement.addEventListener('pointermove', (e) => {
  if (pickPlane) { hoverBody(null); measure.showFace(e); return; }   // picking a face: that face lights up, not its body
  if (pickJoint) {
    const { h, a } = jointFaceAt(e) ?? {};
    axisArrow.visible = !!a;
    if (a) {   // the axis it would take, drawn where the face's own frame puts it
      const len = 0.35 * (restBox(h.body).getSize(new THREE.Vector3()).length() || 10), W = fromRest(h.body);   // the axis is in the part's rest frame
      axisArrow.position.copy(a.origin).applyMatrix4(W);
      axisArrow.setDirection(a.axis.clone().transformDirection(W)); axisArrow.setLength(len, len * 0.25, len * 0.12);
      axisRing.scale.setScalar(len * 0.08);
    }
    return;
  }
  if (pickAxis) {
    const h = faceAt(e);
    axisArrow.visible = !!h;
    if (h) {
      const len = 0.35 * (restBox(pickAxis.m).getSize(new THREE.Vector3()).length() || 10);
      axisArrow.position.copy(h.point); axisArrow.setDirection(h.normal); axisArrow.setLength(len, len * 0.25, len * 0.12);
      axisRing.scale.setScalar(len * 0.08);
    }
    return;
  }
  if (touches.size > 1) {
    if (!touches.has(e.pointerId)) return;
    const before = pair();
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const now = pair();
    if (before.d > 0 && now.d > 0) orbit.dist *= before.d / now.d;
    pan(now.x - before.x, now.y - before.y);
    return;
  }
  if (!drag) {
    if (triad.hover(e)) { renderer.domElement.classList.add('oncap'); hoverBody(null); return; }   // over the triad: its handle lights up
    if (measure.on) { measure.hover(e); return; }
    // A press on a cut face drags the section, anywhere else on a part drags the part: over a cut face the
    // caps light up and the cursor turns to an up-down arrow, over a part it gets its outline and a hand.
    const sect = onCap(e), p = !sect && e.pointerType !== 'touch' ? partAt(e) : null;
    hoverBody($('[data-tool].on') ? null : p?.body ?? null);   // no tool chosen: the body under the mouse and its row light up
    litCaps(sect);
    renderer.domElement.classList.toggle('onsect', sect);
    renderer.domElement.classList.toggle('oncap', !sect && (!!p || !!limitAt(e)));
    return;
  }
  if (drag.id !== e.pointerId) return;
  if (drag.limit) { dragLimit(e, drag.limit); return; }
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.x = e.clientX; drag.y = e.clientY;
  if (drag.marquee) {
    const box = $('#marquee'), x0 = drag.downX, y0 = drag.downY;
    box.hidden = Math.hypot(e.clientX - x0, e.clientY - y0) < 4;
    box.classList.toggle('crossing', e.clientX < x0);   // right→left: anything it touches
    Object.assign(box.style, { left: `${Math.min(x0, e.clientX)}px`, top: `${Math.min(y0, e.clientY)}px`, width: `${Math.abs(e.clientX - x0)}px`, height: `${Math.abs(e.clientY - y0)}px` });
    return;
  }
  if (drag.sect) {
    // slide the plane along its axis by the pointer's travel projected onto that axis on screen
    const { sx, sy } = drag.sect;
    const i = 'xyz'.indexOf(section.axis);
    const lo = bbox.min.getComponent(i), hi = bbox.max.getComponent(i);
    const at = lo + (hi - lo) * ($('#sectPos').value / 1000) + dx * sx + dy * sy;
    $('#sectPos').value = Math.round(THREE.MathUtils.clamp((at - lo) / (hi - lo) * 1000, +$('#sectPos').min, +$('#sectPos').max));
    updateSection();
    return;
  }
  if (drag.joint) { driveJoint(drag.joint, dx, dy, e.altKey); return; }   // ⌘ was read at the press
  if (drag.cloth) { pullCloth(e, drag.cloth); return; }
  if (drag.triad) { dragTriad(e, drag.triad); return; }
  if (drag.part) {
    const m = drag.part.m, max = maxTravel(m), S = stageCount();
    const d = Math.max(0, max * stageFrac(m, +$('#explode').value / 100) + dx * drag.part.sx + dy * drag.part.sy);
    if (drag.part.group) { const step = dx * drag.part.sx + dy * drag.part.sy; for (const g of drag.part.group) g.userData.pull = Math.max(0, maxTravel(g) + step); applyExplode(); return; }
    if (drag.part.full) { m.userData.pull = d; applyExplode(); return; }   // fully exploded: the drag places this part alone, there is its maximum
    if (d > max) m.userData.pull = d;   // past its maximum: that is the new maximum
    const f = Math.min(1, d / maxTravel(m));
    $('#explode').value = 100 * (S < 2 ? f : ((m.userData.stage ?? 0) + f) / S);   // the part is the slider's handle, in its own slice
    applyExplode();
    return;
  }
  if (drag.move) {   // exploded: slide the selection in the screen's plane, under the pointer
    const r = renderer.domElement.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    const q = raycaster.ray.intersectPlane(drag.move.plane, new THREE.Vector3());
    if (!q) return;
    const d = q.sub(drag.move.from);
    if (!drag.move.started) { drag.move.started = true; if (!selected.has(drag.move.m)) selectBodies([drag.move.m], 'set'); }   // what moves is what is selected
    if (e.shiftKey && gridStep) { d.x = Math.round(d.x / gridStep) * gridStep; d.y = Math.round(d.y / gridStep) * gridStep; d.z = Math.round(d.z / gridStep) * gridStep; }
    drag.move.bodies.forEach((m, i) => {
      const f = drag.move.fracs[i];
      if (f > 0.02) m.userData.exTo = drag.move.startEx[i].clone().addScaledVector(d, 1 / f);   // scaled so it sits under the pointer now and goes further at full explode (a part whose stage hasn't started stays)
    });
    applyExplode();
    say(`moved ${fmtLen(d.x)}, ${fmtLen(d.y)}, ${fmtLen(d.z)}: it explodes to here`);
    return;
  }
  if (drag.pan || ui.flat) {
    pan(dx, dy);
  } else {
    turnAbout(drag.pivot, -dx * 0.006, dy * 0.006);   // finger or mouse, the model follows: drag left and its front turns left
  }
});
renderer.domElement.addEventListener('pointerup', (e) => {
  const still = drag && Math.hypot(e.clientX - drag.downX, e.clientY - drag.downY) < 4;
  if (drag?.click && measure.on && still) measure.click(e);
  if (drag?.marquee) {
    $('#marquee').hidden = true;
    if (still) { const p = partAt(e); if (p) selectBodies([p.body], 'toggle'); }
    else selectBodies(bodiesInWindow(drag.downX, drag.downY, e.clientX, e.clientY, e.clientX < drag.downX), 'add');
  } else if (drag?.click && still && !drag.sect && !measure.on && !$('[data-tool].on') && e.button === 0) {   // a plain click: that part alone, or nothing
    const p = partAt(e), add = e.metaKey || e.ctrlKey;   // ⌘-click toggles one, as in Finder
    const pl = !add && planes.pick(raycaster);   // partAt aimed the ray; a plane's square nearer than the part takes the click
    if (add) { if (p) selectBodies([p.body], 'toggle'); }
    else if (pl && (!p || pl.distance < p.point.distanceTo(raycaster.ray.origin))) selectPlane(pl.id);
    else if (p) selectBodies([p.body], 'set', selected.size === 1 && selected.has(p.body) && subSel !== p.group ? p.group : null);   // a click on the part already selected goes in to the finish under it; again, back out
    else { selectBodies([], 'set'); planes.select(null); }
  }
  if (e.button === 2 && still) { const at = partAt(e); showMenu(e.clientX, e.clientY, at?.body, at); }
  if (drag?.limit) renderJoints();   // the min/max fields take the dragged limit
  if (drag?.cloth?.on) soft?.release();
  if (drag?.triad?.plane) planes.keep();   // the plane stays where the triad left it
  if (drag?.sect || drag?.part || drag?.joint || drag?.limit || drag?.move || drag?.triad) commit();
  drag = null;
  touches.delete(e.pointerId);
});
renderer.domElement.addEventListener('pointerleave', () => { hoverBody(null); litCaps(false); });
renderer.domElement.addEventListener('pointercancel', (e) => { if (drag?.cloth?.on) soft?.release(); drag = null; touches.delete(e.pointerId); });
renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());
renderer.domElement.addEventListener('dblclick', (e) => { const h = limitAt(e); if (h) { h.j[h.which] = null; renderJoints(); applyExplode(); saveJoints(); commit(); } });   // a limit's handle, double-clicked: free again
const raycaster = new THREE.Raycaster();
function hitAt(e) {
  const r = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  // what is seen: an unticked body, or the cut-away side of a section, is no place to turn or zoom about
  return raycaster.intersectObjects(model.children, false).find((h) => h.object.visible && (!section.axis || section.plane.distanceToPoint(h.point) > -1e-6))?.point ?? null;
}
attachOrbitInput(renderer.domElement, { orbit, getCamera: () => camera, THREE, hitAt, isFlat: () => ui.flat, scheme: () => ui.scroll });

// Is the pointer over a cut face? The first hit on the kept side of the plane
// being a back face means the ray entered the solid through the cut.
function onCap(e) {
  if (!section.axis || !bbox) return false;
  const r = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const hit = raycaster.intersectObjects(model.children, true).find((h) => h.object.visible && h.object.parent.visible && section.plane.distanceToPoint(h.point) > -1e-6);
  if (!hit) return false;
  // A model face within two slider steps of the plane is the cut face as far as the eye can tell: the plane
  // dragged onto a face left the face in front of the cap, and the cap could not be grabbed again.
  const i = 'xyz'.indexOf(section.axis), tol = 2e-3 * (bbox.max.getComponent(i) - bbox.min.getComponent(i));
  return hit.object === hit.object.parent?.userData.cap || Math.abs(section.plane.distanceToPoint(hit.point)) < tol;
}
// The body under the pointer (a hit on its cap counts, a clipped-away face does not), with the point.
function partAt(e) {
  const r = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const h = raycaster.intersectObjects(model.children, true).find((h) => h.object.isMesh && h.object.visible && h.object.parent.visible && (!section.axis || section.plane.distanceToPoint(h.point) > -1e-6));
  if (!h) return null;
  const body = model.children.includes(h.object) ? h.object : h.object.parent;
  const normal = h.object === body && h.face ? h.face.normal.clone().transformDirection(body.matrixWorld) : null;   // the way the face looks (a cap has none of the body's)
  return body.isMesh ? { body, point: h.point, normal, group: (h.object === body && body.userData.groups?.[h.face?.materialIndex]) || null } : null;
}
// World units the plane moves per pixel of pointer travel in x and y: one unit
// along the axis, projected to screen at the grabbed cap point, then inverted.
// ponytail: onCap and partAt raycast every hover; a BVH is the upgrade if huge models drag.
function sectionScreenAxis(e) {
  const i = 'xyz'.indexOf(section.axis);
  const p0 = raycaster.ray.intersectPlane(section.plane, new THREE.Vector3()) ?? orbit.target.clone(); // raycaster set by onCap
  return screenAxis(p0, new THREE.Vector3().setComponent(i, 1));
}
function screenAxis(p0, dir) {
  const r = renderer.domElement.getBoundingClientRect();
  const p1 = p0.clone().add(dir);
  const a = p0.clone().project(camera), b = p1.project(camera);
  const sx = (b.x - a.x) * r.width / 2, sy = -(b.y - a.y) * r.height / 2;
  const len2 = sx * sx + sy * sy || 1;
  return { sx: sx / len2, sy: sy / len2 };
}

// ------------------------------------------------------------------ joints
// A joint lets a body move on an axis instead of only exploding: a screw turns and advances, a hinge
// swings, a drawer slides. web/joints.js is the math (a pose per jointed body, through its parents);
// applyExplode puts that pose on the mesh over the explode offset. Here are the rest: picking the axis
// off a face, the panel, dragging the part, and keeping the joints per file so Claude can read and drive them.
let poses = new Map();   // body key → rest→current matrix of its joint chain, refreshed by applyExplode
const IDENT = new THREE.Matrix4();
const r6 = (v) => +v.toFixed(6);
function bodyKeys() {   // partKey for every body at once
  const seen = new Map(), out = new Map();
  for (const m of model.children) { const n = seen.get(m.userData.name) ?? 0; seen.set(m.userData.name, n + 1); out.set(m, `${m.userData.name}#${n}`); }
  return out;
}
const jointsOf = (key) => joints.filter((j) => j.body === key);
// A body's joint for ⌘-drag and the menu: the one last driven (a slider, a field, a drag), else its first.
const jointOf = (m) => { const list = joints.length ? jointsOf(bodyKeys().get(m)) : []; return list.find((j) => j.id === lastJoint) ?? list[0]; };
// The joint a drag on this body moves: its last-driven one that can move, else its first that can, or, for a
// body that only rides on another (a lens fixed in its cell, a claw on the housing), the first up its chain.
function drivingJoint(m) {
  let key = bodyKeys().get(m);
  for (let n = 0; key && n < 32; n++) {
    const list = jointsOf(key), moving = list.filter((j) => j.type !== 'fixed');
    if (moving.length) return moving.find((j) => j.id === lastJoint) ?? moving[0];
    key = list[0]?.parent;
  }
  return null;
}
const bodyOfKey = (key) => [...bodyKeys()].find(([, k]) => k === key)?.[0] ?? null;
const jointId = () => 'j' + Math.random().toString(36).slice(2, 8);
function setJoints(list) {
  joints = list.map(normalizeJoint);
  renderJoints(); applyExplode(); saveJoints(); resolveForJoints();
}
const jointVal = (j, key) => (key.startsWith('rot') ? j.rot[+key.slice(3)] : j[key]);
function setJointValue(j, key, v) {
  lastJoint = j.id;
  if (key.startsWith('rot')) j.rot = j.rot.map((r, i) => (i === +key.slice(3) ? v : r));
  else j[key] = key === 'value' ? clampValue(j, v) : v;
  syncJointRow(j); applyExplode(); saveJoints();
}
function removeJoint(j) { joints = joints.filter((x) => x !== j); renderJoints(); applyExplode(); saveJoints(); commit(); }
function addJoint(m, type, a, parent = null, align = null) {
  const key = bodyKeys().get(m), first = jointsOf(key)[0];
  const parentKey = first ? first.parent : parent ? bodyKeys().get(parent) : null;   // a stacked joint rides on the first: same parent
  const centre = restCentre(m);
  const j = normalizeJoint({
    id: jointId(), type, body: key, parent: parentKey,
    name: `${JOINT_LABEL[type]} · ${nameOf(m)}${parent ? ` on ${nameOf(parent)}` : ''}`,
    origin: (a ? a.origin : centre).toArray().map(r6), axis: (a ? a.axis : new THREE.Vector3(0, 0, 1)).toArray().map(r6),
    pitch: type === 'screw' ? pitchFor(a?.radius ? a.radius * 2 : 4) : 0, align: align?.toArray().map(r6) ?? null,
  });
  setJoints([...joints, j]);   // a body's joints stack: this one rides on the ones it already has
  lastJoint = j.id;
  showJointLinks(3000);
  commit();
  say(type === 'fixed' ? `${nameOf(m)} rides on ${parent ? nameOf(parent) : 'the ground'}` : `${nameOf(m)}: ${type} joint — drag the part, or use its slider`);
}

// NEW JOINT, as in Fusion: click a face on the part that moves, then a face on the part it moves on (empty
// space: the ground), then the motion. The joint turns or slides about a round face of the two (a screw's
// shank, a bore, a pin, a ball), else along the first face's normal; the menu offers the type the faces
// suggest first. The arrow shows what a click would take. The parts stay where they are (Fusion's as-built joint).
let pickJoint = null;   // { first: { m, a } } once the moving part's face is in
function startPickJoint() {   // asked for in explode mode, it switches to joint mode first (the assembly comes together)
  hideMenu();
  setMode('joint');
  setMeasure(false);   // the face picks are the joint's: no measure or markup tool in the way
  const t = $('[data-tool].on')?.dataset.tool; if (t) markup.setTool(t);
  pickJoint = {};
  renderer.domElement.classList.add('picking');
  $('#newJointBtn').classList.add('on');
  say('new joint: click a face on the part that moves · Esc cancels');
}
function endPickJoint() { pickJoint = null; axisArrow.visible = false; renderer.domElement.classList.remove('picking'); $('#newJointBtn').classList.remove('on'); }
// The face under the pointer and the axis it gives, its origin moved onto the snap near the pointer, as
// Fusion's joint origins: a circle's centre (its axis is the circle's: a hole picked by its rim), an edge's
// end or middle. A round face keeps its axis and slides along it to the snap; a ball keeps its centre.
function jointFaceAt(e) {
  const h = faceAt(e);
  if (!h) return null;
  let a = faceAxis(h);
  const s = a.kind !== 'sphere' && measure.pointSnapAt(e);
  if (s && boxNow(h.body).expandByScalar(1e-3 * (bbox ? bbox.getSize(new THREE.Vector3()).length() : 1)).containsPoint(s.p)) {   // a snap on this part, not one behind it
    const inv = fromRest(h.body).clone().invert(), p = s.p.clone().applyMatrix4(inv);
    if (s.kind === 'centre') a = { kind: 'cyl', origin: p, axis: s.f.n.clone().transformDirection(inv), radius: s.f.r };
    else if (a.kind === 'cyl') a = { ...a, origin: a.origin.clone().addScaledVector(a.axis, p.clone().sub(a.origin).dot(a.axis)) };
    else a = { ...a, origin: p };
  }
  return { h, a };
}
function pickJointFace(e) {
  const { h, a: picked } = jointFaceAt(e) ?? {};
  if (!pickJoint.first) {
    if (!h) return say('click a face on the part that moves · Esc cancels');
    pickJoint.first = { m: h.body, a: picked };
    selectBodies([h.body], 'set');
    return say(`${nameOf(h.body)} moves: click a face on the part it moves on, or empty space for the ground · Esc cancels`);
  }
  if (h?.body === pickJoint.first.m) return say('click a face on another part, or empty space for the ground');
  const { m, a: a1 } = pickJoint.first, parent = h?.body ?? null, a2 = h && picked;
  const round = (a) => a && a.kind !== 'plane';
  const align = parent && !jointsOf(bodyKeys().get(m)).length ? snapFace(a1, a2) : null;   // a part already jointed is where its joints put it: only its first joint snaps
  const a = round(a2) ? a2 : round(a1) ? moved(a1, align) : a2 ?? a1;   // the joint lives on the parent: the faces meet there
  const flatOnFlat = a1.kind === 'plane' && a2?.kind === 'plane' && Math.abs(a1.axis.dot(a2.axis)) > 0.999;   // two faces that mate (or a face on the ground): it slides about on them
  const suggest = a.kind === 'sphere' ? 'ball' : a.kind === 'cyl' ? 'revolute' : flatOnFlat || !parent ? 'planar' : 'slider';
  endPickJoint();
  const types = [suggest, ...['revolute', 'slider', 'screw', 'cylindrical', 'planar', 'ball', 'fixed'].filter((t) => t !== suggest)];
  showItems(e.clientX, e.clientY, [
    { head: `${nameOf(m)} on ${parent ? nameOf(parent) : 'the ground'}` },
    ...types.map((t) => ({ label: t === 'fixed' ? 'Rigid' : JOINT_LABEL[t], on: () => t === suggest, run: () => addJoint(m, t, a, parent, align) })),   // a rigid joint keeps the face too: its offset goes along it
  ]);
}
// Where the moving part goes, as Fusion snaps it: its face's centre onto the other's, a flat face turned to
// face the other (they touch), a round one onto the other's axis (the nearer way round). Rest frames throughout.
function snapFace(a1, a2) {
  let q = new THREE.Quaternion();
  if (a1.kind !== 'sphere' && a2.kind !== 'sphere') {
    const to = a1.kind === 'plane' && a2.kind === 'plane' ? a2.axis.clone().negate() : a2.axis.clone().multiplyScalar(Math.sign(a1.axis.dot(a2.axis)) || 1);
    q = new THREE.Quaternion().setFromUnitVectors(a1.axis.clone().normalize(), to.normalize());
  }
  const o = a1.origin.clone().applyQuaternion(q);
  return new THREE.Matrix4().makeRotationFromQuaternion(q).setPosition(a2.origin.clone().sub(o));
}
const moved = (a, M) => ({ ...a, origin: a.origin.clone().applyMatrix4(M ?? IDENT), axis: a.axis.clone().transformDirection(M ?? IDENT) });
let axisMemo = null;   // the last face fitted: the pointer stays on one face for many moves
function faceAxis(h) {   // { kind, origin, axis, radius? } in the body's rest frame
  const m = h.body, f = m.userData.faces?.find((f) => h.faceIndex >= f.first && h.faceIndex < f.first + f.count);
  const turn = rot.toArray().join();
  if (f && axisMemo?.f === f && axisMemo.m === m && axisMemo.turn === turn) return axisMemo.res;   // the body too: repeated parts share their face ranges
  let res = null;
  if (f) {
    const pos = m.geometry.getAttribute('position'), ix = m.geometry.index?.array, rest = atRest(m);
    const tris = [], centroid = new THREE.Vector3(), tmp = new THREE.Vector3(), nAvg = new THREE.Vector3(); let area = 0;
    for (let t = f.first; t < f.first + f.count; t++) {
      const v = (k) => rest(new THREE.Vector3().fromBufferAttribute(pos, ix ? ix[3 * t + k] : 3 * t + k));
      const tri = new THREE.Triangle(v(0), v(1), v(2)), ar = tri.getArea();
      if (!ar) continue;
      tris.push(tri); area += ar; centroid.addScaledVector(tri.getMidpoint(tmp), ar); nAvg.addScaledVector(tri.getNormal(tmp), ar);
    }
    if (tris.length) {
      centroid.divideScalar(area); nAvg.normalize();
      if (tris.every((t) => t.getNormal(tmp).dot(nAvg) > 0.9998)) res = { kind: 'plane', origin: centroid, axis: nAvg };
      else {
        const c = cylinderFit(tris, centroid);
        if (c) res = { kind: 'cyl', origin: c.c, axis: c.axis, radius: c.r };
        else {   // a ball: the sphere through the face's corners
          const verts = []; for (const t of tris) verts.push(t.a, t.b, t.c);
          const sp = sphereFit(verts);
          if (sp && sp.rms < sp.r * 0.01) res = { kind: 'sphere', origin: sp.c, axis: new THREE.Vector3(0, 0, 1), radius: sp.r };
        }
      }
    }
  }
  if (!res) {   // no B-rep face (a mesh): the triangle under the pointer
    const inv = fromRest(m).clone().invert();
    res = { kind: 'plane', origin: h.point.clone().applyMatrix4(inv), axis: h.normal.clone().transformDirection(inv) };
  } else if (f) axisMemo = { f, m, turn, res };
  return res;
}
// A jointed part follows the pointer: a slider along its axis, the rest by the turn the pointer makes about the axis.
function driveJoint(d, dx, dy, alt) {
  const { j, m } = d;
  d.hit.updateMatrixWorld(true);
  const Wp = poses.frames?.get(j.id) || IDENT;   // where the joint's own frame is now: its parent, then the body's joints before it
  const n = new THREE.Vector3(...j.axis).transformDirection(Wp);
  const o = new THREE.Vector3(...j.origin).applyMatrix4(Wp).add(m.userData.exPos);
  if (j.type === 'ball') {   // a trackball: the pointer turns the part about its centre, as the camera sees it
    const cam = camera, right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0), up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
    const k = THREE.MathUtils.degToRad(0.5);
    const world = new THREE.Quaternion().setFromAxisAngle(up, dx * k).multiply(new THREE.Quaternion().setFromAxisAngle(right, dy * k));
    const R = new THREE.Quaternion().setFromRotationMatrix(Wp);
    const delta = R.clone().invert().multiply(world).multiply(R);   // the turn in the joint's own (rest) frame
    const cur = new THREE.Quaternion().setFromEuler(new THREE.Euler(...j.rot.map(THREE.MathUtils.degToRad), 'XYZ'));
    j.rot = eulerOf(delta.multiply(cur));
    syncJointRow(j); applyExplode(); saveJoints();
    return;
  }
  const P = d.local.clone().applyMatrix4(d.hit.matrixWorld);   // the grabbed point, where it is now
  if (d.offset) { const { sx, sy } = screenAxis(P, n); setJointValue(j, 'offset', j.offset + dx * sx + dy * sy); return; }   // ⌘-drag: along the axis, past the motion
  if (j.type === 'planar' && !alt) {   // slides under the pointer: the screen move undone through the plane's x and y (⌥ turns it)
    const [u, v] = planeAxes(j.axis).map((a) => a.transformDirection(Wp));
    const px = (dir) => { const r = renderer.domElement.getBoundingClientRect(), a = P.clone().project(camera), b = P.clone().add(dir).project(camera); return [(b.x - a.x) * r.width / 2, -(b.y - a.y) * r.height / 2]; };
    const [[ux, uy], [vx, vy]] = [px(u), px(v)], det = ux * vy - vx * uy;
    if (Math.abs(det) < 1e-6) return;   // the plane edge-on: no way to tell x from y
    j.value2 += (dx * vy - dy * vx) / det; j.value3 += (ux * dy - uy * dx) / det;
    syncJointRow(j); applyExplode(); saveJoints();
    return;
  }
  if (j.type === 'slider' || (j.type === 'cylindrical' && alt)) {
    const { sx, sy } = screenAxis(P, n);
    setJointValue(j, j.type === 'slider' ? 'value' : 'value2', (j.type === 'slider' ? j.value : j.value2) + dx * sx + dy * sy);
    return;
  }
  const r = P.clone().sub(o); r.addScaledVector(n, -r.dot(n));
  const rl = r.length(), size = bbox ? bbox.getSize(new THREE.Vector3()).length() : 100;
  let deg;
  if (rl < size * 0.01) deg = dx * 0.5;   // grabbed on the axis (the middle of a screw head): across the screen turns it
  else { const t = n.clone().cross(r).divideScalar(rl), { sx, sy } = screenAxis(P, t); deg = THREE.MathUtils.radToDeg((dx * sx + dy * sy) / rl); }
  setJointValue(j, 'value', j.value + THREE.MathUtils.clamp(deg, -45, 45));
}

// MODE: the part under the pointer does one thing at a time. Explode: drag slides it out, the menu sets its
// explode axis. Joint: drag moves it on its joint, the menu adds joints, explode is off. Joints keep their pose in both.
function setMode(mode) {
  if (mode === ui.mode) return;
  ui.mode = mode;
  document.documentElement.dataset.mode = mode;
  for (const b of document.querySelectorAll('[data-mode]')) b.classList.toggle('on', b.dataset.mode === mode);
  if (!joints.length) renderJoints();   // the rows do not depend on the mode; an empty panel shows its hints in joint mode only
  endPickAxis(); endPickJoint();
  applyExplode();
  say(mode === 'joint' ? 'joint mode: drag a jointed part to move it · ⌘-drag sets its offset · New joint (J) joins two parts' : 'explode mode: drag a part to slide it out · right-click a part for its explode axis');
}
for (const b of document.querySelectorAll('[data-mode]')) b.addEventListener('click', () => setMode(b.dataset.mode));
$('#newJointBtn').addEventListener('click', () => (pickJoint ? endPickJoint() : startPickJoint()));   // on while picking; a second click backs out
document.documentElement.dataset.mode = ui.mode;

// The panel: one row per joint, a slider to drive it, its parent and limits; how to make and move them under.
const JOINT_HINTS = 'J: new joint (moving part, then base). Drag: drive · ⌥ turn · ⌘ offset.\nTrack dots: min/max, double-click frees.';
// The Joints panel folds to its head, and each joint to its title line (type, part, ×), as the Bodies
// folders do. What is folded is this browser's, by joint id; a new joint comes in open.
const JOINT_FOLDS = 'cadgang.jointFolds';
const jointFolds = (() => { try { return JSON.parse(localStorage.getItem(JOINT_FOLDS)) ?? {}; } catch { return {}; } })();   // { panel: bool, [id]: bool }
const saveJointFolds = () => { try { localStorage.setItem(JOINT_FOLDS, JSON.stringify(jointFolds)); } catch {} };
const foldBtn = (folded, onclick) => Object.assign(document.createElement('button'), { className: 'ghost fold', textContent: folded ? '+' : '−', title: folded ? 'Unfold' : 'Fold', onclick });
function renderJoints() {
  const el = $('#joints');
  el.hidden = !joints.length && ui.mode !== 'joint';   // the joints in either mode; in Joint mode the hints even before the first one
  const div = (className, textContent) => Object.assign(document.createElement('div'), { className, textContent });
  const head = div('joints-head', '');
  const panelFolded = !!(jointFolds.panel ?? PHONE);
  el.classList.toggle('folded', panelFolded);
  head.append(foldBtn(panelFolded, () => { jointFolds.panel = !panelFolded; saveJointFolds(); renderJoints(); }),
    Object.assign(document.createElement('span'), { className: 'joints-title', textContent: joints.length ? `Joints (${joints.length})` : 'Joints', title: JOINT_HINTS }));   // how to make and move joints: on hover, not always in the way
  // Hide all / Show all: every joint's tick at once (its axis, links and limit handles in the view), saved with the joints
  const hideAll = (hide) => { for (const j of joints) j.hide = hide; drawJointLinks(); saveJoints(); commit(); renderJoints(); };
  if (joints.length) head.append(Object.assign(document.createElement('button'), { className: 'ghost', textContent: 'Hide all', title: 'Hide every joint’s axis and limit handles in the view', onclick: () => hideAll(true) }),
    Object.assign(document.createElement('button'), { className: 'ghost', textContent: 'Show all', title: 'Show every joint’s axis and limit handles in the view', onclick: () => hideAll(false) }));
  if (joints.length) head.append(Object.assign(document.createElement('button'), { className: 'ghost', textContent: 'Check', title: 'Drive every joint through its range, find what its parts run into, and set its limits just short of the first crash each way', onclick: checkJoints }));
  const rows = joints.map((j) => {
    const row = jointRow(j), folded = !!jointFolds[j.id];
    row.classList.toggle('folded', folded);
    row.querySelector('.jl').prepend(foldBtn(folded, (e) => { e.preventDefault(); jointFolds[j.id] = !folded; saveJointFolds(); renderJoints(); }));
    return row;
  });
  el.replaceChildren(head, ...rows);
}
/**
 * The Check button: each joint's crashes over its whole range (its old limits ignored, so a check can widen them
 * as well as tighten them) in the status line, and its limits snapped to the last clear
 * value before the first crash on either side of where it sits (found coarse, then refined between the
 * last clear step and the first hit). The joint is driven to the limit nearest its first crash, so you see it.
 */
const CHECK_STEPS = 120, REFINE_STEPS = 16;
// mm of overlap that is a fit, not a crash: a tight fit, a seated face, and the mesh's own chordal error, which the
// importer sets at 0.0008 of the model's size (0.25 mm on a 300 mm bench: a fillet sliding past an edge read as a crash)
const checkTol = () => Math.max(0.1, 0.001 * (bbox ? bbox.getSize(new THREE.Vector3()).length() : 100));
function checkJoints() {
  say('checking joints…', false, true);
  setTimeout(() => {   // let the status paint before the sweep holds the thread
    const res = sweep({ steps: CHECK_STEPS, tol: checkTol(), free: true }), n = (x) => +x.toFixed(2), fmt = (r, [a, b]) => (a === b ? `${n(a)}` : `${n(a)}…${n(b)}`) + r.unit;   // a sweep step is a 120th of the range: 12.0833 says no more than 12.08
    const crash = res.flatMap((r) => r.contacts.filter((c) => !c.always).map((c) => ({ r, c })));
    const fits = res.flatMap((r) => r.contacts.filter((c) => c.always).map((c) => `${r.label} on ${c.label}`));
    const text = crash.map(({ r, c }) => `${r.label} hits ${c.label} at ${c.spans.map((s) => fmt(r, s)).join(', ')}`);
    if (fits.length) text.push(`always touching (a fit?): ${fits.join(', ')}`);
    const snapped = snapLimits(res);
    if (snapped.length) text.push(`limits set: ${snapped.join(', ')}`);
    say(text.join(' · ') || 'every joint moves clear through its range', false, !!text.length);
    if (crash.length) {
      const { r, c } = crash[0], j = joints.find((x) => x.id === r.id);
      if (j) setJointValue(j, 'value', [j.min, j.max].filter((v) => v != null).sort((a, b) => Math.abs(a - c.first) - Math.abs(b - c.first))[0] ?? c.first);
    }
    renderJoints(); drawJointLinks(); saveJoints(); commit();
  }, 30);
}
function snapLimits(res) {
  const keys = bodyKeys(), meshes = new Map([...keys].map(([m, k]) => [k, m])), size = bbox ? bbox.getSize(new THREE.Vector3()).length() : 100, out = [];
  for (const r of res) {
    const j = joints.find((x) => x.id === r.id);
    const crashes = r.contacts.filter((c) => !c.always);
    if (!j || !crashes.length) continue;
    const hitBodies = new Set(crashes.map((c) => c.body)), spans = crashes.flatMap((c) => c.spans), step = (r.range[1] - r.range[0]) / CHECK_STEPS, v = j.value;
    // between the last clear sample and the first hit, the first hit again at a finer step; the limit is the sample before it
    const edge = (clear, hit) => {
      const sub = sweepJoints(meshes, joints.map((x) => (x === j ? { ...x, min: Math.min(clear, hit), max: Math.max(clear, hit) } : x)), { steps: REFINE_STEPS, tol: checkTol(), only: j.id, size })[0];
      const hs = (sub?.contacts ?? []).filter((c) => hitBodies.has(c.body)).flatMap((c) => c.spans.flat());
      const first = hs.length ? (hit > clear ? Math.min(...hs) : Math.max(...hs)) : hit, back = (hit - clear) / REFINE_STEPS;
      return hit > clear ? Math.floor((first - back) * 10) / 10 : Math.ceil((first - back) * 10) / 10;
    };
    const up = Math.min(...spans.map(([a]) => a).filter((a) => a > v)), dn = Math.max(...spans.map(([, b]) => b).filter((b) => b < v));
    if (Number.isFinite(up)) j.max = Math.max(v, edge(up - step, up));
    if (Number.isFinite(dn)) j.min = Math.min(v, edge(dn + step, dn));
    if (Number.isFinite(up) || Number.isFinite(dn)) { j.value = clampValue(j, j.value); out.push(`${r.label} ${limitsText(j.min, j.max, r.unit)}`); }
  }
  return out;
}
function jointRow(j) {
  const mk = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
  const size = bbox ? bbox.getSize(new THREE.Vector3()).length() : 100;
  const row = mk('div', { className: 'joint' });
  row.dataset.id = j.id;
  const tick = mk('input', { type: 'checkbox', checked: !j.hide, title: 'Show this joint’s axis and limit handles' });
  tick.addEventListener('change', () => { j.hide = !tick.checked; drawJointLinks(); saveJoints(); commit(); });
  row.append(mk('div', { className: 'jl' }, tick, mk('b', { textContent: JOINT_LABEL[j.type] }), mk('span', { className: 'jname', textContent: labelOfKey(j.body), title: j.name }),
    mk('button', { className: 'ghost', textContent: '×', title: 'Remove this joint', onclick: () => removeJoint(j) })));
  const drive = (key, second) => {
    const [lo, hi] = valueRange(j, size, second), unit = turns(j.type) && !second ? '°' : ' mm';
    const rng = mk('input', { type: 'range', min: lo, max: hi, step: 'any', value: j[key] });
    const num = mk('input', { type: 'number', step: 'any', className: 'jv', value: +j[key].toFixed(3) });
    rng.dataset.key = num.dataset.key = key;
    rng.addEventListener('input', () => setJointValue(j, key, +rng.value));
    num.addEventListener('input', () => { if (num.value !== '' && Number.isFinite(+num.value)) setJointValue(j, key, +num.value); });
    row.append(mk('div', { className: 'jr' }, rng, num, mk('span', { textContent: unit })));
  };
  if (j.type === 'ball') {
    for (const [i, ax] of ['x', 'y', 'z'].entries()) {
      const key = `rot${i}`;
      const rng = mk('input', { type: 'range', min: -180, max: 180, step: 'any', value: j.rot[i] });
      const num = mk('input', { type: 'number', step: 'any', className: 'jv', value: +j.rot[i].toFixed(2) });
      rng.dataset.key = num.dataset.key = key;
      rng.addEventListener('input', () => setJointValue(j, key, +rng.value));
      num.addEventListener('input', () => { if (num.value !== '' && Number.isFinite(+num.value)) setJointValue(j, key, +num.value); });
      row.append(mk('div', { className: 'jr' }, mk('span', { textContent: ax }), rng, num, mk('span', { textContent: '°' })));
    }
  } else if (j.type !== 'fixed') drive('value', false);
  if (j.type === 'cylindrical') drive('value2', true);
  if (j.type === 'planar') for (const [key, ax] of [['value2', 'x'], ['value3', 'y']]) { drive(key, true); row.lastChild.prepend(mk('span', { textContent: ax })); }
  if (j.type !== 'ball') { drive('offset', true); row.lastChild.prepend(mk('span', { textContent: 'offset', title: '⌘-drag the part to set it' })); }
  const opt = (field, label, props = {}) => {
    const i = mk('input', { type: 'number', step: 'any', className: 'jv', value: j[field] ?? '', ...props });
    const take = () => {   // as you type: the joint always holds what the field shows, so a save never misses it
      if (i.value !== '' && !Number.isFinite(+i.value)) return;
      j[field] = i.value === '' ? null : +i.value;
      if (field === 'min' || field === 'max') j.value = clampValue(j, j.value);
      applyExplode(); saveJoints();
    };
    i.addEventListener('input', take);
    i.addEventListener('change', () => { take(); syncJointRow(j); });   // done: the slider takes the new range. Not a whole redraw: the blur that fires this is the press on × or Flip, and a redraw swapped that button out before its click landed
    return mk('label', {}, label, i);
  };
  // The carrier list fills when the menu opens: every row listing every body up front was 100k option nodes on a
  // 300-part assembly, each label found by a scan of the bodies, and a mode switch took seconds.
  const sel = mk('select', { className: 'ghost' }, mk('option', { value: '', textContent: 'ground' }), ...(j.parent ? [mk('option', { value: j.parent, textContent: labelOfKey(j.parent), selected: true })] : []));
  const fill = () => { sel.replaceChildren(mk('option', { value: '', textContent: 'ground' }), ...[...bodyKeys()].filter(([, k]) => k !== j.body).map(([m, k]) => mk('option', { value: k, textContent: nameOf(m), selected: k === j.parent }))); sel.removeEventListener('pointerdown', fill); sel.removeEventListener('focus', fill); };
  sel.addEventListener('pointerdown', fill); sel.addEventListener('focus', fill);
  sel.addEventListener('change', () => { for (const x of jointsOf(j.body)) x.parent = sel.value || null; applyExplode(); saveJoints(); });   // the stack moves together
  const flip = () => {   // Fusion's flip: the snapped part turned over on the joint's face, about the plane's x through the origin
    const o = new THREE.Vector3(...j.origin), [u] = planeAxes(j.axis);
    const F = new THREE.Matrix4().makeTranslation(o.x, o.y, o.z).multiply(new THREE.Matrix4().makeRotationAxis(u, Math.PI)).multiply(new THREE.Matrix4().makeTranslation(-o.x, -o.y, -o.z));
    j.align = F.multiply(new THREE.Matrix4().fromArray(j.align)).toArray().map(r6);
    applyExplode(); saveJoints(); commit();
  };
  const stacked = jointsOf(j.body)[0] !== j;   // a second joint on the body rides on the first: its carrier is set there
  row.append(mk('div', { className: 'jo' }, stacked ? mk('span', { textContent: `then, on its ${JOINT_LABEL[jointsOf(j.body)[0].type].toLowerCase()} joint` }) : mk('label', {}, 'on ', sel), ...(j.align ? [mk('button', { className: 'ghost', textContent: 'Flip', title: 'Turn the part over on the joint face', onclick: flip })] : []),
    ...(j.type === 'screw' ? [opt('pitch', 'pitch ')] : []), ...(j.type === 'fixed' || j.type === 'ball' ? [] : [opt('min', 'min '), opt('max', 'max ')])));
  return row;
}
function syncJointRow(j) {
  const row = document.querySelector(`#joints .joint[data-id="${j.id}"]`);
  if (!row) return;
  const size = bbox ? bbox.getSize(new THREE.Vector3()).length() : 100;
  for (const i of row.querySelectorAll('[data-key]')) {
    const v = jointVal(j, i.dataset.key);
    if (i.type === 'range') { if (i.dataset.key === 'value') [i.min, i.max] = valueRange(j, size); i.value = v; }   // min/max moved its range
    else if (document.activeElement !== i) i.value = +v.toFixed(3);
  }
}

// Joints are kept per file on the server, so a reload brings them back and Claude can read and write them
// (cadgang_joints / cadgang_joint). `from` marks the page's own writes so it does not reload its own echo.
const clientId = Math.random().toString(36).slice(2);
let jointsTimer = null, jointsSaved = '[]';
function saveJoints() {
  clearTimeout(jointsTimer);
  const s = subject, json = JSON.stringify(joints);   // this file's, as they are now: after a change of file the timer found the next file's subject and an emptied list
  jointsTimer = setTimeout(() => {
    if (!s || json === jointsSaved) return;
    if (s === subject) jointsSaved = json;
    api('/joints', { method: 'PUT', body: { subject: s, joints: JSON.parse(json), from: clientId } }).catch(() => {});
  }, 400);
}
let jointsReq = 0;
function loadJoints(base = false) {
  const s = subject;
  if (!s) return;
  const mine = ++jointsReq;   // replies can cross when Claude drives quickly: only the newest one counts, or an old pose lands last and is saved back over the new
  api(`/joints?subject=${encodeURIComponent(s)}`).then((d) => {
    if (s !== subject || mine !== jointsReq) return;
    const next = (d.joints ?? []).map(normalizeJoint);
    if (JSON.stringify(next) !== JSON.stringify(joints)) { setJoints(next); if (base) baseline(); commit(); }
    jointsSaved = JSON.stringify(joints);   // this is what the server holds: nothing to write back
    if (JSON.stringify(d.states ?? []) !== JSON.stringify(states)) { states = d.states ?? []; if (base) baseline(); commit(); }
    renderStates();
  }).catch(() => {});
}
// STATES: where every part sits — the mode, the explode slider, each joint's values and each part's drag or
// triad move — saved under a name and put back with Go. They live with the file's joints and in a project.
const poseState = () => ({
  mode: ui.mode, explode: +$('#explode').value,
  joints: Object.fromEntries(joints.map((j) => [j.id, [j.value, j.value2, j.value3].map((v) => (v == null ? null : +(+v).toFixed(4)))])),
  parts: Object.fromEntries(model.children.filter((m) => m.userData.exTo || m.userData.place).map((m) => [partKey(m), { exTo: m.userData.exTo?.toArray().map((v) => +v.toFixed(4)) ?? null, place: placeArr(m) }])),
});
function recallState(s) {
  if (s.mode && s.mode !== ui.mode) setMode(s.mode);
  $('#explode').value = s.explode ?? 0;
  for (const j of joints) { const v = s.joints?.[j.id]; if (v) { j.value = v[0] ?? j.value; if (v[1] != null) j.value2 = v[1]; if (v[2] != null) j.value3 = v[2]; } }
  const keys = bodyKeys();
  for (const m of model.children) { const p = s.parts?.[keys.get(m)]; m.userData.exTo = p?.exTo ? new THREE.Vector3(...p.exTo) : undefined; m.userData.place = placeOf(p?.place); }
  applyExplode(); renderJoints(); saveJoints(); commit();
  say(`state: ${s.name}`);
}
let statesTimer = null;
function saveStates() {
  clearTimeout(statesTimer);
  const s = subject, kept = JSON.stringify(states);
  statesTimer = setTimeout(() => { if (s) api('/joints', { method: 'PUT', body: { subject: s, states: JSON.parse(kept), from: clientId } }).catch(() => {}); }, 400);
}
const STATE_FOLD = 'cadgang.statesFold';
function renderStates() {
  const el = $('#states');
  el.hidden = !model.children.length;
  const folded = (localStorage.getItem(STATE_FOLD) ?? (PHONE ? '1' : '0')) === '1';
  el.classList.toggle('folded', folded);
  const btn = (textContent, title, onclick) => Object.assign(document.createElement('button'), { className: 'ghost', textContent, title, onclick });
  const head = Object.assign(document.createElement('div'), { className: 'joints-head' });
  head.append(foldBtn(folded, () => { try { localStorage.setItem(STATE_FOLD, folded ? '0' : '1'); } catch {} renderStates(); }),
    Object.assign(document.createElement('span'), { className: 'joints-title', textContent: states.length ? `States (${states.length})` : 'States' }),
    btn('Save', 'Save where every part sits now as a new state', () => {
      states.push({ id: Math.random().toString(36).slice(2, 8), name: `State ${states.length + 1}`, ...poseState() });
      saveStates(); commit(); renderStates();
      const last = el.querySelector('.state:last-child input'); if (last) { last.focus(); last.select(); }
    }));
  const rows = states.map((s) => {
    const row = Object.assign(document.createElement('div'), { className: 'state' });
    const name = Object.assign(document.createElement('input'), { value: s.name, title: 'Its name: type to rename' });
    const rename = () => { const v = name.value.trim(); if (v && v !== s.name) { s.name = v; saveStates(); commit(); } else name.value = s.name; };
    name.addEventListener('change', rename);
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); e.stopPropagation(); });   // typing a name is not a hotkey
    row.append(btn('Go', `Put every part where it was in "${s.name}"`, () => recallState(s)), name,
      btn('Set', `Make "${s.name}" where every part sits now`, () => { Object.assign(s, poseState()); saveStates(); commit(); say(`state set: ${s.name}`); }),
      btn('×', `Delete "${s.name}"`, () => { states = states.filter((x) => x !== s); saveStates(); commit(); renderStates(); }));
    return row;
  });
  el.replaceChildren(head, ...rows);
}

// What Claude needs to make a joint without guessing: each body's key and box, and its round faces (axis, centre, radius).
function postBodies() {
  if (!subject || !model.children.length) return;
  const s = subject, keys = bodyKeys(), r3 = (v) => +v.toFixed(3), r3a = (v) => v.toArray().map(r3);
  const tris = model.children.reduce((n, m) => n + (m.geometry.index ? m.geometry.index.count : m.geometry.getAttribute('position').count) / 3, 0);
  const bodies = model.children.filter((m) => m.isMesh).map((m) => {
    const b = restBox(m);
    let round = [];
    if (tris <= 300000) try { round = cylinders(m).filter((c) => c.closed).sort((a, c) => (c.t1 - c.t0) * c.r - (a.t1 - a.t0) * a.r).slice(0, 12).map((c) => ({ origin: r3a(c.c), axis: r3a(c.axis), radius: r3(c.r), length: r3(c.t1 - c.t0) })); } catch {}
    return { key: keys.get(m), name: m.userData.name, ...(m.userData.label ? { label: m.userData.label } : {}), box: [...b.min.toArray(), ...b.max.toArray()].map(r3), cylinders: round };
  });
  api('/joints', { method: 'PUT', body: { subject: s, bodies } }).catch(() => {});
}

// ------------------------------------------------------------------ section

// Caps: when a section is on, each body renders front faces only and a twin
// mesh renders its BACK faces in a flat cap colour. Looking into the cut you see
// solid material, hollow walls read as rings, and nothing depends on stencil
// parity — the stencil version held on a shelled box and failed on a merged
// STEP in WebKit.
// The cut is flat dark grey on every body (user call, v0.14.8): far darker than the shaded grey
// bodies, so cut material reads as cut. Under COLOR and MATERIALS it is the body's own colour, darker (capColor).
// The cap draws AFTER the bodies and a hair nearer (polygon offset): where a mating part's face
// lies on the cut body's inner surface (a lid on a box, a chassis in a shell) the two were
// z-fighting and the cap lost in patches — "some caps render, others don't" (v0.14.9).
// Where two solids overlap (a screw's thread crests inside a standoff's) the other's face lies
// inside the cut body, nearer than its back faces, and showed through the cap (v0.14.81). So closed
// bodies also count into the stencil (back faces +1, front −1, every layer) and one quad ON the plane
// paints wherever the count is non-zero: that cap sits at the cut itself and nothing kept can be in
// front of it. Open meshes would break the count, so they keep only the back-face twin; and if the
// stencil ever draws nothing (it did in WKWebView at v0.8) the twins still cap as before.
// Under COLOR and MATERIALS each body has a colour of its own, and its cut shows that colour, darker
// (CUT, linear), so the cut still says which part it went through; the tracer does the same.
const CUT = 0.4;
const capColor = (m) => { const c = (ui.color || ui.look === 'materials') && m && [].concat(m.material)[0]?.color; return c ? c.clone().multiplyScalar(CUT) : new THREE.Color(0x3a3a3a); };
const stencilOp = (side, op) => new THREE.MeshBasicMaterial({ side, depthWrite: false, depthTest: false, colorWrite: false,
  stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: op, stencilZFail: op, stencilZPass: op, clippingPlanes: [section.plane] });
// One quad per closed body, drawn straight after that body's count and clearing it, so each cut has its body's colour.
const capQuad = new THREE.PlaneGeometry(1, 1);
const capPlane = new THREE.Group();
capPlane.visible = false;
scene.add(capPlane);
// Closed and consistently wound once its vertices are welded: every edge a→b has exactly one b→a.
function closedMesh(g) {
  if (g.userData.closed !== undefined) return g.userData.closed;
  const p = g.getAttribute('position'), ix = g.index, n = ix ? ix.count : p.count;
  if (n > 3e6) return (g.userData.closed = false);   // ponytail: skip the weld on huge meshes, they keep the back-face cap
  g.computeBoundingBox();
  const q = 1e5 / (g.boundingBox.getSize(new THREE.Vector3()).length() || 1), weld = new Map(), id = new Int32Array(p.count);
  for (let i = 0; i < p.count; i++) {
    const k = `${Math.round(p.getX(i) * q)},${Math.round(p.getY(i) * q)},${Math.round(p.getZ(i) * q)}`;
    let j = weld.get(k); if (j === undefined) weld.set(k, (j = weld.size));
    id[i] = j;
  }
  const N = weld.size, edges = new Map(), at = (k) => id[ix ? ix.getX(k) : k];
  for (let k = 0; k + 2 < n; k += 3) {
    // a sliver whose corners weld together has no area and bounds nothing: leave it out whole. Its two other edges are one
    // edge twice, and counted they made a closed body look open (one such triangle in a 16,000-triangle overmold).
    if (at(k) === at(k + 1) || at(k + 1) === at(k + 2) || at(k + 2) === at(k)) continue;
    for (let e = 0; e < 3; e++) {
      const a = at(k + e), b = at(k + (e + 1) % 3);
      const key = a < b ? a * N + b : b * N + a, d = a < b ? 1 : -1;
      edges.set(key, (edges.get(key) ?? 0) + d * 1e6 + 1);   // count + 1e6·(forward − backward)
    }
  }
  for (const v of edges.values()) if (v !== 2) return (g.userData.closed = false);
  return (g.userData.closed = true);
}
// The cut faces in the hover orange while the pointer is on one: a drag there moves the section.
let capsLit = false;
function litCaps(on) {
  if (on === capsLit) return;
  capsLit = on;
  for (const m of model.children) paintCap(m);
}
function paintCap(m) {
  const c = capsLit ? new THREE.Color(0xff5a1f) : capColor(m);
  m.userData.cap?.material.color.copy(c);
  m.userData.capQuad?.material.color.copy(c);
}
function buildCaps() {
  const on = !!section.axis && !!bbox;
  litCaps(false);
  capPlane.visible = on;
  for (const q of [...capPlane.children]) { capPlane.remove(q); q.material.dispose(); }   // every quad, a closed file's too
  model.children.forEach((m, i) => {
    if (m.userData.cap) { m.remove(m.userData.cap); m.userData.cap.material.dispose(); m.userData.cap = null; }
    for (const t of m.userData.stencil ?? []) { m.remove(t); t.material.dispose(); }
    m.userData.stencil = m.userData.capQuad = null;
    if (m.isLine) return;
    eachMat(m, (x) => { x.side = on ? THREE.FrontSide : THREE.DoubleSide; });
    if (!on || m.userData.ghost) return;   // a see-through body shows no cut face
    if (closedMesh(m.geometry)) {
      m.userData.stencil = [stencilOp(THREE.BackSide, THREE.IncrementWrapStencilOp), stencilOp(THREE.FrontSide, THREE.DecrementWrapStencilOp)].map((x) => {
        const t = new THREE.Mesh(m.geometry, x); t.renderOrder = 2 + 2 * i; t.raycast = () => {}; m.add(t); return t;
      });
      const q = m.userData.capQuad = new THREE.Mesh(capQuad, new THREE.MeshBasicMaterial({ color: capColor(m), side: THREE.DoubleSide,
        stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp }));
      q.renderOrder = 3 + 2 * i; q.raycast = () => {};
      capPlane.add(q);
    }
    const cap = new THREE.Mesh(m.geometry, new THREE.MeshBasicMaterial({ color: capColor(m), side: THREE.BackSide, clippingPlanes: [section.plane],
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
    cap.renderOrder = 1;
    m.add(cap);
    m.userData.cap = cap;
  });
}

function setSectionAxis(axis) {
  $('#sectAxis').dataset.axis = axis;
  for (const b of $('#sectAxis').querySelectorAll('[data-sect]')) b.classList.toggle('on', b.dataset.sect === axis);
  setupSection();
}
function setupSection() {
  const axis = $('#sectAxis').dataset.axis;
  section.axis = axis;
  $('#sectPos').disabled = $('#sectFlip').disabled = !axis;
  const planes = axis && bbox ? [section.plane] : [];
  for (const m of model.children) eachMat(m, (x) => { x.clippingPlanes = planes; });
  edgeMaterial.clippingPlanes = planes; // edges follow the cut, or they float over the cap
  updateSection();
  buildCaps();
}
function updateSection() {
  if (!section.axis || !bbox) return;
  const i = 'xyz'.indexOf(section.axis);
  const lo = bbox.min.getComponent(i), hi = bbox.max.getComponent(i);
  const at = lo + (hi - lo) * ($('#sectPos').value / 1000);
  const n = new THREE.Vector3(); n.setComponent(i, -section.flip);
  section.plane.set(n, section.flip * at);
  capPlane.position.copy(section.plane.coplanarPoint(new THREE.Vector3()));
  capPlane.lookAt(capPlane.position.clone().add(n));
  capPlane.scale.setScalar(bbox.getSize(new THREE.Vector3()).length() * 20);   // explode carries parts well past the box
}
// Calling up a section (its button or key) starts on the default side: for X and Y that is the side Invert used to give, for Z as before.
// Invert (I) holds while that axis is up. Saved views and links set their own side through setSectionAxis.
// SECTION HERE (right-click a face): the cut lands on that face, along the axis the face looks down, keeping what is
// behind it, so whatever stood in front is gone and a drag on the cut goes on into the part.
// ponytail: the section is along X, Y or Z only, so a slanted face gets the nearest of the three, through the point clicked.
function sectionAt({ point, normal }) {
  const i = [0, 1, 2].reduce((b, j) => (Math.abs(normal.getComponent(j)) > Math.abs(normal.getComponent(b)) ? j : b), 0);
  const lo = bbox.min.getComponent(i), hi = bbox.max.getComponent(i), v = ((point.getComponent(i) - lo) / (hi - lo || 1)) * 1000;
  section.flip = normal.getComponent(i) < 0 ? -1 : 1;
  // the slider's next step outside the face: a cut exactly on it would flicker with it
  setSectPos(section.flip > 0 ? Math.floor(v + 1e-3) + 1 : Math.ceil(v - 1e-3) - 1);   // a face a rounding short of a step counts as on it
  setSectionAxis('xyz'[i]);
}
/** Put the section slider at v. It runs 0…1000 over the model at rest, and further when v is past that: a face on the
 *  model's own limit, or a part an explode has carried outside. */
function setSectPos(v) { const el = $('#sectPos'); el.min = Math.min(0, v); el.max = Math.max(1000, v); el.value = v; }
function callSection(axis) { if (axis && axis !== section.axis) section.flip = axis === 'z' ? 1 : -1; setSectionAxis(axis); }
for (const b of $('#sectAxis').querySelectorAll('[data-sect]')) b.addEventListener('click', () => callSection(b.dataset.sect));
$('#sectPos').addEventListener('input', updateSection);
$('#sectFlip').addEventListener('click', () => { section.flip *= -1; updateSection(); });

// ------------------------------------------------------------------ loaders

// A Draco-compressed glTF (what glTF-Transform and most web exporters write) needs its decoder, or it does not open at all.
// ponytail: Draco only. A meshopt file still fails with three's own message: vendor meshopt_decoder.module.js and setMeshoptDecoder when one turns up.
const draco = new DRACOLoader().setDecoderPath(new URL('./vendor/jsm/libs/draco/gltf/', import.meta.url).href);
const gltfLoader = () => new GLTFLoader().setDRACOLoader(draco);
const loaders = {
  stl: () => new STLLoader(), obj: () => new OBJLoader(), ply: () => new PLYLoader(),
  gltf: gltfLoader, glb: gltfLoader, '3mf': () => new ThreeMFLoader(), fbx: () => new FBXLoader(),
};

function collectGeometries(obj, assoc = null, out = []) {
  obj.updateMatrixWorld(true);
  // keep the file's part name and its material's colour, roughness and metalness (glTF carries them)
  const look = (mat) => ({ name: mat?.name || '', color: mat?.color ? mat.color.getRGB(new THREE.Color(), THREE.SRGBColorSpace).toArray() : null,
    pbr: mat?.isMeshStandardMaterial ? { roughness: mat.roughness, metalness: mat.metalness } : null, map: mat?.map ?? null, clear: mat?.transmission > 0 ? { transmission: mat.transmission, ior: mat.ior } : null, glow: mat?.emissive ? Math.max(...mat.emissive.toArray()) * (mat.emissiveIntensity ?? 1) : 0 });   // map: a glTF's image texture (a screen's picture); clear: it lets light through (KHR_materials_transmission: a clear shell); glow: it lights itself (an emissive texture too)
  const geoOf = (o) => o.geometry.clone().applyMatrix4(o.matrixWorld);
  // the named nodes above a body, outermost first: the tree's folders (as a STEP's assembly path)
  const pathOf = (o) => { const p = []; for (let a = o.parent; a && a !== obj; a = a.parent) if (a.name && a.name !== p[0]) p.unshift(a.name); return p; };
  const done = new Set();
  obj.traverse((o) => {
    // a glTF mesh with several primitives (one per material) loads as a Group of meshes: it is ONE body, a group per finish
    const prims = assoc?.get(o)?.meshes !== undefined && o.isGroup ? o.children.filter((c) => c.isMesh) : null;
    if (prims?.length > 1) {
      const geos = prims.map((c) => { done.add(c); const g = geoOf(c); for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k); return g; });
      const geo = mergeGeometries(geos.map((g) => (g.index ? g : g.setIndex([...Array(g.attributes.position.count).keys()]))), true);
      if (geo) { out.push({ geo, name: o.name || undefined, path: pathOf(o), groups: prims.map((c) => look(c.material)) }); return; }
      for (const c of prims) done.delete(c);
    }
    if (!o.isMesh || done.has(o)) return;
    const mat = [].concat(o.material)[0];
    out.push({ geo: geoOf(o), ...look(mat), name: o.name || undefined, path: pathOf(o), material: mat?.name ?? '' });   // the part's name, not its material's
  });
  return out;
}

/**
 * The name an STL carries, if any: cadgang writes "cadgang: <cell>" into a binary header, and an
 * ASCII file opens "solid <name>". Other binary headers are mostly an exporter's banner, so they're ignored.
 */
function stlName(buffer) {
  const head = new TextDecoder('latin1').decode(new Uint8Array(buffer, 0, Math.min(80, buffer.byteLength))).replace(/\0.*$/s, '').trim();
  const n = head.match(/^cadgang:\s*(.+)$/)?.[1]
    ?? (buffer.byteLength >= 84 && 84 + new DataView(buffer).getUint32(80, true) * 50 === buffer.byteLength ? null : head.match(/^solid\s+([^\r\n]+)/)?.[1]);
  return n && !/^(ascii|mesh|stl|cadgang|part|model|object|untitled)$/i.test(n.trim()) ? n.trim() : undefined;
}

async function parseMesh(ext, buffer, name, beside = '') {   // beside: where a .gltf's own files (its .bin, its pictures) are fetched from
  if (ext === 'dxf') {
    const { parts, skipped } = parseDxf(new TextDecoder().decode(buffer), { THREE, NURBSCurve });
    if (!parts.length) throw new Error('no drawable entities');
    if (Object.keys(skipped).length) parts.note = `Not drawn: ${Object.entries(skipped).map(([k, c]) => `${c} ${k}`).join(', ')}`;
    return parts;
  }
  if (ext === 'ai') {
    const art = parseAi(buffer), note = aiNote(art);
    if (!art.parts.length) throw new Error(note);
    return Object.assign(art.parts, { note });
  }
  const loader = loaders[ext]();
  if (ext === 'stl') return [{ geo: loader.parse(buffer), flat: true, name: stlName(buffer) }];
  if (ext === 'ply') return [{ geo: loader.parse(buffer) }];
  if (ext === 'obj') return collectGeometries(loader.parse(new TextDecoder().decode(buffer)));
  if (ext === '3mf' || ext === 'fbx') {
    const parts = collectGeometries(loader.parse(buffer, ''));
    if (ext === '3mf' && !parts.length) throw new Error('no model in it: a sliced 3MF holds the print (the G-code), not the part');
    return parts;
  }
  const gltf = await new Promise((ok, bad) => loader.parse(buffer, beside, ok, bad));
  // glTF is in metres by its spec and the viewer is in millimetres (Measure, the ruler, 1:1 and the lamps' falloff all
  // count on it). Some exporters write millimetres anyway (Blender, from a scene drawn in mm), so the size decides.
  // ponytail: under 10 units across is metres. A part under 10 mm in a mm file, or a thing over 10 m, is misread:
  // a per-file choice when one turns up.
  const across = new THREE.Box3().setFromObject(gltf.scene).getSize(new THREE.Vector3()).length();
  if (across > 0 && across < 10) gltf.scene.scale.multiplyScalar(1000);
  gltf.scene.updateMatrixWorld(true);
  gltf.scene.traverse((o) => {   // point lights and spots; three aims a glTF spot down its node's -z (its target)
    if (!o.isPointLight && !o.isSpotLight) return;
    const pos = new THREE.Vector3().setFromMatrixPosition(o.matrixWorld), at = o.target ? new THREE.Vector3().setFromMatrixPosition(o.target.matrixWorld) : pos;
    lights.push({ pos, dir: at.clone().sub(pos).normalize(), color: o.color.clone().multiplyScalar(o.intensity),
      cos: o.isSpotLight ? [Math.cos(o.angle), Math.cos(o.angle * (1 - o.penumbra))] : [-2, -1] });
  });
  const parts = collectGeometries(gltf.scene, gltf.parser.associations);
  // A drape cadgang_softgoods_export wrote: its garment pieces are cloth, which joint mode can take hold of.
  if (gltf.asset?.generator === 'CADgang softgoods') for (const p of parts) if (p.path[0] === 'garment') p.soft = gltf.parser.json.scenes?.[0]?.extras?.uv?.mmPerUnit || 1000;
  return parts;
}

function parseCad(buffer, edges = true) {   // edges: false for a mesh that is only printed
  const { pos, nrm, idx, faces: fr, bodies: br, names } = readCad(buffer);
  const nFaces = fr.length / 2, parts = [];
  // faces and bodies both run in triangle order: walk them together (a filter per body was
  // bodies × faces, 14k × 1M on a PCB export, and the page never came back)
  let fi = 0;
  for (const [b, n] of names.entries()) {
    const said = { name: n.name, path: n.path ?? [], color: n.color ?? null, material: n.material ?? '', opacity: n.opacity ?? 1, rides: n.rides ?? null };
    // A repeated part: the first one's geometry, lines and faces, from its own place. No triangles of its own came.
    if (n.of != null) { const p = parts[n.of]; parts.push({ geo: p.geo, edgeLines: p.edgeLines, faces: p.faces, home: new THREE.Matrix4().fromArray(atToMatrix(n.at)), ...said }); continue; }
    const first = br[2 * b], count = br[2 * b + 1];
    const sub = subGeometry(pos, idx, first, count, nrm);
    while (fi < nFaces && fr[2 * fi] < first) fi++;
    const own = [];
    for (; fi < nFaces && fr[2 * fi] < first + count; fi++) own.push({ first: fr[2 * fi] - first, count: fr[2 * fi + 1] });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(sub.pos, 3));
    if (sub.nrm) geo.setAttribute('normal', new THREE.BufferAttribute(sub.nrm, 3));
    geo.setIndex(new THREE.BufferAttribute(sub.idx, 1));
    // A mesh written as a solid (a PCB export's part models: one flat face per triangle) has a border round every
    // triangle; its outline is its creases, as for an STL.
    const faceted = count > 36 && own.length > count * 0.9;
    parts.push({ geo, edgeLines: !edges ? null : faceted ? creaseEdges(sub.pos, sub.idx, 25) : faceBorderEdges(sub.pos, sub.idx, own), faces: own, ...said });
  }
  return parts;
}

async function api(path, { method = 'GET', body } = {}) {
  if (window.cadgangServerless && !path.startsWith('/markup')) { if (method === 'GET') throw new Error('no server'); return {}; }   // a Vercel share keeps only its markups (vercel/api/view/markup.js)
  const res = await fetch('api/view' + path, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function fetchBuffer(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  return res.arrayBuffer();
}

/** A load that failed shows its reason in the empty viewport, not only in the footer. */
function loadFailed(name, e) {
  say(`${name}: ${e.message}`, true);
  const drop = $('#drop');
  drop.hidden = false;
  $('#loadError').textContent = `${name}: ${e.message}`;
}

/** One file's parts, read but not shown: COMPARE's other revision. {name, buffer} dropped or picked, {name, path} on this computer. */
async function readParts({ name, buffer, path }) {
  if (PROJECT_EXT.test(name)) throw new Error('a .cadgang project cannot be compared: pick the model file');
  const cad = CAD_EXT.test(name), q = path ? `path=${encodeURIComponent(path)}` : `name=${encodeURIComponent(name)}`;
  const buf = cad ? await fetchBuffer(`api/view/tessellate?${q}`, { method: 'POST', body: buffer }) : buffer ?? await fetchBuffer(`api/view/file?${q}`);
  if (cad) return parseCad(buf);
  const lamps = lights.length;
  try { return await parseMesh(name.toLowerCase().split('.').pop(), buf, name, path ? `api/view/file?path=${encodeURIComponent(path.slice(0, path.lastIndexOf('/') + 1))}` : ''); } finally { lights.length = lamps; }   // its lamps are not this scene's
}

/** Open from bytes (drop / file picker). Several files stack into one scene. */
// Each open takes a ticket; an older one still loading (a reload behind a file change) drops its
// result instead of stacking it onto the newer one.
let loadTicket = 0;
async function openBuffers(files) {
  if (files.length === 1 && PROJECT_EXT.test(files[0].name)) return openProject(files[0].buffer, files[0].name);
  const t0 = performance.now(), ticket = ++loadTicket;
  clearModel();
  notLive();
  subject = files.map((f) => f.name).join('|');   // bytes have no path: markups attach by name
  announce(); renderTabs(); syncCellsPane();

  let shown = 0, label = '';
  for (const { name, buffer } of files) {
    const ext = name.toLowerCase().split('.').pop();
    say(`loading ${name}…`); progressStart(name); const tf = performance.now();
    try {
      const cad = CAD_EXT.test(name);
      const buf = cad ? await fetchBuffer(`api/view/tessellate?name=${encodeURIComponent(name)}${INSTANCES}`, { method: 'POST', body: buffer }) : buffer;
      const parts = cad ? parseCad(buf) : await parseMesh(ext, buf, name);
      if (ticket !== loadTicket) return;   // the newer load owns the progress bar
      sources.push({ name, cad, buffer: buf });
      addParts(parts, name);
      shown++; label = name; progressEnd(name, performance.now() - tf);
    } catch (e) { if (ticket === loadTicket) { progressEnd(); loadFailed(name, e); } return; }
  }
  if (shown) finishLoad(shown === 1 ? label : `${shown} files`, Math.round(performance.now() - t0));
}

/** Open from absolute paths — the macOS shell calls this with what Finder handed it. */
// A load in flight counts as a file on screen, and only the newest load may add parts: at launch a window still
// fetching its restored file took a Finder or Claude open in place, and both loads landed in it (wrong file, wrong tab).
let attached = new Set();   // the paths the live document on screen attaches: a change to one reloads the window
let replaced = [];   // [{file, words}] an attached file and the words naming the cells' bodies it draws in full: those are unticked (listBodies)
const attachedParts = new Map();   // path -> {key, buf, parts}: an attached file as last read and placed. A cell edit reloads the window, and a board of thousands of bodies is not read again for it
let loadSeq = 0, loading = false, liveKey;   // liveKey: the cell session this window shows live (null = the app's own project), undefined on a file
/** A dropped file or a project takes the window: it is no longer the live document that was there. That one's attachments
 *  went on unticking the new file's bodies, and Claude's next build drew its draft over it and reopened the address. */
function notLive() { liveKey = undefined; attached = new Set(); replaced = []; attachedParts.clear(); }
window.cadgangOpen = async function cadgangOpen(paths, { keep = false } = {}) {
  paths = [].concat(paths);
  if (!keep && compare.take(paths.map((p) => ({ name: p.split('/').pop(), path: p })))) return;   // Compare with… was waiting for it
  // Another file is on screen (or on its way): this one gets its own tab, or its own window in the Mac app (the
  // shell turns window.open into a window). A blocked popup falls back to opening in place.
  // Already open in another window (the server lists every page's file): that window comes forward and
  // reloads it, instead of a second window on the same file.
  if (!keep && paths.join('|') !== subject && tabList.some((t) => t.subject === paths.join('|')) && ws?.readyState === 1) { ws.send(JSON.stringify({ type: 'raise', subject: paths.join('|') })); return; }
  if (!keep && (model.children.length || loading) && paths.join('|') !== subject
      && window.open(`${location.pathname}?open=${encodeURIComponent(paths.join('|'))}`)) return;
  const my = ++loadSeq, mine = () => my === loadSeq;
  loading = true;
  try { await openPaths(paths, keep, mine); } finally { if (mine()) loading = false; }
};
async function openPaths(paths, keep, mine) {
  if (paths.length === 1 && PROJECT_EXT.test(paths[0])) {
    const buf = await fetchBuffer(`api/view/file?path=${encodeURIComponent(paths[0])}`);
    return mine() && openProject(buf, paths[0].split('/').pop(), paths[0]);
  }
  const sameFile = paths.join('|') === subject;   // the camera stays only for a reload of the file on screen
  const t0 = performance.now(), ticket = ++loadTicket;
  let stale = keep && sameFile && model.children.length > 0;   // a reload in place: what is on screen stays until the new model has arrived
  if (!stale) clearModel();
  liveKey = undefined; $('#cutBtn').hidden = true;
  subject = paths.join('|');   // markups attach to the file by path
  announce(); renderTabs(); syncCellsPane();
  // The address says what is open, from the first byte: a reload brings the file back, and the Mac app
  // reads its windows' addresses to reopen the same files after a quit or a crash, even one mid-load.
  if (!follow) window.history.replaceState(null, '', `${location.pathname}?open=${encodeURIComponent(subject)}`);   // window.history: `history` here is the undo stack
  let shown = 0, label = '';
  const todo = paths.map((p) => ({ p }));   // a live document adds the files it attaches, each with its place
  attached = new Set(); replaced = [];
  if (!sameFile) attachedParts.clear();
  for (const { p, place } of todo) {
    const live = LIVE_EXT.test(p) && await fetch(`api/cells/session?subject=${encodeURIComponent(p)}`).then((r) => r.json()).catch(() => null);
    const name = live?.name ? `${live.name} (live)` : p.split('/').pop();
    if (!stale) { say(`loading ${name}…`); progressStart(name); }
    const tf = performance.now();
    try {
      const q = `path=${encodeURIComponent(p)}`;
      const cad = !!live || CAD_EXT.test(name);
      if (live) { liveKey = live.session ?? null; $('#cutBtn').hidden = false; for (const a of live.attachments ?? []) { todo.push({ p: a.path, place: a }); attached.add(a.path); if (a.replaces?.length) replaced.push({ file: a.path.split('/').pop(), words: a.replaces.map((w) => w.toLowerCase()) }); } }
      const placeKey = place && JSON.stringify([place.at, place.rot]), had = place && attachedParts.get(p)?.key === placeKey ? attachedParts.get(p) : null;
      const buf = had?.buf ?? await fetchBuffer(live ? `api/cells/live${live.session ? `?session=${encodeURIComponent(live.session)}` : ''}` : cad ? `api/view/tessellate?${q}${INSTANCES}` : `api/view/file?${q}`, cad && !live ? { method: 'POST' } : undefined);
      if (!mine()) return;   // a newer open took this window
      const parts = had?.parts ?? (cad ? parseCad(buf) : await parseMesh(name.toLowerCase().split('.').pop(), buf, name, `api/view/file?path=${encodeURIComponent(p.slice(0, p.lastIndexOf('/') + 1))}`));
      if (place && !had) { for (const part of parts) placePart(part, place); attachedParts.set(p, { key: placeKey, buf, parts }); }
      if (!mine() || ticket !== loadTicket) return;   // a newer open took this window, or a newer load the progress bar
      if (stale) { clearModel(); stale = false; }
      hideDraft();   // the real model is here
      sources.push({ name, cad, buffer: buf, ...(place && { place: { at: place.at, rot: place.rot } }) });
      addParts(parts, name);
      shown++; label = name; progressEnd(name, performance.now() - tf);
    } catch (e) { if (mine() && ticket === loadTicket) { progressEnd(); if (stale) say(`${name}: ${e.message}`, true); else loadFailed(name, e); } return; }   // a failed reload leaves the last good model up
  }
  if (shown) { finishLoad(shown === 1 ? label : `${shown} files`, Math.round(performance.now() - t0), keep && sameFile); remember(paths); }
}

async function filesToBuffers(fileList) {
  return Promise.all([...fileList].map(async (f) => ({ name: f.name, buffer: await f.arrayBuffer() })));
}
// The whole page is the drop zone: a file let go over the toolbar should open too.
document.addEventListener('dragover', (e) => { e.preventDefault(); viewport.classList.add('dragover'); });
document.addEventListener('dragleave', () => viewport.classList.remove('dragover'));
document.addEventListener('drop', async (e) => {
  e.preventDefault(); viewport.classList.remove('dragover');
  if (!e.dataTransfer.files.length) return;
  const files = await filesToBuffers(e.dataTransfer.files);
  if (!compare.take(files)) openBuffers(files);   // Compare with… was waiting for it
});
$('#openBtn').addEventListener('click', () => $('#fileInput').click());

// RECENT, beside Open: the last hundred files (or sets of files) opened by path, newest first, kept in
// this browser. A file dropped in has no path to open again, so it is not listed.
const RECENT_KEY = 'cadgang-recent';
const recentList = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; } };
function remember(paths) {
  if (follow || !paths.every((p) => p.startsWith('/'))) return;
  const k = paths.join('|');
  const list = [{ paths, at: new Date().toISOString() }, ...recentList().filter((r) => r.paths.join('|') !== k)].slice(0, 100);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch {}
  mirrorRecent(list);
}
// File › Open Recent shows the same list under the same names.
const mirrorRecent = (list) => window.webkit?.messageHandlers?.cadgang?.postMessage({ cmd: 'recent', list: list.map((r) => r.paths), titles: list.map((r) => recentLabel(r.paths).title) });
window.cadgangClearRecent = () => { try { localStorage.removeItem(RECENT_KEY); } catch {} };
const recentMenu = $('#recentMenu');
function showRecent() {
  const list = recentList();
  recentMenu.replaceChildren(...(list.length ? list.map((r) => {
    const b = Object.assign(document.createElement('button'), { className: 'ghost recent-item', title: r.paths.join('\n') });
    const { what, where } = recentLabel(r.paths);
    b.append(Object.assign(document.createElement('span'), { textContent: what }), Object.assign(document.createElement('small'), { textContent: where }));
    b.addEventListener('click', () => { recentMenu.hidden = true; window.cadgangOpen(r.paths); });
    return b;
  }) : [Object.assign(document.createElement('div'), { className: 'recent-empty', textContent: 'No recent files yet' })]));
  if (list.length) {
    const clear = Object.assign(document.createElement('button'), { className: 'ghost recent-clear', textContent: 'Clear the list' });
    clear.addEventListener('click', () => { window.cadgangClearRecent(); mirrorRecent([]); showRecent(); });
    recentMenu.append(document.createElement('hr'), clear);
  }
}
$('#recentBtn').addEventListener('click', (e) => { e.stopPropagation(); if (recentMenu.hidden) showRecent(); recentMenu.hidden = !recentMenu.hidden; });
document.addEventListener('pointerdown', (e) => { if (!recentMenu.contains(e.target) && e.target !== $('#recentBtn')) recentMenu.hidden = true; });
$('#newBtn').addEventListener('click', () => window.open(location.pathname));
// Drawing: the page registers what is open; Claude collects the spec over MCP and sends it back here to render.
$('#drawBtn').addEventListener('click', async () => {
  if (!model.children.length) return say('open a file first', true);
  const size = bbox.getSize(new THREE.Vector3()).toArray().map((v) => +v.toFixed(2));
  await api('/drawing/request', { method: 'POST', body: { subject, name: $('#fileName').textContent, size, bodies: model.children.map((m) => nameOf(m)), dims: measure.dims.length } }).catch((e) => say(e.message, true));
  const prompt = 'Make the drawing for the file open in CADgang: call cadgang_drawing_request, ask me its questions one at a time, then cadgang_drawing_make.';
  try { await navigator.clipboard.writeText(prompt); } catch {}
  say('drawing requested — paste the copied prompt into Claude Code and answer its questions');
});
// Cut file: a live model's plywood parts laid out on a panel, saved beside the project, each panel opened in a window of its own.
$('#cutBtn').addEventListener('click', async () => {
  say('laying out the cut file…', false, true);
  try {
    const res = await fetch(`api/cells/export/cutfile${liveKey ? `?session=${encodeURIComponent(liveKey)}` : ''}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    for (const c of data.cutfiles) window.open(`${location.pathname}?open=${encodeURIComponent(c.savedTo)}&note=${encodeURIComponent(`${c.panel} · ${c.sheet} · ${c.parts} part${c.parts === 1 ? '' : 's'}`)}`);
    say(`cut file saved: ${data.cutfiles.map((c) => c.savedTo.split('/').pop()).join(', ')}`);
  } catch (e) { say(e.message, true); }
});
async function makeDrawing(spec) {
  say('rendering drawing…'); progressStart('drawing', 'rendering the drawing…');
  await new Promise((r) => setTimeout(r, 30));   // paint the box before the render takes the thread
  try {
    const html = renderDrawing(spec, { renderer, scene, model, bbox, measure, hide: [grid, markup.group].filter(Boolean), restore: () => { resize(); renderer.setSize(viewport.clientWidth, viewport.clientHeight); } });
    const r = await api('/drawing/result', { method: 'POST', body: { html, subject } });
    say(`drawing saved: ${r.path}`);
    window.open('api/view/drawing');
    progressEnd();
  } catch (e) { progressEnd(); say(`drawing failed: ${e.message}`, true); api('/drawing/result', { method: 'POST', body: { error: e.message } }).catch(() => {}); }
}
// Only the Mac shell can register file associations; the button exists only inside it.
$('#defaultBtn').hidden = !window.cadgangDesktop;
$('#defaultBtn').addEventListener('click', () => window.webkit?.messageHandlers?.cadgang?.postMessage({ cmd: 'defaultApp' }));
window.cadgangNotify = say;
window.cadgangBodies = () => model.children.filter((m) => m.isMesh).map((m) => ({ name: m.userData.name, file: m.userData.file, verts: m.geometry.getAttribute('position').count, box: [...restBox(m).min.toArray(), ...restBox(m).max.toArray()].map((v) => +v.toFixed(3)), visible: m.visible }));
// For a headless drive: put the camera where a snapshot's {yaw, pitch, dist, target} had it.
window.cadgangCamera = (c) => { Object.assign(orbit, { yaw: c.yaw ?? orbit.yaw, pitch: c.pitch ?? orbit.pitch, dist: c.dist ?? orbit.dist }); if (c.target) orbit.target.fromArray(c.target); };
$('#fileInput').addEventListener('change', async (e) => { if (e.target.files.length) { const files = await filesToBuffers(e.target.files); if (!compare.take(files)) openBuffers(files); } e.target.value = ''; });

// ----------------------------------------------------------------- toggles

function toggle(name, btn) {
  ui[name] = !ui[name];
  $(btn).classList.toggle('on', ui[name]);
  edges.visible = ui.edges || ui.wire;   // the wireframe is the edges
  if (grid) grid.visible = ui.grid;
  for (const m of model.children) styleMesh(m);
  paintRows();
}
$('#colorBtn').addEventListener('click', () => toggle('color', '#colorBtn'));
$('#rulerBtn').addEventListener('click', () => toggle('ruler', '#rulerBtn'));
function setUnits(u) {
  if (!UNIT_MM[u] || u === ui.units) return;
  ui.units = u; $('#unitsSel').value = u;
  placeGrid();   // inches: ¼" lines, darker every inch; mm: as always
  for (const el of document.querySelectorAll('#bodies .thick-word')) el.textContent = thickWord(el._body);
}
function flipDrawing() { orbit.pitch = -orbit.pitch; }
$('#sideBtn').addEventListener('click', () => { flipDrawing(); commit(); });
$('#unitsSel').addEventListener('change', (e) => { setUnits(e.target.value); commit(); });
ui.scroll = 'trackpad';
$('#scrollSel').addEventListener('change', (e) => {
  ui.scroll = e.target.value;
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(PREFS_KEY)), scroll: ui.scroll })); } catch {}
});
// another tab changed it: follow, or this tab's next save would write its stale choice back
window.addEventListener('storage', (e) => {
  if (e.key !== PREFS_KEY) return;
  try { const v = JSON.parse(e.newValue)?.scroll; if (v === 'mouse' || v === 'trackpad') ui.scroll = $('#scrollSel').value = v; } catch {}
});
$('#edgesBtn').addEventListener('click', () => toggle('edges', '#edgesBtn'));
$('#wireBtn').addEventListener('click', () => toggle('wire', '#wireBtn'));
$('#gridBtn').addEventListener('click', () => toggle('grid', '#gridBtn'));
$('#look').addEventListener('change', (e) => { ui.look = document.documentElement.dataset.look = e.target.value; for (const m of model.children) styleMesh(m); });
function setOrtho(on) {
  ui.ortho = on;
  camera = on ? ortho : persp;
  $('#orthoBtn').classList.toggle('on', on);
}
$('#orthoBtn').addEventListener('click', () => setOrtho(!ui.ortho));

// ------------------------------------------------------------------ measure
// Snapping dimensions that stay on the page; see measure.js. They live in the
// undo history as data, so ⌘Z removes the last one.

const measure = createMeasure({
  THREE, scene, renderer, model, layer: $('#measureLayer'),
  getCamera: () => camera, getOrbit: () => orbit, say, onChange: () => commit(),
  keyOf: (m) => partKey(m), bodyOf: (key) => bodyOfKey(key),   // dims anchor to bodies by key and ride their explode
});
// Measure and the markup tools are one at a time: picking one puts the other down.
function setMeasure(on) {
  const t = on && $('[data-tool].on')?.dataset.tool;
  if (t) markup.setTool(t);   // setTool on the chosen tool toggles it off
  measure.setOn(on);
  $('#measureBtn').classList.toggle('on', on);
}
$('#measureBtn').addEventListener('click', () => setMeasure(!measure.on));
// PEN ▾: colour and thickness in a little menu under the pen; the ▾ wears the colour.
const penColor = () => { const c = $('#penMenu .swatch.on')?.dataset.color; if (c) $('#penMenuBtn').style.setProperty('--pen', c); };
penColor();
$('#penMenuBtn').addEventListener('click', () => { $('#penMenu').hidden = !$('#penMenu').hidden; });
$('#penMenu').addEventListener('click', () => setTimeout(penColor));   // after markup's handler marks the new swatch
document.addEventListener('pointerdown', (e) => { if (!e.target.closest?.('.pen-split')) $('#penMenu').hidden = true; });
document.addEventListener('click', (e) => { if (e.target.closest?.('[data-tool]') && $('[data-tool].on')) setMeasure(false); });   // after markup's own handler

// ------------------------------------------------------------------- theme

// Five backgrounds: light and dark are flat paper, night is flat dusk-navy; dusk and dawn are
// skies. The sky is a sphere around the orbit target shaded by the WORLD height of each point
// (Z up, horizon at the model's Z = 0 plane), so it turns with the model and the horizon says
// which way is up (v0.14.10 — the v0.14.9 screen-space gradient stayed put while you orbited).
// Dusk and night take the dark UI chrome, dawn the light one (data-theme); data-bg names the mode.
const THEME_KEY = 'cwt-theme';
const THEMES = ['light', 'dark', 'dusk', 'dawn', 'night'];
const NIGHT = 0x12172e;
// Sky stops: straight down, 25° below the horizon, the horizon, 25° above, straight up (sRGB).
// Most of the change sits within ±25° of the horizon so a 40° view always has the gradient
// running across it (v0.14.11 — spread evenly over 180° it read as one flat colour per view).
const SKIES = {
  dusk: ['#1a1420', '#6b3a4a', '#e8864f', '#5a3f7a', '#12172e'],
  dawn: ['#e6d2bf', '#f5c9b0', '#f6a9a0', '#9a8fc0', '#2f4272'],
};
const srgb = (hex) => { const n = parseInt(hex.slice(1), 16); return new THREE.Vector3((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255); };
// A unit sphere, scaled each frame to 50 orbit distances: inside the far plane (100, set on fit)
// and far beyond the model.
const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 32), new THREE.ShaderMaterial({
  side: THREE.BackSide, depthWrite: false, depthTest: false,
  uniforms: { stops: { value: SKIES.dusk.map(srgb) }, center: { value: new THREE.Vector3() } },
  vertexShader: 'varying vec3 vW; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
  fragmentShader: `uniform vec3 stops[5]; uniform vec3 center; varying vec3 vW;
    void main() {
      float e = asin(clamp(normalize(vW - center).z, -1.0, 1.0));   // elevation, radians
      const float B = 0.4363;   // 25°: the band either side of the horizon that carries the colour
      const float H = 1.5708;
      float t = e < -B ? (e + H) / (H - B) : e < 0.0 ? 1.0 + (e + B) / B : e < B ? 2.0 + e / B : 3.0 + (e - B) / (H - B);
      vec3 c = t < 1.0 ? mix(stops[0], stops[1], t) : t < 2.0 ? mix(stops[1], stops[2], t - 1.0) : t < 3.0 ? mix(stops[2], stops[3], t - 2.0) : mix(stops[3], stops[4], t - 3.0);
      gl_FragColor = vec4(c, 1.0);   // stops are sRGB already: written straight to the sRGB canvas
    }`,
}));
sky.renderOrder = -10; sky.frustumCulled = false; sky.visible = false;
scene.add(sky);
const isDarkTheme = (t) => t === 'dark' || t === 'dusk' || t === 'night';
function applyTheme(t) {
  if (!THEMES.includes(t)) t = 'light';
  document.documentElement.dataset.theme = isDarkTheme(t) ? 'dark' : 'light';
  document.documentElement.dataset.bg = t;
  $('#themeToggle').textContent = t.toUpperCase();
  sky.visible = !!SKIES[t];
  if (SKIES[t]) sky.material.uniforms.stops.value = SKIES[t].map(srgb);
  scene.background = new THREE.Color(t === 'dark' ? 0x1a1a18 : t === 'light' ? 0xffffff : NIGHT);
  for (const m of model.children) if (m.isLine) styleMesh(m);
  try { localStorage.setItem(THEME_KEY, t); } catch {}
}
// RENDER's ground, the file's own like the background (saveDisplay), set from the footer's list beside it: MATCH (the default) takes the
// background's colour (at dusk and dawn the sky's straight-down one), so it reads as the backdrop with shadows on it; NONE is no
// ground at all; WHITE, BLACK, or a colour of the user's own, kept as its #rrggbb.
ui.ground = 'match';
const GROUND = /^(match|none|white|black|#[0-9a-f]{6})$/;
const groundColor = () => {
  const g = ui.ground, t = document.documentElement.dataset.bg;
  return new THREE.Color(g === 'white' ? '#ffffff' : g === 'black' ? '#000000' : g[0] === '#' ? g : SKIES[t] ? SKIES[t][0] : scene.background);
};
// The list shows what the ground is: a colour of the user's own gets a line of its own, above "color…" (which only opens the menu, so it can be chosen again).
function showGround() {
  const sel = $('#groundSel'), own = ui.ground[0] === '#';
  let o = sel.querySelector('[value=color]');
  if (own && !o) sel.insertBefore(o = new Option('', 'color'), sel.lastElementChild);
  if (own) o.textContent = `Ground: ${ui.ground}`; else o?.remove();
  sel.value = own ? 'color' : ui.ground;
}
function setGround(g, keep = true) {
  ui.ground = g; showGround(); rerender();
  if (keep) { try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(PREFS_KEY)), ground: g })); } catch {} saveDisplay(); }
}
$('#groundSel').addEventListener('change', (e) => {
  if (e.target.value !== 'pick') return setGround(e.target.value === 'color' ? ui.ground : e.target.value);
  showGround();
  openColorMenu(e.target, `#${groundColor().getHexString()}`, (rgb) => setGround(hexOfRGB(rgb)), () => {});
});
$('#themeToggle').addEventListener('click', () => { applyTheme(THEMES[(THEMES.indexOf(document.documentElement.dataset.bg) + 1) % THEMES.length]); rerender(); saveDisplay(); });   // RENDER's background and ground follow
let theme = 'light';
try { theme = localStorage.getItem(THEME_KEY) || theme; } catch {}
applyTheme(theme);


// ------------------------------------------------------------------ markup

const markup = createMarkup({
  THREE, renderer, scene, orbit, layer: $('#markupLayer'), tools: $('#markupTools'),
  getCamera: () => camera, getTargets: () => model.children,
  onChange: (items) => { markupChanged(items); commit(); },
  say, tipAt: cursorTip, snap: { snapAt: (e) => measure.snapAt(e), showSnap: (e) => measure.showSnap(e), showFace: (e) => measure.showFace(e), clearSnap: () => measure.clearSnap() },   // the arrow snaps like measure
  planeAt: (ray) => planes.hit(ray),   // marks draw on the visible reference planes too
  clipped: (p) => !!section.axis && !!bbox && section.plane.distanceToPoint(p) < -1e-6,   // the cut-away side of a section is not a surface
});
let markupTimer = null;
let subject = '';   // what is open: the file path(s) from the shell, or the dropped file name(s)
// ?follow — a second screen (an iPad with a pencil) on the Mac app's server: it opens what the Mac
// has open and follows when that changes. It is never Claude's eyes (no focus, no snapshots);
// its markups reach the Mac's window through the markup_changed broadcast like any other page's.
const follow = new URLSearchParams(location.search).has('follow');
if (!follow) mirrorRecent(recentList());   // a list saved before entries had names gets them at launch
let following = follow;   // trailing the Mac's focused window; tapping a tab pins the iPad to that file until FOLLOW
const followTo = (s) => { if (follow && following && s && s !== subject && s.startsWith('/')) window.cadgangOpen(s.split('|'), { keep: true }); };
// Every page tells the server what it has open, so a follower can list the Mac's windows as tabs.
function announce() { if (!follow && subject && ws?.readyState === 1) ws.send(JSON.stringify({ type: 'open_subject', subject })); }
// The tab strip (follower only): the Mac's open files, ● on the one in front; FOLLOW trails that one.
let tabList = [];
function renderTabs() {
  if (!follow) return;
  const bar = $('#tabs');
  bar.hidden = tabList.length === 0;
  const btn = (text, on, title, onclick) => Object.assign(document.createElement('button'), { className: 'ghost' + (on ? ' on' : ''), textContent: text, title, onclick });
  bar.replaceChildren(
    btn('FOLLOW', following, 'Show whatever the Mac has in front', () => { following = true; renderTabs(); followTo(tabList.find((t) => t.active)?.subject); }),
    ...tabList.map((t) => btn(t.subject.split('|').map((p) => p.split('/').pop()).join(' + ') + (t.active ? ' ●' : ''), t.subject === subject, t.subject,
      () => { following = false; renderTabs(); if (t.subject !== subject) window.cadgangOpen(t.subject.split('|'), { keep: true }); })),
  );
}
function setTabs(tabs) { tabList = tabs; renderTabs(); if (following) followTo(tabs.find((t) => t.active)?.subject); }
function markupChanged(items) {
  clearTimeout(markupTimer);
  const s = subject;
  markupTimer = setTimeout(() => {
    if (s) api('/markup', { method: 'PUT', body: { subject: s, markups: items } }).catch((e) => say(e.message, true));
    postSnapshot();
  }, 400);
}
// base (a file just loaded): what the server holds is where undo starts, as loadParts has it. It was a step of its own, and
// one ⌘Z too many walked back to "no marks" and saved that over the file's markups (and joints, and states).
const baseline = () => { history.list = []; history.i = -1; };
function loadMarkup(base = false) {
  const s = subject;
  if (!s) return;
  api(`/markup?subject=${encodeURIComponent(s)}`).then((d) => { if (s !== subject) return; markup.load(d.markups); if (base) baseline(); commit(); }).catch(() => {});
}
// The server is working for someone else (a Claude session building cells): say so where the user is looking,
// since a load in this tab waits behind it. Only past 400 ms, so quick requests never flash it.
let busyTimer = null;
function showBusy(what) {
  clearTimeout(busyTimer);
  const el = $('#busy');
  if (!what) { el.hidden = true; return; }
  el.querySelector('span').textContent = what;
  busyTimer = setTimeout(() => { el.hidden = false; }, 400);
}
// A cell under way: the rough shape its last op made (the kernel's draft, see kernel.js) is drawn here step by
// step, see-through over the model already up, so a long build is watched instead of waited for. It goes
// when the run ends or the real model lands.
// ponytail: the shape is drawn where the op made it; a part built at the origin and moved later shows at the origin. In-place needs the kernel to know the final move.
const draft = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial({ color: 0x8a8a8a, roughness: 0.7, side: THREE.DoubleSide, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));   // pulled forward: a step of the part on screen lies flush with it
draft.visible = false; draft.renderOrder = 3; scene.add(draft);
let draftRun = null, draftSeq = 0;
function hideDraft() { draftSeq++; draft.visible = false; }
function showDraft({ op, kind }) {
  if (kind === 'done') return hideDraft();
  if (op === 'cell' || kind === 'render' || draftRun) return;   // a render is the whole model, which is already here
  const my = draftSeq;
  draftRun = fetchBuffer(`api/cells/draft?session=${encodeURIComponent(liveKey ?? '')}`).then((buf) => {
    if (my !== draftSeq) return;   // the real model landed while this was on its way
    const n = new DataView(buf).getUint32(0, true), [np, nn, ni] = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n))).bin;   // packBinaryMesh, src/server/cells.js
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buf, 4 + n, np), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(buf, 4 + n + np * 4, nn), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(buf, 4 + n + (np + nn) * 4, ni), 1));
    draft.geometry.dispose(); draft.geometry = g;
    draft.material.opacity = model.children.length ? 0.45 : 1;
    draft.visible = true;
    if (!model.children.length) {   // nothing up yet (a first build): look at the step
      g.computeBoundingSphere();
      orbit.target.copy(g.boundingSphere.center);
      orbit.dist = Math.max(orbit.dist, g.boundingSphere.radius / Math.sin(THREE.MathUtils.degToRad(persp.fov / 2)) * 1.1);   // only ever out: no zooming back and forth between steps
    }
  }).catch(() => {}).finally(() => { draftRun = null; });
}
// Claude asks what only the page knows (cadgang_interference): the reply goes back through the server.
function answer({ id, what, args }) {
  let body;
  try {
    if (what !== 'sweep') throw new Error(`Unknown question: ${what}`);
    body = { id, result: { subject, joints: sweep(args) } };
  } catch (e) { body = { id, error: e.message }; }
  fetch('api/view/answer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
}
/** Every joint (or `joint`, an id) through its range: what its parts run into. Labels in, so Claude names parts as the user sees them. */
function sweep({ joint = null, steps = 36, gap = 0, tol = checkTol(), free = false } = {}) {   // free: the whole range, past the limits
  const keys = bodyKeys(), meshes = new Map([...keys].map(([m, k]) => [k, m]));
  const size = bbox ? bbox.getSize(new THREE.Vector3()).length() : 100;
  const res = sweepJoints(meshes, free ? joints.map((j) => ({ ...j, min: null, max: null })) : joints, { steps: Math.min(360, Math.max(2, steps)), gap: Math.max(0, gap), tol: Math.max(0, tol), only: joint, size });
  for (const r of res) { r.label = labelOfKey(r.body); for (const c of r.contacts) c.label = labelOfKey(c.body); }
  return res;
}
let snapshotTimer = null;
/** Post what is on screen; coalesced, since a stroke is many change events. */
function postSnapshot() {
  if (follow || window.cadgangServerless) return;
  clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    try {
      const png = markup.snapshot();
      fetch('api/view/snapshot', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ png, subject, camera: { yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist, target: orbit.target.toArray() } }) }).catch(() => {});
    } catch {}
  }, 150);
}

// The server restarts under the app (a deploy); reconnect, and when
// it comes back as a NEWER version reload so the page is never older than its server.
let pageVersion = null;
let ws = null;
// Several tabs or windows share one server; the one the user last touched is the one Claude opens into and screens.
const focus = () => { if (!follow && ws?.readyState === 1 && document.hasFocus()) ws.send(JSON.stringify({ type: 'focus' })); };
window.addEventListener('focus', focus);
document.addEventListener('pointerdown', focus);
document.addEventListener('visibilitychange', focus);
(function connect() {
  if (new URLSearchParams(location.search).has('share')) return;   // a shared link is on its own: Vercel and the VPS proxy carry no WebSocket
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${location.pathname.replace(/[^/]*$/, '')}ws`);
  ws.onopen = () => { focus(); announce(); };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'hello' && msg.version) { if (pageVersion && pageVersion !== msg.version) location.reload(); pageVersion = msg.version; }
    if (msg.type === 'snapshot_request') postSnapshot();
    if (msg.type === 'importing') progressReal(msg);
    if (msg.type === 'ask' && !follow && msg.subject === subject && model.children.length) answer(msg);
    if (msg.type === 'busy' && subject.split('|').some((p) => p.startsWith(`${msg.dir}/`))) showBusy(msg.what);   // only the windows on that project
    if (msg.type === 'markup_changed' && msg.subject === subject) loadMarkup();
    if (msg.type === 'parts_changed' && msg.subject === subject && msg.from !== clientId) loadNames();   // Claude (or another window) renamed bodies
    if (msg.type === 'joints_changed' && msg.subject === subject && msg.from !== clientId) loadJoints();   // Claude set or drove a joint
    if (msg.type === 'open' && msg.paths?.length) window.cadgangOpen(msg.paths);   // pushed from MCP
    if (msg.type === 'drawing' && msg.spec) makeDrawing(msg.spec);
    if (msg.type === 'subject') followTo(msg.subject);
    if (msg.type === 'tabs') setTabs(msg.tabs || []);
    if (msg.type === 'raise' && msg.subject === subject) { window.webkit?.messageHandlers?.cadgang?.postMessage({ cmd: 'raise' }); window.focus(); window.cadgangOpen(subject.split('|'), { keep: true }); }   // this window has the file another was asked to open: come forward, fresh
    if (msg.type === 'cells_progress' && liveKey !== undefined && (msg.session ?? null) === liveKey && msg.cell) { const el = $('#busy'); if (!el.hidden) el.querySelector('span').textContent = `${msg.kind === 'assert' ? 'testing' : 'building'} ${msg.cell}${msg.op && msg.op !== 'cell' ? ` · ${msg.op}` : ''}…`; }
    if (msg.type === 'cells_progress' && liveKey !== undefined && (msg.session ?? null) === liveKey) showDraft(msg);   // which cell, and the step it is on
    if (msg.type === 'cells_changed' && liveKey !== undefined && (msg.session ?? null) === liveKey) window.cadgangOpen(subject.split('|'), { keep: true });   // Claude committed a change: the model on screen follows
    if (msg.type === 'file_changed' && (subject.split('|').includes(msg.path) || attached.has(msg.path))) { attachedParts.delete(msg.path); say('file changed, reloading…'); window.cadgangOpen(subject.split('|'), { keep: true }); }
  };
  ws.onclose = () => setTimeout(connect, 1500);
})();

// ------------------------------------------------------------------ render
// RENDER (K): path-traced global illumination (three-gpu-pathtracer, vendored at 0.0.23, the
// last one for three r165). The visible bodies, a matte floor under them and a studio-gradient
// sky; samples pile up while the view holds still and any orbit starts them over. Lines, grid,
// edges, sky, markup and section caps sit it out, and the path tracer ignores clipping, so a
// section shows whole bodies.
// In the Mac app RENDER is native instead (mac/render.swift, Metal ray tracing): the page sends
// the visible triangles and the camera + section plane, and turns see-through over the viewport
// so the shell's render view under it shows. Sections render, with caps.
let NATIVE = !!window.webkit?.messageHandlers?.cadgang;
const post = (m) => window.webkit.messageHandlers.cadgang.postMessage(m);
window.cadgangNativeRender = (ok) => { if (ok || !NATIVE) return; NATIVE = false; $('#lightSel').hidden = true; document.documentElement.classList.remove('native-render'); rt.on = false; setRender(true); };   // no Metal ray tracing: the WebGL one
const rt = { on: false, pt: null, floor: null, env: null, hidden: [], cam: new THREE.Matrix4(), proj: new THREE.Matrix4(), last: '' };
async function setRender(on) {
  if (on === rt.on) return;
  rt.on = on;
  $('#renderBtn').classList.toggle('on', on);
  if (NATIVE) {
    document.documentElement.classList.toggle('native-render', on);
    if (on) { nativeScene(); rt.last = ''; } else post({ cmd: 'render' });
    return;
  }
  if (!on) {
    for (const o of rt.hidden) o.visible = true;
    rt.hidden = [];
    if (rt.floor) scene.remove(rt.floor);
    scene.environment = null;
    renderer.toneMapping = THREE.NoToneMapping;
    return;
  }
  if (!rt.pt) {
    say('loading the path tracer…');
    const { WebGLPathTracer, GradientEquirectTexture } = await import('./vendor/three-gpu-pathtracer.module.js');
    rt.pt = new WebGLPathTracer(renderer);
    rt.pt.dynamicLowRes = true;   // a quick low-res pass while orbiting
    rt.pt.bounces = 6;
    rt.env = new GradientEquirectTexture();
    rt.env.topColor.set(0xffffff); rt.env.bottomColor.set(0x6f6a64); rt.env.update();
    rt.floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ color: 0xf2f0ec, roughness: 0.9 }));
  }
  if (rt.on) syncRender();
}
/** Hand the scene to the path tracer again: on entering and after every action that changed the view state. */
function syncRender() {
  for (const o of rt.hidden) o.visible = true;
  rt.hidden = [...scene.children, ...model.children.flatMap((m) => [m.userData.cap, ...(m.userData.stencil ?? [])])]
    .filter((o) => o?.visible && o !== model && o !== rt.floor && !o.isLight);
  for (const o of rt.hidden) o.visible = false;
  const b = modelBox(), r = b.getSize(new THREE.Vector3()).length() || 1;
  rt.floor.scale.setScalar(r * 40);
  rt.floor.material.color.copy(groundColor());
  rt.floor.position.set((b.min.x + b.max.x) / 2, (b.min.y + b.max.y) / 2, b.min.z - r * 1e-4);
  scene.add(rt.floor);
  scene.environment = rt.env;
  scene.environmentIntensity = 0.8;
  renderer.toneMapping = THREE.NeutralToneMapping;   // the lights plus the sky overexpose a linear canvas; Neutral keeps white white
  scene.environmentRotation.set(key.position.z < 0 ? -Math.PI / 2 : Math.PI / 2, 0, 0);   // the gradient is Y-up, the model is Z-up; from under the ground its bright half is below
  rt.pt.setScene(scene, camera);
}
function renderSample() {
  camera.updateMatrixWorld();
  if (rt.pt.camera !== camera || !rt.cam.equals(camera.matrixWorld) || !rt.proj.equals(camera.projectionMatrix)) {
    rt.cam.copy(camera.matrixWorld); rt.proj.copy(camera.projectionMatrix);
    rt.pt.setCamera(camera);   // any move starts the samples over
  }
  rt.pt.renderSample();
}
/** The render, if on, takes the scene again. */
function rerender() { if (rt.on) { if (NATIVE) nativeScene(); else if (rt.pt) syncRender(); } }
const b64 = (a) => {
  const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
};
/** A texture's image as base64 PNG for the shell, drawn once and kept. glTF images are top-left first, as Metal's are. */
function pngOf(t) {
  if (t.userData.png) return t.userData.png;
  const { width: w, height: h } = t.image, c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  c.getContext('2d').drawImage(t.image, 0, 0);
  return (t.userData.png = c.toDataURL('image/png').split(',')[1]);
}
/** The visible bodies as world-space triangles with their materials, to the shell. */
function nativeScene() {
  model.updateMatrixWorld(true);
  const meshes = model.children.filter((m) => m.isMesh && m.visible);
  let nv = 0, nt = 0;
  for (const m of meshes) { nv += m.geometry.attributes.position.count; nt += (m.geometry.index?.count ?? m.geometry.attributes.position.count) / 3; }
  const verts = new Float32Array(nv * 6), idx = new Uint32Array(nt * 3), tri = new Uint32Array(nt), mats = [];
  const uv = new Float32Array(nv * 2), pics = [];   // pictures: texture coordinates per vertex, each image once
  const v = new THREE.Vector3(), nm = new THREE.Matrix3(), inv = new THREE.Matrix4();
  const inGlass = (bbox?.getSize(v).length() || 1) * 2e-4;   // 10× the tracer's ray offset
  let vo = 0, to = 0;
  meshes.forEach((m, mi) => {
    const g = m.geometry;
    if (!g.attributes.normal) g.computeVertexNormals();
    const pos = g.attributes.position, nrm = g.attributes.normal;
    nm.getNormalMatrix(m.matrixWorld);
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld); verts.set([v.x, v.y, v.z], (vo + i) * 6);
      v.fromBufferAttribute(nrm, i).applyMatrix3(nm).normalize(); verts.set([v.x, v.y, v.z], (vo + i) * 6 + 3);
    }
    const ms = [].concat(m.material), base = mats.length;
    const map = !ui.color && m.userData.map, uva = map && g.attributes.uv;
    let pic = -1;
    if (uva && map.image && pics.length < 8) {   // the tracer binds 8 at most
      pic = pics.indexOf(map); if (pic < 0) { pics.push(map); pic = pics.length - 1; }
      for (let i = 0; i < pos.count; i++) uv.set([uva.getX(i), uva.getY(i)], (vo + i) * 2);
    }
    if (ms.some((x) => (x.transmission ?? 0) > 0.5)) inset(verts, vo, pos.count, inGlass);
    const n = (g.index?.count ?? pos.count);
    for (let i = 0; i < n; i++) idx[to * 3 + i] = vo + (g.index ? g.index.getX(i) : i);
    // a body with a material per group (several finishes) sends one material per group
    if (ms.length > 1) for (const gr of g.groups) tri.fill(base + gr.materialIndex, to + gr.start / 3, to + Math.min(gr.start + gr.count, n) / 3);
    else tri.fill(base, to, to + n / 3);
    // a finish's grain is worked out in the body's own millimetres, along its length: the way back from the world (a glTF's metres scaled out), and its longest and middle axes
    const size = restBox(m).getSize(v).toArray(), bySize = [0, 1, 2].sort((a, b) => size[b] - size[a]), named = nameFinish(m.userData.name)?.axis ?? -1;
    // the grain's axis and the next: the one the name gives, else the longest side (a print's build direction: the shortest)
    const axes = (grain) => { const a = named >= 0 ? named : bySize[grain === 4 ? 2 : 0]; return a * 4 + bySize.find((b) => b !== a); };
    const W = fromRest(m), e = inv.copy(W).invert().elements, sc = Math.cbrt(Math.abs(W.determinant()));   // the body's own millimetres are its rest frame's
    const rows = [0, 1, 2].flatMap((r) => [e[r], e[r + 4], e[r + 8], e[r + 12]].map((x) => x * sc));
    const solid = closedMesh(g) ? base + 1 : 0;   // a closed body says so: the tracer counts its faces to know what a cut point is inside
    for (const mat of ms) { const c = mat.color ?? new THREE.Color(0xb9b8b3); mats.push([c.r, c.g, c.b, mat.metalness ?? 0, mat.roughness ?? 0.5, mat.transmission ?? 0, mat.ior ?? 1.5, mat.map === map ? pic : -1, pic >= 0 || !m.userData.map ? m.userData.glow : 0, mat.userData.grain ?? 0, axes(mat.userData.grain), ...rows, solid]); }
    vo += pos.count; to += n / 3;
  });
  const cap = ui.color || ui.look === 'materials' ? new THREE.Color(-1, -1, -1) : capColor(), bg = scene.background ?? new THREE.Color(0xffffff), floor = groundColor(), stops = SKIES[document.documentElement.dataset.bg];   // stops: dusk's or dawn's sky, sRGB as the page draws it
  const lamps = lights.map((l) => [...l.pos.clone().applyQuaternion(rot).toArray(), ...l.dir.clone().applyQuaternion(rot).toArray(), ...l.color.toArray(), ...l.cos]);   // turned with the bodies (Turn bakes into them)
  post({ cmd: 'renderScene', verts: b64(verts), idx: b64(idx), tri: b64(tri), mats, cap: [cap.r, cap.g, cap.b], bg: [bg.r, bg.g, bg.b], floor: ui.ground === 'none' ? null : [floor.r, floor.g, floor.b], sky: stops ? stops.map((h) => srgb(h).toArray()) : null, uv: pics.length ? b64(uv) : '', pngs: pics.map(pngOf), lights: lamps });   // no picture: nothing to send (the shell's are zeros already), a sixth of the message on a large assembly
}
// Glass pulled in by `d` along its welded normals (every copy of a corner moves the same way: no cracks), for
// the tracer only. A pane lying on aluminium shares that face: the tracer took either surface per ray (speckle),
// and a ray leaving the glass started a hair past the plane, inside the metal.
function inset(verts, from, count, d) {
  const keys = [], sum = new Map();
  for (let i = from; i < from + count; i++) {
    const k = `${verts[i * 6]},${verts[i * 6 + 1]},${verts[i * 6 + 2]}`, a = sum.get(k) ?? [0, 0, 0];
    for (let j = 0; j < 3; j++) a[j] += verts[i * 6 + 3 + j];
    keys.push(k); sum.set(k, a);
  }
  keys.forEach((k, n) => {
    const a = sum.get(k), len = Math.hypot(...a) || 1;
    for (let j = 0; j < 3; j++) verts[(from + n) * 6 + j] -= a[j] / len * d;
  });
}
/** Camera, section plane and viewport rect, whenever any of them moved. */
function nativeCam() {
  camera.updateMatrixWorld();
  const r = renderer.domElement.getBoundingClientRect(), e = camera.matrixWorld.elements;
  const clip = section.axis && bbox ? [section.plane.normal.x, section.plane.normal.y, section.plane.normal.z, section.plane.constant] : null;
  const c = { cmd: 'renderCam', pos: [e[12], e[13], e[14]], fwd: [-e[8], -e[9], -e[10]], right: [e[0], e[1], e[2]], up: [e[4], e[5], e[6]],
    fov: persp.fov, ortho: ui.ortho, orthoH: camera.top ?? 1, clip, rect: [r.left, r.top, r.width, r.height], light: ui.light, under: key.position.z < 0 };
  const sent = JSON.stringify(c);   // not `key`: that is the key light, read just above
  if (sent !== rt.last) { rt.last = sent; post(c); }
}
$('#renderBtn').addEventListener('click', () => { setRender(!rt.on); commit(); });
// RENDER's lighting, the file's own (saveDisplay): SUN (the default) or STUDIO. The Metal render's, so the Mac app's only.
ui.light = 'sun';
$('#lightSel').hidden = !NATIVE;
$('#lightSel').addEventListener('change', (e) => {
  ui.light = e.target.value;
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(PREFS_KEY)), light: ui.light })); } catch {}
  saveDisplay();
});

// -------------------------------------------------------------------- loop

function resize() {
  const w = viewport.clientWidth, h = viewport.clientHeight;
  if (renderer.domElement.width !== w * renderer.getPixelRatio() || renderer.domElement.height !== h * renderer.getPixelRatio()) {
    renderer.setSize(w, h);
    persp.aspect = w / h;
    persp.updateProjectionMatrix();
  }
}
new ResizeObserver(resize).observe(viewport);
// WIRE draws a curved surface's outline where it turns away from the eye, as SolidWorks does
// (silhouette.js). A body's candidate edges are found the first time the wireframe shows it; the
// outline is redone only when the eye moves relative to the body (orbit, explode, a turn).
// Big models: the work is spread over frames, a few milliseconds each, carrying on round the bodies
// from where the last frame stopped, and a body off screen waits until it is on it. So turning a
// model of hundreds of bodies stays smooth; their outlines catch up within a few frames.
const silEye = new THREE.Vector3(), silDir = new THREE.Vector3(), silInv = new THREE.Matrix4();
const silFrustum = new THREE.Frustum(), silSphere = new THREE.Sphere(), SIL_BUDGET_MS = 6;
let silNext = 0;   // the body the next frame starts at
function updateSilhouettes() {
  const list = model.children, t0 = performance.now();
  if (ui.wire) camera.updateMatrixWorld();
  if (ui.wire) silFrustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  let step = 0;
  for (; step < list.length; step++) {
    if (ui.wire && performance.now() - t0 > SIL_BUDGET_MS) break;   // the rest next frame
    const m = list[(silNext + step) % list.length];
    if (!m.isMesh) continue;
    const show = ui.wire && m.visible && !!m.userData.edges;
    let sil = m.userData.sil;
    if (!show) { if (sil?.line) sil.line.visible = false; continue; }
    m.updateMatrixWorld();
    if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
    if (!silFrustum.intersectsSphere(silSphere.copy(m.geometry.boundingSphere).applyMatrix4(m.matrixWorld))) continue;   // off screen: later
    if (!sil) {
      const found = silhouetteEdges(m.geometry, m.userData.faces?.length ? { faces: m.userData.faces } : { creases: true });
      sil = m.userData.sil = { found, key: '' };
      if (found) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(found.pos.length), 3).setUsage(THREE.DynamicDrawUsage));
        // the buffer is zeros past what is drawn: its bounds are the body's own, or Fit and the floor take in the origin
        if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
        g.boundingBox = m.geometry.boundingBox.clone(); g.boundingSphere = m.geometry.boundingSphere.clone();
        sil.line = new THREE.LineSegments(g, edgeMaterial);
        sil.line.raycast = () => {};   // never a pick, measure or markup target
        sil.line.frustumCulled = false;   // its points change every view: a bounds check would go stale
        sil.line.renderOrder = 1;
        m.add(sil.line);
      }
    }
    if (!sil.line) continue;
    sil.line.visible = true;
    silInv.copy(m.matrixWorld).invert();
    silEye.copy(camera.position).applyMatrix4(silInv);
    if (ui.ortho) silDir.copy(camera.getWorldDirection(new THREE.Vector3())).transformDirection(silInv);
    const key = ui.ortho ? `o${silDir.x.toFixed(5)},${silDir.y.toFixed(5)},${silDir.z.toFixed(5)}` : `p${silEye.x.toFixed(4)},${silEye.y.toFixed(4)},${silEye.z.toFixed(4)}`;
    if (key === sil.key) continue;
    sil.key = key;
    const attr = sil.line.geometry.getAttribute('position');
    const n = silhouetteFor(sil.found, silEye, ui.ortho ? silDir : null, attr.array);
    attr.needsUpdate = true;
    sil.line.geometry.setDrawRange(0, n / 3);
  }
  silNext = (silNext + Math.max(1, step % Math.max(1, list.length))) % Math.max(1, list.length);   // the next frame carries on where this one stopped
}

// The view cube (lower right): a face, edge or corner turns the view to look from there, over a
// quarter second; the orbit's centre stays where it is. Its button fits the model.
let viewTween = null;
function lookFrom(dir) {
  const { yaw, pitch } = yawPitchOf(THREE, dir);
  // start from the same view in the plain range (the orbit has no pole, so it may be past one)
  const { yaw: y0, pitch: p0 } = yawPitchOf(THREE, offsetOf(THREE, orbit.yaw, orbit.pitch));
  const dy = Math.atan2(Math.sin(yaw - y0), Math.cos(yaw - y0));   // the short way round
  viewTween = { y0, p0, dy, dp: pitch - p0, t0: performance.now() };
}
function stepViewTween() {
  if (!viewTween) return;
  const t = Math.min(1, (performance.now() - viewTween.t0) / 250), k = t * t * (3 - 2 * t);
  orbit.yaw = viewTween.y0 + viewTween.dy * k; orbit.pitch = viewTween.p0 + viewTween.dp * k;
  if (t === 1) { viewTween = null; commit(); }
}
// Reference planes (Front / Top / Right on and off, and your own), next to Section (planes.js).
let pickPlane = null;   // set while a new plane waits for its face
function endPickPlane() { pickPlane = null; renderer.domElement.classList.remove('picking'); measure.showFace(null); }
const planes = createPlanes({
  THREE, scene, getSubject: () => subject,
  // the bodies where they are now (dragged, exploded): their own boxes, not their overlays
  getBox: () => { if (!bbox) return null; const b = new THREE.Box3(); for (const m of model.children) { m.updateMatrixWorld(); if (m.geometry.boundingBox) b.union(boxNow(m)); } return b.isEmpty() ? bbox : b; },
  pickFace: (done) => {
    setMeasure(false); const t = $('[data-tool].on')?.dataset.tool; if (t) markup.setTool(t);   // the click is the plane's: no tool in the way
    pickPlane = done; renderer.domElement.classList.add('picking'); say('click a face for the new plane · Esc cancels');
  },
  onChange: () => { paintPlaneRows(); commit(); },   // the feature tree's Planes follow; every change (a move, a rename, a delete) is a ⌘Z step
});
const planesRow = Object.assign(document.createElement('div'), { className: 'hud-row' });   // Planes and Add an image, one line under Section
$('#sectAxis').after(planesRow);
planesRow.append(planes.el);
// ADD AN IMAGE, beside the planes: choose a PNG or JPEG, then click a face (drag to size it). It is the markup's IMAGE tool.
const imageBtn = Object.assign(document.createElement('button'), { className: 'ghost add-image', textContent: 'Add an image', title: 'Put a PNG or JPEG on a surface: choose it, then click a face (drag to size it)' });
imageBtn.dataset.tool = 'image';
imageBtn.addEventListener('click', () => markup.setTool('image'));
const imageBox = Object.assign(document.createElement('span'), { className: 'sect' });   // the Planes box's size and line
imageBox.append(imageBtn);
planesRow.append(imageBox);
const viewCube = createViewCube({ THREE, container: viewport, getCamera: () => camera, onView: lookFrom, onFit: () => { fit(); commit(); } });
// Lower right: the view cube, and the section bar under it.
const hudBR = Object.assign(document.createElement('div'), { className: 'hud hud-br' });
viewport.append(hudBR);
hudBR.append(viewCube.el, $('#sectAxis'));
// Over the view cube: a tip of the day (tips.js), until every tip has been shown; then the box is gone until a release
// adds tips. A click takes the next tip. The footer's Tips button turns the box off, kept with the view preferences;
// off and on again, once all have been shown, starts them over. What has been shown is each person's own (TIPS_KEY).
const hint = Object.assign(document.createElement('div'), { className: 'hint' });
hudBR.prepend(hint);
const TIPS_KEY = 'cadgang-tips';
function hintShow(next = false, again = false) {
  hint.hidden = true;
  if (!ui.tips) return;
  let was = {};
  try { was = (!again && JSON.parse(localStorage.getItem(TIPS_KEY))) || {}; } catch {}   // read each time: another window may have shown some
  const here = TIPS.filter((t) => [...t.matchAll(/\{([^}]+)\}/g)].every((m) => CMDS.some((c) => c.label === m[1])));   // not a tip about a command this page lacks (the hosted copy has no Bambu Studio)
  const { tip, state } = pickTip(was, Math.floor(Date.now() / 864e5), next, here);
  try { localStorage.setItem(TIPS_KEY, JSON.stringify(state)); } catch {}
  if (!tip) return;
  hint.hidden = false;
  hint.textContent = tip.replace(/\{([^}]+)\}/g, (_, l) => { const c = CMDS.find((c) => c.label === l); return c?.key ? keyLabel(c) : `${l} (no key)`; });
}
hint.addEventListener('click', () => hintShow(true));
ui.tips = true;
function setTips(on) { ui.tips = on; $('#tipsBtn').classList.toggle('on', on); hint.hidden = true; }   // hintShow fills it
$('#tipsBtn').addEventListener('click', () => {
  setTips(!ui.tips);
  hintShow(); if (ui.tips && hint.hidden) hintShow(false, true);   // all shown already: from the first again
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(PREFS_KEY)), tips: ui.tips })); } catch {}
});
// another tab clicked the tip away or turned Tips off: the same here
window.addEventListener('storage', (e) => {
  if (e.key !== PREFS_KEY && e.key !== TIPS_KEY) return;
  if (e.key === PREFS_KEY) try { const v = JSON.parse(e.newValue)?.tips; if (typeof v === 'boolean' && v !== ui.tips) setTips(v); } catch {}
  if (e.key === PREFS_KEY) try { const v = JSON.parse(e.newValue)?.budget; if (typeof v === 'boolean') setBudget(v, false); } catch {}
  hintShow();
});
// For scale: a quarter, a tennis ball, a sheet of looseleaf or a basketball beside the model, above Fit.
// note: a build volume the model does not fit. An error note never fades on its own, so it is cleared the moment the model fits again
let volumeNote = '';
const scaleRef = createScaleRef({ THREE, scene, getBox: () => bbox, onChange: (note = '') => { rerender(); if (note !== volumeNote) { volumeNote = note; say(note, !!note); } } });
viewCube.side.prepend(scaleRef.el);

// COMPARE WITH… (web/compare.js): another revision of this file drawn over it, and the list of what changed.
const compare = createCompare({ THREE, scene, model, panel: $('#compare'), rot, orbit, edgeMaterial, read: readParts, pick: () => $('#fileInput').click(), fit, say, fmtLen,
  showModel: (on) => { model.visible = on; edges.visible = on && (ui.edges || ui.wire); }, clip: () => (section.axis && bbox ? [section.plane] : []), edgesOn: () => ui.edges || ui.wire,
  label: (m) => nameOf(m), fileName: () => $('#fileName').textContent, render: { get on() { return rt.on; }, set: (on) => setRender(on) } });

// THE TRIAD (Q, or Triad on the selection bar): SolidWorks' move triad on the selected parts. An arrow
// slides them along x, y or z, a ring turns them about it (⇧: grid steps, 15° steps). Each part keeps it as
// its placement (saved, undone with ⌘Z); Reset move puts the selected parts back.
const TRIAD_KEY = 'cadgang.triad';
let triadOn = false;
try { triadOn = localStorage.getItem(TRIAD_KEY) === '1'; } catch {}
const triad = createTriad({ THREE, scene, getCamera: () => camera, canvas: renderer.domElement });
for (const t of document.querySelectorAll('.triad-toggle')) t.classList.toggle('on', triadOn);   // its button on the selection bar
function setTriad(on) {
  triadOn = on;
  try { localStorage.setItem(TRIAD_KEY, on ? '1' : '0'); } catch {}
  for (const b of document.querySelectorAll('.triad-toggle')) b.classList.toggle('on', on);
  if (on && !selected.size) say('triad on: select a part to move it');
}
/** Each frame: on the selection's centre while it is on and something is selected. */
function updateTriad() {
  const ms = triadOn && !ui.flat ? sel().filter((m) => m.isMesh && m.visible) : [];
  if (!ms.length) {   // no parts: on the selected plane of your own (Front, Top and Right have no pose: they stay put)
    const pose = !ui.flat && planes.pose(planes.selected);   // a selected plane always takes the triad: there is nothing else to do with it
    if (!pose) { triad.place(null); return; }
    if (!drag?.triad) triad.place(pose.point);
    triad.frame(); return;
  }
  if (!drag?.triad) {   // held still while it is dragged: the drag reads against where it was pressed
    const b = new THREE.Box3();
    for (const m of ms) b.union(boxNow(m));
    triad.place(b.getCenter(new THREE.Vector3()));
  }
  triad.frame();
}
function dragTriad(e, t) {
  if (t.kind === 'plane') {   // a square: the selection slides in that plane, wherever the pointer takes it
    const now = triad.on(e, t.origin, t.axis);
    if (!now) return;
    const d = now.clone().sub(t.from);
    if (e.shiftKey && gridStep) d.set(...d.toArray().map((v) => Math.round(v / gridStep) * gridStep));
    if (t.plane) planes.place(t.plane.id, { ...t.plane.start, point: t.plane.start.point.clone().add(d) });
    else { const T = new THREE.Matrix4().makeTranslation(d.x, d.y, d.z); t.bodies.forEach((m, i) => setPlaceMatrix(m, T.clone().multiply(t.starts[i]))); applyExplode(); }
    triad.group.position.copy(t.origin).add(d);
    say(`moved ${fmtLen(d.length())} in ${t.key}`);
    return;
  }
  if (t.kind === 'move') {
    const now = triad.along(e, t.origin, t.axis);
    if (now == null) return;
    let d = now - t.from;
    if (e.shiftKey && gridStep) d = Math.round(d / gridStep) * gridStep;
    if (t.plane) planes.place(t.plane.id, { ...t.plane.start, point: t.plane.start.point.clone().addScaledVector(t.axis, d) });   // the plane slides
    else { const T = new THREE.Matrix4().makeTranslation(t.axis.x * d, t.axis.y * d, t.axis.z * d); t.bodies.forEach((m, i) => setPlaceMatrix(m, T.clone().multiply(t.starts[i]))); }
    triad.group.position.copy(t.origin).addScaledVector(t.axis, d);
    say(`moved ${fmtLen(d)} along ${t.key}`);
  } else {
    const now = triad.angle(e, t.origin, t.axis, t.ref);
    if (now == null) return;
    let a = now - t.from;
    a = Math.atan2(Math.sin(a), Math.cos(a));   // the short way round
    t.total = (t.total ?? 0) + (a - (t.last ?? 0)); t.last = a;
    let turn = t.total;
    if (e.shiftKey) turn = Math.round(turn / (Math.PI / 12)) * (Math.PI / 12);
    const Rq = new THREE.Quaternion().setFromAxisAngle(t.axis, turn);
    if (t.plane) planes.place(t.plane.id, { point: t.plane.start.point, normal: t.plane.start.normal.clone().applyQuaternion(Rq), up: t.plane.start.up?.clone().applyQuaternion(Rq) ?? null });   // the plane turns about its centre
    else t.bodies.forEach((m, i) => {   // about the triad's centre, in the part's own (unexploded) frame
      const pr = t.origin.clone().sub(m.userData.exPos ?? new THREE.Vector3());
      const M = new THREE.Matrix4().makeTranslation(pr.x, pr.y, pr.z).multiply(new THREE.Matrix4().makeRotationFromQuaternion(Rq)).multiply(new THREE.Matrix4().makeTranslation(-pr.x, -pr.y, -pr.z));
      setPlaceMatrix(m, M.multiply(t.starts[i]));
    });
    say(`turned ${(turn * 180 / Math.PI).toFixed(1)}° about ${t.key}`);
  }
  if (!t.plane) applyExplode();
}
function resetPlacement() {
  const ms = sel().filter((m) => m.userData.place);
  if (!ms.length) return say('the selected parts are where the file put them');
  for (const m of ms) m.userData.place = undefined;
  applyExplode(); commit();
  say(`${ms.length} part${ms.length === 1 ? '' : 's'} back where the file put ${ms.length === 1 ? 'it' : 'them'}`);
}

// INTERACTION BUDGET (budget.js): a model this Mac turns slowly loses its edge overlay and draws one device pixel per
// CSS pixel while the camera moves, and is drawn in full a moment after it stops. WIRE keeps its edges: they are the
// picture. The Metal and WebGL renders pace themselves. Fast orbit in the right-click menu turns it off, per person.
ui.budget = true;
const budget = Object.assign(orbitBudget(), { light: false, pos: new THREE.Vector3(), quat: new THREE.Quaternion(), proj: new THREE.Matrix4() });
function interactionBudget() {
  const moving = !(camera.position.equals(budget.pos) && camera.quaternion.equals(budget.quat) && camera.projectionMatrix.equals(budget.proj));
  budget.pos.copy(camera.position); budget.quat.copy(camera.quaternion); budget.proj.copy(camera.projectionMatrix);
  const light = budget.frame(performance.now(), moving) && ui.budget && !rt.on;
  if (light === budget.light) return;
  budget.light = light;
  edges.visible = model.visible && ((ui.edges && !light) || ui.wire);   // COMPARE hides the model, and its edges with it
  renderer.setPixelRatio(light ? 1 : Math.min(window.devicePixelRatio, 2));
}
function setBudget(on, keep = true) {
  ui.budget = on;
  if (keep) try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(PREFS_KEY)), budget: on })); } catch {}
}

// MATERIALS needs something for metal and glass to reflect in the live view: a soft studio room.
let roomEnv = null;
function frame() {
  resize();
  if (!(rt.on && rt.pt)) {   // the WebGL path tracer owns the environment while it runs
    const env = ui.look === 'materials' ? (roomEnv ??= new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture) : null;
    if (scene.environment !== env) {
      scene.environment = env;
      ambient.intensity = env ? 0 : 1.15; hemi.intensity = env ? 0 : 0.6;   // the room is the ambient light under MATERIALS; both washed plastic out
    }
  }
  stepViewTween();
  planes.follow();
  applyCamera();
  interactionBudget();
  updateSilhouettes();
  updateTriad();
  compare.frame();
  // The ground goes as soon as it would hide the model: seen from under it (camera below it, or an ortho view
  // looking up, whose rays start below it). The grid, and the WebGL render's floor; the Metal render drops its own.
  const above = (z) => (ui.ortho ? camera.getWorldDirection(new THREE.Vector3()).z < 0 : camera.position.z >= z);
  if (grid) grid.visible = ui.grid && above(grid.position.z);
  if (ruler) ruler.visible = ui.ruler && !!grid && above(grid.position.z);
  if (rt.on && !NATIVE && rt.floor && rt.floor.visible !== (ui.ground !== 'none' && above(rt.floor.position.z))) { rt.floor.visible = !rt.floor.visible; syncRender(); }
  // Seen from under the ground, the lights come from under it too (mirrored in it), so the bottom is the lit side.
  const under = !!grid && !above(grid.position.z);
  if (under !== key.position.z < 0) { key.position.z = under ? -120 : 120; fill.position.z = under ? 30 : -30; if (rt.on && !NATIVE) syncRender(); }
  if (sky.visible) { sky.position.copy(orbit.target); sky.scale.setScalar(orbit.dist * 50); sky.material.uniforms.center.value.copy(orbit.target); }
  if (rt.on && NATIVE) nativeCam(); else if (rt.pt && rt.on) renderSample(); else renderer.render(scene, camera);
  viewCube.hidden = !bbox || ui.flat;
  viewCube.render();
  measure.projectLabels();
  markup.projectLabels();
}
(function loop() { frame(); requestAnimationFrame(loop); })();

// The empty window: something to open, and the three (this app, Claude Code, CADgang Workshop), each with what it's for.
$('#firstOpenBtn').addEventListener('click', () => $('#fileInput').click());
const CLAUDE_CODE = 'https://claude.com/product/claude-code';
function firstOpen(h) {
  if (follow) { $('#drop .first').hidden = true; return; }   // the iPad trails the Mac: nothing to open there
  if (h.example) { $('#exampleBtn').hidden = false; $('#exampleBtn').onclick = () => window.cadgangOpen(h.example); }
  if (h.claude === 'connected') {
    $('#claudeAct').innerHTML = '<span class="ok">✓ Connected</span>';
    $('#claudeSays').textContent = 'Try: “A plywood stool, 18 in high, from a 2 × 4 ft panel.”';
  } else if (h.claude === 'no claude') {
    $('#claudeAct').innerHTML = `<a class="ghost-link" href="${CLAUDE_CODE}" target="_blank" rel="noreferrer">Get it</a>`;
  }
}

fetch('api/health').then((r) => r.json()).then((h) => {
  $('#version').textContent = 'v' + h.version;
  firstOpen(h);
  if (!h.lan || follow) return;   // the VPS has no LAN; a follower is already the iPad
  const link = `http://${h.lan}:${h.port}/view?follow`;
  $('#shareIpad').hidden = false;
  // In the Mac app the button AirDrops the link: pick the iPad, Safari opens it. Elsewhere it copies.
  $('#shareIpad').addEventListener('click', () => window.webkit?.messageHandlers?.cadgang
    ? window.webkit.messageHandlers.cadgang.postMessage({ cmd: 'airdrop', url: link })
    : navigator.clipboard.writeText(link).then(() => say(`copied ${link}`), () => say(link)));
}).catch(() => {});
// ------------------------------------------------------------------- share
// The share icon opens a menu: COPY SCREENSHOT puts a PNG of the view (markups and notes on it) on the
// clipboard, SAVE SCREENSHOT downloads it; SHARE TO WEB deploys a frozen copy of this view (meshes + view state)
// to the user's own Vercel account and copies its link (the first time, it asks for their token);
// SHARE TO IPAD is the old iPad button. A shared link (?share=<id>) opens the whole viewer from that
// view; its visitors orbit, cut, explode and mark up, but cannot open, save or share files.
const shareMenu = $('#shareMenu');
$('#shareBtn').addEventListener('click', (e) => { e.stopPropagation(); shareMenu.hidden = !shareMenu.hidden; $('#vercelForm').hidden = true; gangReset(); });
shareMenu.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => { shareMenu.hidden = true; });
const shotBlob = () => fetch(markup.snapshot()).then((r) => r.blob());
// The file's name and the time to the second, local: each picture its own file, and a folder of them sorts in the order taken.
const shotStamp = (d = new Date()) => { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`; };
const shotName = () => `${String($('#fileName').textContent || 'cadgang').replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_')}_${shotStamp()}.png`;
$('#shareShot').addEventListener('click', () => {
  shareMenu.hidden = true;
  if (!bbox) return say('open a file first', true);
  // the item is made now, with the picture still to come: Safari (and the Mac app) only let the click itself write
  navigator.clipboard.write([new ClipboardItem({ 'image/png': shotBlob() })])
    .then(() => say('screenshot copied: paste it anywhere'), (e) => say(`could not copy the screenshot (${e.message}): use Save screenshot`, true));
});
// A PNG (a data: URL) to a file. The Mac app has no downloads, so its shell asks where and writes it; a browser downloads it.
async function savePng(url, note = '') {
  const name = shotName(), shell = window.webkit?.messageHandlers?.cadgang;
  if (shell) return shell.postMessage({ cmd: 'savePng', name, png: url.split(',')[1] });   // the shell says what it saved (cadgangSaved)
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(await (await fetch(url)).blob()), download: name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  say(`saved ${name}${note ? ` (${note})` : ''}`);
}
window.cadgangSaved = (path) => say(`saved ${path}`);
// CAPTURE (⇧C): the 3D view as it is drawn now (grid, markups and notes if they are on) with none of the buttons or
// panels, the size of the whole window, saved straight to the Desktop. The view fills the window for one frame that
// is never painted, is drawn and read at that size, and goes back. The picture then flies off to the corner: it is saved.
// ponytail: with Render on in a browser (the WebGL path tracer) this is still the plain shaded view.
function capture() {
  if (!bbox) return say('open a file first', true);
  // Render on, in the Mac app: the ray-traced picture is drawn by the shell under the page, so the shell hands it over
  // (cadgangRenderShot), traced again at the size of the window.
  // It gathers as many samples as the screen has (a converged picture: thousands, the better part of a minute), so a bar says how far it is.
  if (rt.on && NATIVE) {
    if (shooting) return say('still capturing the render…');
    shooting = true; window.cadgangRenderShotProgress(0, 1);
    return window.webkit.messageHandlers.cadgang.postMessage({ cmd: 'renderShot' });
  }
  viewport.classList.add('capture'); frame();
  let url, size; try { url = markup.snapshot(); size = `${renderer.domElement.width} × ${renderer.domElement.height}`; } finally { viewport.classList.remove('capture'); frame(); }
  saveCapture(url, size);
}
let shooting = false;
// SAVE REVIEW REPORT: one HTML file on the Desktop with the view as it is drawn now and, under it, every note: what it
// says, the part it is on, when it was written and whether Claude has done it. A file to mail to whoever was not in the room.
// ponytail: one picture of the whole view, not one per note; frame each note's own view when a review needs close-ups.
async function saveReport() {
  if (!bbox) return say('open a file first', true);
  viewport.classList.add('capture'); frame();
  let png; try { png = markup.snapshot(); } finally { viewport.classList.remove('capture'); frame(); }
  const notes = markup.items.filter((i) => i.text).map((i) => ({ text: i.text, on: i.body ? labelOfKey(i.body) : '', at: i.at ? new Date(i.at).toLocaleString() : '', status: i.done ? 'done' : i.working ? 'with Claude' : 'open' }));
  const name = shotName().replace(/\.png$/, '_review.html');
  const html = reviewReport({ title: $('#fileName').textContent || 'cadgang', when: new Date().toLocaleString(), png, notes, drawn: markup.items.length - notes.length });
  if (follow || window.cadgangServerless) {   // no Mac of the viewer's own behind this page: a download
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([html], { type: 'text/html' })), download: name });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    return say(`saved ${name}`);
  }
  try {
    const r = await fetch(`api/view/capture?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'text/html' }, body: html });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    say(`saved to Desktop: ${d.name} (${notes.length} ${notes.length === 1 ? 'note' : 'notes'})`);
  } catch (e) { say(`report not saved: ${e.message}`, true); }
}
window.cadgangRenderShotProgress = (n, want) => {
  const el = $('#progress');
  el.hidden = false; el.classList.remove('guess'); el.querySelector('.track > div').style.width = `${100 * n / want}%`;
  el.querySelector('span').textContent = n ? `capturing the render: ${n} of ${want} samples` : 'capturing the render…';
};
window.cadgangRenderShot = (b64, w, h) => {
  shooting = false; progressEnd();
  b64 ? saveCapture(`data:image/png;base64,${b64}`, `${w} × ${h}`) : say('the render is not up yet: try again in a moment', true);
};
async function saveCapture(url, size) {
  if (follow || window.cadgangServerless) return savePng(url, size);   // no Mac of the viewer's own behind this page: a download
  try {
    const r = await fetch(`api/view/capture?name=${encodeURIComponent(shotName())}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: await (await fetch(url)).blob() });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    say(`saved to Desktop: ${d.name} (${size})`);
    captured(url, d.name);
  } catch (e) { say(`capture not saved: ${e.message}`, true); }
}
/** The picture just saved shrinks away to the top right corner, and a note names the file. */
function captured(url, name) {
  const img = Object.assign(new Image(), { src: url, className: 'captured' });
  const note = Object.assign(document.createElement('div'), { className: 'captured-note', textContent: `Saved to Desktop · ${name}` });
  document.body.append(img, note);
  const at = 'translate(41vw, -41vh) scale(0.16)';
  img.animate([{ transform: 'none' }, { transform: at, offset: 0.4 }, { transform: at, opacity: 1, offset: 0.85 }, { transform: at, opacity: 0 }],
    { duration: 1600, easing: 'cubic-bezier(.3,.7,.2,1)' }).finished.finally(() => img.remove());
  note.animate([{ opacity: 0 }, { opacity: 1, offset: 0.15 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }], { duration: 2600 }).finished.finally(() => note.remove());
}
$('#captureBtn').addEventListener('click', capture);
$('#shareShotSave').addEventListener('click', async () => {
  shareMenu.hidden = true;
  if (!bbox) return say('open a file first', true);
  savePng(markup.snapshot());
});
$('#shareWeb').addEventListener('click', async () => {
  if (!sources.length) return say('open a file first', true);
  const has = await api('/share/vercel').then((d) => d.token, () => false);
  if (!has) { $('#vercelForm').hidden = false; return $('#vercelToken').focus(); }
  shareWeb();
});
$('#vercelForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/share/vercel', { method: 'PUT', body: { token: $('#vercelToken').value } }); }
  catch (err) { return say(err.message, true); }
  $('#vercelToken').value = ''; $('#vercelForm').hidden = true;
  shareWeb();
});
// Post to gang: the file on screen and a picture of the view, to the user's projects on cadgang.com (src/server/gang.js).
// The item only shows once cadgang.com's Start has saved a token on this Mac, so it is there for the gang and nobody else.
let gang = { on: false, projects: [] }, gangShot = '', gangUrl = '';
const NEW_PROJECT = '';
function gangReset() {
  for (const id of ['#gangForm', '#gangDone']) $(id).hidden = true;
  shareMenu.classList.remove('gang-open');
  $('#shareGang').hidden = !gang.on;
  if (!shareMenu.hidden && !window.cadgangServerless) api('/gang').then((d) => { gang = { projects: [], ...d }; $('#shareGang').hidden = !gang.on || !$('#gangForm').hidden || !$('#gangDone').hidden; }, () => {});
}
function gangPanel(which) {   // the menu's items give way to the panel
  shareMenu.classList.add('gang-open');   // a class, not each button's hidden: Share to iPad's own hidden state is kept
  $('#gangForm').hidden = which !== 'form'; $('#gangDone').hidden = which !== 'done';
}
function gangPick() {
  const p = gang.projects.find((x) => x.slug === $('#gangProject').value);
  $('#gangTitleWrap').hidden = !!p; $('#gangLabelWrap').hidden = !p;
  $('#gangLabel').value = p ? p.next : '';
}
$('#shareGang').addEventListener('click', () => {
  if (!sources.length) { shareMenu.hidden = true; return say('open a file first', true); }
  if (!subject.split('|').every((p) => p.startsWith('/'))) { shareMenu.hidden = true; return say('Post to gang sends a file from disk: open it with ⌘O or from Finder', true); }
  if (gang.error) { shareMenu.hidden = true; return say(gang.error, true); }
  const sel = $('#gangProject');
  sel.replaceChildren(...gang.projects.map((p) => new Option(p.title, p.slug)), new Option('New project', NEW_PROJECT));
  sel.value = gang.projects[0]?.slug ?? NEW_PROJECT;
  const names = subject.split('|').map((p) => p.split('/').pop());
  $('#gangFile').textContent = names.join(', ');
  $('#gangTitle').value = names[0].replace(/\.[^.]+$/, '');
  $('#gangNote').value = '';
  gangShot = markup.snapshot(); $('#gangPic').src = gangShot;
  gangPick(); gangPanel('form');
  (sel.value ? $('#gangNote') : $('#gangTitle')).focus();
});
$('#gangProject').addEventListener('change', gangPick);
$('#gangClose').addEventListener('click', () => { shareMenu.hidden = true; });
$('#gangDoneClose').addEventListener('click', () => { shareMenu.hidden = true; });
$('#gangForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const slug = $('#gangProject').value, btn = $('#gangPost');
  if (!slug && !$('#gangTitle').value.trim()) return $('#gangTitle').focus();
  btn.disabled = true; btn.textContent = 'Posting…';
  try {
    const d = await api('/gang', { method: 'POST', body: { subject, png: gangShot.split(',')[1], slug: slug || undefined, title: $('#gangTitle').value, label: slug ? $('#gangLabel').value : undefined, note: $('#gangNote').value } });
    const name = slug ? $('#gangProject').selectedOptions[0].textContent : $('#gangTitle').value.trim();
    gangUrl = d.url;
    $('#gangPosted').textContent = `Posted ${name} ${(slug && $('#gangLabel').value.trim()) || `v${d.n}`}.`;
    $('#gangLink').textContent = d.url.replace(/^https?:\/\//, '');
    gangPanel('done');
  } catch (err) { say(`not posted: ${err.message}`, true); }
  finally { btn.disabled = false; btn.textContent = 'Post'; }
});
$('#gangCopy').addEventListener('click', () => { copyText(gangUrl); say('link copied'); });
$('#gangOpen').addEventListener('click', () => { window.open(gangUrl, '_blank'); shareMenu.hidden = true; });
async function shareWeb() {
  shareMenu.hidden = true;
  progressStart('vercel-share', 'sharing to Vercel…');   // the bar runs on the clock against the last share's time
  const t0 = performance.now();
  try {
    const res = await fetch('api/view/share', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: packBundle({ parts: model.children.length, preview: await previewCard() }) });
    const d = await res.json();
    if (res.status === 401) await api('/share/vercel', { method: 'PUT', body: { token: '' } }).catch(() => {});   // a revoked token asks again next time
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    progressEnd('vercel-share', performance.now() - t0);
    copyText(d.url);
    $('#shareLink').href = $('#shareLink').textContent = d.url;
    $('#shareDialog').showModal();
  } catch (e) { progressEnd(); say(`share failed: ${e.message}`, true); }
}
// The link's preview card picture: the view as it is (markups and notes too), cropped to 1200×630.
async function previewCard() {
  const img = new Image();
  img.src = markup.snapshot();
  await img.decode();
  const c = Object.assign(document.createElement('canvas'), { width: 1200, height: 630 });
  const k = Math.max(c.width / img.width, c.height / img.height);
  c.getContext('2d').drawImage(img, (c.width - img.width * k) / 2, (c.height - img.height * k) / 2, img.width * k, img.height * k);
  return c.toDataURL('image/jpeg', 0.85);
}
function copyText(text) {
  const shell = window.webkit?.messageHandlers?.cadgang;
  if (shell) shell.postMessage({ cmd: 'copy', text });
  else navigator.clipboard.writeText(text).catch(() => {});
}
$('#shareCopy').addEventListener('click', () => { copyText($('#shareLink').href); say('link copied'); });
// A bundle is u32 header length, header JSON, then each source file's bytes: what Share to web uploads
// and what a .cadgang project file holds. The header carries the view state (snap()), camera, theme and
// materials, so unpacking it puts back everything the page was showing.
function packBundle(extra = {}) {
  const bytes = sources.map((f) => (f.cad ? flatCad(f.buffer) : f.buffer));   // a repeated part written out in full: the layout every version of the page reads
  const head = new TextEncoder().encode(JSON.stringify({
    name: $('#fileName').textContent, files: sources.map((f, i) => ({ name: f.name, cad: f.cad, bytes: bytes[i].byteLength, ...(f.place && { place: f.place }) })),
    state: snap(), camera: { yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist, target: orbit.target.toArray() },
    theme: document.documentElement.dataset.bg, ground: ui.ground, light: ui.light, materials: model.children.map((m) => materialOf(m)), subMaterials: model.children.map((m) => m.userData.groups?.map((g) => pickedMaterial(m, g) ?? null) ?? null), ...extra,
  }));
  return new Blob([new Uint8Array(new Uint32Array([head.length]).buffer), head, ...bytes]);
}
let fromBundle = false;
async function loadBundle(buf, { markupFromServer = false } = {}) {
  const n = new DataView(buf).getUint32(0, true);
  if (!n || n > buf.byteLength - 4) throw new Error('not a CADgang file');
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
  if (!Array.isArray(head.files) || typeof head.state !== 'string') throw new Error('not a CADgang file');
  clearModel();
  displayFor = null;   // the file's state goes in first (below), and it is not this Mac's to keep until loadDisplay has had its say
  let off = 4 + n;
  for (const f of head.files) {
    const part = buf.slice(off, off + f.bytes); off += f.bytes;
    const parts = f.cad ? parseCad(part) : await parseMesh(f.name.toLowerCase().split('.').pop(), part, f.name);
    sources.push({ name: f.name, cad: f.cad, buffer: part, ...(f.place && { place: f.place }) });
    if (f.place) for (const p of parts) placePart(p, f.place);
    addParts(parts, f.name);
  }
  progressEnd();
  fromBundle = true;
  try { finishLoad(head.name, 0); } finally { fromBundle = false; }
  model.children.forEach((m, i) => head.materials?.[i] && pickMaterial(m, head.materials[i]));
  model.children.forEach((m, i) => m.userData.groups?.forEach((g, j) => head.subMaterials?.[i]?.[j] && pickMaterial(m, head.subMaterials[i][j], g)));   // each finish's own, after its body's (which clears them)
  const st = JSON.parse(head.state);
  if (markupFromServer) {
    const marks = await api(`/markup?subject=${encodeURIComponent(subject)}`).then((d) => d.markups).catch(() => null);
    if (Array.isArray(marks) && (marks.length || window.cadgangServerless)) st.markup = marks;   // on Vercel, erasing every mark sticks too   // later visitors' marks, not just the ones it was shared with
  }
  apply(JSON.stringify(st)); commit();
  if (!markupFromServer) markupChanged(markup.items);
  if (st.joints === undefined) loadJoints();   // a file saved before joints or names existed: what the server kept for it stands
  if (st.names === undefined) loadNames();   // the file's markups replace whatever the server kept for this subject
  applyTheme(head.theme); applyPrefs({ ground: head.ground, light: head.light });
  loadDisplay();   // what this Mac last showed the file with wins over what it was saved with
  window.cadgangCamera(head.camera);
  return head;
}

// ----------------------------------------------------------------- projects (.cadgang)
// Save writes the bundle: the Mac app asks its Save panel for a path and the server writes it; a plain
// browser downloads it. Open reads it back through the same door as any model (picker, drop, Finder).
let projectPath = '';   // where this window's project was last saved or opened (Mac app / local), so ⌘S saves in place
const projectName = () => ($('#fileName').textContent || 'project').replace(/\.[^.]+$/, '') + '.cadgang';
function saveProject(asNew = false) {
  document.activeElement?.blur?.();   // a field still being typed in commits first (its change event fires on blur)
  if (document.documentElement.classList.contains('shared')) return;   // a shared link has no Save
  if (!sources.length) return say('open a file first', true);
  const shell = window.webkit?.messageHandlers?.cadgang;
  if (shell) {
    if (projectPath && !asNew) return writeProject(projectPath);
    shell.postMessage({ cmd: 'saveProject', name: projectName(), dir: projectPath.replace(/\/[^/]*$/, '') });
  } else {
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(packBundle({ format: 'cadgang', version: 1 })), download: projectName() });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    say(`saved ${a.download}`);
  }
}
async function writeProject(p) {
  say('saving…');
  try {
    const res = await fetch(`api/view/project?path=${encodeURIComponent(p)}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: packBundle({ format: 'cadgang', version: 1 }) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    projectPath = p;
    say(`saved ${p.split('/').pop()}`);
  } catch (e) { say(`save failed: ${e.message}`, true); }
}
window.cadgangSaveTo = (p) => { if (p) writeProject(p); };   // the shell's Save panel answers here
async function openProject(buffer, name, path = '') {
  say(`loading ${name}…`); progressStart(name);
  try {
    notLive();
    subject = path || `project:${name}`;   // markups come from the file itself
    announce(); renderTabs(); syncCellsPane();
    await loadBundle(buffer);
    projectPath = path;
    if (path && !follow) window.history.replaceState(null, '', `${location.pathname}?open=${encodeURIComponent(path)}`);
    document.title = `${name} · CADgang`;
    say(`opened ${name}`);
  } catch (e) { progressEnd(); loadFailed(name, e); }
}
$('#saveBtn').addEventListener('click', () => saveProject());
window.cadgangSave = saveProject;   // the shell's File menu

// A Vercel share keeps its bundle gzipped in parts (Vercel's 100 MB file limit): share.json says how many.
async function vercelBundle() {
  const { parts } = await fetch('share.json').then((r) => r.json());
  const blobs = await Promise.all(Array.from({ length: parts }, (_, i) => fetchBuffer(`share.${i}.bin`)));
  return new Response(new Blob(blobs).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}
async function openShare(id) {
  document.documentElement.classList.add('shared');
  say('loading shared view…'); progressStart('share');
  try {
    const buf = window.cadgangServerless ? await vercelBundle() : await fetchBuffer(`api/view/share/${encodeURIComponent(id)}`);
    subject = `share:${id}`;   // markups attach to the link: everyone who opens it sees the same ones
    const head = await loadBundle(buf, { markupFromServer: true });
    document.title = `${head.name} · CADgang`;
  } catch (e) { progressEnd(); loadFailed('shared view', e); }
}
// For headless drives: the scene objects behind the page.
window.__view = { compare, fitNames, get triad() { return triad; }, updateTriad: () => updateTriad(), selected, selectBodies, bodiesInWindow, model, section, orbit, ui, measure, rt, THREE, planes, get joints() { return joints; }, get poses() { return poses; }, jointLinks, get limitHandles() { return limitHandles; }, addJoint, setJointValue, faceAxis, partAt, faceAt, startPickAxis, applyExplode, get camera() { return camera; },
  project: (x, y, z) => { const r = renderer.domElement.getBoundingClientRect(), v = new THREE.Vector3(x, y, z).project(camera); return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height }; } };
// Files queued by the shell before the page was ready.
if (window.cadgangPending?.length) window.cadgangOpen(window.cadgangPending);
// ?open=/abs/a.step|/abs/b.stl — the same local-path door, for the shell and for headless tests.
// ?section=z:0.3, ?explode=0.4, ?look=materials and ?render set the tools once the file is in (a pushed view, a test harness).
const params = new URLSearchParams(location.search);
if (params.get('share')) openShare(params.get('share'));
const openArg = params.get('open');
if (follow) fetch('api/view/tabs').then((r) => r.json()).then((d) => { setTabs(d.tabs || []); if (!d.tabs?.length) return fetch('api/view/screen').then((r) => r.json()).then((s) => followTo(s.screen?.subject)); }).catch(() => {});
if (openArg) window.cadgangOpen(openArg.split('|')).then(() => {
  const note = params.get('note');   // what the Cut file button laid out: panel, plywood, bit, parts. The footer is narrow; the Mac window's title has room
  if (note) { say(note, false, true); document.title = `CADgang · ${$('#fileName').textContent} · ${note}`; }
  const sec = params.get('section')?.match(/^([xyz]):([\d.]+)$/);
  if (sec) { $('#sectPos').value = Math.round(parseFloat(sec[2]) * 1000); setSectionAxis(sec[1]); }
  const ex = parseFloat(params.get('explode'));
  if (ex > 0) { $('#explode').value = Math.round(ex * 100); applyExplode(); }
  const look = params.get('look');
  if (look in PRESETS) { $('#look').value = look; $('#look').dispatchEvent(new Event('change')); }
  if (params.has('render')) setRender(true);
});

// ------------------------------------------------------------- commands
// One table drives the hotkeys, the right-click menu and the hover tips.

const CMDS = [
  { key: 'f', label: 'Fit', run: fit, btn: '.viewcube-fit' },   // the button beside the view cube
  { label: 'Edges', run: () => toggle('edges', '#edgesBtn'), btn: '#edgesBtn', on: () => ui.edges },
  { key: 'w', label: 'Wireframe', run: () => toggle('wire', '#wireBtn'), btn: '#wireBtn', on: () => ui.wire },
  { key: 'g', label: 'Grid', run: () => toggle('grid', '#gridBtn'), btn: '#gridBtn', on: () => ui.grid },
  { key: 'g', shift: true, label: 'Ruler', run: () => toggle('ruler', '#rulerBtn'), btn: '#rulerBtn', on: () => ui.ruler },
  { label: 'Tips', run: () => $('#tipsBtn').click(), btn: '#tipsBtn', on: () => ui.tips },
  { label: 'Fast orbit', run: () => { setBudget(!ui.budget); say(ui.budget ? 'fast orbit on: a model that turns slowly is drawn lighter while it moves' : 'fast orbit off: every frame is drawn in full'); }, on: () => ui.budget },
  { key: 'c', label: 'Color parts', run: () => toggle('color', '#colorBtn'), btn: '#colorBtn', on: () => ui.color },
  { key: 'k', label: 'Render (global illumination)', run: () => setRender(!rt.on), btn: '#renderBtn', on: () => rt.on },
  { key: 'o', label: 'Orthographic', run: () => setOrtho(!ui.ortho), btn: '#orthoBtn', on: () => ui.ortho },
  { key: 'f', shift: true, label: 'Full scale (1:1)', run: fullScale, btn: '#fullBtn', on: isFull },
  { key: 'l', label: 'Next look', btn: '#look', run: () => { const s = $('#look'); s.selectedIndex = (s.selectedIndex + 1) % s.options.length; s.dispatchEvent(new Event('change', { bubbles: true })); } },
  { key: 'c', shift: true, label: 'Capture to Desktop', run: capture, btn: '#captureBtn' },
  { label: 'Save review report', run: saveReport },
  { key: 'm', label: 'Measure', run: () => setMeasure(!measure.on), btn: '#measureBtn', on: () => measure.on },
  { sep: true },
  ...BODY_CMDS.map((c) => ({ ...c, label: { h: 'Hide selected', t: 'Selected transparent', s: 'Show only selected' }[c.shift ? '' : c.key] ?? c.label })),
  { sep: true },
  { label: 'Flip drawing over', btn: '#sideBtn', run: flipDrawing },   // a flat drawing only: its button, no key (B is the pen)
  { key: '[', label: 'Turn left 90°', run: () => { orbit.yaw -= Math.PI / 2; } },
  { key: ']', label: 'Turn right 90°', run: () => { orbit.yaw += Math.PI / 2; } },
  { sep: true },
  ...['x', 'y', 'z'].map((a) => ({ key: a, label: `Section ${a.toUpperCase()}`, btn: `[data-sect="${a}"]`, run: () => callSection(section.axis === a ? '' : a), on: () => section.axis === a })),
  { key: 'i', label: 'Invert section', btn: '#sectFlip', run: () => { if (section.axis) { section.flip *= -1; updateSection(); } } },
  { sep: true },
  { key: 'j', label: 'New joint', btn: '#newJointBtn', run: () => startPickJoint() },
  { key: 'e', label: 'Joint / explode mode', btn: '[data-mode="joint"]', run: () => setMode(ui.mode === 'joint' ? 'explode' : 'joint'), on: () => ui.mode === 'joint' },
  { key: 'v', label: 'Explode direction of the part under the mouse (or the one selected)', run: () => {
    const m = hovered ?? (selected.size === 1 ? [...selected][0] : null);
    if (m?.isMesh) startPickAxis(m); else say('point at a part, or select one, then press V');
  } },
  { key: '0', label: 'Explode all / none', btn: '#explode', run: () => setExplode(ui.mode !== 'joint' && +$('#explode').value ? 0 : 100), on: () => +$('#explode').value > 0 },
  { key: '=', label: 'Explode more', run: () => setExplode(+$('#explode').value + 10) },
  { key: '-', label: 'Explode less', run: () => setExplode(+$('#explode').value - 10) },
  { key: 'ArrowRight', hold: true, label: 'Nudge explode out (hold to scrub)', run: () => scrubExplode(1) },
  { key: 'ArrowLeft', hold: true, label: 'Nudge explode in (hold to scrub)', run: () => scrubExplode(-1) },
  { key: 'h', label: 'Hide selected', run: hideSelected },
  { key: 'h', shift: true, label: 'Show all bodies', run: showAllBodies },
  { key: 'Escape', label: 'Section off', btn: '[data-sect=""]', run: () => { if (pickPlane) { endPickPlane(); say(''); return; } if (pickAxis) { endPickAxis(); return; } if (pickJoint) { endPickJoint(); return; } if (measure.on) { measure.cancel(); setMeasure(false); return; } const t = $('[data-tool].on')?.dataset.tool; if (t) { markup.setTool(t); return; } if (selected.size || planes.selected) { selectBodies([], 'set'); planes.select(null); return; } setSectionAxis(''); setMeasure(false); } },
  { sep: true },
  ...['front', 'back', 'top', 'bottom', 'right', 'left', 'iso'].map((n, i) => ({ key: String(i + 1), label: `View ${n}`, run: () => setView(String(i + 1)) })),
  { sep: true },
  // B Bezier and P pencil ('pen' is the pencil's stroke kind in saved markups, kept for old files)
  ...[['b', 'path', 'Bezier'], ['p', 'pen', 'Pencil'], ['a', 'arrow', 'Arrow'], ['n', 'note', 'Note'], ['t', 'text', 'Text', true], ['i', 'image', 'Image', true], ['r', 'erase', 'Erase']].map(([key, t, label, shift]) => ({ key, shift, label, btn: `[data-tool="${t}"]`, run: () => { markup.setTool(t); if ($('[data-tool].on')) setMeasure(false); }, on: () => $(`[data-tool="${t}"]`).classList.contains('on') })),
  { key: 'Backspace', label: 'Clear markup', btn: '[data-clear]', run: () => $('[data-clear]').click() },
  { sep: true },
  { key: 'd', label: 'Background: light / dark / dusk / dawn / night', btn: '#themeToggle', run: () => $('#themeToggle').click(), on: () => document.documentElement.dataset.bg !== 'light' },
  { key: 'o', meta: true, label: 'Open…', btn: '#openBtn', run: () => $('#fileInput').click() },
  ...(window.cadgangServerless ? [] : [{ label: 'Compare with…', run: () => compare.toggle(), on: () => compare.on }]),   // another revision of this file, over it (web/compare.js); no key of its own
  { key: 's', meta: true, label: 'Save project…', btn: '#saveBtn', run: () => saveProject() },
  { key: 's', meta: true, shift: true, label: 'Save project as…', run: () => saveProject(true) },
  { label: 'Copy parts list', run: copyPartsList },
  ...(window.cadgangServerless ? [] : [{ key: 'p', meta: true, label: 'Send selected to Bambu Studio', run: () => selected.size ? sendToSlicer([...selected]) : say('select the parts to send to Bambu Studio first', true) }]),
  { key: 'z', meta: true, label: 'Undo', run: undo },
  { key: 'z', meta: true, shift: true, label: 'Redo', run: redo },
];
const keyLabel = (c) => (c.shift ? '⇧' : '') + (c.meta ? '⌘' : '') + ({ Escape: 'Esc', Backspace: '⌫', Enter: '↵', ArrowLeft: '←', ArrowRight: '→' }[c.key] ?? c.key.toUpperCase());

// KEY REMAPS: click a hotkey in the right-click menu, then press the new one (Esc keeps it, ⌫ leaves the command
// without a key). A key another command had swaps over to it. Each person's own, kept in this Mac's localStorage.
const KEYS_KEY = 'cadgang-keys', keyOf = (c) => ({ key: c.key, shift: !!c.shift, meta: !!c.meta });
const DEFAULT_KEYS = new Map(CMDS.filter((c) => c.label).map((c) => [c.label, keyOf(c)]));
let remapping = null;   // { c, kbd } while waiting for the new key
function applyKeys() {
  let map = {};
  try { map = JSON.parse(localStorage.getItem(KEYS_KEY)) || {}; } catch {}
  for (const c of CMDS) if (DEFAULT_KEYS.has(c.label)) Object.assign(c, DEFAULT_KEYS.get(c.label), map[c.label]);
}
function remap(c, k) {
  let map = {};
  try { map = JSON.parse(localStorage.getItem(KEYS_KEY)) || {}; } catch {}
  const other = k.key && CMDS.find((d) => d !== c && d.key === k.key && !!d.shift === k.shift && !!d.meta === k.meta);
  if (other) map[other.label] = keyOf(c);
  map[c.label] = k;
  try { localStorage.setItem(KEYS_KEY, JSON.stringify(map)); } catch {}
  applyKeys(); paintTips();
  say(`${c.label}: ${c.key ? keyLabel(c) : 'no key'}${other ? ` · ${other.label}: ${other.key ? keyLabel(other) : 'no key'}` : ''}`);
}
function resetKeys() { try { localStorage.removeItem(KEYS_KEY); } catch {} applyKeys(); paintTips(); say('hotkeys back to the defaults'); }
CMDS.push({ sep: true }, { label: 'Reset hotkeys', run: resetKeys });
applyKeys();
window.addEventListener('storage', (e) => { if (e.key === KEYS_KEY) { applyKeys(); paintTips(); } });   // remapped in another tab

window.addEventListener('keydown', (e) => {
  if (remapping) {
    if (['Shift', 'Meta', 'Control', 'Alt'].includes(e.key)) return;
    e.preventDefault(); e.stopPropagation();
    const { c } = remapping; remapping = null; hideMenu();
    if (e.key === 'Escape') return;
    remap(c, e.key === 'Backspace' || e.key === 'Delete' ? { key: undefined, shift: false, meta: false }
      : { key: e.key.length === 1 ? e.key.toLowerCase() : e.key, shift: e.shiftKey, meta: e.metaKey || e.ctrlKey });
    return;
  }
  const nudge = e.target.id === 'explode' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight');   // the focused slider's own arrows would step it, not scrub
  if ((e.target.matches?.('input,select,textarea') && !nudge && !((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's')) || e.altKey || $('#shareDialog').open) return;   // typing keeps its keys, but ⌘S saves from inside a field
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const c = CMDS.find((c) => c.key === key && !!c.meta === (e.metaKey || e.ctrlKey) && !!c.shift === e.shiftKey);
  if (!c) return;
  e.preventDefault();
  if (c.hold && e.repeat) return;
  hideMenu(); c.run(); commit();
});

// --- undo: a snapshot of the view state after every action; ⌘Z walks back.
// ponytail: whole-state JSON snapshots, not deltas — the state is a few hundred bytes.
const history = { list: [], i: -1 };
function snap() {
  return JSON.stringify({ look: ui.look, edges: ui.edges, wire: ui.wire, grid: ui.grid, ruler: ui.ruler, units: ui.units, color: ui.color, ortho: ui.ortho,
    section: { axis: section.axis, pos: $('#sectPos').value, flip: section.flip }, explode: $('#explode').value, rot: rotArr(),
    bodies: model.children.map((m) => m.visible), ghosts: model.children.map((m) => !!m.userData.ghost), tints: model.children.map((m) => m.userData.tint ?? null), finishes: model.children.map((m) => m.userData.finish ?? null), subs: model.children.map((m) => m.userData.groups?.map((g) => [g.tint ?? null, g.finish ?? null]) ?? null), parts: model.children.map((m) => [m.userData.axis ?? null, m.userData.pull == null ? null : +m.userData.pull.toFixed(3), null, m.userData.exTo?.toArray().map((v) => +v.toFixed(4)) ?? null, placeArr(m)]),
    markup: markup.items, dims: measure.dims, joints, states, names: namesOf(), planes: planes.state, ...(model.children.some(isLayer) && { thick: model.children.map(thickOf) }) });
}
function commit() {
  const s = snap();
  if (s === history.list[history.i]) return;
  rerender();
  history.list.splice(history.i + 1); history.list.push(s);
  if (history.list.length > 200) history.list.shift();   // ponytail: each step is the whole state as text (725 KB at 14,000 bodies, plus every picture mark), so not without end; a byte budget if 200 is ever too few or too many
  history.i = history.list.length - 1;
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ look: ui.look, edges: ui.edges, wire: ui.wire, grid: ui.grid, ruler: ui.ruler, units: ui.units, scroll: ui.scroll, light: ui.light, ground: ui.ground, color: ui.color, ortho: ui.ortho, mode: ui.mode, tips: ui.tips, budget: ui.budget })); } catch {}
  saveDisplay();
}
// View preferences outlive the page, like the theme. Section, explode and body
// visibility belong to a file and start fresh with it.
const PREFS_KEY = 'cadgang-view';
function applyPrefs(p) {
  if (p?.look in PRESETS && p.look !== ui.look) { ui.look = document.documentElement.dataset.look = $('#look').value = p.look; for (const m of model.children) styleMesh(m); }
  if (UNIT_MM[p?.units]) { ui.units = $('#unitsSel').value = p.units; }
  if (p?.scroll === 'mouse') ui.scroll = $('#scrollSel').value = 'mouse';
  if (p?.light === 'sun' || p?.light === 'studio') ui.light = $('#lightSel').value = p.light;
  if (THEMES.includes(p?.theme)) applyTheme(p.theme);
  if (GROUND.test(p?.ground)) setGround(p.ground, false);
  for (const k of ['edges', 'wire', 'grid', 'ruler', 'color']) if (typeof p?.[k] === 'boolean' && ui[k] !== p[k]) toggle(k, `#${k}Btn`);
  if (typeof p?.ortho === 'boolean' && p.ortho !== ui.ortho) setOrtho(p.ortho);
  if (p?.mode === 'joint') setMode('joint');
  if (p?.tips === false) setTips(false);
  if (p?.budget === false) setBudget(false, false);
}
try { applyPrefs(JSON.parse(localStorage.getItem(PREFS_KEY))); } catch {}
hintShow();   // after the preferences: a person who turned Tips off is not shown one
// A FILE'S OWN DISPLAY SETTINGS: the look and the toggles beside it, the background, RENDER's ground and lighting. Each
// window keeps its file's, by subject, so two tabs do not share them and each comes back as it was left. A file never
// opened before starts with the ones last used anywhere (PREFS_KEY, THEME_KEY). Units, scrolling and the mode stay the person's.
// ponytail: an entry for every file ever opened (about 150 bytes), never pruned; drop the oldest if localStorage's 5 MB ever matters
const DISPLAY_KEY = 'cadgang-display', DISPLAY = ['look', 'edges', 'wire', 'grid', 'ruler', 'color', 'ortho', 'light', 'ground'];
let displayFor = null;   // the subject whose own settings are in force: nothing is saved for a file that is still loading
function saveDisplay() {
  if (follow || !subject || displayFor !== subject) return;
  try { localStorage.setItem(DISPLAY_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(DISPLAY_KEY)), [subject]: { theme: document.documentElement.dataset.bg, ...Object.fromEntries(DISPLAY.map((k) => [k, ui[k]])) } })); } catch {}
}
function loadDisplay() {
  if (follow) return;
  try { applyPrefs(JSON.parse(localStorage.getItem(DISPLAY_KEY))?.[subject]); } catch {}
  displayFor = subject; saveDisplay(); rerender();
}
function apply(s) {
  const st = JSON.parse(s);
  const r = st.rot ?? [0, 0, 0, 1];   // the state's marks, dims and axes are in its own turn: only the geometry follows
  if (bbox && JSON.stringify(r) !== JSON.stringify(rotArr())) bakeRot(new THREE.Quaternion().fromArray(r));
  if (st.thick?.some((mm, i) => model.children[i] && isLayer(model.children[i]) && mm !== thickOf(model.children[i]))) setThickness(model.children.flatMap((m, i) => (isLayer(m) ? [[m, st.thick[i] ?? 0]] : [])));   // before what goes by body: it changes them
  if (st.look !== ui.look) { ui.look = document.documentElement.dataset.look = $('#look').value = st.look; for (const m of model.children) styleMesh(m); }
  for (const k of ['edges', 'wire', 'grid', 'ruler', 'color']) if (ui[k] !== st[k]) toggle(k, `#${k}Btn`);
  if (ui.ortho !== st.ortho) setOrtho(st.ortho);
  if (st.units && st.units !== ui.units) setUnits(st.units);
  setSectPos(+st.section.pos); section.flip = st.section.flip; setSectionAxis(st.section.axis);
  model.children.forEach((m, i) => { const [axis, pull, , exTo, place] = st.parts?.[i] ?? []; m.userData.axis = axis || undefined; m.userData.pull = pull ?? undefined; m.userData.exTo = exTo ? new THREE.Vector3(...exTo) : undefined; m.userData.place = placeOf(place); });
  if (st.names !== undefined && JSON.stringify(st.names) !== JSON.stringify(namesOf())) applyNames(st.names);   // a state from an older file has no names or joints: leave them be
  if (st.joints !== undefined) setJoints(st.joints);
  if (st.states !== undefined && JSON.stringify(st.states) !== JSON.stringify(states)) { states = st.states; renderStates(); saveStates(); }
  $('#explode').value = st.explode; applyExplode();
  model.children.forEach((m, i) => {
    setBodyVisible(m, st.bodies[i] ?? true); setBodyGhost(m, !!st.ghosts?.[i]);
    const t = st.tints?.[i] ?? null;
    if (JSON.stringify(m.userData.tint ?? null) !== JSON.stringify(t)) setTint([m], t);
    const fin = st.finishes?.[i] ?? null;
    if ((m.userData.finish ?? null) !== fin) setFinish([m], fin);
    m.userData.groups?.forEach((g, j) => {   // each finish's own colour and finish word, after the body's (which clears them)
      const [gt, gf] = st.subs?.[i]?.[j] ?? [null, null];
      if (JSON.stringify(g.tint ?? null) !== JSON.stringify(gt)) setTint([m], gt, g);
      if ((g.finish ?? null) !== gf) setFinish([m], gf, g);
    });
  });
  syncRows();
  if (JSON.stringify(markup.items) !== JSON.stringify(st.markup)) { markup.load(st.markup); markupChanged(st.markup); }
  if (JSON.stringify(measure.dims) !== JSON.stringify(st.dims ?? [])) measure.load(st.dims ?? []);
  if (st.planes !== undefined && JSON.stringify(st.planes) !== JSON.stringify(planes.state)) { planes.restore(st.planes); paintPlaneRows(); }   // planes moved, added, renamed or deleted since
}
function undo() { if (history.i > 0) apply(history.list[--history.i]); }
function redo() { if (history.i < history.list.length - 1) apply(history.list[++history.i]); }
document.addEventListener('click', commit);   // after every button handler has run
document.addEventListener('change', commit);  // sliders on release, selects, body ticks

// --- right-click menu
const menu = Object.assign(document.createElement('div'), { id: 'ctx', hidden: true });
document.body.appendChild(menu);
// Right-clicked on a body: its explode axis first (Auto = the solver's, with the way it went).
function jointCmds(m) {
  return [
    { label: 'New joint…', run: startPickJoint },
    ...(jointOf(m) ? [{ label: 'Remove joint', run: () => removeJoint(jointOf(m)) }] : []),
    { sep: true },
  ];
}
function partCmds(m, at) {
  if (!m) return [];
  solveDue?.();   // the menu names the way the part really goes
  const v = explodeVec(m), i = ['x', 'y', 'z'].reduce((b, _, j) => (Math.abs(v.getComponent(j)) > Math.abs(v.getComponent(b)) ? j : b), 0);
  const auto = moves(m, v) ? ` (${v.getComponent(i) < 0 ? '−' : '+'}${'XYZ'[i]})` : '';
  const set = (axis) => { m.userData.axis = axis; if (!axis) m.userData.pull = undefined; applyExplode(); commit(); };
  return [
    { head: nameOf(m) },
    { label: 'Rename…', run: () => startRename(m) },
    ...(at?.normal && bbox && !ui.flat ? [{ label: 'Section here', run: () => sectionAt(at) }] : []),
    ...(isLayer(m) ? [{ label: 'Thickness…', run: () => startThickness(m) }] : []),
    ...(window.cadgangServerless ? [] : [{ label: selected.has(m) && selected.size > 1 ? `Send ${selected.size} selected to Bambu Studio` : 'Send to Bambu Studio', run: () => sendToSlicer(selected.has(m) ? [...selected] : [m]) }]),
    ...(ui.mode === 'joint' ? jointCmds(m) : [
    { label: `Explode auto${auto}`, run: () => set(undefined), on: () => !m.userData.axis },
    { key: 'v', label: 'Explode direction: pick a face…', run: () => startPickAxis(m), on: () => !!m.userData.axis },
    { label: 'New joint…', run: startPickJoint },
    { sep: true },
    ]),
  ];
}
// SEND TO BAMBU STUDIO: each part as a binary STL in mm, placed as it sits now (explode, joints, turn), all
// opened in the slicer together so they keep their places on the plate.
function stlOf(m, geo = m.geometry) {
  const g = geo.index ? geo.toNonIndexed() : geo, p = g.getAttribute('position'), n = p.count / 3 | 0;
  const dv = new DataView(new ArrayBuffer(84 + 50 * n)), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), nm = new THREE.Vector3();
  dv.setUint32(80, n, true);
  m.updateWorldMatrix(true, false);
  const W = geo === m.geometry ? m.matrixWorld : fromRest(m);   // a mesh made again to print is in the rest frame, whatever the body on screen draws from
  for (let t = 0, o = 84; t < n; t++, o += 50) {
    a.fromBufferAttribute(p, 3 * t).applyMatrix4(W); b.fromBufferAttribute(p, 3 * t + 1).applyMatrix4(W); c.fromBufferAttribute(p, 3 * t + 2).applyMatrix4(W);
    THREE.Triangle.getNormal(a, b, c, nm);
    [nm, a, b, c].forEach((v, k) => { dv.setFloat32(o + 12 * k, v.x, true); dv.setFloat32(o + 12 * k + 4, v.y, true); dv.setFloat32(o + 12 * k + 8, v.z, true); });
  }
  if (g !== geo) g.dispose();
  return dv.buffer;
}
const PRINT_MM = 0.01, PRINT_RAD = 0.1;   // a CAD file's print mesh: chord error in mm, and the most a facet may turn (63 sides to the smallest circle)
async function sendToSlicer(bodies) {
  bodies = bodies.filter((m) => m.isMesh && model.children.includes(m));
  if (!bodies.length) return;
  const batch = Date.now().toString(36) + Math.random().toString(36).slice(2, 8), used = new Map();
  // A live cell document is meshed again to print (fit: as fine as each part's triangle budget allows). The mesh on screen is
  // sized to look right in the whole view: a 40 mm knob in a wide assembly went to the slicer as a 45-sided polygon.
  let fine = null;
  if (liveKey !== undefined) try {
    const all = model.children.filter((c) => c.isMesh);
    const parts = parseCad(await fetchBuffer(`api/cells/live?tolerance=0.004&fit=1${liveKey ? `&session=${encodeURIComponent(liveKey)}` : ''}`), false);
    if (parts.length === all.length && parts.every((p, i) => !p.name || p.name === all[i].userData.name))
      fine = new Map(all.map((m, i) => { rightSideOut(parts[i].geo); return [m, parts[i].geo.applyQuaternion(rot)]; }));   // turned as the screen's is (bakeRot)
  } catch { /* the mesh on screen goes instead */ }
  // A CAD file (STEP, IGES) opened by path is meshed again to print too. On screen its chord error is 0.0008 of the whole file's
  // size and a facet may turn 0.5 rad: a caster housing in a suitcase went to the slicer with its bosses as 12-sided polygons.
  // ponytail: the whole file is meshed again (10 s for a 25 MB assembly, then kept on disk), not just the parts sent, and a file
  // dropped in or inside a .cadgang project has no path to read again, so it goes as meshed for the screen. A per-part mesh if that hurts.
  else for (const file of new Set(bodies.map((m) => m.userData.file))) {
    const p = subject.split('|').find((s) => s.includes('/') && s.split('/').pop() === file), all = model.children.filter((c) => c.isMesh && c.userData.file === file);
    if (!p || !CAD_EXT.test(file) || all.reduce((n, m) => n + (m.geometry.index ?? m.geometry.attributes.position).count / 3, 0) > 1e6) continue;   // a million triangles on screen is ten at this fineness
    try {
      say(`meshing ${file} to print…`);
      const back = new THREE.Matrix4().makeRotationFromQuaternion(rot.clone().invert());   // the file's own frame: the importer's deflection is a share of the box it measures there
      const size = all.reduce((b, m) => b.union(restBox(m).clone().applyMatrix4(back)), new THREE.Box3()).getSize(new THREE.Vector3());
      const parts = parseCad(await fetchBuffer(`api/view/tessellate?path=${encodeURIComponent(p)}&deflection=${(3 * PRINT_MM / (size.x + size.y + size.z)).toPrecision(2)}&angular=${PRINT_RAD}`, { method: 'POST' }), false);
      if (parts.length === all.length && parts.every((q, i) => !q.name || q.name === all[i].userData.name))
        all.forEach((m, i) => { rightSideOut(parts[i].geo); (fine ??= new Map()).set(m, parts[i].geo.applyQuaternion(rot)); });
    } catch { /* the mesh on screen goes instead */ }
  }
  try {
    for (const m of bodies) {
      const base = nameOf(m).replace(/\.[^.]+$/, '').replace(/[^\w .-]/g, '_') || 'part', k = used.get(base) ?? 0;
      used.set(base, k + 1);
      await fetchBuffer(`api/view/slicer?batch=${batch}&name=${encodeURIComponent(`${base}${k ? `_${k}` : ''}.stl`)}`, { method: 'PUT', body: stlOf(m, fine?.get(m)) });
    }
    await api('/slicer/open', { method: 'POST', body: { batch } });
    say(`sent ${bodies.length} part${bodies.length > 1 ? 's' : ''} to Bambu Studio${bodies.some((m) => !fine?.get(m) && (liveKey !== undefined || CAD_EXT.test(m.userData.file))) ? ' (as meshed for the screen: no print mesh for it)' : ''}`);
  } catch (e) { say(`send to Bambu Studio failed: ${e.message}`, true); }
}
function showMenu(x, y, part, at) { showItems(x, y, [...partCmds(part, at), ...CMDS.filter((c) => !(ui.mode === 'joint' && /^Explode/.test(c.label)))]); }
function showItems(x, y, items) {
  menu.replaceChildren(...items.map((c) => {
    if (c.sep) return document.createElement('hr');
    if (c.head) return Object.assign(document.createElement('div'), { className: 'hd', textContent: c.head });
    const b = document.createElement('button');
    b.className = 'ghost' + (c.on?.() ? ' on' : '');
    const kbd = Object.assign(document.createElement('kbd'), { textContent: c.key ? keyLabel(c) : '' });
    if (DEFAULT_KEYS.has(c.label) && CMDS.includes(c)) { kbd.classList.add('remap'); kbd.title = 'Click, then press a new key (⌫ none, Esc keep)'; }
    b.append(Object.assign(document.createElement('span'), { textContent: c.label }), kbd);
    b.addEventListener('click', (e) => {
      if (e.target === kbd && kbd.classList.contains('remap')) { remapping = { c, kbd }; kbd.textContent = 'press a key'; kbd.classList.add('on'); return; }
      hideMenu(); c.run();
    });
    return b;
  }));
  menu.hidden = false;
  menu.scrollTop = 0;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;   // never above the window's top: it scrolls instead
}
function hideMenu() { menu.hidden = true; remapping = null; }
document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target)) hideMenu(); });

// --- hover tips: the element's title, shown at once and with its hotkey
const tip = Object.assign(document.createElement('div'), { id: 'tip', hidden: true });
document.body.appendChild(tip);
function paintTips() {
  for (const c of CMDS) {
    const el = c.btn && $(c.btn);
    if (!el) continue;
    el.dataset.tipBase ??= (el.title || c.label).replace(/\s*\([^)]*\)\s*$/, ''); el.removeAttribute('title');
    el.dataset.tip = el.dataset.tipBase + (c.key ? ` · ${keyLabel(c)}` : '');
  }
}
paintTips();
for (const el of [$('#explode'), $('#explodeSect')]) el.dataset.tip = `${el.dataset.tip ?? el.title} · ← → nudge, hold to scrub`, el.removeAttribute('title');
document.addEventListener('pointerover', (e) => {
  const el = e.target.closest?.('[data-tip],[title]');
  if (!el) { tip.hidden = true; return; }
  if (el.title) { el.dataset.tip = el.title; el.removeAttribute('title'); }
  tip.textContent = el.dataset.tip; tip.hidden = false;
  const r = el.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(r.left, innerWidth - tip.offsetWidth - 8))}px`;
  tip.style.top = `${r.bottom + 6 + tip.offsetHeight > innerHeight ? r.top - 6 - tip.offsetHeight : r.bottom + 6}px`;   // above the element when there is no room under it (the footer's tips)
});
document.addEventListener('pointerout', (e) => { if (!e.relatedTarget?.closest?.('[data-tip],[title]')) tip.hidden = true; });
document.addEventListener('pointerdown', () => { tip.hidden = true; });
/** A tip that follows the mouse over the canvas (a picture that can be adjusted); null hides it. */
function cursorTip(text, e) {
  if (!text) { if (tip.dataset.cursor) { tip.hidden = true; delete tip.dataset.cursor; } return; }
  tip.textContent = text; tip.hidden = false; tip.dataset.cursor = '1';
  tip.style.left = `${Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8)}px`; tip.style.top = `${e.clientY + 18}px`;
}

// --- Cells pane: the transcript Claude writes (web/cells.js) beside the model, as an iframe in panel mode.
// Open or shut and its width are preferences, like the theme. View › Cells (⌘⇧2) toggles it from the shell.
const cellsPane = $('#cellsPane'), cellsFrame = $('#cellsFrame');
// var: a file opened from the address (?open=, above) asks for the pane before this line has run, and must find nothing rather than throw; the pane is synced below
var cellsPref = {}; try { cellsPref = JSON.parse(localStorage.getItem('cadgang-cells')) || {}; } catch {}
const saveCells = () => { try { localStorage.setItem('cadgang-cells', JSON.stringify(cellsPref)); } catch {} };
function setCells(on) {
  cellsPref.on = on; saveCells();
  $('#cellsBtn').classList.toggle('on', on); cellsPane.hidden = !on;
  if (on) syncCellsPane();
}
// The pane shows the cells of the project this window's file belongs to (the nearest folder above it with
// a cell document), so each tab has its own; a file in no project leaves the pane following Claude.
async function syncCellsPane() {
  if (!cellsPref?.on) return;
  const s = subject ? await fetch(`api/cells/session?subject=${encodeURIComponent(subject)}`).then((r) => r.json()).catch(() => ({})) : {};
  const follow = cellsFrame.contentWindow?.cadgangFollow;
  if (follow) follow(s);
  else if (!cellsFrame.src || 'session' in s) cellsFrame.src = 'cells?panel=1' + ('session' in s ? `&pin=${encodeURIComponent(s.session ?? '')}&name=${encodeURIComponent(s.name)}` : '');
}
window.cadgangCells = () => setCells(!cellsPref.on);
$('#cellsBtn').addEventListener('click', window.cadgangCells);
$('#cellsGrip').addEventListener('pointerdown', (e) => {
  e.preventDefault(); const g = e.currentTarget; g.setPointerCapture(e.pointerId); document.body.classList.add('cells-drag');
  const move = (ev) => { cellsPref.w = Math.round(Math.max(280, Math.min(innerWidth * 0.7, innerWidth - ev.clientX))); cellsPane.style.flexBasis = `${cellsPref.w}px`; };
  const up = () => { g.removeEventListener('pointermove', move); document.body.classList.remove('cells-drag'); saveCells(); };
  g.addEventListener('pointermove', move); g.addEventListener('pointerup', up, { once: true });
});
if (cellsPref.w) cellsPane.style.flexBasis = `${cellsPref.w}px`;
if (cellsPref.on && !follow) setCells(true);
// The shell hands a trackpad pinch to this frame only (mac/main.swift magnify): over the pane it is the pane's.
{
  const mine = window.cadgangPinch; let overPane = false;
  cellsPane.addEventListener('pointerenter', () => { overPane = true; });
  cellsPane.addEventListener('pointerleave', () => { overPane = false; });
  window.cadgangPinch = (m) => { const p = overPane && cellsFrame.contentWindow?.cadgangPinch; p ? p(m) : mine?.(m); };
  // The 3D mouse the same way; either of its buttons fits the view.
  const mine3d = window.cadgang3dMouse;
  window.cadgang3dMouse = (...a) => { const p = overPane && cellsFrame.contentWindow?.cadgang3dMouse; p ? p(...a) : mine3d?.(...a); };
  window.cadgang3dButton = () => fit();
}
