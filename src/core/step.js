/**
 * STEP/IGES/BREP import via occt-import-js (WASM OpenCascade).
 *
 * importCadFile() tessellates a CAD file buffer into one merged, welded
 * triangle mesh plus per-B-rep-face triangle ranges — the exact shape that
 * ModelDocument.addAsset() stores and the imported_mesh / extrude_face
 * blocks consume.
 */

import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { weldVertices, positionsBBox } from './mesh.js';
import { stepSolidStyles } from './stepstyle.js';

/**
 * importCadFile in its own worker thread: the server stays responsive, and
 * every import gets a fresh WASM heap (the importer's heap never shrinks).
 * The 32-bit heap caps at 2–4 GB, so a very large file fails here with a
 * message that says so instead of "not a valid STEP".
 */
export function importCadFileInWorker(buffer, { onProgress, ...opts } = {}, { timeoutMs = 600_000 } = {}) {
  return new Promise((resolve, reject) => {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const copy = new Uint8Array(bytes.byteLength); copy.set(bytes); // transfer our own copy, not the caller's
    const w = new Worker(fileURLToPath(new URL('./stepworker.js', import.meta.url)), { workerData: { buffer: copy, opts: { ...opts, progress: !!onProgress } }, transferList: [copy.buffer] });
    const mb = (bytes.byteLength / 1048576).toFixed(0);
    const timer = setTimeout(() => { w.terminate(); reject(new Error(`Gave up reading '${opts.name || 'file'}' (${mb} MB) after ${timeoutMs / 1000} s`)); }, timeoutMs);
    const started = performance.now();
    const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
    const finished = done((msg) => {
      if (!msg.ok) return reject(new Error(outOfMemory(msg.error) ? tooBig(opts.name, mb) : msg.error));
      msg.m.timings = { ...msg.m.timings, workerRoundTripMs: +(performance.now() - started).toFixed(2) };
      resolve(msg.m);
    });
    // onProgress(stage, fraction) cannot cross to the worker, so the worker posts each step back (stepworker.js)
    w.on('message', (msg) => (msg.progress ? onProgress?.(...msg.progress) : finished(msg)));
    w.once('error', done((e) => reject(new Error(outOfMemory(e?.message) ? tooBig(opts.name, mb) : String(e?.message || e)))));
    w.once('exit', (code) => { if (code !== 0) done(reject)(new Error(tooBig(opts.name, mb))); });
  });
}
const outOfMemory = (msg) => /malloc failed|out of memory|Cannot enlarge memory|Aborted/i.test(String(msg || ''));
const tooBig = (name, mb) => `'${name || 'file'}' (${mb} MB) is too big for the built-in importer, which ran out of memory — export it lighter (fewer parts, no PCB copper detail) and it will open`;

// The STEP text is read as one latin1 string for groups and colours; V8 caps a string at 2^29 - 24 chars.
const MAX_TEXT = 2 ** 29 - 24;

let occtPromise = null;

/** One-time async WASM init (~70ms); afterwards calls are synchronous. */
function getOcct() {
  occtPromise ??= import('occt-import-js').then((m) => m.default());
  return occtPromise;
}

function readerFor(occt, name = '') {
  const ext = String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (ext === 'igs' || ext === 'iges') return occt.ReadIgesFile.bind(occt);
  if (ext === 'brep') return occt.ReadBrepFile.bind(occt);
  return occt.ReadStepFile.bind(occt);
}

// Native OCCT (mac/occt, built into bin/ by mac/occt/build.sh): the same importer code as the
// WASM one, parallel meshing, no 32-bit heap — 3–5× faster and opens files the WASM heap can't.
// The WASM importer stays as the fallback where the binary isn't built.
const BUILT = fileURLToPath(new URL('../../bin/cadgang-occt', import.meta.url));
const native = () => process.env.CADGANG_OCCT || BUILT;   // the variable is for the tests
const hasNative = () => process.env.CADGANG_WASM !== '1' && fs.existsSync(native());

/** Run cadgang-occt on the buffer; returns what occt-import-js's Read*File returns. */
async function readNative(buffer, name, linearDeflection, angularDeflection, timeoutMs, instances = false, onProgress = null) {
  const ext = String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const fmt = ext === 'igs' || ext === 'iges' ? 'iges' : ext === 'brep' ? 'brep' : 'step';
  const tmp = path.join(os.tmpdir(), `cadgang-${process.pid}-${randomUUID()}.${fmt}`);
  await fs.promises.writeFile(tmp, buffer);
  try {
    const out = await new Promise((resolve, reject) => {
      const child = execFile(native(), [fmt, tmp, String(linearDeflection), String(angularDeflection), ...(instances ? ['instances'] : []), ...(onProgress ? ['progress'] : [])],
        { encoding: 'buffer', maxBuffer: 2 ** 32, timeout: timeoutMs, killSignal: 'SIGKILL' }, (e, stdout) => e ? reject(e) : resolve(stdout));
      // Asked with `progress`, the importer says where it is on stderr, "P <stage> <0..1>" (mac/occt/importer-utils.hpp).
      // A line cut in two by a chunk reads as a coarser number or as nothing; the next line puts it right.
      if (onProgress) child.stderr?.on('data', (d) => { for (const m of String(d).matchAll(/^P (\w+) ([\d.]+)$/gm)) onProgress(m[1], +m[2]); });
    });
    return { success: true, ...parseNative(out) };
  } catch (e) {
    // Stopped here, by the clock: the worker's own timeout only ends the worker, and the importer went on for as long as OCCT's healing took (a core, for an hour)
    if (e.killed) throw new Error(`Gave up reading '${name}' (${(buffer.byteLength / 1048576).toFixed(0)} MB) after ${Math.round(timeoutMs / 1000)} s`);
    return { success: false, died: !!e.signal };   // died: killed by a signal (an OCCT exception nothing caught), not a refusal
  }
  finally { fs.promises.rm(tmp, { force: true }); }
}
/** main.cpp's stream → what occt-import-js returns: { meshes, root } (root is null from an older binary).
 *  A mesh the binary wrote as a repeat of an earlier one (asked for with `instances`) is { name, color, of, at }:
 *  the earlier mesh's index and the rows of the rigid 3x4 that takes that mesh's vertices to this one's. */
export function parseNative(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), meshes = [];
  let o = 0;
  const u32 = () => { const v = dv.getUint32(o, true); o += 4; return v; };
  const f32s = (n) => { const a = new Float32Array(n); for (let i = 0; i < n; i++, o += 4) a[i] = dv.getFloat32(o, true); return a; };
  for (let nameLen; (nameLen = u32()) !== 0xFFFFFFFF;) {
    const again = nameLen === 0xFFFFFFFE;   // a repeated part (asked for with `instances`): no triangles, an earlier mesh and a placement
    if (again) nameLen = u32();
    const name = buf.subarray(o, o + nameLen).toString('utf8'); o += nameLen;
    const color = dv.getUint8(o++) ? Array.from(f32s(3)) : null;
    if (again) { const of = u32(), at = []; for (let i = 0; i < 12; i++, o += 8) at.push(dv.getFloat64(o, true)); meshes.push({ name, color, of, at }); continue; }
    const nv = u32(), position = f32s(nv * 3);
    const normal = dv.getUint8(o++) ? f32s(nv * 3) : null;
    const nt = u32(), index = new Uint32Array(nt * 3);
    for (let i = 0; i < nt * 3; i++) index[i] = u32();
    const brep_faces = [];
    for (let nf = u32(); nf--;) { const first = u32(), last = dv.getInt32(o, true); o += 4; brep_faces.push({ first, last }); }
    meshes.push({ name, color, attributes: { position: { array: position }, ...(normal && { normal: { array: normal } }) }, index: { array: index }, brep_faces });
  }
  const node = () => {
    const nameLen = u32(), name = buf.subarray(o, o + nameLen).toString('utf8'); o += nameLen;
    const own = []; for (let n = u32(); n--;) own.push(u32());
    const children = []; for (let n = u32(); n--;) children.push(node());
    return { name, meshes: own, children };
  };
  return { meshes, root: o < buf.byteLength ? node() : null };
}

// OCCT reads a STEP colour as sRGB and hands back linear light; the page (and stepstyle.js, from the text) speak sRGB
const srgb = (color) => (Array.isArray(color) && color.length === 3 ? color.map((c) => +(c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055).toFixed(3)) : null);

// A face entity, not the letters: SURFACE_STYLE_USAGE and SURFACE_SIDE_STYLE (a colour, in an export of nothing) have FACE in them.
const hasFaces = (buf) => ['ADVANCED_FACE', 'FACE_SURFACE', 'FACE_BOUND', 'FACE_OUTER_BOUND', 'TRIANGULATED_FACE'].some((t) => buf.indexOf(t) >= 0);

/** p moved by the rows of a 3x4 (`at`), or turned only (a normal). */
const moved = (at, x, y, z, turnOnly = false) => [0, 4, 8].map((r) => at[r] * x + at[r + 1] * y + at[r + 2] * z + (turnOnly ? 0 : at[r + 3]));

/**
 * buffer: Buffer|Uint8Array of the CAD file.
 * Options: name (filename, picks the reader by extension), linearDeflection
 * (bounding-box ratio, smaller = finer), angularDeflection (radians), instances,
 * onProgress(stage, fraction): called as the native importer goes, stage 'parse' | 'transfer' | 'mesh' and how far
 * through it (0..1, a count of parts, not of time). The WASM importer says nothing until it is done.
 * Returns { name, positions, normals, indices, faces:[{first,count}], bbox,
 *           vertexCount, triangleCount, faceCount, timings }. Geometry stays in
 * typed arrays; metadata is plain JavaScript.
 * With `instances` (the viewer asks: the native importer only, the WASM one has no such thing to say), a part the
 * file places more than once is in the triangles once. Each later body of it is { of, at } besides its name and
 * colour: the body it repeats and the rows of the rigid 3x4 from that body's vertices to its own; its first and
 * count are that body's, and no face is listed for it twice. Everyone else gets every body written out, as before.
 */
export async function importCadFile(buffer, { name = 'import.step', linearDeflection = 0.001, angularDeflection = 0.5, timeoutMs = 590_000, instances = false, onProgress = null } = {}) {
  const started = performance.now();
  const readStarted = performance.now();
  let result = hasNative() ? await readNative(buffer, name, linearDeflection, angularDeflection, timeoutMs, instances, onProgress) : null;
  // The native importer died on the file (1 of 2,573 on one Mac: Standard_OutOfRange); the WASM build of the
  // same importer reads it. A file it merely refuses, the WASM one refuses too, so that is not tried twice.
  const importer = result && !(result.died && buffer.byteLength < 150 * 1048576) ? 'native' : 'wasm';
  if (importer === 'wasm') result = readerFor(await getOcct(), name)(new Uint8Array(buffer), {
    linearUnit: 'millimeter',
    linearDeflectionType: 'bounding_box_ratio',
    linearDeflection,
    angularDeflection,
  });
  const readMs = performance.now() - readStarted;
  if (!result?.success || !result.meshes?.length) {
    // The importer swallows its own out-of-memory (a 465 MB PCB export: 10 M
    // entities, 14k solids) and reports plain failure; size tells the two apart.
    const mb = buffer.byteLength / 1048576;
    if (mb > 150) throw new Error(tooBig(name, mb.toFixed(0)));
    // a STEP with a header and a product but no faces (an empty export; 7 of 2,500 files on one Mac) is the file's fault, not the format's
    if (!/\.(igs|iges|brep)$/i.test(name) && !hasFaces(Buffer.from(buffer.buffer ?? buffer, buffer.byteOffset ?? 0, buffer.byteLength))) throw new Error(`'${name}' has no geometry — the export is empty (no faces in the file)`);
    throw new Error(`Could not read '${name}' — not a valid STEP/IGES/BREP file?`);
  }

  // Merge sub-meshes, re-offsetting vertex indices and face triangle ranges.
  const mergeStarted = performance.now();
  let vTotal = 0, iTotal = 0;
  const drawn = result.meshes.filter((m) => m.of == null);   // the rest repeat one of these
  for (const m of drawn) {
    vTotal += m.attributes.position.array.length / 3;
    iTotal += m.index.array.length;
  }
  const positions = new Float32Array(vTotal * 3);
  // OCCT's exact surface normals; null if any mesh lacks them (the viewer then averages its own).
  let normals = drawn.every((m) => m.attributes.normal?.array?.length === m.attributes.position.array.length) ? new Float32Array(vTotal * 3) : null;
  const indices = new Uint32Array(iTotal);
  const faces = [];
  const bodies = []; // one per imported solid: {first, count, name} in triangles
  let vOff = 0, iOff = 0;
  for (const m of result.meshes) {
    if (m.of != null) {   // a repeat: the first one's triangles, its own name and colour
      const first = bodies[m.of], named = String(m.name || '').trim();
      bodies.push({ first: first.first, count: first.count, name: named && !/^Open CASCADE/i.test(named) ? named : `body ${bodies.length + 1}`, color: srgb(m.color), of: m.of, at: m.at });
      continue;
    }
    positions.set(m.attributes.position.array, vOff * 3);
    normals?.set(m.attributes.normal.array, vOff * 3);
    const idx = m.index.array;
    for (let i = 0; i < idx.length; i++) indices[iOff + i] = idx[i] + vOff;
    const triOff = iOff / 3, triCount = idx.length / 3;
    // OCCT's writer names unnamed solids after itself ("Open CASCADE STEP translator 7.6 1.2"); say "body 2".
    const raw = String(m.name || '').trim();
    bodies.push({ first: triOff, count: triCount, name: raw && !/^Open CASCADE/i.test(raw) ? raw : `body ${bodies.length + 1}`, color: srgb(m.color) });
    const brep = Array.isArray(m.brep_faces) && m.brep_faces.length ? m.brep_faces : null;
    if (brep) {
      for (const f of brep) {
        const count = f.last - f.first + 1;
        if (count > 0) faces.push({ first: triOff + f.first, count });
      }
    } else {
      faces.push({ first: triOff, count: triCount });
    }
    vOff += m.attributes.position.array.length / 3;
    iOff += idx.length;
  }

  const mergeMs = performance.now() - mergeStarted;

  // Groups: the importer flattens nested assemblies, so read the product tree from the STEP text itself.
  const metadataStarted = performance.now();
  if (!/\.(igs|iges|brep)$/i.test(name)) {
    const parents = stepParents(buffer);
    for (const b of bodies) { const p = parents.get(b.name); if (p?.length) b.path = p; }
    fillStyles(buffer, result, bodies, parents);
    // A PCB export (Flamingo writes the board first, then its silk, pads and parts): all of it rides the board,
    // so an exploded assembly keeps the parts on their board.
    const head = Buffer.from(buffer.buffer ?? buffer, buffer.byteOffset ?? 0, Math.min(400, buffer.byteLength)).toString('latin1');
    if (/FILE_DESCRIPTION\s*\(\s*\(\s*'Flamingo PCB export'/.test(head)) for (let i = 1; i < bodies.length; i++) bodies[i].rides = 0;
  }

  const metadataMs = performance.now() - metadataStarted;

  // Weld duplicated vertices along B-rep face borders (triangle order is
  // preserved, so the face ranges stay valid).
  const bbox = positionsBBox(positions);
  // The box is the whole model's, repeats in their own places too: the weld below is as fine as it was with every body written out.
  if (bbox) for (const b of bodies) if (b.of != null) for (let i = b.first * 3, end = (b.first + b.count) * 3; i < end; i++) {
    const v = indices[i] * 3, p = moved(b.at, positions[v], positions[v + 1], positions[v + 2]);
    for (let k = 0; k < 3; k++) { if (p[k] < bbox.min[k]) bbox.min[k] = p[k]; if (p[k] > bbox.max[k]) bbox.max[k] = p[k]; }
  }
  const diag = bbox ? Math.hypot(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]) : 1;
  const weldStarted = performance.now();
  const welded = weldVertices(positions, indices, Math.max(diag * 1e-6, 1e-5), normals);
  const weldMs = performance.now() - weldStarted;

  return {
    name,
    // Keep geometry typed end-to-end. The worker transfers these buffers and the
    // HTTP packer views them directly, avoiding two complete copies of a large model.
    positions: welded.positions,
    normals: welded.normals,
    indices: welded.indices,
    faces,
    bodies,
    bbox,
    vertexCount: welded.positions.length / 3,
    triangleCount: welded.indices.length / 3,
    faceCount: faces.length,
    timings: {
      readMs: +readMs.toFixed(2), mergeMs: +mergeMs.toFixed(2),
      metadataMs: +metadataMs.toFixed(2), weldMs: +weldMs.toFixed(2),
      totalMs: +(performance.now() - started).toFixed(2),
      importer,
    },
  };
}

/**
 * What the importer missed, from the STEP text (stepstyle.js): a solid's colour when it is styled
 * on the solid inside a part's compound (Fusion writes every body so; the WASM importer drops it),
 * the file's material name ("Steel - Satin", which the MATERIALS guess reads first), and the
 * solid's own name where the importer only had "body 7" — its part becomes the folder above it.
 * Mesh k of a part is that part's solid k when the counts agree, else solid i of the file is mesh i.
 */
function fillStyles(buffer, result, bodies, parents) {
  if (buffer.byteLength > MAX_TEXT) return;
  const styles = stepSolidStyles(Buffer.from(buffer.buffer ?? buffer, buffer.byteOffset ?? 0, buffer.byteLength).toString('latin1'));
  const fromText = styles.solids.length === bodies.length ? [...styles.solids] : [];
  const partOf = [];
  (function walk(node) {
    if (!node) return;
    const own = styles.parts.get(node.name);
    (node.meshes ?? []).forEach((i, k) => { partOf[i] = node.name; if (own?.length === node.meshes.length) fromText[i] = own[k]; });
    for (const c of node.children ?? []) walk(c);
  })(result.root);   // the importer's tree (the native binary streams it after the meshes)
  bodies.forEach((b, i) => {
    const st = fromText[i];
    // OCCT's writer names an unnamed product after itself ("Open CASCADE STEP translator 7.6 2.1"): no part, no folder
    const part = partOf[i] && !/^Open CASCADE/i.test(partOf[i]) ? partOf[i] : null;
    // an unnamed body with no path of its own still sits in the part the importer found it in
    if (!b.path?.length && part && /^body \d+$/.test(b.name) && !st?.name) b.path = [...(parents.get(part) ?? []), part];
    if (!st) return;
    if (!b.color && st.color) b.color = st.color.map((c) => +c.toFixed(3));
    if (st.opacity < 1) b.opacity = +st.opacity.toFixed(3);
    if (st.material) b.material = st.material;
    if (/^body \d+$/.test(b.name) && st.name) {
      b.name = st.name;
      if (part) b.path = [...(parents.get(part) ?? b.path ?? []), part];
    }
  });
}

/**
 * The assembly path of each product in a STEP file, from its text: PRODUCT names joined through
 * PRODUCT_DEFINITION(_FORMATION) and NEXT_ASSEMBLY_USAGE_OCCURRENCE (parent → child). Returns
 * Map(product name → [group, subgroup, …]) without the single top assembly, and without a wrapper
 * that holds only that one part (cadquery writes every part as `name` → `name_part`).
 * ponytail: a product used under several parents takes its first one; instance paths if that matters.
 */
export function stepParents(buffer) {
  const out = new Map();
  if (buffer.byteLength > MAX_TEXT) return out;
  const text = Buffer.from(buffer.buffer ?? buffer, buffer.byteOffset ?? 0, buffer.byteLength).toString('latin1');
  if (!text.includes('NEXT_ASSEMBLY_USAGE_OCCURRENCE')) return out;
  const unq = (s) => s.replace(/''/g, "'").replace(/\\X2\\([0-9A-F]+)\\X0\\/g, (_, h) => String.fromCharCode(...h.match(/.{4}/g).map((x) => parseInt(x, 16))));
  const prod = new Map(), formation = new Map(), def = new Map(), up = new Map(), kids = new Map();
  for (const m of text.matchAll(/#(\d+)\s*=\s*PRODUCT\s*\(\s*'((?:[^']|'')*)'/g)) prod.set(m[1], unq(m[2]));
  for (const m of text.matchAll(/#(\d+)\s*=\s*PRODUCT_DEFINITION_FORMATION(?:_WITH_SPECIFIED_SOURCE)?\s*\([^;]*?#(\d+)\s*(?:,\s*\.\w+\.\s*)?\)\s*;/g)) formation.set(m[1], m[2]);
  for (const m of text.matchAll(/#(\d+)\s*=\s*PRODUCT_DEFINITION\s*\(\s*'(?:[^']|'')*'\s*,\s*'(?:[^']|'')*'\s*,\s*#(\d+)/g)) def.set(m[1], prod.get(formation.get(m[2])));
  // Walked by the definitions themselves, not their names: a part named like the assembly above it (a one-part
  // export, both called 'lid') was its own parent by name, and its path was that name 64 times over.
  for (const m of text.matchAll(/NEXT_ASSEMBLY_USAGE_OCCURRENCE\s*\([^#;]*#(\d+)\s*,\s*#(\d+)/g)) {
    const [, parent, child] = m;
    if (def.get(parent) == null || def.get(child) == null) continue;
    if (!up.has(child)) up.set(child, parent);
    kids.set(parent, (kids.get(parent) ?? 0) + 1);
  }
  const tops = new Set([...up.values()].filter((p) => !up.has(p)));
  for (const child of up.keys()) {
    const path = [];
    for (let p = up.get(child), guard = 0; p != null && guard < 64; p = up.get(p), guard++) path.unshift(p);
    if (tops.size === 1 && tops.has(path[0])) path.shift();
    if (path.length && kids.get(path[path.length - 1]) === 1 && !kids.has(child)) path.pop();
    if (!out.has(def.get(child))) out.set(def.get(child), path.map((p) => def.get(p)));
  }
  return out;
}
