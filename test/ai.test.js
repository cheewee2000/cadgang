import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { zlibSync } from 'three/examples/jsm/libs/fflate.module.js';
import { parseAi, aiNote } from '../web/ai.js';

const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const text = (b) => { let s = ''; for (const c of b) s += String.fromCharCode(c); return s; };
const stream = (s, dict = '') => { const z = text(zlibSync(bytes(s))); return `<<${dict}/Filter/FlateDecode/Length ${z.length}>>stream\n${z}\nendstream`; };

/** A file as Illustrator lays it out: objects, then an index. packed: the PDF 1.5 way, objects inside a compressed stream. */
function ai(pages, { packed = false, objects = {}, root = '', resources = '' } = {}) {
  const objs = { 1: `<</Type/Catalog/Pages 2 0 R${root}>>`, 2: `<</Type/Pages/Kids[${pages.map((_, i) => `${10 + 2 * i} 0 R`).join(' ')}]/Count ${pages.length}/MediaBox[0 0 720 360]/Resources<<${resources}>>>>`, ...objects };
  pages.forEach((p, i) => { const { content, dict = '' } = typeof p === 'string' ? { content: p } : p; objs[10 + 2 * i] = `<</Type/Page/Parent 2 0 R/Contents ${11 + 2 * i} 0 R${dict}>>`; objs[11 + 2 * i] = stream(content); });
  let out = '%PDF-1.6\n%\xe2\xe3\xcf\xd3\n';
  const rows = new Map(), put = (n, s) => { rows.set(+n, [1, out.length, 0]); out += `${n} 0 obj\n${s}\nendobj\n`; };
  const inside = packed ? Object.entries(objs).filter(([, s]) => !s.includes('stream')) : [];
  for (const [n, s] of Object.entries(objs)) if (!inside.some(([k]) => k === n)) put(n, s);
  const size = 100;
  if (packed) {
    let body = ''; const head = inside.map(([n, s], i) => { rows.set(+n, [2, 90, i]); const at = body.length; body += `${s} `; return `${n} ${at}`; }).join(' ') + ' ';
    put(90, stream(head + body, `/Type/ObjStm/N ${inside.length}/First ${head.length}`));
    const start = out.length; rows.set(91, [1, start, 0]);
    let prev = [0, 0, 0, 0, 0], table = '';   // PNG "up" prediction, as writers pack it
    for (let n = 0; n < size; n++) { const [t, a, b] = rows.get(n) ?? [0, 0, 0], row = [t, a >> 16 & 255, a >> 8 & 255, a & 255, b]; table += String.fromCharCode(2, ...row.map((v, i) => (v - prev[i]) & 255)); prev = row; }
    out += `91 0 obj\n${stream(table, `/Type/XRef/W[1 3 1]/Size ${size}/Root 1 0 R/DecodeParms<</Predictor 12/Columns 5>>`)}\nendobj\nstartxref\n${start}\n%%EOF`;
  } else {
    const start = out.length;
    out += `xref\n0 ${size}\n${Array.from({ length: size }, (_, n) => (rows.has(n) ? `${String(rows.get(n)[1]).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n')).join('')}trailer\n<</Size ${size}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`;
  }
  return bytes(out).buffer;
}

const K = 0.5522847498;
const circle = (x, y, r) => `${x + r} ${y} m ${x + r} ${y + K * r} ${x + K * r} ${y + r} ${x} ${y + r} c ${x - K * r} ${y + r} ${x - r} ${y + K * r} ${x - r} ${y} c ${x - r} ${y - K * r} ${x - K * r} ${y - r} ${x} ${y - r} c ${x + K * r} ${y - r} ${x + r} ${y - K * r} ${x + r} ${y} c h`;
const names = (r) => r.parts.map((p) => p.name);
const box = (p) => { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (let i = 0; i < p.lines.length; i += 3) { b[0] = Math.min(b[0], p.lines[i]); b[1] = Math.min(b[1], p.lines[i + 1]); b[2] = Math.max(b[2], p.lines[i]); b[3] = Math.max(b[3], p.lines[i + 1]); } return b; };
const near = (a, b, tol = 0.01) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < tol, `${a} is not ${b}`));
/** Every point is met by exactly two segments: the outlines are closed. */
const closed = (p) => { const n = new Map(); for (let i = 0; i < p.lines.length; i += 3) { const k = `${p.lines[i]},${p.lines[i + 1]}`; n.set(k, (n.get(k) ?? 0) + 1); } return [...n.values()].every((c) => c === 2); };

// A laser file of our own: a 4" circle to cut, a blue rectangle to engrave, scaled by a transform.
const LASER = `q 0 0 720 360 re W n 0 0 0 RG 0.001 w ${circle(180, 180, 144)} S 0 0 1 RG q 2 0 0 2 100 100 cm 0 0 36 18 re s Q Q`;

for (const packed of [false, true]) {
  test(`ai: colours are layers, at true size, closed (${packed ? 'compressed index' : 'plain index'})`, () => {
    const r = parseAi(ai([LASER], { packed }));
    assert.deepEqual(names(r), ['Black', 'Blue']);
    near(box(r.parts[0]), [12.7, 12.7, 114.3, 114.3]);            // 4" across: 101.6 mm
    near(box(r.parts[1]), [35.28, 35.28, 60.68, 47.98]);          // 1 x 0.5"
    assert.ok(r.parts.every(closed));
    assert.deepEqual(r.parts[1].color, [0, 0, 1]);
    assert.equal(aiNote(r), '');
  });
}

test('ai: a fill is its outline, closed, a layer apart from a stroke of the same colour; filled and stroked is one line', () => {
  const r = parseAi(ai(['0 g 10 10 m 50 10 l 50 50 l f 1 g 20 20 5 5 re f 0 G 100 100 m 200 100 l S 1 0 0 rg 0 1 0 RG 300 100 50 50 re B']));
  assert.deepEqual(names(r), ['Black fill', 'White fill', 'Black', 'Green']);
  assert.ok(closed(r.parts[0]) && r.parts[0].lines.length === 18);
  assert.equal(r.parts[3].lines.length, 24);   // the rectangle once
});

test('ai: CMYK, a spot colour by its name, a near black and a gradient', () => {
  const sep = `/ColorSpace<</CS0[/Separation/Cut#20Contour/DeviceCMYK<</FunctionType 2/Domain[0 1]/N 1/C0[0 0 0 0]/C1[0 1 0 0]>>]/CS1[/ICCBased 50 0 R]>>/Shading<</Sh0<<>>>>`;
  const r = parseAi(ai(['0 0 0 1 K 0 0 m 9 9 l S /CS0 CS 1 SCN 0 0 m 9 0 l S /CS1 CS 0.1373 0.1216 0.1255 SCN 0 0 m 0 9 l S q 20 20 30 30 re W n /Sh0 sh Q'], { resources: sep, objects: { 50: stream('icc', '/N 3') } }));
  assert.deepEqual(names(r), ['Black', 'Cut Contour', 'Black #231F20', 'Gradient fill']);
  assert.deepEqual(r.parts[1].color, [1, 0, 1]);
});

test('ai: live text and images are skipped and said; alone, the note says why there is nothing', () => {
  const resources = '/XObject<</Im0 50 0 R/Fm0 51 0 R>>', objects = { 50: stream('x', '/Type/XObject/Subtype/Image/Width 1/Height 1'), 51: stream('0 0 1 RG 0 0 m 10 0 l S', '/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Matrix[1 0 0 1 72 0]') };
  const r = parseAi(ai(['BT /F0 12 Tf (Shelf \\(left\\)) Tj ET /Im0 Do BI /W 1 /H 1 ID \x00Q\x01 EI /Fm0 Do'], { resources, objects }));
  assert.deepEqual(r.skipped, { text: 1, image: 2 });
  near(box(r.parts[0]), [25.4, 0, 25.4 + 3.53, 0]);              // the placed group is drawn where its matrix puts it
  assert.match(aiNote(r), /Not drawn: 1 live text, 2 images/);
  const photo = parseAi(ai(['/Im0 Do'], { resources, objects }));
  assert.equal(photo.parts.length, 0);
  assert.match(aiNote(photo), /^no lines to show, only 1 image\..*Image Trace/);
  assert.match(aiNote(parseAi(ai(['']))), /^no lines to show\. The artboard is empty/);
});

test('ai: a hidden layer is not drawn, what a mask hides is not drawn, what crosses it is counted', () => {
  const root = '/OCProperties<</OCGs[60 0 R 61 0 R]/D<</ON[60 0 R]/OFF[61 0 R]>>>>', objects = { 60: '<</Type/OCG/Name(Cut)>>', 61: '<</Type/OCG/Name(Notes)>>' };
  const r = parseAi(ai(['/OC /MC0 BDC 0 G 0 0 m 9 9 l S EMC /OC /MC1 BDC 1 0 0 RG 0 0 m 9 9 l S EMC q 50 50 20 20 re W n 0 0 1 RG 55 55 m 90 55 l S 0 1 0 RG 100 100 m 110 100 l S Q'], { root, objects, resources: '/Properties<</MC0 60 0 R/MC1 61 0 R>>' }));
  assert.deepEqual(names(r), ['Black', 'Blue']);
  assert.deepEqual(r.skipped, { hidden: 1, crossing: 1 });
  assert.match(aiNote(r), /1 shape on a hidden layer · 1 shape crosses its clipping mask/);
});

test('ai: artboards lie side by side; a page in larger units and a turned page keep their true size', () => {
  const line = '0 G 0 0 m 72 0 l S', r = parseAi(ai([line, { content: line, dict: '/UserUnit 10' }, { content: line, dict: '/Rotate 90' }]));
  assert.equal(r.artboards, 3);
  const l = r.parts[0].lines, long = [0, 6, 12].map((i) => Math.hypot(l[i + 3] - l[i], l[i + 4] - l[i + 1]));
  near(long, [25.4, 254, 25.4]);
  assert.ok(l[6] >= 254, 'the second starts past the first, 254 mm wide');
  assert.match(aiNote(r), /3 artboards, side by side/);
});

test('ai: saved without the PDF, the message says which box to tick', () => {
  const msg = /Create PDF Compatible File/;
  assert.throws(() => parseAi(bytes('%!PS-Adobe-3.0\n%%Creator: Adobe Illustrator(R) 24.0').buffer), msg);
  assert.throws(() => parseAi(ai(['BT /F0 12 Tf [(This is an Adobe\\256 Illustrator\\256 File that was saved without ) -20 (PDF Content.)] TJ ET'])), msg);   // the page Illustrator writes in its place
  assert.throws(() => parseAi(bytes('%PDF-1.6\nnothing more').buffer), msg);
});

test('ai: the Default button leaves .ai with Illustrator', () => {
  const swift = fs.readFileSync(new URL('../mac/main.swift', import.meta.url), 'utf8');
  assert.match(swift, /let EXTS = \[[^\]]*"ai"/);
  assert.match(swift, /let DEFAULT_EXTS = EXTS\.filter \{ \$0 != "ai" \}/);
  assert.match(swift.slice(swift.indexOf('func makeDefaultViewer')), /for ext in DEFAULT_EXTS/);
});
