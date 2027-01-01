/**
 * Server-side preview of a tessellated solid — no GPU, no browser.
 * Returns a PNG buffer (encoder built on node:zlib).
 */

import zlib from 'node:zlib';
import { GLYPHS } from './fea.js';

/**
 * Rasterise a tessellated solid: the exact surfaces' own triangles, flat-shaded
 * with a depth buffer, and the B-rep edges drawn over them so a shallow boss
 * or a groove reads as a shape rather than a shade. Replaces raymarching a
 * distance field built from the same mesh, which cost a minute on a thread
 * and scattered marching artefacts around anything curved.
 */
export function renderMesh(mesh, edges, bounds, opts = {}) { return renderScene(mesh, edges, bounds, opts).png; }

/**
 * The same picture with what it shows: { png, labels: [{ type, i, x, y }], skipped: { faces, edges }, faceAt(x, y), cam, section }.
 *   opts.section { axis: 0|1|2, at, keep: 1|-1 (default: the side away from the eye) }: only the side of the plane
 *     `keep` points to is drawn, and the view closes in on it. Where the cut runs through material it is capped,
 *     hatched in a tone per body (opts.bodies [{ first, count }] in triangles). A pixel is capped when an odd number
 *     of the body's kept surfaces lie along its ray: the ray meets the plane inside the solid.
 *     ponytail: that counts on a closed mesh; an open one gets a wrong cap.
 *   opts.labels { faces, edges }: numbers drawn on the picture. faces: true numbers each mesh.faces group by its place
 *     in that list, where the face is seen deepest inside its own outline. edges: one polyline [[x, y, z], ...] (or
 *     null) per edge, numbered by place, at the middle of what is seen of it. A thin face's number stands beside it
 *     on a leader. A face or edge seen too small, or with no room left near it, is counted in `skipped`.
 */
export function renderScene(mesh, edges, bounds, opts = {}) {
  const width = Math.max(64, Math.min(1600, opts.width ?? 640));
  const height = Math.max(64, Math.min(1200, opts.height ?? 480));
  let cam = camera(bounds, opts, width, height);
  const sec = opts.section && { ...opts.section, keep: opts.section.keep || (cam.eye[opts.section.axis] > opts.section.at ? -1 : 1) };
  if (sec) {   // look at what is left
    const { min, max } = bounds, left = { min: [...min], max: [...max] };
    (sec.keep > 0 ? left.min : left.max)[sec.axis] = Math.max(min[sec.axis], Math.min(max[sec.axis], sec.at));
    cam = camera(left, opts, width, height);
  }
  const px = Buffer.alloc(width * height * 3);
  const depth = new Float32Array(width * height).fill(Infinity);
  // 'paper' is the app's own look (white, stainless, blueprint edges) for the
  // thumbnails the UI shows; the default dark render is the v1 preview.
  const paper = opts.theme === 'paper';
  const bgTop = paper ? [255, 255, 255] : [24, 26, 33], bgBot = paper ? [255, 255, 255] : [10, 11, 15];
  for (let j = 0; j < height; j++) {
    const g = j / height;
    for (let i = 0; i < width; i++) {
      const o = (j * width + i) * 3;
      px[o] = bgTop[0] + (bgBot[0] - bgTop[0]) * g;
      px[o + 1] = bgTop[1] + (bgBot[1] - bgTop[1]) * g;
      px[o + 2] = bgTop[2] + (bgBot[2] - bgTop[2]) * g;
    }
  }

  const P = mesh.positions; const I = mesh.indices;
  const C = opts.colors ?? null;
  const nVerts = P.length / 3;
  const sx = new Float32Array(nVerts), sy = new Float32Array(nVerts), sz = new Float32Array(nVerts);
  for (let v = 0; v < nVerts; v++) {
    const [x, y, z] = cam.project([P[3 * v], P[3 * v + 1], P[3 * v + 2]]);
    sx[v] = x; sy[v] = y; sz[v] = z;
  }
  const l1 = norm3([0.5, -0.6, 0.65]);
  const l2 = norm3([-0.6, 0.3, -0.2]);
  const base = paper ? [185, 184, 179] : [96, 158, 255];
  const glow = paper ? 0.45 : 1;   // specular/rim read as blown-out on white
  const kept = sec ? (p) => (p[sec.axis] - sec.at) * sec.keep : null;
  // the part of a → b on the kept side, cut where it crosses the plane (always worked out from the kept end, so two triangles sharing an edge cut it at one point)
  const cross = (k, r, dk, dr) => { const f = dk / (dk - dr), p = [0, 1, 2].map((c) => k[c] + (r[c] - k[c]) * f); p[sec.axis] = sec.at; return p; };
  const clip = (a, b) => { const da = kept(a), db = kept(b); return da <= 0 && db <= 0 ? null : da <= 0 ? [cross(b, a, db, da), b] : db <= 0 ? [a, cross(a, b, da, db)] : [a, b]; };
  const caps = sec && kept(cam.eye) < 0;   // seen from the side that was cut away; from the other side the cut faces away
  const parity = caps ? new Uint8Array(width * height) : null, capOf = caps ? new Uint16Array(width * height) : null;
  const ids = opts.labels ? new Int32Array(width * height).fill(-1) : null, groups = mesh.faces || [];
  const bodies = opts.bodies?.length ? opts.bodies : [{ first: 0, count: I.length / 3 }];
  const cap = (b) => {
    const tint = CAP_TINTS[b % CAP_TINTS.length];
    for (let idx = 0; idx < parity.length; idx++) {
      if (!parity[idx]) continue;
      parity[idx] = 0;
      const x = idx % width, y = (idx - x) / width, z = (sec.at - cam.eye[sec.axis]) / cam.ray(x + 0.5, y + 0.5)[sec.axis];
      if (!(z > 0)) continue;
      depth[idx] = z; capOf[idx] = b + 1; if (ids) ids[idx] = -1;   // nothing kept is nearer than the plane
      const k = (x + (b % 2 ? y : height - y)) % 7 ? 1 : 0.55, o = idx * 3;   // hatched, leaning the other way on the next body
      px[o] = tint[0] * k; px[o + 1] = tint[1] * k; px[o + 2] = tint[2] * k;
    }
  };
  let face = 0, body = 0;
  for (let t = 0; t < I.length; t += 3) {
    if (parity) while (bodies[body + 1] && t / 3 >= bodies[body].first + bodies[body].count) cap(body++);
    if (ids) while (groups[face] && t / 3 >= groups[face].first + groups[face].count) face++;
    const a = I[t], b = I[t + 1], c = I[t + 2];
    if (sz[a] <= 0 || sz[b] <= 0 || sz[c] <= 0) continue;
    const pa = [P[3 * a], P[3 * a + 1], P[3 * a + 2]];
    const pb = [P[3 * b], P[3 * b + 1], P[3 * b + 2]];
    const pc = [P[3 * c], P[3 * c + 1], P[3 * c + 2]];
    const da = sec ? kept(pa) : 1, db = sec ? kept(pb) : 1, dc = sec ? kept(pc) : 1;
    if (da <= 0 && db <= 0 && dc <= 0) continue;
    let n = norm3(cross3(sub3(pb, pa), sub3(pc, pa)));
    // Shade both sides the same: a face seen from behind is still that face.
    if (dot3(n, cam.fwd) > 0) n = [-n[0], -n[1], -n[2]];
    const d1 = Math.max(dot3(n, l1), 0);
    const d2 = Math.max(dot3(n, l2), 0) * 0.35;
    const rim = Math.pow(1 - Math.max(-dot3(n, cam.fwd), 0), 3) * 0.35;
    const spec = Math.pow(Math.max(dot3(reflect(cam.fwd, n), l1), 0), 24) * 0.5;
    const L = (paper ? 0.42 : 0.16) + d1 * (paper ? 0.6 : 0.85) + d2;
    // opts.colors: [r, g, b] 0..1 at each vertex (a stress map): the triangle takes their mean, and no highlight washes it out
    const tint = C ? [0, 1, 2].map((k) => 85 * (C[3 * a + k] + C[3 * b + k] + C[3 * c + k])) : base, shine = C ? 0 : glow;
    const col = [
      clamp8(tint[0] * L + 255 * (spec + rim * 0.6) * shine),
      clamp8(tint[1] * L + 255 * (spec + rim * 0.6) * shine),
      clamp8(tint[2] * L + 255 * (spec + rim) * shine),
    ];
    if (da > 0 && db > 0 && dc > 0) { rasterTriangle(px, depth, width, height, [sx[a], sy[a], sz[a]], [sx[b], sy[b], sz[b]], [sx[c], sy[c], sz[c]], col, ids, face, parity); continue; }
    const poly = [];   // the triangle crosses the plane: what is left of it, as a fan
    for (const [p, q, dp, dq] of [[pa, pb, da, db], [pb, pc, db, dc], [pc, pa, dc, da]]) {
      if (dp > 0) poly.push(cam.project(p));
      if ((dp > 0) !== (dq > 0)) poly.push(cam.project(dp > 0 ? cross(p, q, dp, dq) : cross(q, p, dq, dp)));
    }
    for (let k = 2; k < poly.length; k++) rasterTriangle(px, depth, width, height, poly[0], poly[k - 1], poly[k], col, ids, face, parity);
  }
  if (parity) {
    cap(body);
    for (let idx = 0; idx + width < capOf.length; idx++) if (capOf[idx] !== capOf[idx + 1] && (idx + 1) % width || capOf[idx] !== capOf[idx + width]) px.fill(0, idx * 3, idx * 3 + 3);   // the cut's outline, and the line between two bodies
  }

  // Edges: the B-rep's own curves, drawn where they are not behind a surface.
  const lines = edges?.lines || [];
  const dark = paper ? [47, 93, 138] : [10, 12, 18];
  for (let k = 0; k + 5 < lines.length; k += 6) {
    const seg = [[lines[k], lines[k + 1], lines[k + 2]], [lines[k + 3], lines[k + 4], lines[k + 5]]], s = sec ? clip(...seg) : seg;
    if (!s) continue;
    const p = cam.project(s[0]);
    const q = cam.project(s[1]);
    if (p[2] <= 0 || q[2] <= 0) continue;
    rasterLine(px, depth, width, height, p, q, dark, cam.radius * 4e-3);
  }

  const labels = [], skipped = { faces: 0, edges: 0 };
  if (ids) {
    const want = [];   // { type, i, x, y, room }: the largest faces first, then the edges
    if (opts.labels.faces) {
      // how deep inside its own face each pixel is (city-block): the deepest pixel of a face is where its number goes
      const deep = new Uint16Array(width * height), at = (x, y) => (x < 0 || y < 0 || x >= width || y >= height ? -2 : ids[y * width + x]);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const i = y * width + x, f = ids[i]; deep[i] = f < 0 || at(x - 1, y) !== f || at(x, y - 1) !== f || at(x + 1, y) !== f || at(x, y + 1) !== f ? 0 : Math.min(deep[i - 1], deep[i - width]) + 1; }
      for (let i = deep.length - 1; i >= 0; i--) if (deep[i]) deep[i] = Math.min(deep[i], deep[i + 1] + 1, deep[i + width] + 1);
      const best = new Map();
      for (let i = 0; i < deep.length; i++) if (ids[i] >= 0 && !(deep[i] <= best.get(ids[i])?.room)) best.set(ids[i], { type: 'face', i: ids[i], x: i % width, y: Math.floor(i / width), room: deep[i] });
      want.push(...[...best.values()].sort((a, b) => b.room - a.room || a.i - b.i));
    }
    (opts.labels.edges || []).forEach((path, i) => {
      const seen = [];
      for (let k = 1; k < (path?.length ?? 0); k++) {
        const s = sec ? clip(path[k - 1], path[k]) : [path[k - 1], path[k]], p = s && cam.project(s[0]), q = s && cam.project(s[1]);
        if (s && p[2] > 0 && q[2] > 0) rasterLine(null, depth, width, height, p, q, seen, cam.radius * 4e-3);
      }
      if (seen.length) want.push({ type: 'edge', i, x: seen[seen.length >> 1] % width, y: Math.floor(seen[seen.length >> 1] / width), room: seen.length / 4 });
    });
    // A number sits on its own point where the face has room for it, else a short leader away: the first of those places
    // that is in the picture, clear of the numbers already placed and not over another face's or edge's point.
    const boxes = [], ink = (x, y) => px.fill(0, (y * width + x) * 3, (y * width + x) * 3 + 3);
    const k = width > 900 ? 3 : 2, h = 5 * k + 6;   // the 3x5 digits, k px to the dot
    const clear = (x0, y0, w, l) => x0 >= 0 && y0 >= 0 && x0 + w <= width && y0 + h <= height
      && !boxes.some((b) => x0 < b.x0 + b.w + 3 && b.x0 < x0 + w + 3 && y0 < b.y0 + h + 3 && b.y0 < y0 + h + 3)   // 3 px apart, or two numbers read as one
      && !want.some((o) => o !== l && o.x >= x0 && o.x < x0 + w && o.y >= y0 && o.y < y0 + h);
    for (const l of want) {
      const text = String(l.i), w = text.length * 4 * k - k + 6;
      let box = null;
      if (l.room >= 1) for (const r of l.room >= 3 ? [0, 9 * k, 15 * k, 21 * k] : [9 * k, 15 * k, 21 * k]) for (let d = 0; d < (r ? 8 : 1) && !box; d++) {
        const x0 = Math.round(l.x + r * Math.cos(d * Math.PI / 4) - w / 2), y0 = Math.round(l.y - r * Math.sin(d * Math.PI / 4) - h / 2);
        if (clear(x0, y0, w, l)) box = { x0, y0, w, text, l };
      }
      if (!box) { skipped[l.type + 's']++; continue; }
      boxes.push(box);
      labels.push({ type: l.type, i: l.i, x: l.x, y: l.y });
    }
    for (const { x0, y0, w, l } of boxes) {   // the leaders first, so none runs over a number
      const cx = x0 + (w >> 1), cy = y0 + (h >> 1), n = Math.max(Math.abs(cx - l.x), Math.abs(cy - l.y));
      for (let s = 0; s <= n; s++) ink(Math.round(l.x + (cx - l.x) * s / (n || 1)), Math.round(l.y + (cy - l.y) * s / (n || 1)));
      if (n) for (let d = 0; d < 9; d++) { const x = l.x + d % 3 - 1, y = l.y + Math.floor(d / 3) - 1; if (x >= 0 && y >= 0 && x < width && y < height) ink(x, y); }
    }
    for (const { x0, y0, w, text, l } of boxes) {
      // a face's number is black on white in a black frame, an edge's white on black
      const fg = l.type === 'face' ? 0 : 255;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.fill(x && y && x < w - 1 && y < h - 1 ? 255 - fg : 0, ((y0 + y) * width + x0 + x) * 3, ((y0 + y) * width + x0 + x) * 3 + 3);
      [...text].forEach((ch, n) => { for (let g = 0; g < 15; g++) if (GLYPHS[ch][g] === '1') for (let dy = 0; dy < k; dy++) { const o = ((y0 + 3 + Math.floor(g / 3) * k + dy) * width + x0 + 3 + (n * 4 + g % 3) * k) * 3; px.fill(fg, o, o + 3 * k); } });
    }
  }
  opts.overlay?.(px, width, height);   // drawn over the picture: a colour scale
  return { png: encodePNG(px, width, height), labels, skipped, faceAt: (x, y) => (ids ? ids[y * width + x] : -1), cam, section: sec && { ...sec, seen: caps } };
}

// the cut through each body, in turn
const CAP_TINTS = [[255, 196, 140], [150, 205, 255], [175, 230, 160], [240, 175, 225], [250, 230, 130], [160, 225, 225]];

/** The camera, as a projector: world point -> [x, y, depth] in pixels. */
function camera(bounds, opts, width, height) {
  const yawDeg = opts.yaw ?? -35;
  const pitchDeg = opts.pitch ?? 25;
  const center = [0, 1, 2].map((k) => (bounds.min[k] + bounds.max[k]) / 2);
  const radius = Math.hypot(...[0, 1, 2].map((k) => bounds.max[k] - bounds.min[k])) / 2 || 10;
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const dist = radius * 2.6;
  const eye = [
    center[0] + dist * Math.cos(pitch) * Math.sin(yaw),
    center[1] + dist * Math.cos(pitch) * Math.cos(yaw) * -1,
    center[2] + dist * Math.sin(pitch),
  ];
  const fwd = norm3(sub3(center, eye));
  const right = norm3(cross3(fwd, [0, 0, 1]));
  const up = cross3(right, fwd);
  const fov = 0.9;
  const aspect = width / height;
  const tanHalf = Math.tan(fov / 2);
  return {
    eye, fwd, radius,
    /** The ray through a pixel, as a step of depth 1: eye + ray * z is the point seen at depth z. */
    ray: (x, y) => { const u = (2 * x / width - 1) * tanHalf * aspect, v = (1 - 2 * y / height) * tanHalf; return [0, 1, 2].map((k) => fwd[k] + right[k] * u + up[k] * v); },
    project(p) {
      const d = sub3(p, eye);
      const z = dot3(d, fwd);
      if (z <= 1e-9) return [0, 0, -1];
      const u = dot3(d, right) / z / (tanHalf * aspect);
      const v = dot3(d, up) / z / tanHalf;
      return [((u + 1) / 2) * width, ((1 - v) / 2) * height, z];
    },
  };
}

function rasterTriangle(px, depth, width, height, a, b, c, col, ids, id, parity) {
  const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
  const maxX = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
  const minY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
  const maxY = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
  if (minX > maxX || minY > maxY) return;
  const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if (Math.abs(area) < 1e-12) return;
  for (let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    for (let x = minX; x <= maxX; x++) {
      const pxx = x + 0.5;
      const w0 = ((b[0] - pxx) * (c[1] - py) - (b[1] - py) * (c[0] - pxx)) / area;
      const w1 = ((c[0] - pxx) * (a[1] - py) - (c[1] - py) * (a[0] - pxx)) / area;
      const w2 = 1 - w0 - w1;
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      const z = w0 * a[2] + w1 * b[2] + w2 * c[2];
      const idx = y * width + x;
      if (parity) parity[idx] ^= 1;
      if (z >= depth[idx]) continue;
      depth[idx] = z;
      if (ids) ids[idx] = id;
      const o = idx * 3;
      px[o] = col[0]; px[o + 1] = col[1]; px[o + 2] = col[2];
    }
  }
}

function rasterLine(px, depth, width, height, p, q, col, bias) {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(q[0] - p[0]), Math.abs(q[1] - p[1]))));
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const x = Math.round(p[0] + (q[0] - p[0]) * t);
    const y = Math.round(p[1] + (q[1] - p[1]) * t);
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    const z = p[2] + (q[2] - p[2]) * t;
    const idx = y * width + x;
    if (z > depth[idx] + bias) continue;
    if (!px) { col.push(idx); continue; }   // no picture: `col` collects the pixels that would have been drawn
    const o = idx * 3;
    px[o] = col[0]; px[o + 1] = col[1]; px[o + 2] = col[2];
  }
}

const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const reflect = (d, n) => { const k = 2 * dot3(d, n); return [d[0] - k * n[0], d[1] - k * n[1], d[2] - k * n[2]]; };
const clamp8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

// ------------------------------------------------------------- PNG encoder

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function encodePNG(rgb, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type: truecolor
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let j = 0; j < height; j++) {
    raw[j * (1 + width * 3)] = 0; // filter: none
    rgb.copy(raw, j * (1 + width * 3) + 1, j * width * 3, (j + 1) * width * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
