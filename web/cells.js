/**
 * cadgang v2 — the cell transcript.
 *
 * There is no LLM in here and no authoring surface: cells are written by Claude
 * Code over MCP. This page is where a human READS the stack — the prompts in
 * order, the status of each cell against its own prompt — and turns the knobs.
 * That division is the whole point of hoisting `params`: the model writes the
 * structure once, the human drives the numbers forever, and driving a number
 * never re-prompts anything.
 *
 * It is a separate page from the v1 node editor rather than a mode inside it.
 * The two documents share a server and nothing else, and keeping the 2000-line
 * graph editor out of this file is worth a second entry point.
 */

import * as THREE from 'three';
import { sketchCanvas } from './sketchcanvas.js';
import { renderDepGraph } from './depgraph.js';
import { attachOrbitInput } from './orbitinput.js';
import { createMarkup } from './markup.js';

const $ = (sel) => document.querySelector(sel);
const API = '/api/cells';
let followedSession = new URLSearchParams(location.search).get('session');
if (new URLSearchParams(location.search).has('panel')) document.documentElement.classList.add('panel');   // docked in the viewer: the transcript only, the model is next door
// Docked in a window on a project's file, the pane is pinned to that project (view.js syncCellsPane): Claude
// working elsewhere does not pull it away. Unpinned, it follows the project Claude last touched.
let pinned = new URLSearchParams(location.search).has('pin'), lastActive = null;
if (pinned) followedSession = new URLSearchParams(location.search).get('pin') || null;
window.cadgangFollow = ({ session, name } = {}) => {
  pinned = session !== undefined;
  const to = pinned ? { session: session ?? null, name } : lastActive;
  if (to) followProject(to, pinned ? `Cells of ${name || 'this project'}` : `Following Claude in ${to.name || 'the active project'}`);
};
const cellURL = (path) => { const u = new URL(API + path, location.href); if (followedSession) u.searchParams.set('session', followedSession); return u.pathname + u.search; };
const sessionMatches = (key) => (key || null) === (followedSession || null);

function followProject({ session, name }, note) {
  if ((session || null) === (followedSession || null)) return;
  followedSession = session || null;
  const u = new URL(location.href); if (followedSession) u.searchParams.set('session', followedSession); else u.searchParams.delete('session'); window.history.replaceState(null, '', u);
  document.querySelector('.project-name').textContent = name || 'live';
  say(note);
  structureSig = ''; framed = false;
  refresh({ structural: true });
}

// ---------------------------------------------------------------- transport

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(cellURL(path), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** A ?bin=1 mesh (see sendBinaryMesh on the server): typed arrays, no JSON number parsing. */
async function apiMesh(path) {
  const suffix = (path.includes('?') ? '&' : '?') + 'bin=1' + (scrubbing ? '&draft=1' : '');
  const res = await fetch(cellURL(path + suffix));
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const buf = await res.arrayBuffer();
  const n = new DataView(buf).getUint32(0, true);
  const mesh = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
  let off = 4 + n;
  const [positions, normals, indices, lines] = mesh.bin.map((len, i) => {
    const a = new (i === 2 ? Uint32Array : Float32Array)(buf, off, len);
    off += len * 4;
    return a;
  });
  return { ...mesh, positions, normals, indices, edges: mesh.edges && { ...mesh.edges, lines } };
}

let statusTimer = null;
function say(text, isError = false) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('err', isError);
  clearTimeout(statusTimer);
  if (text && !isError) statusTimer = setTimeout(() => { el.textContent = ''; }, 2600);
}

// ----------------------------------------------------------------- viewport

const viewport = $('#viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
viewport.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);

const key = new THREE.DirectionalLight(0xfffdf8, 2.4);
key.position.set(60, -80, 120);
const fill = new THREE.DirectionalLight(0xf3e9d8, 0.9);
fill.position.set(-90, 50, -30);
const ambient = new THREE.AmbientLight(0xffffff, 1.15);
const hemi = new THREE.HemisphereLight(0xffffff, 0xdedbd4, 0.6);
scene.add(key, fill, ambient, hemi, new THREE.AxesHelper(14));

const material = new THREE.MeshStandardMaterial({
  color: 0xb9b8b3, metalness: 0.25, roughness: 0.5, side: THREE.DoubleSide,
});
const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x2f5d8a, transparent: true, opacity: 0.85 });
let meshObj = null;
let edgeObj = null;
let grid = null;

// Cells are exact B-rep all the way through, so there is always real topology
// to draw — the wireframe here is the true trimmed curves, never a triangle
// overlay pretending to be edges.
function setGeometry(mesh) {
  for (const obj of [meshObj, edgeObj]) {
    if (obj) { scene.remove(obj); obj.geometry.dispose(); }
  }
  meshObj = edgeObj = null;
  if (!mesh?.positions?.length) return;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(mesh.positions, 3));
  if (mesh.normals?.length) geo.setAttribute('normal', new THREE.Float32BufferAttribute(mesh.normals, 3));
  geo.setIndex(ArrayBuffer.isView(mesh.indices) ? new THREE.BufferAttribute(mesh.indices, 1) : mesh.indices);
  if (!mesh.normals?.length) geo.computeVertexNormals();
  meshObj = new THREE.Mesh(geo, material);
  scene.add(meshObj);

  if (mesh.edges?.lines?.length) {
    const eg = new THREE.BufferGeometry();
    eg.setAttribute('position', new THREE.Float32BufferAttribute(mesh.edges.lines, 3));
    edgeObj = new THREE.LineSegments(eg, edgeMaterial);
    edgeObj.renderOrder = 1;
    scene.add(edgeObj);
  }
}

const orbit = { yaw: -0.6, pitch: 0.5, dist: 160, target: new THREE.Vector3(0, 0, 0) };
function applyCamera() {
  orbit.pitch = Math.max(-1.45, Math.min(1.45, orbit.pitch));   // the drag clamps; a two-finger scroll past overhead did not, and the view snapped half a turn
  const cp = Math.cos(orbit.pitch), sp = Math.sin(orbit.pitch);
  camera.position.set(
    orbit.target.x + orbit.dist * cp * Math.sin(orbit.yaw),
    orbit.target.y - orbit.dist * cp * Math.cos(orbit.yaw),
    orbit.target.z + orbit.dist * sp
  );
  camera.up.set(0, 0, 1);
  camera.lookAt(orbit.target);
}

/** Frame the part once, on first load — never on a parameter change, or the
 *  camera would lurch every time the user scrubbed a dimension. */
let framed = false;
function frame(bbox) {
  if (framed || !bbox) return;
  const c = [0, 1, 2].map((i) => (bbox.min[i] + bbox.max[i]) / 2);
  orbit.target.set(c[0], c[1], c[2]);
  orbit.dist = Math.max(30, Math.hypot(...bbox.size) * 1.6);
  framed = true;
}

// --------------------------------------------------------------- pick mode

/**
 * Some references genuinely need a human: "fillet *that* edge."
 *
 * A cell declares what it needs and parks. This is the other end of that — the
 * viewport goes into pick mode, the click is turned into a point or a face
 * index, and the server converts it into a query plus an anchor. What the
 * document stores is never the thing that was clicked; it is a description of
 * it that can be re-found after the part changes.
 */
let pick = null;          // { cell, name, type, source }
const raycaster = new THREE.Raycaster();
const DRAG_SLOP = 4;      // px before a press counts as an orbit, not a click

function pointerNDC(e) {
  const rect = renderer.domElement.getBoundingClientRect();
  return new THREE.Vector2(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -((e.clientY - rect.top) / rect.height) * 2 + 1
  );
}

/** Which B-rep face owns triangle `tri`, by binary search over the ranges. */
function faceOfTriangle(faces, tri) {
  let lo = 0, hi = faces.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const f = faces[mid];
    if (tri < f.first) hi = mid - 1;
    else if (tri >= f.first + f.count) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * Turn a click into a pick request.
 *
 * Faces go by index: the tessellation ships them in enumeration order, so the
 * index means the same thing on both sides, and the revision stamp catches a
 * stale mesh. Edges cannot — OCCT tessellates them in a different order than it
 * enumerates them — so the click's position in space is sent instead and the
 * server matches on that. Sending an edge index would name the wrong edge, and
 * it would do it silently.
 */
async function doPick(e) {
  if (!pick || !meshObj || !lastMesh) return;
  raycaster.setFromCamera(pointerNDC(e), camera);
  const [hit] = raycaster.intersectObject(meshObj, false);
  if (!hit) { say('Click on the part', true); return; }

  const body = pick.type === 'face'
    ? { type: 'face', index: faceOfTriangle(lastMesh.faces || [], hit.faceIndex), revision: lastMesh.revision }
    : { type: 'edge', point: [hit.point.x, hit.point.y, hit.point.z] };

  if (pick.type === 'face' && body.index < 0) { say('That triangle has no B-rep face', true); return; }

  try {
    await api(`/${encodeURIComponent(pick.cell)}/selections/${encodeURIComponent(pick.name)}`,
      { method: 'POST', body });
    say(`picked ${pick.type} for ${pick.cell}.${pick.name}`);
    setPick(null);   // not `pick = null`: the viewport kept its crosshair and outline for the life of the page
    await refresh();
  } catch (err) {
    say(err.message, true);
  }
}

function setPick(next) {
  pick = next;
  viewport.classList.toggle('picking', Boolean(next));
  renderPending();
}

let drag = null;
viewport.addEventListener('contextmenu', (e) => e.preventDefault());
viewport.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.button !== 2) return;
  if (e.target.closest('button')) return;
  viewport.setPointerCapture?.(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey, downX: e.clientX, downY: e.clientY, click: e.button === 0 };
});
window.addEventListener('pointerup', (e) => {
  // A press that barely moved is a click, not an orbit — so picking never
  // fights with looking at the thing you are about to pick on.
  if (drag?.click && pick && Math.hypot(e.clientX - drag.downX, e.clientY - drag.downY) < DRAG_SLOP) {
    doPick(e);
  }
  drag = null;
});
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.x = e.clientX; drag.y = e.clientY;
  if (drag.pan) {
    const scale = orbit.dist * 0.0016;
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1);
    orbit.target.addScaledVector(right, -dx * scale);
    orbit.target.addScaledVector(up, dy * scale);
  } else {
    orbit.yaw -= dx * 0.006;
    orbit.pitch = Math.max(-1.45, Math.min(1.45, orbit.pitch + dy * 0.006));
  }
});
attachOrbitInput(viewport, {
  orbit, camera, THREE,   // same camera as the viewer, so the same turn direction
  scheme: () => { try { return JSON.parse(localStorage.getItem('cadgang-view'))?.scroll === 'mouse' ? 'mouse' : 'trackpad'; } catch { return 'trackpad'; } },   // the viewer's Trackpad / Mouse choice
  hitAt: (e) => {
    if (!meshObj) return null;
    raycaster.setFromCamera(pointerNDC(e), camera);
    return raycaster.intersectObject(meshObj, false)[0]?.point ?? null;
  },
});

function resize() {
  for (const canvas of sketches.values()) canvas.redraw();
  const w = viewport.clientWidth, h = viewport.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);

(function loop() {
  requestAnimationFrame(loop);
  applyCamera();
  renderer.render(scene, camera);
})();

// -------------------------------------------------------------------- theme

let theme = localStorage.getItem('cadgang-theme') || 'light';
function applyTheme() {
  document.documentElement.dataset.theme = theme;
  $('#themeToggle').textContent = theme === 'dark' ? 'LIGHT' : 'DARK';
  const dark = theme === 'dark';
  scene.background = new THREE.Color(dark ? 0x1a1a18 : 0xf6f5f2);
  if (grid) { scene.remove(grid); grid.geometry.dispose(); grid.material.dispose(); }
  grid = new THREE.GridHelper(200, 20,
    dark ? 0x2c2b28 : 0xd8d7d3, dark ? 0x242320 : 0xe9e8e4);
  grid.rotation.x = Math.PI / 2; // cadgang is Z-up
  scene.add(grid);
  for (const canvas of sketches.values()) canvas.redraw();
  key.intensity = dark ? 2.0 : 2.4;
  fill.intensity = dark ? 0.75 : 0.9;
  ambient.intensity = dark ? 0.5 : 1.15;
  hemi.intensity = dark ? 0.4 : 0.6;
}
$('#themeToggle').onclick = () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('cadgang-theme', theme);
  applyTheme();
};

// ------------------------------------------------------------------- layout

let dragBar = false;
$('#dragbar').addEventListener('pointerdown', (e) => {
  dragBar = true;
  $('#dragbar').setPointerCapture?.(e.pointerId);
});
window.addEventListener('pointerup', () => { if (dragBar) { dragBar = false; resize(); } });
window.addEventListener('pointermove', (e) => {
  if (!dragBar) return;
  if (document.documentElement.classList.contains('panel')) {   // docked: the live model sits under the stack, the bar sets its height
    const h = Math.max(120, Math.min(window.innerHeight * 0.8, window.innerHeight - e.clientY));
    $('#viewport').style.flexBasis = `${h}px`;
  } else {
    const w = Math.max(300, Math.min(window.innerWidth * 0.7, e.clientX));
    $('#panel').style.flexBasis = `${w}px`;
  }
  resize();
});

// --------------------------------------------------------------- the stack

let doc = { cells: [] };
let report = new Map();   // cell id -> evaluation entry
let structureSig = null;
let lastMesh = null;      // the mesh currently in the viewport, for raycasting
let pendingPicks = [];    // picks waiting on a human
const sketches = new Map(); // cell id -> its mounted sketch canvas
const sketchUi = new Map(); // cell id -> the drawing state that outlives a mount

const badge = (status) => `<span class="badge ${status}">${status.replace('_', ' ')}</span>`;

/**
 * What a cell's badge says.
 *
 * The document's own status is about the cell's prompt and code; the
 * evaluation's is about what happened when it ran. When they disagree the run
 * wins, or an assertion cell whose claim just missed would sit there reading
 * 'ok'.
 */
function shownStatus(cell, entry) {
  if (entry?.status === 'error' || entry?.status === 'failed' || entry?.status === 'skipped') return entry.status;
  return cell?.status ?? 'ok';
}
const fmt = (n) => (Math.abs(n) >= 1000 ? n.toFixed(0) : parseFloat(n.toPrecision(6)).toString());

/**
 * Rebuild the transcript.
 *
 * Only called when the STRUCTURE changed — ids, prompts, code, refs. A
 * parameter change updates values in place instead, because rebuilding the DOM
 * mid-scrub would yank focus out of the field being dragged.
 */
function renderStack() {
  const stack = $('#stack');
  const scrolled = stack.scrollTop;   // a rebuild must not throw the reader back to the top
  sketches.clear();
  $('#stackCount').textContent = doc.cells.length
    ? `${doc.cells.length} cell${doc.cells.length === 1 ? '' : 's'}`
    : '';

  if (!doc.cells.length) {
    stack.innerHTML = `<div class="empty">
      No cells yet.<br /><br />
      Cells are authored from Claude Code over MCP — ask it to model something and
      it will call <code>cadgang_cells_add</code>. This page is the transcript:
      prompts, parameters, and status.
    </div>`;
    return;
  }

  stack.innerHTML = '';
  doc.cells.forEach((cell, i) => {
    const entry = report.get(cell.id);
    const status = shownStatus(cell, entry);
    const el = document.createElement('div');
    const asserting = cell.kind === 'assert';
    el.className = `cell${asserting ? ' assert' : ''}` +
      `${status === 'error' ? ' failed' : ''}${status === 'failed' ? ' missed' : ''}`;
    el.dataset.id = cell.id;

    const refs = cell.refs?.length
      ? `← ${cell.refs.join(', ')}`
      : (i > 0 ? `← ${doc.cells[i - 1].id}` : '');

    el.innerHTML = `
      <div class="cell-head">
        <span class="cell-index">${asserting ? '✓' : i + 1}</span>
        <span class="cell-id" title="Make this the output">${cell.id}</span>
        ${badge(status)}
        <span class="cell-refs">${refs}</span>
        <span class="cell-ms">${entry?.ms ? `${entry.ms}ms` : ''}</span>
        <button class="cell-del ghost" title="Delete this cell (Undo brings it back)">×</button>
      </div>
      <textarea class="cell-prompt" rows="2" placeholder="no prompt">${escapeHtml(cell.prompt || '')}</textarea>
      ${hasSketch(cell) ? '<div class="sketch-wrap"><div class="sketch-tools"></div><canvas class="sketch-canvas"></canvas><div class="sketch-note"></div></div>' : ''}
      <div class="checks"></div>
      <div class="params"></div>
      ${cell.code ? '<button class="cell-toggle">Show code</button><pre class="cell-code" hidden></pre>' : ''}
      <div class="cell-meta"></div>
    `;

    // Params: the human's half of the document.
    const params = el.querySelector('.params');
    for (const [name, value] of Object.entries(cell.params || {})) {
      params.append(paramRow(cell.id, name, value));
    }

    el.querySelector('.cell-del').onclick = async () => {
      try {
        await api(`/${cell.id}`, { method: 'DELETE' });
        await refresh();
      } catch (e) { say(e.message, true); }
    };

    const prompt = el.querySelector('.cell-prompt');
    // Grow to the text. A prompt is a sentence, not a form field, and a stack of
    // half-empty boxes stops the transcript reading like a document.
    const autosize = () => {
      prompt.style.height = 'auto';
      prompt.style.height = `${prompt.scrollHeight}px`;
    };
    prompt.addEventListener('input', autosize);
    requestAnimationFrame(autosize);
    prompt.addEventListener('blur', async () => {
      const next = prompt.value.trim();
      if (next === (cell.prompt || '')) return;
      try {
        await api(`/${encodeURIComponent(cell.id)}`, { method: 'PATCH', body: { prompt: next } });
        say(`'${cell.id}' is stale — recompile it from Claude Code`);
        await refresh();
      } catch (e) { say(e.message, true); }
    });

    const toggle = el.querySelector('.cell-toggle');
    if (toggle) {
      const pre = el.querySelector('.cell-code');
      pre.textContent = cell.code;
      toggle.onclick = () => {
        pre.hidden = !pre.hidden;
        toggle.textContent = pre.hidden ? 'Show code' : 'Hide code';
      };
    }

    // A sketch cell gets its profile inline, under its own prompt. This is the
    // authoring the rest of the page does not do: the constraints are the
    // model's, but the shape of the profile and where its corners sit are the
    // human's, drawn here rather than described to Claude.
    const canvas = el.querySelector('.sketch-canvas');
    if (canvas) {
      const at = (suffix) => `/${encodeURIComponent(cell.id)}${suffix}`;
      // Drawing and erasing persist server-side, so the document is refreshed
      // after them rather than saved — one gesture, one write, one undo step.
      const persisted = async (body, route) => {
        const result = await api(at(route), { method: 'POST', body });
        await refresh({ structural: false });
        return result;
      };
      // Which tool is up, and the corner a chained line is waiting on, belong to
      // the page rather than to the canvas: any document change re-renders this
      // whole stack, and a half-drawn profile must not be a casualty of Claude
      // editing the cell above it.
      if (!sketchUi.has(cell.id)) sketchUi.set(cell.id, {});
      sketches.set(cell.id, sketchCanvas({
        sketch: cell.sketch || emptySketch(),
        canvas,
        note: el.querySelector('.sketch-note'),
        tools: el.querySelector('.sketch-tools'),
        ui: sketchUi.get(cell.id),
        solve: (body) => api(at('/sketch/solve'), { method: 'POST', body }),
        save: async (sketch) => {
          await api(at(''), { method: 'PATCH', body: { sketch } });
          await refresh({ structural: false });
        },
        draw: (body) => persisted(body, '/sketch/draw'),
        erase: (body) => persisted(body, '/sketch/erase'),
        dimension: (body) => persisted(body, '/sketch/dimension'),
      }));
    }

    el.querySelector('.cell-id').onclick = async () => {
      try {
        await api('/document/output', { method: 'POST', body: { cell: cell.id } });
        framed = false;
        await refresh();
      } catch (e) { say(e.message, true); }
    };

    stack.append(el);
  });
  paintReport();
  stack.scrollTop = scrolled;
}

/** One parameter: a scrubbable name and an exact number field. */
function paramRow(cellId, name, value) {
  const frag = document.createDocumentFragment();
  const label = document.createElement('span');
  label.className = 'param-name';
  label.textContent = name;
  const input = document.createElement('input');
  input.className = 'param-input';
  input.dataset.cell = cellId;
  input.dataset.param = name;
  input.value = value;

  const numeric = typeof value === 'number';
  if (numeric) {
    // Drag the NAME to scrub. A slider would need a min and a max the program
    // never declares; a drag needs neither and stays exact at any magnitude.
    let scrub = null;
    label.addEventListener('pointerdown', (e) => {
      scrub = { x: e.clientX, start: parseFloat(input.value) || 0 };
      scrubbing = true;
      label.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    label.addEventListener('pointermove', (e) => {
      if (!scrub) return;
      const step = e.shiftKey ? 0.01 : e.altKey ? 10 : 0.1;
      const next = Math.round((scrub.start + (e.clientX - scrub.x) * step) * 1000) / 1000;
      input.value = next;
      push(cellId, name, next);
    });
    label.addEventListener('pointerup', () => {
      scrub = null;
      scrubbing = false;
      // Refine the draft mesh. A drain still running refreshes on its own, now at full detail.
      if (!inFlight && !pending.size) refresh({ structural: false });
    });
  } else {
    label.style.cursor = 'default';
  }

  input.addEventListener('change', () => {
    const next = numeric ? parseFloat(input.value) : input.value;
    if (numeric && !Number.isFinite(next)) { input.value = value; return; }
    push(cellId, name, next);
  });

  frag.append(label, input);
  return frag;
}

/**
 * Send a parameter change.
 *
 * Coalesced: a scrub fires on every pointermove, and the server would happily
 * re-run the whole stack for each one. Only the latest value per parameter is
 * ever in flight, and a new value queued during a request supersedes it.
 */
const pending = new Map();
let inFlight = false;
let scrubbing = false; // while true, meshes come back coarse (?draft=1)
function push(cellId, name, value) {
  pending.set(`${cellId}\u0000${name}`, { cellId, name, value });
  drain();
}
async function drain() {
  if (inFlight || !pending.size) return;
  inFlight = true;
  const batch = new Map();
  for (const { cellId, name, value } of pending.values()) {
    if (!batch.has(cellId)) batch.set(cellId, {});
    batch.get(cellId)[name] = value;
  }
  pending.clear();
  try {
    for (const [cellId, params] of batch) {
      await api(`/${encodeURIComponent(cellId)}`, { method: 'PATCH', body: { params } });
    }
    await refresh({ structural: false });
  } catch (e) {
    say(e.message, true);
  } finally {
    inFlight = false;
    if (pending.size) drain();
  }
}

/** Paint evaluation results onto the already-rendered cells. */
function paintReport() {
  for (const el of document.querySelectorAll('.cell')) {
    const cell = doc.cells.find((c) => c.id === el.dataset.id);
    const entry = report.get(el.dataset.id);
    const status = shownStatus(cell, entry);

    const b = el.querySelector('.badge');
    if (b) { b.className = `badge ${status}`; b.textContent = status.replace('_', ' '); }
    el.classList.remove('running');
    el.classList.toggle('failed', status === 'error');
    el.classList.toggle('missed', status === 'failed');
    el.querySelector('.cell-ms').textContent = entry?.ms ? `${entry.ms}ms` : '';

    // Every claim the cell made, with the number behind it. A passing check
    // that showed nothing would be indistinguishable from a check nobody wrote,
    // which is the whole reason the measurement is recorded rather than a tick.
    const slot = el.querySelector('.checks');
    if (slot) {
      slot.innerHTML = '';
      for (const c of entry?.checks || []) {
        const row = document.createElement('div');
        row.className = `check${c.ok ? '' : ' bad'}`;
        const shown = Array.isArray(c.value) ? c.value.map(fmt).join(' × ') :
          typeof c.value === 'number' ? fmt(c.value) : c.value ?? '';
        const limit = Array.isArray(c.limit) ? c.limit.join(' × ') : c.limit;
        row.innerHTML = `<span class="check-mark">${c.ok ? '✓' : '✕'}</span>
          <span class="check-label">${escapeHtml(c.label)}</span>
          <span class="check-value">${escapeHtml(String(shown))}${c.unit ? ` ${c.unit}` : ''}</span>
          ${limit == null ? '' : `<span class="check-limit">vs ${escapeHtml(String(limit))}</span>`}`;
        slot.append(row);
      }
    }

    el.querySelectorAll('.cell-error, .cell-log').forEach((n) => n.remove());
    if (entry?.error) {
      const err = document.createElement('div');
      err.className = 'cell-error';
      err.textContent = entry.error;
      el.append(err);
    }
    for (const line of entry?.logs || []) {
      const log = document.createElement('div');
      log.className = 'cell-log';
      log.textContent = `${line.level}: ${line.text}`;
      el.append(log);
    }

    const meta = el.querySelector('.cell-meta');
    if (meta && cell) {
      meta.textContent = cell.compiledAt
        ? `compiled ${new Date(cell.compiledAt).toLocaleString()}${cell.compiledBy ? ` · ${cell.compiledBy}` : ''}`
        : '';
    }
  }
}

/**
 * The pick prompt over the viewport.
 *
 * A parked cell is not an error and should not read like one — it is the model
 * asking a question only the person looking at the part can answer. So it gets
 * a prompt at the point of action rather than a red badge in the margin.
 */
function renderPending() {
  const bar = $('#pickBar');
  if (pick) {
    bar.hidden = false;
    bar.innerHTML = `<span>Click the <b>${pick.type}</b> for
      <b>${pick.cell}.${pick.name}</b> — showing <b>${pick.source}</b></span>
      <button class="ghost" id="pickCancel">Cancel</button>`;
    $('#pickCancel').onclick = () => { setPick(null); refresh(); };
    return;
  }
  if (!pendingPicks.length) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  bar.innerHTML = `<span>${pendingPicks.length} pick${pendingPicks.length === 1 ? '' : 's'} needed</span>`;
  for (const p of pendingPicks) {
    const btn = document.createElement('button');
    btn.className = 'ghost';
    btn.textContent = p.reason ? `${p.cell}.${p.name} — ${p.reason}` : `Pick ${p.name} (${p.type})`;
    btn.disabled = Boolean(p.reason);
    btn.onclick = () => { setPick(p); refresh(); };
    bar.append(btn);
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

/**
 * Whether this cell gets a canvas.
 *
 * A stored sketch obviously earns one. So does a program that READS one:
 * `sk.saved()` is a cell saying its profile is the human's to draw, and it has
 * to be drawable before anything has been drawn or the first line would have
 * nowhere to go. Nothing else about the code is inspected here — this is the
 * one thing a cell can say about itself that the UI needs to know.
 */
function hasSketch(cell) {
  return Boolean(cell.sketch) || /\bsk\s*\.\s*saved\s*\(/.test(cell.code || '');
}

/** A sketch with nothing in it yet — where drawing on an empty cell starts. */
const emptySketch = () => ({ plane: 'XY', points: [], entities: [], constraints: [] });

// -------------------------------------------------------------- graph view

/**
 * The derived DAG, shown on demand.
 *
 * Hidden by default and remembered per browser: the stack IS the document, and
 * for the straight-line case the graph says nothing the list does not. It earns
 * its place the moment a cell reaches back past its neighbour.
 */
let graphOpen = localStorage.getItem('cadgang-cells-graph') === '1';

async function renderGraph() {
  const panel = $('#graphPanel');
  panel.hidden = !graphOpen;
  $('#graphToggle').classList.toggle('on', graphOpen);
  if (!graphOpen || !doc.cells.length) return;
  try {
    const graph = await api('/graph');
    renderDepGraph(panel, {
      graph,
      status: new Map(doc.cells.map((c) => [c.id, shownStatus(c, report.get(c.id))])),
      onSelect: (id) => {
        const el = document.querySelector(`.cell[data-id="${id}"]`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el?.classList.add('flash');
        setTimeout(() => el?.classList.remove('flash'), 900);
      },
    });
  } catch (e) {
    panel.innerHTML = '';
  }
}

$('#graphToggle').onclick = () => {
  graphOpen = !graphOpen;
  localStorage.setItem('cadgang-cells-graph', graphOpen ? '1' : '0');
  renderGraph();
};


// ------------------------------------------------------------------ markup

const markup = createMarkup({
  THREE, renderer, scene, orbit, layer: $('#markupLayer'), tools: $('#markupTools'),
  getCamera: () => camera, getTargets: () => (meshObj ? [meshObj] : []),
  onChange: (items) => {
    clearTimeout(markupTimer);
    markupTimer = setTimeout(() => {
      fetch('/api/view/markup', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ markups: items }) }).catch((e) => say(e.message, true));
      postSnapshot();
    }, 400);
  },
});
let markupTimer = null;
let snapshotTimer = null;
/** Post what is on screen; coalesced, since a stroke is many change events. */
function postSnapshot() {
  clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    try {
      const png = markup.snapshot();
      fetch('/api/view/snapshot', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ png, page: 'cells', subject: lastMesh?.cell ?? null, camera: { yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist, target: orbit.target.toArray() } }) }).catch(() => {});
    } catch {}
  }, 150);
}
fetch('/api/view/markup').then((r) => r.json()).then((d) => markup.load(d.markups)).catch(() => {});
(function labels() { markup.projectLabels(); requestAnimationFrame(labels); })();

// ------------------------------------------------------------------ options

/**
 * Claude proposed several versions of a cell; here the user looks and picks.
 * Each card is a rendered look; clicking it shows that option's geometry in
 * the viewport (same mechanism as looking at an old version); CHOOSE applies.
 */
let viewingOption = null;

async function renderOptions() {
  const bar = $('#optionsBar');
  let set = null;
  try { set = (await api('/options')).set; } catch { set = null; }
  if (!set || set.chosen !== null) {
    if (!bar.hidden) { bar.hidden = true; if (viewingOption !== null) { viewingOption = null; if (lastMesh) setGeometry(lastMesh); } }
    return;
  }
  bar.hidden = false;
  bar.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'opt-head';
  head.innerHTML = `<span>${set.options.length} OPTIONS${set.cell ? ` FOR '${set.cell}'` : ''} — CLICK TO LOOK, CHOOSE TO APPLY</span>`;
  const dismiss = document.createElement('button'); dismiss.className = 'ghost'; dismiss.textContent = 'DISMISS';
  dismiss.onclick = async () => { try { await api('/options', { method: 'DELETE' }); } catch (e) { say(e.message, true); } };
  head.appendChild(dismiss);
  bar.appendChild(head);
  const row = document.createElement('div');
  row.className = 'opt-row';
  for (const o of set.options) {
    const card = document.createElement('div');
    card.className = 'opt' + (viewingOption === o.i ? ' viewing' : '');
    const m = o.measures;
    card.innerHTML = `
      <img src="${cellURL(`/options/${o.i}.png?set=${encodeURIComponent(set.id)}`)}" alt="" onerror="this.style.visibility='hidden'">
      <div class="opt-label"></div>
      ${o.error ? `<div class="opt-err"></div>` : `<div class="opt-meas">${m ? `vol ${fmt(m.volume)} · ${m.bbox.size.map(fmt).join(' × ')}` : ''}</div>`}
      <button class="ghost" ${o.error ? 'disabled' : ''}>CHOOSE</button>`;
    card.querySelector('.opt-label').textContent = o.label;
    if (o.error) card.querySelector('.opt-err').textContent = o.error;
    card.onclick = async (e) => {
      if (e.target.tagName === 'BUTTON') return;
      if (o.error) return;
      try {
        const mesh = await api(`/options/${o.i}/mesh`);
        viewingOption = o.i;
        setGeometry(mesh);
        for (const c of row.children) c.classList.toggle('viewing', c === card);
      } catch (err) { say(err.message, true); }
    };
    card.querySelector('button').onclick = async () => {
      try { const r = await api('/options/choose', { method: 'POST', body: { i: o.i } }); say(`chose ${r.label}`); viewingOption = null; }
      catch (err) { say(err.message, true); }
    };
    row.appendChild(card);
  }
  bar.appendChild(row);
}

// ------------------------------------------------------------------ history

/**
 * Versions are made by the server's autosave policy (a structural edit, or
 * knobs left alone for 20 s); here they are a strip of looks with their
 * automatic notes. Clicking one shows THAT version's geometry in the viewport
 * without touching the document; REVERT restores it as one undo step.
 */
let historyOpen = localStorage.getItem('cadgang-cells-history') === '1';
let viewingVersion = null;

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

async function renderHistory() {
  const panel = $('#historyPanel');
  panel.hidden = !historyOpen;
  $('#historyToggle').classList.toggle('on', historyOpen);
  if (!historyOpen) return;
  let versions = [];
  try { versions = (await api('/history')).versions; } catch (e) { panel.innerHTML = ''; return; }
  panel.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'hist-head';
  head.innerHTML = `<span>${versions.length} VERSION${versions.length === 1 ? '' : 'S'}</span>`;
  const save = document.createElement('button');
  save.className = 'ghost'; save.textContent = 'SAVE NOW'; save.title = 'Make a version of the current stack now, with a note';
  save.onclick = async () => {
    try { const v = await api('/history', { method: 'POST', body: {} }); say(v.n ? `saved #${v.n}` : v.reason); } catch (e) { say(e.message, true); }
  };
  head.appendChild(save);
  panel.appendChild(head);
  for (const v of [...versions].reverse()) {
    const el = document.createElement('div');
    el.className = 'hver' + (viewingVersion === v.n ? ' viewing' : '');
    el.innerHTML = `
      <img src="${cellURL(`/history/${v.n}.png?t=${encodeURIComponent(v.at)}`)}" alt="" onerror="this.style.visibility='hidden'">
      <div>
        <div class="v-meta"><span>#${v.n}</span><span class="v-kind">${v.kind}</span><span>${ago(v.at)}</span><span>${v.cells} cell${v.cells === 1 ? '' : 's'}</span></div>
        ${v.note ? `<div class="v-note"></div>` : ''}
        <div class="v-auto"></div>
      </div>`;
    if (v.note) el.querySelector('.v-note').textContent = v.note;
    el.querySelector('.v-auto').textContent = v.auto?.text || '';
    el.title = 'Click to look at this version; it does not change the document';
    el.onclick = () => viewVersion(v.n);
    panel.appendChild(el);
  }
}

async function viewVersion(n) {
  const bar = $('#versionBar');
  try {
    say(`loading #${n}…`);
    const mesh = await api(`/history/${n}/mesh`);
    viewingVersion = n;
    setGeometry(mesh);
    bar.hidden = false;
    bar.innerHTML = '';
    const label = document.createElement('span');
    label.textContent = `VIEWING VERSION #${n}` + (mesh.measures ? ` · vol ${fmt(mesh.measures.volume)} mm³ · ${mesh.measures.bbox.size.map(fmt).join(' × ')} mm` : '');
    const revert = document.createElement('button'); revert.className = 'ghost'; revert.textContent = 'REVERT TO THIS';
    revert.onclick = async () => {
      try { await api(`/history/${n}/revert`, { method: 'POST', body: {} }); say(`reverted to #${n}`); leaveVersion(); } catch (e) { say(e.message, true); }
    };
    const back = document.createElement('button'); back.className = 'ghost'; back.textContent = 'BACK TO CURRENT';
    back.onclick = leaveVersion;
    bar.append(label, revert, back);
    say('');
    renderHistory();
  } catch (e) { say(e.message, true); }
}

function leaveVersion() {
  viewingVersion = null;
  $('#versionBar').hidden = true;
  if (lastMesh) setGeometry(lastMesh);
  refresh({ structural: false });
  renderHistory();
}

$('#historyToggle').onclick = () => {
  historyOpen = !historyOpen;
  localStorage.setItem('cadgang-cells-history', historyOpen ? '1' : '0');
  renderHistory();
};

// ------------------------------------------------------------------ refresh

/**
 * Pull the document, evaluate it, and pull the mesh.
 *
 * `stopOnError: 0` so one broken cell does not hide the state of every other
 * one — the transcript should show the whole stack's health at once, which is
 * exactly what the authoring loop wants to look at after an edit.
 */
let refreshRun = null;
let refreshNext = null;
/** Single-flight: a refresh asked for mid-run is folded into one more run after it. */
function refresh({ structural = true } = {}) {
  if (refreshRun) {
    refreshNext = { structural: structural || !!refreshNext?.structural };
    return refreshRun;
  }
  refreshRun = (async () => {
    for (let o = { structural }; o; o = refreshNext, refreshNext = null) await refreshOnce(o);
  })().finally(() => { refreshRun = null; });
  return refreshRun;
}

async function refreshOnce({ structural }) {
  try {
    doc = await api('/document');
  } catch (e) {
    say(e.message, true);
    return;
  }

  $('#checksBtn').classList.toggle('on', doc.checks !== false);
  const sig = stackSig(doc);
  const changed = sig !== structureSig;
  structureSig = sig;
  // The first mesh of a cold kernel can take minutes: show the transcript now, the geometry when it lands.
  if ((changed || structural) && doc.cells.length) { renderStack(); $('#status').textContent = 'Evaluating…'; }

  // Outside pick mode the mesh carries the evaluate report: one rebuild per refresh.
  // In pick mode it is the pick source's mesh, so the document is evaluated separately.
  let evaluation = null;
  let mesh = null;
  let meshError = null;
  if (doc.cells.length) {
    try { mesh = await apiMesh(pick ? `/mesh?cell=${encodeURIComponent(pick.source)}` : '/mesh'); } catch (e) { meshError = e; }
    try {
      evaluation = mesh && !pick ? mesh : await api('/evaluate?stopOnError=0');
      report = new Map(evaluation.cells.map((c) => [c.id, c]));
    } catch (e) {
      report = new Map();
      say(e.message, true);
    }
  } else {
    report = new Map();
  }

  try {
    pendingPicks = (await api('/pending')).pending;
    // A pick that got answered elsewhere (by Claude, or in another tab) should
    // drop this window out of pick mode rather than leave it waiting.
    if (pick && !pendingPicks.some((p) => p.cell === pick.cell && p.name === pick.name)) setPick(null);
  } catch {
    pendingPicks = [];
  }
  renderPending();
  if (/^(Evaluating…|building |testing |Claude is looking)/.test($('#status').textContent)) $('#status').textContent = '';

  if (changed || structural) renderStack();
  else {
    paintReport();
    // Values the server settled on (a clamp, a coerced type) win over what the
    // field currently shows — unless the user is typing in it.
    for (const input of document.querySelectorAll('.param-input')) {
      if (input === document.activeElement) continue;
      const cell = doc.cells.find((c) => c.id === input.dataset.cell);
      const value = cell?.params?.[input.dataset.param];
      if (value !== undefined && String(value) !== input.value) input.value = value;
    }
    // A sketch dimension can read a parameter, so turning a knob moves the
    // profile too. Re-solve it here rather than waiting for the next structural
    // rebuild, or the canvas would disagree with the solid above it.
    for (const [id, canvas] of sketches) {
      canvas.refresh(doc.cells.find((c) => c.id === id)?.sketch);
    }
  }

  await renderGraph();
  renderHistory();
  renderOptions();

  // A failed assertion is a property of the DOCUMENT, so it is said once at the
  // top of the stack rather than only inside the cell that noticed.
  const warn = $('#docWarn');
  const failing = (evaluation?.assertions || []).filter((c) => !c.ok);
  warn.hidden = !failing.length;
  warn.textContent = failing.length
    ? `${failing.length} assertion${failing.length === 1 ? '' : 's'} failing — exports refused`
    : '';

  const m = evaluation?.measures;
  $('#measures').textContent = m
    ? `vol ${fmt(m.volume)} mm³ · area ${fmt(m.area)} mm² · bbox ${m.bbox.size.map(fmt).join(' × ')} mm${m.bodies > 1 ? ` · ${m.bodies} BODIES` : ''}`
    : '';

  if (!doc.cells.length) { setGeometry(null); $('#stats').textContent = ''; $('#shown').hidden = true; return; }

  try {
    // In pick mode the viewport must show the shape being picked ON — the
    // cell's input — not the document's output, which cannot even build until
    // the pick is made.
    if (!mesh) throw meshError;
    lastMesh = mesh;
    // Looking at an old version: keep showing it, but have the current mesh ready for BACK.
    if (viewingVersion === null && viewingOption === null) setGeometry(mesh);
    frame(m?.bbox);
    // When the newest cell is broken the server falls back to the deepest one
    // that built. Say so — a viewport quietly showing an older state is worse
    // than one showing nothing.
    const showing = mesh.partial ? ` · showing ${mesh.cell}` : '';
    $('#stats').textContent =
      `${mesh.indices.length / 3} tris · ${mesh.faces?.length ?? 0} faces · exact${showing}`;
    $('#shown').textContent = mesh.cell || ''; $('#shown').hidden = !mesh.cell;
  } catch (e) {
    lastMesh = null;
    setGeometry(null);
    $('#stats').textContent = 'no geometry';
    $('#shown').hidden = true;
  }
}

// -------------------------------------------------------------- undo / redo

async function history(which) {
  try {
    await api(`/${which}`, { method: 'POST' });
    await refresh();
  } catch (e) { say(e.message, true); }
}
$('#undoBtn').onclick = () => history('undo');
$('#redoBtn').onclick = () => history('redo');
window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
  if (document.activeElement?.matches('input, textarea')) return;
  e.preventDefault();
  history(e.shiftKey ? 'redo' : 'undo');
});

// ----------------------------------------------------------------- export

/**
 * STEP is the only export. A refusal (a failing assertion) comes back as JSON
 * with the reason, which is worth more in the status line than a broken download.
 */
$('#stepBtn').onclick = async () => {
  say('Exporting STEP…');
  try {
    const res = await fetch(cellURL('/export/step'));
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'model.step';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    say(`Saved ${name}`);
  } catch (e) { say(e.message, true); }
};
$('#checksBtn').addEventListener('click', () => api('/document/checks', { method: 'POST', body: { on: doc.checks === false } }).then(() => refresh({ structural: false })).catch((e) => say(e.message, true)));

// ------------------------------------------------------------------- live

/**
 * A cell program under way: the kernel sends a rough mesh of the shape its last op made (cells_progress),
 * so the model is watched being built, op by op, instead of appearing when the whole program is done.
 * One fetch at a time; a draft that lands mid-fetch is simply superseded by the next. The real mesh
 * replaces it when the refresh after the commit finishes.
 */
const stackSig = (d) => JSON.stringify(d.cells.map((c) => [c.id, c.prompt, c.code, c.refs, c.status, Object.keys(c.params || {})]));
/** The stack as just committed, drawn now: its mesh may be a minute away, and the refresh above waits for it. */
function showStack(d) {
  const sig = stackSig(d);
  if (sig === structureSig) return;
  doc = d; structureSig = sig; renderStack();
  $('#status').textContent = 'Evaluating…';
}
let draftRun = null;
function showDraft({ cell, op, kind }) {
  if (pick || viewingVersion !== null || viewingOption !== null) return;
  if (kind === 'done') {   // the run ended (an evaluate with no commit behind it): back to the real model
    if (/^Claude is looking/.test($('#status').textContent)) return;   // a render stays: it is what Claude asked to see
    if (/^(building |testing )/.test($('#status').textContent)) $('#status').textContent = '';
    if (lastMesh) setGeometry(lastMesh);
    paintReport();   // no cell is building any more
    return;
  }
  if (op === 'cell') {   // a cell began building: light it in the stack now, whatever the draft throttle does
    paintReport();   // the cell that was building is done: back to what is known of it
    for (const el of document.querySelectorAll('.cell')) {
      const on = el.dataset.id === cell, b = el.querySelector('.badge');
      el.classList.toggle('running', on);
      if (on && b) { b.className = 'badge running'; b.textContent = kind === 'assert' ? 'testing…' : 'building…'; el.scrollIntoView({ block: 'nearest' }); }
    }
    $('#status').textContent = `${kind === 'assert' ? 'testing' : 'building'} ${cell}…`;
    return;
  }
  if (draftRun) return;
  draftRun = apiMesh('/draft').then((m) => {
    setGeometry(m); frame(m.bbox);
    $('#status').textContent = kind === 'render' ? `Claude is looking at ${cell || 'the model'}` : `${kind === 'assert' ? 'testing' : 'building'} ${cell || ''} · ${op}…`;
  }).catch(() => {}).finally(() => { draftRun = null; });
}

/** Claude is still WRITING this cell (cadgang-ask streams it): the code appears as it is typed, before any call lands. */
function showTyping({ id, code, done }) {
  document.querySelectorAll('.cell-typing, .cell-ghost').forEach((n) => n.remove());
  if (done || !id) { paintReport(); if (/^Claude is writing/.test($('#status').textContent)) $('#status').textContent = ''; return; }
  let el = [...document.querySelectorAll('.cell')].find((e) => e.dataset.id === id);
  if (!el) {   // a cell that does not exist yet
    el = document.createElement('div'); el.className = 'cell-ghost';
    el.innerHTML = '<div class="cell-head"><span class="cell-id"></span><span class="badge running">writing…</span></div>';
    el.querySelector('.cell-id').textContent = id;
    $('#stack').querySelector('.empty')?.remove();
    $('#stack').append(el);
  } else { const b = el.querySelector('.badge'); if (b) { b.className = 'badge running'; b.textContent = 'writing…'; } }
  const pre = document.createElement('pre'); pre.className = 'cell-code cell-typing';
  pre.textContent = code.split('\n').slice(-18).join('\n');
  el.append(pre); el.scrollIntoView({ block: 'nearest' });
  $('#status').textContent = `Claude is writing ${id}…`;
}

function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    // A server that came back NEWER than this page: reload, so the page is never older than its server.
    if (msg.type === 'hello' && msg.version) { if (window.__pageVersion && window.__pageVersion !== msg.version) location.reload(); window.__pageVersion = msg.version; }
    // Only cell traffic matters here; the v1 graph shares the socket.
    // Non-structural on purpose: a real change of structure is caught by the
    // signature check inside, while a drawn line or a turned knob must not
    // remount every canvas on the page.
    if (msg.type === 'cells_project_active' && msg.session !== undefined) { lastActive = msg; if (!pinned) followProject(msg, `Following Claude in ${msg.name || 'the active project'}`); }
    if (msg.type === 'cells_changed' && sessionMatches(msg.session) && msg.revision !== doc.revision && !inFlight) { refresh({ structural: false }); if (msg.doc) showStack(msg.doc); }
    if (msg.type === 'cells_progress' && sessionMatches(msg.session)) showDraft(msg);
    if (msg.type === 'cells_typing' && sessionMatches(msg.session)) showTyping(msg);
    if (msg.type === 'history_changed') renderHistory();
    if (msg.type === 'options_changed') renderOptions();
    if (msg.type === 'snapshot_request') postSnapshot();
    if (msg.type === 'markup_changed') fetch('/api/view/markup').then((r) => r.json()).then((d) => markup.load(d.markups)).catch(() => {});
  };
  // Claude Code authoring in the background is the normal case, so a dropped
  // socket must not leave the transcript silently stale.
  ws.onclose = () => setTimeout(connect, 1500);
}

// -------------------------------------------------------------------- boot

if (document.documentElement.classList.contains('panel')) {
  // Docked: light or dark is the viewer's call (its data-theme), now and whenever it changes.
  const root = window.parent.document.documentElement;
  const follow = () => { theme = root.dataset.theme === 'dark' ? 'dark' : 'light'; applyTheme(); };
  new MutationObserver(follow).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  follow();
} else applyTheme();
if (followedSession || pinned) document.querySelector('.project-name').textContent = new URLSearchParams(location.search).get('name') || 'live';
resize();
fetch('/api/health')
  .then((r) => r.json())
  .then((h) => { $('#version').textContent = `v${h.version}`; })
  .catch(() => {});
await refresh();
connect();
