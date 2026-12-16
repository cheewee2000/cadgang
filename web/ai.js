/**
 * Adobe Illustrator .ai → line segments, one bundle per colour, so the artwork opens in the viewer the way a DXF does.
 * In a laser file the colour says what a line is (black cuts, blue engraves), so a colour is a layer.
 *
 * Illustrator saves a PDF inside its file ("Create PDF Compatible File", on by default), and this reads that PDF's
 * pages: 1 point is 1/72", so the drawing is at true size in mm. Strokes are their centre lines, fills their outlines.
 * ponytail: just enough PDF for what Illustrator writes, in place of pdf.js (1.7 MB, sent along with every shared link).
 * Live text and images are skipped and counted: text needs its font. A clipping mask hides what is wholly outside its
 * bounding box; a shape that crosses it is drawn whole and counted. Cut lines at the mask when a file needs it.
 *
 * parseAi(buffer) → { parts: [{ lines: Float32Array, name, color: [r, g, b] | null }], skipped: { text: n, … }, artboards }
 */
import { unzlibSync } from './vendor/jsm/libs/fflate.module.js';

const RESAVE = 'in Illustrator, save it again with "Create PDF Compatible File" ticked';
const MM = 25.4 / 72;

export function parseAi(buffer) {
  const bytes = new Uint8Array(buffer);
  if (!latin1(bytes.subarray(0, 1024)).includes('%PDF-')) throw new Error(`saved without the PDF that CADgang reads: ${RESAVE}`);
  const doc = openPdf(bytes);
  const out = { layers: new Map(), skipped: {}, words: '' };
  const pages = doc.pages();
  let x = 0;
  for (const page of pages) x += drawPage(doc, page, x, out) * 1.1;   // artboards side by side, a tenth of a width apart
  const parts = [...out.layers.values()].filter((l) => l.lines.length).map((l) => ({ lines: new Float32Array(l.lines), name: l.name, color: l.color }));
  if (!parts.length && /without PDF Content/i.test(out.words)) throw new Error(`saved without the PDF that CADgang reads: ${RESAVE}`);   // the page Illustrator writes in its place
  return { parts, skipped: out.skipped, artboards: pages.length };
}

/** What did not come through, in words for the Bodies panel, or for the window when there is nothing to show; '' when everything did. */
export function aiNote({ parts, skipped, artboards }) {
  const n = (k, one, many = `${one}s`) => (skipped[k] ? `${skipped[k]} ${skipped[k] === 1 ? one : many}` : '');
  const left = [n('text', 'live text', 'live texts'), n('image', 'image'), n('hidden', 'shape on a hidden layer', 'shapes on hidden layers')].filter(Boolean).join(', ');
  if (!parts.length) {
    return `no lines to show${left ? `, only ${left}` : ''}. ${skipped.text ? 'In Illustrator, Type › Create Outlines turns text into lines'
      : skipped.image ? 'In Illustrator, Object › Image Trace › Make and Expand turns an image into lines' : skipped.hidden ? 'Show the layer in Illustrator and save' : 'The artboard is empty'}`;
  }
  return [left && `Not drawn: ${left}${skipped.text ? ' (Type › Create Outlines in Illustrator turns text into lines)' : ''}`,
    n('crossing', 'shape crosses its clipping mask, drawn whole', 'shapes cross their clipping mask, drawn whole'),
    artboards > 1 && `${artboards} artboards, side by side`].filter(Boolean).join(' · ');
}

// ------------------------------------------------------------------ PDF objects
// A name is the string '/Name', a string { str }, an operator { op }, a reference a Ref, a dictionary a plain object,
// a stream { dict, data }.

class Ref { constructor(num) { this.num = num; } }
const latin1 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };
const SPACE = new Set([0, 9, 10, 12, 13, 32]), DELIM = new Set([...'()<>[]{}/%'].map((c) => c.charCodeAt(0)));
const END = { op: '' };   // past the last byte

class Lexer {
  constructor(bytes, pos = 0) { this.b = bytes; this.p = pos; }
  space() {
    const b = this.b;
    for (;; this.p++) {
      if (b[this.p] === 37) while (this.p < b.length && b[this.p] !== 10 && b[this.p] !== 13) this.p++;   // % comment
      if (!SPACE.has(b[this.p])) return;
    }
  }
  word() { const b = this.b, s = this.p; while (this.p < b.length && !SPACE.has(b[this.p]) && !DELIM.has(b[this.p])) this.p++; return latin1(b.subarray(s, this.p)); }
  next() {
    this.space();
    const b = this.b, c = b[this.p];
    if (c === undefined) return END;
    if (c === 47) { this.p++; return '/' + this.word().replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))); }
    if (c === 40) return this.string();
    if (c === 60) {
      if (b[this.p + 1] === 60) { this.p += 2; return this.dict(); }
      const s = ++this.p; while (this.p < b.length && b[this.p] !== 62) this.p++;
      const hex = latin1(b.subarray(s, this.p++)).replace(/\s/g, '');
      return { str: (hex.match(/..?/g) ?? []).map((h) => String.fromCharCode(parseInt(h.padEnd(2, '0'), 16))).join('') };
    }
    if (c === 62 && b[this.p + 1] === 62) { this.p += 2; return { op: '>>' }; }
    if (c === 91) { this.p++; return this.until(']')[0]; }
    if (DELIM.has(c)) { this.p++; return { op: String.fromCharCode(c) }; }
    const w = this.word();
    if (c === 43 || c === 45 || c === 46 || (c >= 48 && c <= 57)) { const n = parseFloat(w.replace(/^[+-]*(?=-)/, '')); return Number.isFinite(n) ? n : 0; }
    return w === 'true' ? true : w === 'false' ? false : w === 'null' ? null : { op: w };
  }
  /** Values up to one of these operators, with "12 0 R" folded into a Ref; → [values, the operator]. */
  until(...ops) {
    const out = [];
    for (;;) {
      const t = this.next();
      if (t === END || ops.includes(t?.op)) return [out, t.op];
      if (t?.op === 'R') { out.pop(); out.push(new Ref(out.pop())); } else out.push(t);
    }
  }
  dict() { const [v] = this.until('>>'), d = {}; for (let i = 0; i + 1 < v.length; i += 2) d[String(v[i]).slice(1)] = v[i + 1]; return d; }
  string() {
    const b = this.b; let s = '', depth = 1;
    for (this.p++; this.p < b.length; this.p++) {
      let c = b[this.p];
      if (c === 92) {
        c = b[++this.p];
        const oct = /^[0-7]{1,3}/.exec(latin1(b.subarray(this.p, this.p + 3)))?.[0];
        if (oct) { s += String.fromCharCode(parseInt(oct, 8) & 255); this.p += oct.length - 1; } else if (c !== 10 && c !== 13) s += { 110: '\n', 114: '\r', 116: '\t' }[c] ?? String.fromCharCode(c);
        continue;
      }
      if (c === 40) depth++;
      if (c === 41 && !--depth) { this.p++; break; }
      s += String.fromCharCode(c);
    }
    return { str: s };
  }
}

function openPdf(bytes) {
  const where = new Map(), cache = new Map();   // object number → its byte offset, or [object stream, index]
  const bad = (why) => new Error(`can't read the PDF inside it (${why}). Try this: ${RESAVE}`);

  function objectAt(pos) {
    const lx = new Lexer(bytes, pos), [vals, end] = lx.until('endobj', 'stream');   // num gen "obj" value
    if (vals[2]?.op !== 'obj') throw bad('an object is not where its index says');
    if (end !== 'stream') return vals[3] ?? null;
    let p = lx.p; if (bytes[p] === 13) p++; if (bytes[p] === 10) p++;
    return { dict: vals[3], data: bytes.subarray(p, p + get(vals[3].Length)) };
  }
  function get(v) {
    if (!(v instanceof Ref)) return v;
    if (cache.has(v.num)) return cache.get(v.num);
    cache.set(v.num, null);   // an object that leads back to itself is null
    const at = where.get(v.num);
    let o = null;
    if (Array.isArray(at)) {
      const s = get(new Ref(at[0])), data = inflate(s), head = new Lexer(data);
      for (let i = 0; i < get(s.dict.N); i++) { const num = head.next(), off = head.next(); if (num === v.num) o = new Lexer(data, get(s.dict.First) + off).until('')[0][0] ?? null; }
    } else if (at !== undefined) o = get(objectAt(at));
    cache.set(v.num, o);
    return o;
  }
  function inflate({ dict, data }) {
    const filters = [].concat(get(dict.Filter) ?? []).map(get), parms = [].concat(get(dict.DecodeParms) ?? []).map(get);
    filters.forEach((f, i) => {
      if (f !== '/FlateDecode' && f !== '/Fl') throw bad(`${String(f).slice(1)} compression`);
      data = unzlibSync(data);
      if (parms[i]?.Predictor >= 10) data = unpredict(data, parms[i]);
    });
    return data;
  }

  // The index of objects, newest first: a table, or a compressed stream (PDF 1.5 on).
  const tail = latin1(bytes.subarray(-2048));
  let trailer = null;
  const todo = [parseInt(tail.slice(tail.lastIndexOf('startxref') + 9), 10)], seen = new Set();
  while (todo.length) {
    const at = todo.shift();
    if (seen.has(at)) continue; seen.add(at);
    const lx = new Lexer(bytes, at);
    let d;
    if (!(at >= 0)) throw bad('no index');
    if (lx.next()?.op === 'xref') {
      for (let first = lx.next(); typeof first === 'number'; first = lx.next()) {
        const n = lx.next();
        for (let i = 0; i < n; i++) { const off = lx.next(); lx.next(); if (lx.next().op === 'n' && !where.has(first + i)) where.set(first + i, off); }
      }
      d = lx.next();   // the dictionary after "trailer"
    } else {
      const s = objectAt(at), data = inflate(s);
      d = s.dict;
      const W = d.W, idx = d.Index ?? [0, d.Size]; let p = 0;
      const field = (w, dflt) => { if (!w) return dflt; let v = 0; for (let i = 0; i < w; i++) v = v * 256 + data[p++]; return v; };
      for (let k = 0; k < idx.length; k += 2) for (let i = 0; i < idx[k + 1]; i++) {
        const type = field(W[0], 1), a = field(W[1], 0), b = field(W[2], 0), num = idx[k] + i;
        if (type && !where.has(num)) where.set(num, type === 2 ? [a, b] : a);
      }
    }
    trailer ??= d;
    for (const k of ['XRefStm', 'Prev']) if (d?.[k] != null) todo.push(d[k]);
  }
  if (trailer?.Encrypt) throw bad('it is locked with a password');
  const root = get(trailer?.Root);
  if (!root) throw bad('no pages');

  // Layers switched off in Illustrator's Layers panel.
  const oc = get(root.OCProperties), cfg = get(oc?.D) ?? {};
  const off = new Set((get(cfg.OFF) ?? []).map((r) => r.num));
  if (cfg.BaseState === '/OFF') { const on = new Set((get(cfg.ON) ?? []).map((r) => r.num)); for (const r of get(oc.OCGs) ?? []) if (!on.has(r.num)) off.add(r.num); }
  const isOff = (r) => {
    if (r instanceof Ref && off.has(r.num)) return true;
    const g = [].concat(get(get(r)?.OCGs) ?? []), refs = get(r)?.OCGs instanceof Ref && !Array.isArray(get(get(r).OCGs)) ? [get(r).OCGs] : g;   // a membership: off when all its layers are
    return refs.length > 0 && refs.every((x) => x instanceof Ref && off.has(x.num));
  };

  function pages() {
    const out = [], walk = (node, from, depth) => {
      const d = { ...from, ...get(node) };
      const kids = get(get(node)?.Kids);
      if (kids && depth < 32) for (const k of kids) walk(k, { Resources: d.Resources, MediaBox: d.MediaBox, Rotate: d.Rotate }, depth + 1);
      else out.push(d);
    };
    walk(root.Pages, {}, 0);
    return out;
  }
  return { get, inflate, pages, isOff };
}

/** Undo PNG row prediction, which an object index is usually packed with. */
function unpredict(d, { Columns = 1, Colors = 1, BitsPerComponent = 8 }) {
  const bpp = Math.max(1, Colors * BitsPerComponent >> 3), w = Math.ceil(Columns * Colors * BitsPerComponent / 8), rows = Math.floor(d.length / (w + 1));
  const out = new Uint8Array(rows * w);
  for (let r = 0; r < rows; r++) for (let i = 0, type = d[r * (w + 1)]; i < w; i++) {
    const o = r * w + i, a = i >= bpp ? out[o - bpp] : 0, b = r ? out[o - w] : 0, c = r && i >= bpp ? out[o - w - bpp] : 0;
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    out[o] = d[r * (w + 1) + 1 + i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][type];
  }
  return out;
}

// ------------------------------------------------------------------ a page's drawing commands

const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];   // m, then n
const at = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const boxOf = (subs) => { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const s of subs) for (const [x, y] of s) { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); } return b; };
const meet = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];

/** Draws one artboard with its lower left corner at (x, 0); → its width in mm. */
function drawPage(doc, page, x, out) {
  const { get } = doc, k = MM * (get(page.UserUnit) ?? 1);
  const raw = (get(page.TrimBox) ?? get(page.MediaBox) ?? [0, 0, 612, 792]).map(get);   // the artboard, without its bleed
  const b = [Math.min(raw[0], raw[2]), Math.min(raw[1], raw[3]), Math.max(raw[0], raw[2]), Math.max(raw[1], raw[3])];
  const w = b[2] - b[0], h = b[3] - b[1], turn = (((get(page.Rotate) ?? 0) % 360) + 360) % 360;
  const turned = mul([1, 0, 0, 1, -b[0], -b[1]], { 90: [0, -1, 1, 0, 0, w], 180: [-1, 0, 0, -1, w, h], 270: [0, 1, -1, 0, h, 0] }[turn] ?? [1, 0, 0, 1, 0, 0]);
  const streams = [].concat(get(page.Contents) ?? []).map((s) => doc.inflate(get(s)));
  const all = new Uint8Array(streams.reduce((n, s) => n + s.length + 1, 0)).fill(10);   // a page may be cut into several streams, anywhere between words
  let n = 0; for (const s of streams) { all.set(s, n); n += s.length + 1; }
  const black = { rgb: [0, 0, 0] };
  run(doc, all, get(page.Resources) ?? {}, { ctm: mul(turned, [k, 0, 0, k, x, 0]), stroke: black, fill: black, strokeCS: '/DeviceGray', fillCS: '/DeviceGray', clip: [-Infinity, -Infinity, Infinity, Infinity], mask: null }, out, 0);
  return (turn % 180 ? h : w) * k;
}

function run(doc, data, res, gs, out, depth) {
  const { get } = doc, lx = new Lexer(data), stack = [], marks = [];
  const find = (kind, name) => get(get(res[kind])?.[name.slice(1)]);
  const count = (k) => { out.skipped[k] = (out.skipped[k] ?? 0) + 1; };
  let args = [], path = [], cur = null, clipNext = false, said = false, hidden = 0;

  const open = (p) => { cur = [p]; path.push(cur); };
  const to = (x, y) => at(gs.ctm, x, y);
  const last = () => cur[cur.length - 1];
  function curve(p1, p2, p3) {
    if (!cur) return;
    const p0 = last();
    const n = curveSteps(p0, p1, p2, p3);
    for (let i = 1; i <= n; i++) {
      const t = i / n, u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
      cur.push(i === n ? p3 : [a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]]);
    }
  }
  function close() { if (!cur) return; const a = cur[0], b = last(); if (a[0] !== b[0] || a[1] !== b[1]) cur.push(a); cur = [a]; path.push(cur); }   // what follows a close starts where it began
  function draw(subs, color, fill) {
    subs = subs.filter((s) => s.length > 1);
    if (!subs.length || !color) return;
    if (hidden) return count('hidden');
    const b = boxOf(subs), c = gs.clip, e = 0.01;   // mm
    if (b[0] > c[2] + e || b[2] < c[0] - e || b[1] > c[3] + e || b[3] < c[1] - e) return;   // masked out: nobody sees it in Illustrator either
    if (b[0] < c[0] - e || b[2] > c[2] + e || b[1] < c[1] - e || b[3] > c[3] + e) count('crossing');
    const hex = color.rgb ? hexOf(color.rgb) : '', key = `${color.name ?? hex}${fill ? ' fill' : ''}`;
    let layer = out.layers.get(key);
    if (!layer) out.layers.set(key, (layer = { name: `${color.name ?? colorName(color.rgb)}${fill ? ' fill' : ''}`, color: color.rgb ?? null, lines: [] }));
    for (const s of subs) {
      for (let i = 0; i + 1 < s.length; i++) layer.lines.push(s[i][0], s[i][1], 0, s[i + 1][0], s[i + 1][1], 0);
      const a = s[0], z = s[s.length - 1];
      if (fill && (a[0] !== z[0] || a[1] !== z[1])) layer.lines.push(z[0], z[1], 0, a[0], a[1], 0);   // a fill closes itself
    }
  }
  /** Ends a path: a stroked one is a line of its stroke's colour (its fill has the same outline), a filled one an outline of its fill's. */
  function paint(stroke, fill) {
    if (stroke) draw(path, gs.stroke, false); else if (fill) draw(path, gs.fill, true);
    if (clipNext) { const subs = path.filter((s) => s.length > 1); gs.clip = meet(gs.clip, boxOf(subs)); gs.mask = subs; }
    path = []; cur = null; clipNext = false;
  }
  function setColor(which) {
    const name = typeof args[args.length - 1] === 'string' ? args[args.length - 1] : null;
    gs[which] = name ? { name: get((find('Pattern', name)?.dict ?? find('Pattern', name))?.PatternType) === 2 ? 'Gradient' : 'Pattern' } : colorIn(doc, gs[`${which}CS`], args, res);
  }

  for (let t = lx.next(); t !== END; t = lx.next()) {
    if (!t?.op) { args.push(t); continue; }
    const a = args;
    switch (t.op) {
      case 'q': stack.push({ ...gs }); break;
      case 'Q': if (stack.length) gs = stack.pop(); break;
      case 'cm': gs.ctm = mul(a, gs.ctm); break;
      case 'm': open(to(a[0], a[1])); break;
      case 'l': if (cur) cur.push(to(a[0], a[1])); break;
      case 'c': curve(to(a[0], a[1]), to(a[2], a[3]), to(a[4], a[5])); break;
      case 'v': if (cur) curve(last(), to(a[0], a[1]), to(a[2], a[3])); break;
      case 'y': curve(to(a[0], a[1]), to(a[2], a[3]), to(a[2], a[3])); break;
      case 'h': close(); break;
      case 're': open(to(a[0], a[1])); cur.push(to(a[0] + a[2], a[1]), to(a[0] + a[2], a[1] + a[3]), to(a[0], a[1] + a[3])); close(); break;
      case 's': close(); paint(true); break;
      case 'S': paint(true); break;
      case 'b': case 'b*': close(); paint(true, true); break;
      case 'B': case 'B*': paint(true, true); break;
      case 'f': case 'F': case 'f*': paint(false, true); break;
      case 'n': paint(); break;
      case 'W': case 'W*': clipNext = true; break;
      case 'sh': if (gs.mask) draw(gs.mask, { name: 'Gradient' }, true); break;   // a gradient is poured through a mask of the shape's own outline
      case 'G': gs.strokeCS = '/DeviceGray'; setColor('stroke'); break;
      case 'g': gs.fillCS = '/DeviceGray'; setColor('fill'); break;
      case 'RG': gs.strokeCS = '/DeviceRGB'; setColor('stroke'); break;
      case 'rg': gs.fillCS = '/DeviceRGB'; setColor('fill'); break;
      case 'K': gs.strokeCS = '/DeviceCMYK'; setColor('stroke'); break;
      case 'k': gs.fillCS = '/DeviceCMYK'; setColor('fill'); break;
      case 'CS': gs.strokeCS = a[0]; gs.stroke = { rgb: [0, 0, 0] }; break;
      case 'cs': gs.fillCS = a[0]; gs.fill = { rgb: [0, 0, 0] }; break;
      case 'SC': case 'SCN': setColor('stroke'); break;
      case 'sc': case 'scn': setColor('fill'); break;
      case 'BMC': case 'BDC': {
        const off = t.op === 'BDC' && a[0] === '/OC' && typeof a[1] === 'string' && doc.isOff(get(res.Properties)?.[a[1].slice(1)]);
        marks.push(off); if (off) hidden++;
        break;
      }
      case 'EMC': if (marks.pop()) hidden--; break;
      case 'BT': said = false; break;
      case 'Tj': case 'TJ': case "'": case '"': {
        const words = [].concat(a[a.length - 1]).map((s) => s?.str ?? '').join('');
        if (words.trim()) said = true;
        out.words += words;
        break;
      }
      case 'ET': out.words += ' '; if (said) count(hidden ? 'hidden' : 'text'); break;
      case 'BI': {   // an image written into the page: its bytes are not commands
        lx.until('ID');
        count(hidden ? 'hidden' : 'image');
        const b = lx.b; let p = lx.p + 1;
        while (p < b.length && !(SPACE.has(b[p]) && b[p + 1] === 69 && b[p + 2] === 73 && (p + 3 >= b.length || SPACE.has(b[p + 3])))) p++;   // " EI "
        lx.p = p + 3;
        break;
      }
      case 'Do': {
        const o = find('XObject', a[0]);
        if (!o?.dict) break;
        const kind = get(o.dict.Subtype), off = doc.isOff(o.dict.OC);
        if (kind === '/Image') count(hidden || off ? 'hidden' : 'image');
        else if (kind === '/Form' && depth < 24) {
          const ctm = mul((get(o.dict.Matrix) ?? [1, 0, 0, 1, 0, 0]).map(get), gs.ctm), [x0, y0, x1, y1] = (get(o.dict.BBox) ?? [-1e9, -1e9, 1e9, 1e9]).map(get);
          const box = boxOf([[at(ctm, x0, y0), at(ctm, x1, y0), at(ctm, x1, y1), at(ctm, x0, y1)]]);
          if (hidden || off) count('hidden');
          else run(doc, doc.inflate(o), get(o.dict.Resources) ?? res, { ...gs, ctm, clip: meet(gs.clip, box) }, out, depth + 1);
        }
        break;
      }
    }
    args = [];
  }
}

/** Straight steps for a curve: within 0.01 mm, at least a DXF circle's 72 to the turn, and never so fine that Measure takes an arc for a line. */
function curveSteps(p0, p1, p2, p3) {
  const legs = [[p0, p1], [p1, p2], [p2, p3]].map(([a, b]) => [b[0] - a[0], b[1] - a[1]]).filter(([x, y]) => Math.hypot(x, y) > 1e-9);
  let turn = 0;
  for (let i = 0; i + 1 < legs.length; i++) { const [a, b] = [legs[i], legs[i + 1]]; turn += Math.abs(Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1])); }
  const bend = Math.max(Math.hypot(p0[0] - 2 * p1[0] + p2[0], p0[1] - 2 * p1[1] + p2[1]), Math.hypot(p1[0] - 2 * p2[0] + p3[0], p1[1] - 2 * p2[1] + p3[1]));
  const deg = turn * 180 / Math.PI;
  return Math.max(1, Math.ceil(Math.max(deg / 5, Math.min(Math.sqrt(0.75 * bend / 0.01), deg / 1.5)) - 1e-6));
}

// ------------------------------------------------------------------ colour

const clamp = (v) => Math.min(1, Math.max(0, v || 0));
const cmyk = ([c, m, y, k]) => [c, m, y].map((v) => (1 - clamp(v)) * (1 - clamp(k)));
/** Numbers in a colour space → { rgb } and, for a spot colour, its { name }: a spot named CutContour is the layer's name. null paints nothing. */
function colorIn(doc, space, v, res) {
  const { get } = doc, device = { '/DeviceGray': 1, '/G': 1, '/DeviceRGB': 3, '/RGB': 3, '/DeviceCMYK': 4, '/CMYK': 4 };
  const by = (n) => ({ rgb: n === 1 ? [v[0], v[0], v[0]].map(clamp) : n === 4 ? cmyk(v) : v.slice(0, 3).map(clamp) });
  if (typeof space === 'string') { if (device[space]) return by(device[space]); space = get(get(res.ColorSpace)?.[space.slice(1)]); if (typeof space === 'string') return colorIn(doc, space, v, {}); }
  if (!Array.isArray(space)) return by(v.length);
  const kind = get(space[0]);
  if (kind === '/ICCBased') return by(get(get(space[1])?.dict?.N) ?? v.length);
  if (kind === '/Lab') {
    const fy = (v[0] + 16) / 116, f = (t) => (t > 6 / 29 ? t ** 3 : 3 * (6 / 29) ** 2 * (t - 4 / 29));
    const X = 0.9642 * f(fy + v[1] / 500), Y = f(fy), Z = 0.8249 * f(fy - v[2] / 200);   // D50 → sRGB
    return { rgb: [3.1339 * X - 1.6169 * Y - 0.4906 * Z, -0.9788 * X + 1.9161 * Y + 0.0335 * Z, 0.0719 * X - 0.2290 * Y + 1.4052 * Z].map((c) => clamp(c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)) };
  }
  if (kind === '/Indexed') {
    const base = get(space[1]), table = get(space[3]), n = get(get(base?.[1])?.dict?.N) ?? device[base] ?? 3;
    const b = table?.dict ? doc.inflate(table) : Uint8Array.from(table?.str ?? '', (c) => c.charCodeAt(0));
    return colorIn(doc, base, [...b.subarray(v[0] * n, v[0] * n + n)].map((x) => x / 255), res);
  }
  if (kind === '/Separation' || kind === '/DeviceN') {
    const names = [].concat(get(space[1])).map((s) => String(s).slice(1));
    if (names.every((s) => s === 'None')) return null;
    const alt = names.length === 1 ? tint(doc, get(space[3]), v[0]) : null;
    return { name: names[0] === 'All' ? 'Registration' : names.join(' + '), rgb: alt ? colorIn(doc, get(space[2]), alt, res)?.rgb : undefined };
  }
  return by(v.length);
}
/** A spot colour's own function at tint t; null for the kinds Illustrator does not write (the line is then drawn in ink). */
function tint(doc, fn, t) {
  const { get } = doc, d = fn?.dict ?? fn, kind = get(d?.FunctionType);
  if (kind === 2) { const c0 = get(d.C0) ?? [0], c1 = get(d.C1) ?? [1]; return c0.map((a, i) => a + t ** (get(d.N) ?? 1) * (c1[i] - a)); }
  if (kind === 0 && get(d.BitsPerSample) === 8) {
    const range = get(d.Range), n = range.length / 2, size = get(d.Size)[0], s = doc.inflate(fn), i = Math.round(clamp(t) * (size - 1));
    return Array.from({ length: n }, (_, j) => range[2 * j] + s[i * n + j] / 255 * (range[2 * j + 1] - range[2 * j]));
  }
  return null;
}
const hexOf = (rgb) => `#${rgb.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
const PURE = { '#000000': 'Black', '#FFFFFF': 'White', '#FF0000': 'Red', '#00FF00': 'Green', '#0000FF': 'Blue', '#FFFF00': 'Yellow', '#00FFFF': 'Cyan', '#FF00FF': 'Magenta' };
/** The word a person would use, with the hex when it is not the pure colour: two near blacks are two layers. */
export function colorName(rgb) {
  const hex = hexOf(rgb);
  if (PURE[hex]) return PURE[hex];
  const hi = Math.max(...rgb), lo = Math.min(...rgb), d = hi - lo, [r, g, b] = rgb;
  if (hi < 0.2) return `Black ${hex}`;
  if (d < 0.08) return `${lo > 0.95 ? 'White' : 'Grey'} ${hex}`;
  const hue = 60 * (hi === r ? ((g - b) / d + 6) % 6 : hi === g ? (b - r) / d + 2 : (r - g) / d + 4);
  const word = [[15, 'Red'], [45, hi < 0.65 ? 'Brown' : 'Orange'], [70, 'Yellow'], [165, 'Green'], [200, 'Cyan'], [255, 'Blue'], [290, 'Purple'], [345, 'Magenta'], [361, 'Red']].find(([to]) => hue < to)[1];
  return `${word} ${hex}`;
}
