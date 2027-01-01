/**
 * The buffer the server sends for a CAD file (pack in src/server/view.js):
 *   [u32 nPos, nIdx, nFaces, nBodies, nNameBytes, nNrm][f32 pos][f32 nrm][u32 idx][u32 face first,count…][u32 body first,count…][utf8 JSON names]
 * A body is a triangle range, a face a range inside its body, both in triangle order.
 *
 * REPEATED PARTS. Asked with `instances=1`, a part the file places more than once (a screw, a resistor) is in the
 * triangles once. Each later body of it has the first one's range and, in its names entry, `of` (that body's index)
 * and `at`: the rows of the rigid 3x4 that takes the first one's vertices to its own. No face is listed for it.
 * The page draws such a body from the first one's geometry (web/view.js parseCad). flatCad writes every body out in
 * full again: what a project file and a shared link hold, so any version of the page reads them.
 */

/** The buffer's parts as views into it, and its names as objects ({ name, path?, color?, …, of?, at? }). */
export function readCad(buffer) {
  const [nPos, nIdx, nFaces, nBodies, nNameBytes, nNrm] = new Uint32Array(buffer, 0, 6);
  let off = 24;
  const pos = new Float32Array(buffer, off, nPos); off += nPos * 4;
  const nrm = nNrm ? new Float32Array(buffer, off, nNrm) : null; off += nNrm * 4;
  const idx = new Uint32Array(buffer, off, nIdx); off += nIdx * 4;
  const faces = new Uint32Array(buffer, off, nFaces * 2); off += nFaces * 8;
  const bodies = new Uint32Array(buffer, off, nBodies * 2); off += nBodies * 8;
  const names = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, off, nNameBytes)));
  return { pos, nrm, idx, faces, bodies, names: names.map((n) => (typeof n === 'string' ? { name: n } : n)), raw: names };   // older servers send bare names
}

/** The triangles of one body as their own arrays (vertices compacted so its bounding box is its own). */
export function subGeometry(pos, idx, first, count, nrm = null) {
  const map = new Map(); const outIdx = new Uint32Array(count * 3); const outPos = [], outNrm = [];
  for (let i = 0; i < count * 3; i++) {
    const v = idx[first * 3 + i];
    let j = map.get(v);
    if (j === undefined) {
      j = map.size; map.set(v, j); outPos.push(pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]);
      if (nrm) outNrm.push(nrm[3 * v], nrm[3 * v + 1], nrm[3 * v + 2]);
    }
    outIdx[i] = j;
  }
  return { pos: Float32Array.from(outPos), idx: outIdx, nrm: nrm ? Float32Array.from(outNrm) : null };
}

/** `at` (rows of a 3x4) as the 16 numbers of a column-major 4x4: what THREE.Matrix4.fromArray takes. */
export const atToMatrix = (at) => [at[0], at[4], at[8], 0, at[1], at[5], at[9], 0, at[2], at[6], at[10], 0, at[3], at[7], at[11], 1];

/** The same model with every repeated part written out: the layout with no `of` in it. A buffer without repeats comes back as it is. */
export function flatCad(buffer) {
  const { pos, nrm, idx, faces, bodies, names, raw } = readCad(buffer);
  if (!names.some((n) => n.of != null)) return buffer;
  const nBodies = names.length, nFaces = faces.length / 2;
  // each drawn body's faces: they run in triangle order, as the bodies that own them do
  const own = new Array(nBodies);
  for (let b = 0, fi = 0; b < nBodies; b++) {
    if (names[b].of != null) continue;
    const first = bodies[2 * b], end = first + bodies[2 * b + 1], from = fi;
    while (fi < nFaces && faces[2 * fi] < end) fi++;
    own[b] = [from, fi];
  }
  const outPos = [pos], outNrm = [nrm], outIdx = [], outFaces = [], outBodies = new Uint32Array(nBodies * 2);
  let nV = pos.length / 3, nT = 0;
  for (let b = 0; b < nBodies; b++) {
    const of = names[b].of ?? b, first = bodies[2 * of], count = bodies[2 * of + 1], [f0, f1] = own[of];
    outBodies[2 * b] = nT; outBodies[2 * b + 1] = count;
    for (let f = f0; f < f1; f++) outFaces.push(faces[2 * f] - first + nT, faces[2 * f + 1]);
    if (of === b) outIdx.push(idx.subarray(first * 3, (first + count) * 3));
    else {
      const sub = subGeometry(pos, idx, first, count, nrm), at = names[b].at;
      for (const [a, turnOnly] of [[sub.pos, false], [sub.nrm, true]]) {
        if (!a) continue;
        for (let i = 0; i < a.length; i += 3) {
          const x = a[i], y = a[i + 1], z = a[i + 2];
          for (let r = 0; r < 3; r++) a[i + r] = at[4 * r] * x + at[4 * r + 1] * y + at[4 * r + 2] * z + (turnOnly ? 0 : at[4 * r + 3]);
        }
      }
      for (let i = 0; i < sub.idx.length; i++) sub.idx[i] += nV;
      outPos.push(sub.pos); outNrm.push(sub.nrm); outIdx.push(sub.idx);
      nV += sub.pos.length / 3;
    }
    nT += count;
  }
  // a names entry as it was before `of` and `at` went in: a bare name where that was all there was
  const text = new TextEncoder().encode(JSON.stringify(raw.map((n) => {
    if (n?.of == null) return n;
    const { of, at, ...rest } = n;
    return Object.keys(rest).length === 1 ? rest.name : rest;
  })));
  const cat = (T, list) => { const out = new T(list.reduce((n, a) => n + (a?.length ?? 0), 0)); let o = 0; for (const a of list) if (a) { out.set(a, o); o += a.length; } return out; };
  const P = cat(Float32Array, outPos), N = nrm ? cat(Float32Array, outNrm) : new Float32Array(), I = cat(Uint32Array, outIdx), F = Uint32Array.from(outFaces);
  const head = Uint32Array.of(P.length, I.length, F.length / 2, nBodies, text.length, N.length);
  const out = new Uint8Array(24 + (P.length + N.length + I.length + F.length + outBodies.length) * 4 + text.length);
  let o = 0;
  for (const a of [head, P, N, I, F, outBodies]) { out.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), o); o += a.byteLength; }
  out.set(text, o);
  return out.buffer;
}

// ON THE PAGE. A repeated part's mesh shares the first one's geometry (so its triangles, its edges and its ray tree are held
// once) and has userData.home: the rigid matrix from the geometry's numbers, which are where the first one stands, to its
// own rest place. Its position and quaternion stay what every body's are, the pose on top of rest (explode, joint, triad);
// its matrix is pose × home (web/view.js homed). So, for any body:
//   matrixWorld   the geometry's numbers → the world: rays, drawing, whatever reads the vertices where they are now
//   fromRest(m)   the rest frame → the world. What is kept with a file (joints, marks, dims, placements) is in the rest frame
//   restBox(m)    its box at rest. Never geometry.boundingBox for where a body is
//   atRest(m)     moves a vertex read from the geometry to rest
/** Rest frame → world, for a body whose matrixWorld is current (or pass its `matrix`). The body's own matrix when it is no repeat. */
export const fromRest = (m, M = m.matrixWorld) => (m.userData.home ? M.clone().multiply(m.userData.home.clone().invert()) : M);
const same = (v) => v;
export const atRest = (m) => { const H = m.userData.home; return H ? (v) => v.applyMatrix4(H) : same; };
export function restBox(m) {
  const g = m.geometry, H = m.userData.home;
  if (!g.boundingBox) g.computeBoundingBox();
  if (!H) return g.boundingBox;
  if (!m.userData.restBox) {   // from every vertex: the first one's box turned would be a looser box than this part's own
    const b = m.userData.restBox = g.boundingBox.clone().makeEmpty(), p = g.getAttribute('position'), v = b.min.clone();
    for (let i = 0; i < p.count; i++) b.expandByPoint(v.fromBufferAttribute(p, i).applyMatrix4(H));
  }
  return m.userData.restBox;
}
