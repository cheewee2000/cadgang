/**
 * Authoring benchmark: does a model build the right part from a one-line brief, and what does it cost?
 *
 *   npm run bench:authoring                         every task, the session's default model
 *   npm run bench:authoring -- --model haiku        another model (small models show a thinner API reference first)
 *   npm run bench:authoring -- plate_holes hex_nut  only these tasks
 *
 * Each task runs a headless Claude (the same one cadgang_cells_ask starts: cadgang tools only, loaded up front)
 * in an empty project on a scratch server, then reads the stack's volume and bounding box and compares them with
 * the numbers worked out by hand below. One JSON line per task, then a summary line. Run it before and after
 * changing the tool descriptions in src/mcp: `in` is every token the model read (the descriptions are in there
 * each turn), so a shorter reference shows as a lower `in`, and one that lost something as a lower pass count.
 * A failed task carries its code: read it, that is where the fix is.
 *
 * The soft_ tasks write a softgoods design and not a part. They are read off the design's own check: the length
 * of every seam, its trims and its measurements. A failed one carries the design.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PI = Math.PI;
// volume mm³, size = the bounding box's three sides in any order
const TASKS = [
  { id: 'plate_holes', prompt: 'A 60 x 40 x 8 mm plate with four 4.5 mm through holes, each centred 5 mm in from a corner.',
    volume: 60 * 40 * 8 - 4 * PI * 2.25 ** 2 * 8, size: [60, 40, 8] },
  { id: 'filleted_block', prompt: 'A 50 x 30 x 20 mm block (20 tall) with its four vertical edges filleted 5 mm.',
    volume: (50 * 30 - (4 - PI) * 25) * 20, size: [50, 30, 20] },
  { id: 'open_box', prompt: 'A box 80 x 50 x 30 mm outside (30 tall), open on top, with 2 mm walls and a 2 mm floor.',
    volume: 80 * 50 * 30 - 76 * 46 * 28, size: [80, 50, 30] },
  { id: 'stepped_shaft', prompt: 'A stepped shaft: 20 mm diameter for 30 mm, then 12 mm diameter for another 40 mm, on one axis.',
    volume: PI * 100 * 30 + PI * 36 * 40, size: [20, 20, 70] },
  { id: 'hex_nut', prompt: 'A plain hex nut blank: 13 mm across flats, 6.5 mm thick, with an 8 mm through hole. No thread, no chamfers.',
    volume: (Math.sqrt(3) / 2 * 13 ** 2 - PI * 16) * 6.5, size: [13, 13 / Math.cos(PI / 6), 6.5] },
  { id: 'l_bracket', prompt: 'An L bracket 25 mm wide from 4 mm plate: a 40 mm long base and a 30 mm tall upright at one end, both measured to the outside. Sharp corners.',
    volume: 40 * 25 * 4 + 4 * 25 * 26, size: [40, 25, 30] },
  { id: 'chamfered_washer', prompt: 'A washer: 30 mm outside diameter, 10 mm bore, 3 mm thick, with a 0.5 mm chamfer on the top outer edge only.',
    volume: PI * (225 - 25) * 3 - 2 * PI * (15 - 0.5 / 3) * 0.125, size: [30, 30, 3] },
  { id: 'bolt_circle', prompt: 'A flange: a 60 mm diameter disc 6 mm thick, with a 20 mm centre bore and six 5 mm through holes on a 45 mm bolt circle.',
    volume: PI * 6 * (900 - 100 - 6 * 6.25), size: [60, 60, 6] },
  { id: 'slotted_block', prompt: 'A 40 x 20 x 10 mm block (10 thick) with a centred obround slot through the thickness: 20 mm long overall, 6 mm wide, along the long side.',
    volume: 8000 - (6 * 14 + PI * 9) * 10, size: [40, 20, 10] },
  { id: 'frustum', prompt: 'A cone frustum: 40 mm diameter at the base, 20 mm diameter at the top, 30 mm tall.',
    volume: PI * 10 * (400 + 200 + 100), size: [40, 40, 30] },
  { id: 'counterbore', prompt: 'A 30 x 30 x 12 mm block (12 thick) with a centred counterbored hole from the top: 5.5 mm through, 10 mm counterbore 5.5 mm deep.',
    volume: 10800 - PI * 2.75 ** 2 * 12 - PI * (25 - 2.75 ** 2) * 5.5, size: [30, 30, 12] },
  // The one task whose vocabulary (sm) is not in the everyday reference. Its volume depends on the shop's bend
  // table, so it is held loosely (tol); the outside sizes are exact.
  { id: 'sheet_bracket', prompt: 'A sheet metal L bracket in SendCutSend 304 stainless, .060 in: a 40 x 25 mm base with a 30 mm high flange along one of its 25 mm edges.',
    volume: 1.524 * 25 * 67.5, size: [40, 25, 30], tol: 0.08 },
];

const near = (a, b, tol) => Math.abs(a - b) <= tol;
const sorted = (v) => [...v].sort((a, b) => a - b);
// check: what GET /softgoods/check answers. Seam lengths in any order, mm.
const seamsAre = (check, want) => check.ok && check.seams.length === want.length && sorted(check.seams.map((s) => s.lengthA)).every((v, i) => near(v, want[i], 0.5));
TASKS.push(
  { id: 'soft_tote', prompt: 'A flat tote bag body in 1000D nylon: a front and a back panel, each 400 mm wide and 450 mm tall, sewn to each other down both sides and along the bottom. The top stays open. No handles.',
    soft: (check) => seamsAre(check, [400, 450, 450]) },
  { id: 'soft_zip_pouch', prompt: 'A flat zip pouch in 500D nylon: a front and a back panel, each 220 mm wide and 140 mm tall, sewn to each other down both sides and along the bottom, with a #5 zipper closing the two top edges.',
    soft: (check, d) => seamsAre(check, [140, 140, 220]) && d.trims?.length === 1 && d.trims[0].kind === 'zipper' && !!d.trims[0].mate },
  // The one softgoods task whose vocabulary (constraints) is behind cadgang_reference.
  { id: 'soft_measured', prompt: 'A placemat in waxed canvas: one 450 x 320 mm panel, cut once, with a 15 mm allowance on every edge, and a named measurement that holds its diagonal at 552.2 mm within 1 mm.',
    soft: (check, d) => seamsAre(check, []) && check.constraints.length === 1 && near(check.constraints[0].measured, 552.18, 0.1) && Object.values(d.patterns[0].allowances || {}).filter((a) => a === 15).length === 4 },
);

const args = process.argv.slice(2);
const at = args.indexOf('--model');
const model = at < 0 ? null : args.splice(at, 2)[1];
const tasks = args.length ? TASKS.filter((t) => args.includes(t.id)) : TASKS;

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cadgang-authoring-'));
const port = process.env.CADGANG_BENCH_PORT || '4497';
process.env.CADGANG_URL = `http://localhost:${port}`;   // read by src/ask.js when it loads
// Its own data folder and no disk cache: nothing of the user's is touched.
const server = spawn(process.execPath, [path.join(ROOT, 'src/server/index.js')],
  { env: { ...process.env, CADGANG_PORT: port, CADGANG_DATA: path.join(tmp, 'data'), CADGANG_DISK_CACHE: '0' }, stdio: 'ignore' });
process.on('exit', () => server.kill());
for (let i = 0; ; i++) {
  if (await fetch(`${process.env.CADGANG_URL}/api/health`).then((r) => r.ok, () => false)) break;
  if (i > 60) throw new Error(`no cadgang server on :${port} after 30 s`);
  await new Promise((r) => setTimeout(r, 500));
}
const { ask } = await import('../src/ask.js');

const results = [];
for (const t of tasks) {
  const cwd = path.join(tmp, t.id);
  fs.mkdirSync(cwd);
  const api = (p) => fetch(`${process.env.CADGANG_URL}/api${p}`, { headers: { 'X-Cadgang-Project': cwd } }).then((r) => r.json());
  const r = { id: t.id, pass: false }, started = Date.now();
  try {
    const a = await ask(`${t.prompt} ${t.soft ? 'Write it as a cadgang softgoods design' : 'Model it in cadgang as one body'}, then answer in one line.`, { cwd, rest: model ? ['--model', model] : [] });
    Object.assign(r, { turns: a.requests, calls: a.calls, seconds: Math.round((Date.now() - started) / 100) / 10, in: a.in, out: a.out });
    if (t.soft) {
      const design = await api('/softgoods/document');
      r.pass = !!t.soft(await api('/softgoods/check'), design);
      if (!r.pass) r.design = design;
      results.push(r); console.log(JSON.stringify(r));
      continue;
    }
    const m = (await api('/cells/evaluate?stopOnError=0')).measures;
    r.volume = m && +m.volume.toFixed(2);
    r.size = m && sorted(m.bbox.size).map((v) => +v.toFixed(3));
    const want = sorted(t.size);
    r.pass = !!m && m.bodies === 1 && near(m.volume, t.volume, t.volume * (t.tol || 0.005)) && r.size.every((v, i) => near(v, want[i], 0.05));
    if (!r.pass) Object.assign(r, { want: { volume: +t.volume.toFixed(2), size: want.map((v) => +v.toFixed(3)) }, code: (await api('/cells/document')).cells?.map((c) => c.code) });
  } catch (e) { r.error = e.message; }
  results.push(r);
  console.log(JSON.stringify(r));
}
const sum = (k) => results.reduce((n, r) => n + (r[k] || 0), 0);
console.log(JSON.stringify({ model: model || 'default', pass: `${results.filter((r) => r.pass).length}/${results.length}`,
  turns: sum('turns'), calls: sum('calls'), in: sum('in'), out: sum('out'), seconds: Math.round(sum('seconds')) }));
process.exit(0);
