/**
 * REST surface for the v2 cell document, mounted at /api/cells.
 *
 * It sits alongside the v1 node-graph API rather than replacing it: the two
 * documents share a process and a kernel but nothing else, so the old block
 * graph keeps working while v2 is built out.
 *
 * The routes are shaped by the authoring loop the design doc describes —
 * build, introspect, write a query, check the count, apply, render, assert.
 * `/topology` and `/query` are the two that carry the most weight, because
 * Claude cannot see the model and these are what it uses instead of looking.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { toBinarySTL } from '../core/stl.js';
import { GraphError } from '../core/errors.js';
import {
  CellDocument, evaluateCellsSettled, evaluationOrder, dependenciesOf, dependencyGraph, hasUnresolvedSelections,
} from '../core/cells.js';
import { compileCell } from '../core/sandbox.js';
import { cellApi, measuresOf as cellMeasures, holdMemos } from '../core/cellapi.js';
import { topology, Query, enumerate, anchorFor, edgePaths, faceCount } from '../core/query.js';
import { solveWithDrag } from '../core/sketch.js';
import { drawOn, eraseEntity, eraseConstraint, dimensionOn } from '../core/sketchdraw.js';
import * as ops from '../core/ops.js';
/** Mesh-stat bounds: the bbox padded 5% (was sdf.js meshingBounds; the SDF graph is gone). */
function meshingBounds(bbox, padFraction = 0.05) {
  const b = bbox ?? { min: [-30, -30, -30], max: [30, 30, 30] };
  const size = b.max.map((v, i) => Math.max(v - b.min[i], 1e-3));
  const pad = Math.max(...size) * padFraction;
  return { min: b.min.map((v) => v - pad), max: b.max.map((v, i) => v + pad), fallback: !bbox };
}
import { meshStats } from '../core/mesher.js';
import { renderMesh, renderScene } from '../core/render.js';
import { fea, refine, heat, colouredPLY, bandedGLB, drawScale } from '../core/fea.js';
import {
  initBrep, beginBrepScope, tessellate, tessellateBodies, tessellateEdges, exportStep, tightBounds, progress,
  brepDistance, brepBBox, compoundParts, looseBounds, brepIsValid, brepKernel, partsOf, holdMeshes,
} from '../core/brep.js';

import { bodiesOf, measureBody } from '../core/compare.js';
import { editDelta } from '../core/delta.js';
import { nudges, verdict, summarize } from '../core/robust.js';

import { pack } from './view.js';
import { cutFiles } from '../core/plywood.js';

/** A sketch with nothing in it yet — where drawing on an empty cell starts. */
const emptySketch = () => ({ plane: 'XY', points: [], entities: [], constraints: [] });

export function cellsRouter(doc, rootDir, { project = {} } = {}) {
  const r = express.Router();

  const fail = (res, err, code = 400) =>
    res.status(err instanceof GraphError ? code : 500).json({ error: err.message });

  const state = () => ({ ...doc.toJSON(), checks: doc.checks !== false });

  /**
   * Evaluate up to the requested cell and hand the result to `body`.
   *
   * Same contract as the v1 API: the shape belongs to the scope opened here and
   * is freed on the way out, so `body` must convert to plain JS — triangles, a
   * buffer, a measurement — before it returns.
   *
   * `partial` is for the two routes that feed the viewport. Mid-edit the newest
   * cell is broken most of the time, and blanking the model would hide the four
   * cells that did work — so they fall back to the deepest shape that built and
   * say which cell that was. Everything else stays strict: introspecting or
   * exporting a different cell than the one asked for is worse than an error.
   */
  async function withShape(req, body, opts = {}) {
    return withShapeOf(doc, req.query.cell || req.body?.cell || doc.terminal, body, opts);
  }

  // ponytail: one build at a time per kernel — a settling evaluate yields between cells, and the brep scope stack is one global
  let building = Promise.resolve();
  function acquireBuild() {
    let release; const mine = new Promise((r) => { release = r; });
    const prev = building; building = prev.then(() => mine);
    return prev.then(() => release);
  }

  /**
   * The picture before the checks. A request that reports the checks first builds the geometry alone and lets go of
   * the kernel, so a window already waiting on /live (which never runs them) draws while the checks are measured.
   */
  async function prime(document, target) {
    if (document.checks === false) return;
    const release = await acquireBuild(), scope = beginBrepScope();
    try { await evaluateCellsSettled(document, target, { stopOnError: false, quick: true }); } catch { /* the checked run reports it */ } finally { scope.dispose(); release(); }
    await new Promise((r) => setTimeout(r, 10));   // the build blocked the loop: let a request that arrived meanwhile take its place in the queue
  }

  async function withShapeOf(document, target, body, { partial = false, requireAssertions = false, quick = false } = {}) {
    if (!target) throw new GraphError('The cell document is empty — add a cell first');
    await initBrep();
    if (partial && !quick) await prime(document, target);
    const release = await acquireBuild();
    const scope = beginBrepScope();
    try {
      // Walk the whole chain: a broken cell above the target only matters if the
      // target needed what it made. A box built from scratch under a half-drawn
      // sketch still has a topology to report.
      const run = await evaluateCellsSettled(document, target, { stopOnError: false, quick, ...(requireAssertions && { checks: true }) });   // an export runs the checks whatever the switch says
      const shown = run.value ? target : partial ? run.lastGood : null;
      if (!shown) {
        const mine = run.report.find((c) => c.id === target && c.status !== 'ok');
        const failed = mine || run.report.find((c) => c.status !== 'ok');
        throw new GraphError(failed?.error || `Cell '${target}' produced no geometry`);
      }
      // A failed assertion stops an EXPORT and nothing else. The model still
      // renders, still measures, still answers topology questions — because
      // looking at the part is how you fix the wall that is too thin. What it
      // does not do is leave the building. The escape hatch is deliberate and
      // explicit: delete the assertion cell, which is an edit the document
      // records, rather than a flag on a URL that it does not.
      if (requireAssertions && !run.assertionsPass) {
        const failed = run.assertions.filter((c) => !c.ok)
          .map((c) => `${c.cell}: ${c.label} ${c.value}${c.unit ? ' ' + c.unit : ''} vs ${c.limit}`);
        // An assertion cell that could not run its claim is a claim unmet.
        for (const e of run.report) if (e.status === 'failed' && !run.assertions.some((c) => c.cell === e.id && !c.ok)) failed.push(`${e.id}: ${e.error}`);
        throw new GraphError(
          `Refusing to export: ${failed.length} assertion${failed.length === 1 ? '' : 's'} failing — ${failed.join('; ')}`
        );
      }
      return await body({
        ...run,
        shape: run.value ?? run.results.get(run.lastGood),
        shown,
        partial: shown !== target,
      });
    } finally {
      scope.dispose();
      release();
      progress.fn?.('done', null);   // the run is over: the pane drops its last draft and status (kernel.js)
    }
  }

  /**
   * Mesh deflection for the viewport: explicit if asked, else scaled to the
   * part. A fixed 0.01 mm is invisible on a 100 mm bottle and costs half a
   * minute on a thread; a two-thousandth of the diagonal, clamped, reads the
   * same on screen at a fraction of the triangles.
   */
  const tolerance = (req, shape = null) => {
    const t = parseFloat(req.query.tolerance ?? '');
    if (Number.isFinite(t) && t > 0) return Math.min(Math.max(t, 0.001), 5);
    let auto = 0.01;
    if (shape) {
      try {
        const { min, max } = tightBounds(shape);
        const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
        auto = Math.min(0.1, Math.max(0.01, diag / 2000));
      } catch { /* keep 0.01 */ }
    }
    // A scrub redraws on every step: ten times coarser keeps up, and the release refines it.
    return req.query.draft === '1' ? Math.min(5, auto * 10) : auto;
  };

  // --------------------------------------------------------------------- delta

  /**
   * What an edit did to the bodies (src/core/delta.js). `seen` is the output as last measured, with the file and
   * revision it stands for (a document opened at another folder counts its revisions again): an edit's "before".
   * Measures only, so the old model is neither kept nor built a second time.
   * ponytail: one baseline a document, not one a session. Two Claude sessions editing one document in the same
   * moment can read each other's edit in a delta; key it by session if that comes up.
   */
  let seen = null;
  const stamped = (bodies) => ({ file: doc.filePath, revision: doc.revision, bodies });
  const bodyMeasures = new Map();   // a body's key and name → its measures: a body the kernel did not rebuild is not measured again
  function outputBodies(shape, name) {
    // The window's own mesh (/live asks for the same tolerance), so a changed part is meshed once for both.
    const t = tessellateBodies(shape, { tolerance: tolerance({ query: {} }, shape) }, name);
    // tessellateBodies makes one body of each part of an assembly, and otherwise one of each solid: a body's key is its part's, or its place in the shape
    return bodiesOf(t).map((b, i) => {
      const key = t.bodies[i].key ?? null, k = key && `${key}\n${b.name}`;
      if (k && bodyMeasures.has(k)) return bodyMeasures.get(k);
      const m = { name: b.name, key, faces: b.faces, ...measureBody(b) };
      if (k) { if (bodyMeasures.size >= 4096) bodyMeasures.delete(bodyMeasures.keys().next().value); bodyMeasures.set(k, m); }
      return m;
    });
  }
  /** The output as it stands, read from the cell cache alone; null when a cell would have to be built for it. */
  async function cachedOutput() {
    if (!doc.terminal) return stamped([]);   // an empty document: whatever the first cell makes is added
    await initBrep();
    const release = await acquireBuild(), scope = beginBrepScope();
    try {
      const target = doc.terminal;   // read with the kernel in hand: an edit may have landed while this waited for it
      const run = target && await evaluateCellsSettled(doc, target, { stopOnError: false, quick: true, cachedOnly: true });
      return run?.value ? stamped(outputBodies(run.value, target)) : null;
    } catch { return null; } finally { scope.dispose(); release(); }
  }
  /**
   * Called before an edit whose delta will be asked for (/evaluate?delta=1). Nearly always the answer is already
   * here: the last delta's own "after". When the document moved since (the user turned a knob, a cold start), the
   * output is read from the cell cache, and if it is not all there the edit goes without a delta: it never waits
   * on a build of the model it is about to replace.
   */
  r.post('/baseline', async (req, res) => {
    try {
      if (seen?.revision !== doc.revision || seen.file !== doc.filePath) seen = await cachedOutput();
      res.json({ baseline: !!seen });
    } catch (e) { fail(res, e); }
  });
  function deltaSince(run, query) {
    // An output that did not build has no bodies to compare, and the report says why. The baseline stands for the
    // broken revision too, so the fix is compared with the last model that built.
    if (!run.value) { if (seen) seen.revision = doc.revision; return undefined; }
    const was = seen?.file === doc.filePath ? seen : null; let bodies;
    try { bodies = outputBodies(run.value, run.target); } catch { seen = null; return undefined; }   // an output with no solid to mesh: no delta, and the evaluation is not failed for it
    seen = stamped(bodies);
    if (!was) return 'no baseline: the model before this edit was not in the cache';
    let expect = null;
    try { expect = query.expect ? JSON.parse(query.expect) : null; } catch { /* listed without the flag */ }
    return editDelta(was.bodies, bodies, { expect: Array.isArray(expect) ? expect.map(String) : null, cell: query.edited ?? null });
  }

  // ------------------------------------------------------------------ document

  r.get('/document', (req, res) => res.json(state()));

  /**
   * The dependency DAG, derived from the stack.
   *
   * v1's node graph was the document; this is a picture of one. It is computed
   * here rather than in the browser because `dependenciesOf` is the only thing
   * that knows what a cell's default input is — a second copy of that rule in
   * the client would go stale the first time this one changed.
   */
  r.get('/graph', (req, res) => {
    try {
      res.json({ revision: doc.revision, ...dependencyGraph(doc, req.query.cell || doc.terminal) });
    } catch (e) { fail(res, e); }
  });

  r.post('/', (req, res) => {
    // A body that carried nothing (no JSON content type, a form post) would
    // become an empty cell reported as ok, and only fail later in evaluate.
    if (!req.is('json') && !Object.keys(req.body || {}).length) {
      return fail(res, new GraphError('Send the cell as JSON with content-type: application/json'));
    }
    try { res.json(doc.addCell(req.body || {})); } catch (e) { fail(res, e); }
  });

  r.patch('/:id', (req, res) => {
    try { res.json(doc.updateCell(req.params.id, req.body || {})); } catch (e) { fail(res, e); }
  });

  /** Commit a recompile: the only path back to status 'ok'. */
  r.post('/:id/compile', (req, res) => {
    try { res.json(doc.commitCompile(req.params.id, req.body || {})); } catch (e) { fail(res, e); }
  });

  r.post('/:id/move', (req, res) => {
    try { res.json(doc.moveCell(req.params.id, req.body?.to)); } catch (e) { fail(res, e); }
  });

  /**
   * Solve a cell's sketch, optionally with one point dragged.
   *
   * Deliberately does NOT persist. A drag fires this on every pointermove, and
   * writing each intermediate pose into the document would fill undo with a
   * hundred steps of one gesture. The client saves once, on release, with an
   * ordinary PATCH.
   *
   * The solve runs against the cell's current parameters, so a dimension
   * written as `'width'` means the same number here as it does when the cell
   * evaluates — a sketch that dragged against different values than it builds
   * with would be a different sketch.
   */
  r.post('/:id/sketch/solve', (req, res) => {
    try {
      const cell = doc.get(req.params.id);
      const data = req.body?.sketch ?? cell.sketch;
      if (!data) throw new GraphError(`Cell '${cell.id}' has no sketch`);
      res.json(solveWithDrag(data, req.body?.move ?? null, cell.params || {}));
    } catch (e) { fail(res, e); }
  });

  /**
   * Draw a line, rectangle, circle, or arc into a cell's sketch.
   *
   * The opposite of `/solve` in the one way that matters: this one PERSISTS.
   * A drag is sixty events that mean one edit, so it saves on release; drawing
   * is one gesture that means one edit, so it saves here — and a mis-drawn line
   * comes off with the same ⌘Z as everything else.
   *
   * A cell with no sketch yet gets an empty one, so the first line a person
   * draws is also how a sketch begins. What their program does with it is still
   * the program's business: nothing appears until it reads `sk.saved()`.
   */
  r.post('/:id/sketch/draw', (req, res) => {
    try {
      const cell = doc.get(req.params.id);
      const data = req.body?.sketch ?? cell.sketch ?? emptySketch();
      const result = drawOn(data, req.body?.op, {
        params: cell.params || {},
        snap: Number(req.body?.snap) || 0,
      });
      doc.updateCell(cell.id, { sketch: result.sketch });
      res.json(result);
    } catch (e) { fail(res, e); }
  });

  /**
   * Dimension a line, a curve, or the gap between two points.
   *
   * `value` may be a number or the name of one of the cell's params, which is
   * the whole point: it is how an outline someone drew by hand becomes
   * parametric, driven by the same slider the program declares.
   */
  r.post('/:id/sketch/dimension', (req, res) => {
    try {
      const cell = doc.get(req.params.id);
      const data = req.body?.sketch ?? cell.sketch;
      if (!data) throw new GraphError(`Cell '${cell.id}' has no sketch`);
      const result = dimensionOn(data, req.body?.op, { params: cell.params || {} });
      doc.updateCell(cell.id, { sketch: result.sketch });
      res.json(result);
    } catch (e) { fail(res, e); }
  });

  /**
   * Erase one entity from a cell's sketch and whatever only it held up, or one
   * constraint on its own — which is how a dimension comes back off.
   */
  r.post('/:id/sketch/erase', (req, res) => {
    try {
      const cell = doc.get(req.params.id);
      const data = req.body?.sketch ?? cell.sketch;
      if (!data) throw new GraphError(`Cell '${cell.id}' has no sketch`);
      const params = cell.params || {};
      const result = Number.isInteger(req.body?.constraint)
        ? eraseConstraint(data, req.body.constraint, { params })
        : eraseEntity(data, req.body?.entity, { params });
      doc.updateCell(cell.id, { sketch: result.sketch });
      res.json(result);
    } catch (e) { fail(res, e); }
  });

  /**
   * Record a pick.
   *
   * Whatever the client sends is transient by construction — resolved against a
   * fresh evaluation inside this one request. What gets STORED is the entity's
   * kind and anchor, never an index, so the pick survives the next parameter
   * change instead of quietly sliding onto a different edge.
   *
   * Two ways in, because the two clients know different things:
   *
   *  - `index`, the enumeration index. This is what `topology` reports as `i`,
   *    so it is the natural path for a model picking from what it read. The
   *    tessellation ships faces in enumeration order, so the viewport can use
   *    it for faces too — guarded by `revision`, since an index from a stale
   *    mesh would point at the wrong face rather than fail.
   *  - `point`, a position in space. The viewport has to use this for EDGES:
   *    OCCT tessellates edges in a different order than it enumerates them, so
   *    an edge index derived from the rendered wireframe would silently name
   *    the wrong edge. A click is a point; matching on the point is honest.
   *
   * The pick resolves against the cell's INPUT, because a pick is a click on
   * the geometry the cell is about to modify.
   */
  r.post('/:id/selections/:name', async (req, res) => {
    try {
      const { id, name } = req.params;
      const { type, index, point, revision } = req.body || {};
      const cell = doc.get(id);
      const spec = cell.selections?.[name];
      if (!spec) throw new GraphError(`Cell '${id}' does not declare a selection named '${name}'`);
      const wanted = type || spec.type;
      const byIndex = Number.isInteger(index) && index >= 0;
      const byPoint = Array.isArray(point) && point.length === 3 && point.every(Number.isFinite);
      if (!byIndex && !byPoint) {
        throw new GraphError('A pick needs either an enumeration index or a clicked point [x, y, z]');
      }
      if (byIndex && revision != null && revision !== doc.revision) {
        throw new GraphError(
          `That index came from revision ${revision} and the document is now at ${doc.revision}. ` +
          'Refetch the mesh and pick again.'
        );
      }

      await initBrep();
      const release = await acquireBuild();
      const scope = beginBrepScope();
      try {
        const source = pickSource(doc, id);
        const shape = (await evaluateCellsSettled(doc, source)).value;
        if (!shape) throw new GraphError(`Cannot pick on '${id}': '${source}' produced no geometry`);

        const list = enumerate(shape, wanted);
        const hit = byIndex ? list[index] : nearestTo(list, point, wanted, source);
        if (!hit) {
          throw new GraphError(
            `There is no ${wanted} ${index} on '${source}' — it has ${list.length}`
          );
        }
        const anchor = anchorFor(hit.d, list);
        const query = `${wanted}s.ofKind('${anchor.kind}').nearestTo(${anchor.unit.join(', ')})`;
        res.json(doc.resolveSelection(id, name, { query, anchor }));
      } finally {
        scope.dispose();
        release();
      }
    } catch (e) { fail(res, e); }
  });

  r.delete('/:id', (req, res) => {
    try { doc.deleteCell(req.params.id); res.json({ deleted: req.params.id }); } catch (e) { fail(res, e); }
  });

  r.post('/document/output', (req, res) => {
    try { doc.setOutput(req.body?.cell ?? null); res.json(state()); } catch (e) { fail(res, e); }
  });

  r.post('/document/clear', (req, res) => { doc.clear(); res.json(state()); });
  r.post('/document/checks', (req, res) => { doc.setChecks(req.body?.on !== false); res.json(state()); });
  r.post('/document/attachments', (req, res) => { try { res.json({ attachments: doc.attach(req.body ?? {}).attachments ?? [] }); } catch (e) { fail(res, e); } });

  r.post('/undo', (req, res) => {
    try { res.json(doc.undo()); } catch (e) { fail(res, e); }
  });

  r.post('/redo', (req, res) => {
    try { res.json(doc.redo()); } catch (e) { fail(res, e); }
  });

  /**
   * Every pick still waiting on a human, with the cell to click on.
   *
   * One list serves both clients: the UI drops into pick mode from it, and a
   * model that has just authored a cell needing a pick polls it to find out
   * whether the human has answered yet.
   */
  function pendingPicks() {
    const pending = [];
    for (const cell of doc.cells) {
      if (!hasUnresolvedSelections(cell)) continue;
      let source = null;
      let reason = null;
      try {
        source = pickSource(doc, cell.id);
      } catch (e) {
        reason = e.message;
      }
      for (const [name, spec] of Object.entries(cell.selections)) {
        if (spec.query) continue;
        pending.push({ cell: cell.id, name, type: spec.type, prompt: cell.prompt, source, reason });
      }
    }
    return pending;
  }

  /**
   * `?wait=<seconds>` long-polls until the pending set changes.
   *
   * This is what lets a modelling session interleave machine authoring with
   * human disambiguation without either side blocking permanently: Claude
   * declares a pick, waits here, and the request comes back the moment someone
   * clicks — or on the timeout, so a session never hangs on a human who has
   * wandered off.
   */
  r.get('/pending', (req, res) => {
    const wait = Math.min(60, Math.max(0, parseFloat(req.query.wait ?? '0') || 0));
    const before = JSON.stringify(pendingPicks());
    if (!wait) {
      return res.json({ revision: doc.revision, pending: JSON.parse(before) });
    }

    let done = false;
    const finish = (timedOut) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
      res.json({ revision: doc.revision, pending: pendingPicks(), timedOut });
    };
    const unsubscribe = doc.onChange(() => {
      if (JSON.stringify(pendingPicks()) !== before) finish(false);
    });
    const timer = setTimeout(() => finish(true), wait * 1000);
    // A client that gives up must not leave a listener on the document.
    res.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
    });
  });

  // ---------------------------------------------------------------- evaluation

  /**
   * Run the stack and report per-cell status, console output, and timings —
   * without shipping any geometry. This is the cheap "did my edit work" call,
   * and every broken cell is reported in one pass; `stopOnError=1` stops at the
   * first failure and returns its error alone.
   *
   * `delta=1` adds what changed in the output's bodies since the baseline (POST /baseline, then the edit, then this):
   * `edited` is the cell the edit was to and `expect` a JSON list of the body names it was meant to change.
   */
  r.get('/evaluate', async (req, res) => {
    try {
      const target = req.query.cell || doc.terminal;
      if (!target) throw new GraphError('The cell document is empty — add a cell first');
      await initBrep();
      await prime(doc, target);
      const release = await acquireBuild();
      const scope = beginBrepScope();
      try {
        const stopOnError = req.query.stopOnError === '1';
        const run = await evaluateCellsSettled(doc, target, { stopOnError });
        // Measures follow the same fallback as the viewport: a broken tail cell
        // should not also blank the numbers for the part that did build.
        const shape = run.value ?? run.results.get(run.lastGood) ?? null;
        res.json({
          target: run.target,
          shown: run.value ? run.target : run.lastGood,
          revision: doc.revision,
          order: evaluationOrder(doc, target).map((c) => c.id),
          cells: run.report,
          assertions: run.assertions,
          assertionsPass: run.assertionsPass,
          measures: shape ? measuresOf(shape) : null,
          ...(req.query.delta === '1' && target === doc.terminal && { delta: deltaSince(run, req.query) }),
        });
      } finally {
        scope.dispose();
        release();
      }
    } catch (e) { fail(res, e); }
  });

  /**
   * Which parameters break the part (src/core/robust.js): each number of each cell (?cells=a,b: of those) nudged down
   * and up by ?percent (10), or by one for the counts named in ?whole=n,lid.screws, and the document evaluated with
   * that one change. The document is never edited: each nudge is a copy of it, run as a trial, so the cells above the
   * nudged one answer from the cache and nothing a trial builds is kept (in the cell cache, the memos, the mesh
   * cache or on disk), and no window is told of it. The kernel is let go between nudges, so an edit or a turned knob
   * is not kept waiting for the whole sweep; an edit ends it. ?seconds (60) caps it, read between nudges.
   */
  async function outcome(document, target, base = null) {
    // The holds are taken and let go with the build lock in hand, and must stay so: a trial is not synchronous (evaluateCellsSettled
    // gives the loop a turn per cell once the heap is past its room), and kernel work let in before the restore would lose what it kept.
    const release = await acquireBuild(), scope = beginBrepScope(), held = base ? [holdMemos(), holdMeshes()] : [], telling = progress.fn;
    if (base) progress.fn = null;   // a trial lights no cell in the pane and drafts no mesh into the window
    try {
      const run = await evaluateCellsSettled(document, target, { stopOnError: false, trial: !!base });
      let out = null;
      if (run.value) try {
        const m = cellMeasures(run.value), t = topology(run.value);
        let shells = 0; for (const _ of brepKernel().iterTopo(run.value.wrapped, 'shell')) shells++;   // a body with a second shell has a closed void in it
        out = { bodies: m.bodies, voids: shells - m.bodies, volume: m.volume, valid: brepIsValid(run.value), faces: t.counts.faces, print: crypto.createHash('sha1').update(JSON.stringify([m, t])).digest('base64'), parts: partsOf(run.value) ?? [] };
      } catch { out = null; /* no solid in it */ }
      return { cells: run.report.map((c) => ({ id: c.id, kind: c.kind, status: c.status, error: c.error, logs: c.logs })), assertions: run.assertions, out };
    } finally { progress.fn = telling; scope.dispose(); for (const free of held) free(); release(); }
  }
  r.get('/robustness', async (req, res) => {
    try {
      const target = doc.terminal, list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : null);
      if (!target) throw new GraphError('The cell document is empty — add a cell first');
      const percent = parseFloat(req.query.percent ?? 10), seconds = parseFloat(req.query.seconds ?? 60);
      if (!(percent > 0 && percent < 100)) throw new GraphError('percent is more than 0 and under 100');
      const started = Date.now(), revision = doc.revision, cells = doc.cells.map((c) => ({ ...c }));
      const { trials, skipped } = nudges(doc, { cells: list(req.query.cells), percent, whole: list(req.query.whole) ?? [] });
      await initBrep();
      const base = await outcome(doc, target);
      if (!base.out) throw new GraphError(`The document does not build as it stands, so there is nothing to read a nudge against: ${base.cells.find((c) => c.status !== 'ok' && c.status !== 'skipped')?.error ?? `cell '${target}' made no solid`}`);
      let stopped = null;
      for (const t of trials) {
        stopped ??= doc.revision !== revision ? 'the document was edited' : Date.now() - started >= seconds * 1000 ? `the ${seconds} s cap` : null;
        if (stopped) continue;
        const copy = Object.assign(new CellDocument(), { output: doc.output, checks: doc.checks, cells: cells.map((c) => (c.id === t.cell ? { ...c, params: { ...c.params, [t.param]: t.to } } : c)) });
        const began = Date.now();
        Object.assign(t, verdict(base, await outcome(copy, target, base)), { ms: Date.now() - began });
        await new Promise((r) => setTimeout(r, 10));   // a turn of the loop, as after prime(): a request that arrived meanwhile takes the kernel next, and the trial's scraps are collected
      }
      res.json({ revision, percent, ms: Date.now() - started, ...summarize({ trials, skipped, percent, ms: Date.now() - started, stopped, checks: doc.checks !== false }), ...(stopped && { stopped }), trials, skipped });
    } catch (e) { fail(res, e); }
  });

  /**
   * Full topology of a cell's result — the call that replaces vision.
   *
   * Every face and edge with the properties a query filters on, so the model
   * can read the shape it just built and write a reference that means something
   * about the geometry rather than about an index.
   */
  r.get('/topology', async (req, res) => {
    try {
      await withShape(req, ({ shape, target }) => {
        const t = topology(shape, { body: req.query.body, only: req.query.only, name: target });   // ?body= one body's, ?only=faces|edges|holes one list
        res.json({ cell: target, revision: doc.revision, ...t, measures: measuresOf(shape) });
      });
    } catch (e) { fail(res, e); }
  });

  /**
   * What a note points at: the edges of the shown model nearest a point, and the cell that makes the body it
   * is on. The notes brief (view.js) hands this to Claude with the note, so its first call is the edit and
   * not three lookups. ?point=x,y,z (world mm) &body=<the body's name in the viewer>.
   */
  r.get('/pointed', async (req, res) => {
    try {
      const p = String(req.query.point || '').split(',').map(Number);
      if (p.length !== 3 || !p.every(Number.isFinite)) throw new GraphError('point=x,y,z');
      const name = String(req.query.body || '').replace(/#\d+$/, '').trim();
      // ponytail: the cell that makes a body is the one whose id or code carries its name; when a part is
      // named in the assembly cell and built in another, that is the wrong one of the two (both are listed)
      const made = !name ? [] : doc.cells.filter((c) => c.kind !== 'assert' && (c.id === name || (c.code || '').includes(name)));
      const cells = (made.length ? made : doc.cells.length === 1 ? doc.cells : []).map((c) => ({ id: c.id, code: c.code || '' }));
      await withShape(req, ({ shape }) => {
        const toBox = (b) => Math.hypot(...[0, 1, 2].map((k) => Math.max(b.min[k] - p[k], 0, p[k] - b.max[k])));
        const toLine = (a, b) => {   // a straight edge: to the segment itself
          const ab = [0, 1, 2].map((k) => b[k] - a[k]), len2 = ab.reduce((n, x) => n + x * x, 0);
          const t = len2 ? Math.min(1, Math.max(0, [0, 1, 2].reduce((n, k) => n + (p[k] - a[k]) * ab[k], 0) / len2)) : 0;
          return Math.hypot(...[0, 1, 2].map((k) => a[k] + ab[k] * t - p[k]));
        };
        // Only the part under the point is read: an assembly's every edge would take seconds.
        const part = (compoundParts.of(shape) || [shape]).map((s) => ({ s, d: toBox(looseBounds(s)) })).sort((a, b) => a.d - b.d)[0].s;
        // ponytail: a curved edge is as far as its box, so a point inside a big arc's box reads 0; project onto the curve if that ever misleads
        const edges = enumerate(part, 'edge').filter((e) => !e.d.seam)
          .map(({ d }) => ({ kind: d.kind, length: d.length, start: d.start, end: d.end, ...(d.direction && { direction: d.direction }), ...(d.radius != null && { radius: d.radius }), center: d.center, away: Math.round((d.kind === 'LINE' ? toLine(d.start, d.end) : toBox(d.bbox)) * 100) / 100 }))
          .sort((a, b) => a.away - b.away || a.length - b.length).slice(0, 4);
        res.json({ revision: doc.revision, cells, edges });
      }, { partial: true, quick: true });
    } catch (e) { fail(res, e); }
  });

  /**
   * Resolve a query expression against a cell's result and report what it
   * catches, without committing it to a cell.
   *
   * This is the step that makes generated geometry code trustworthy: confirm
   * the expression selects four edges and not twelve *before* filleting. The
   * expression is ordinary cell-language JavaScript with `q` and `shape` in
   * scope, so what is tested here is exactly what gets pasted into the cell.
   */
  r.post('/query', async (req, res) => {
    try {
      const expression = String(req.body?.expression ?? '').trim();
      if (!expression) {
        throw new GraphError(
          "Send an expression, e.g. { expression: \"q.edges(shape).linear().along('z')\" }"
        );
      }
      await withShape(req, ({ shape, target }) => {
        const probe = compileCell(
          `export default ({ q, brep, input }) => { const shape = input; return (${expression}); };`,
          { id: `query:${target}` }
        );
        const result = probe.run(cellApi({ input: shape }));
        if (result instanceof Query) {
          res.json({ cell: target, source: expression, ...result.explain() });
        } else if (typeof result === 'number' && /\.count\(\)\s*$/.test(expression)) {
          res.json({ cell: target, source: expression, count: result });
        } else if (Array.isArray(result) && result.every((d) => d && typeof d === 'object' && 'kind' in d)) {
          res.json({ cell: target, source: expression, count: result.length, matched: result });
        } else if (result && typeof result === 'object' && 'kind' in result) {
          res.json({ cell: target, source: expression, count: 1, matched: [result] });
        } else if (result && typeof result === 'object' && 'expression' in result) {
          res.json({ cell: target, source: expression, ...result });
        } else if (result == null || typeof result === 'string' || typeof result === 'function') {
          throw new GraphError(
            'That expression did not produce a query or a measure. Build one with q.faces(shape) or q.edges(shape), or measure with brep.mass(shape, 1.04), brep.centroid(shape), brep.bbox(shape).'
          );
        } else {
          // A measure: brep.mass(shape, 1.04), brep.centroid(shape), brep.bbox(shape)…
          res.json({ cell: target, source: expression, value: result });
        }
      });
    } catch (e) { fail(res, e); }
  });

  // ------------------------------------------------------------------ geometry

  /** Triangles for the viewport, tessellated from the real surfaces. */
  r.get('/mesh', async (req, res) => {
    try {
      await withShape(req, ({ shape, target, shown, partial, report, assertions, assertionsPass }) => {
        const tol = tolerance(req, shape);
        const t = tessellate(shape, { tolerance: tol });
        const edges = tessellateEdges(shape, { tolerance: tol });
        const bounds = meshingBounds(brepBBox(shape));
        const meta = {
          cell: shown,
          requested: target,
          partial,
          revision: doc.revision,
          exact: true,
          faces: t.faces,
          stats: meshStats(t.positions, t.indices, bounds, null),
          // The /evaluate report rides along, so an edit costs one rebuild, not two.
          cells: report,
          assertions,
          assertionsPass,
          measures: measuresOf(shape),
        };
        if (req.query.bin === '1') return sendBinaryMesh(res, meta, t, edges);
        res.json({
          ...meta,
          positions: Array.from(t.positions),
          normals: Array.from(t.normals),
          indices: Array.from(t.indices),
          edges,
        });
      }, { partial: true });
    } catch (e) { fail(res, e); }
  });

  /**
   * The model as the viewer window takes a CAD file (view.js pack): every body with its name, so a window
   * on <project>/cadgang/cells.json shows the cells live, with the body list, materials and markup of any file.
   */
  r.get('/live', async (req, res) => {
    try {
      await withShape(req, ({ shape, shown }) => {
        res.type('application/octet-stream').set('X-Cadgang-Revision', String(doc.revision)).send(pack(tessellateBodies(shape, { tolerance: tolerance(req, shape), fit: req.query.fit === '1' }, shown)));   // fit=1: the mesh Send to Bambu Studio prints
      }, { partial: true, quick: true });
    } catch (e) { fail(res, e); }
  });

  /** Write an export to exports/<name>.<ext> when ?file= was given. */
  function saveExport(fileParam, ext, data) {
    if (!fileParam) return null;
    const safe = String(fileParam).replace(/[^\w.-]/g, '_').replace(new RegExp(`\\.${ext}$`, 'i'), '');
    // The project folder when one is set (Claude Code's cwd, or the folder of the file
    // the app opened); otherwise the configured/default exports directory.
    const dir = project.dir || process.env.CADGANG_EXPORTS || path.join(rootDir, 'exports');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${safe}.${ext}`);
    fs.writeFileSync(target, data);
    return target;
  }

  /** STEP download — the only export. Cells are exact all the way through, so this never degrades. */
  r.get('/export/step', async (req, res) => {
    try {
      await withShape(req, async ({ shape, target }) => {
        const step = await exportStep(shape, { name: target });
        const savedTo = saveExport(req.query.file, 'step', step);
        res.setHeader('Content-Type', 'model/step');
        res.setHeader('Content-Disposition', `attachment; filename="${target}.step"`);
        if (savedTo) res.setHeader('X-Saved-To', savedTo);
        res.send(step);
      }, { requireAssertions: true });
    } catch (e) { fail(res, e); }
  });

  /** STL for printing: the exact solid tessellated at 0.004 mm (or ?tolerance=), or the finest its triangle budget allows. Refuses like STEP does. */
  r.get('/export/stl', async (req, res) => {
    try {
      await withShape(req, ({ shape, target }) => {
        const t = tessellate(shape, { tolerance: req.query.tolerance ? tolerance(req, shape) : 0.004, fit: true });   // the viewport's tolerance printed a 40 mm knob with 79 flats
        const stl = toBinarySTL(t.positions, t.indices, target);
        const savedTo = saveExport(req.query.file, 'stl', stl);
        res.setHeader('Content-Type', 'model/stl');
        res.setHeader('Content-Disposition', `attachment; filename="${target}.stl"`);
        if (savedTo) res.setHeader('X-Saved-To', savedTo);
        res.send(stl);
      }, { requireAssertions: true });
    } catch (e) { fail(res, e); }
  });

  /**
   * Flat patterns: one DXF per sheet metal part (sm.part(...).make) the target builds, written to
   * exports/<file>_<part>.dxf. Refuses like STEP does. Answers JSON: the files, sizes and quantities.
   */
  r.get('/export/dxf', async (req, res) => {
    try {
      await withShape(req, ({ report }) => {
        const flats = report.flatMap((e) => e.flats || []);
        if (!flats.length) throw new GraphError('No flat patterns in this stack: sheet metal (sm.part(...).make()) and softgoods (soft.garment(...).make()) make them');
        const base = req.query.file || 'flat';
        const files = flats.map((f) => ({
          part: f.name, qty: f.qty, gauge: f.gauge, hardware: f.hardware ?? {}, flatMm: f.size.map((v) => Number(v.toFixed(2))),
          savedTo: saveExport(`${base}_${f.name}`, 'dxf', f.dxf),
        }));
        const cutfiles = flats.some((f) => f.kind === 'ply') ? saveCutFiles(base, flats) : undefined;
        if (files[0].savedTo) res.setHeader('X-Saved-To', [...files, ...(cutfiles ?? [])].map((f) => path.basename(f.savedTo)).join(', '));
        res.json({ files, ...(cutfiles && { cutfiles }) });
      }, { requireAssertions: true });
    } catch (e) { fail(res, e); }
  });

  /** Plywood: every ply part laid out on panels, one DXF a panel, <file>_cutfile.dxf (or _cutfile_1, _2 ... for more). */
  function saveCutFiles(base, flats) {
    const all = cutFiles(flats);
    return all.map((c, i) => ({ panel: c.panel, sheet: c.sheet, parts: c.parts, counts: c.counts,
      savedTo: saveExport(`${base}_cutfile${all.length > 1 ? `_${i + 1}` : ''}`, 'dxf', c.dxf) }));
  }

  /** The Cut file button: the plywood layout alone. Answers JSON: each panel's file, sheet and parts. */
  r.get('/export/cutfile', async (req, res) => {
    try {
      await withShape(req, ({ report }) => {
        const flats = report.flatMap((e) => e.flats || []);
        if (!flats.some((f) => f.kind === 'ply')) throw new GraphError('No plywood parts in this model: ask Claude Code to make its parts with ply (cadgang_reference topic plywood)');
        res.json({ cutfiles: saveCutFiles(req.query.file || (project.dir ? path.basename(project.dir) : 'model'), flats) });
      }, { requireAssertions: true });
    } catch (e) { fail(res, e); }
  });

  /** PNG preview: the exact solid's tessellation, rasterised with its edges drawn over. */
  /**
   * Stress analysis of one body, one load case (core/fea.js: what it is and is not). Answers with the
   * numbers and the stress map as pictures, and writes beside cells.json, in fea/: <name>.ply (the body
   * coloured by von Mises stress, which the viewer opens), <name>-<n>.png and <name>.json.
   *
   * Body: { cell?, body?, size, material: { E, nu?, yield? }, fixed: [region], loads: [{ ...region, force, at?, moment? }],
   *         scale? (MPa at red; default the peak), views? [{ yaw, pitch }], name? }
   */
  r.post('/fea', async (req, res) => {
    try {
      const b = req.body || {};
      await withShape(req, ({ shape, shown }) => {
        const all = tessellateBodies(shape, { tolerance: 0.05 }, shown), names = all.bodies.map((x) => x.name).join('; ');
        const exact = b.body ? all.bodies.filter((x) => x.name === b.body) : all.bodies;
        const found = exact.length || !b.body ? exact : all.bodies.filter((x) => x.name.startsWith(b.body));
        if (found.length !== 1) throw new GraphError(b.body ? `'${shown}' has no single body named '${b.body}'. Its bodies: ${names}` : `'${shown}' has ${all.bodies.length} bodies; name one with body. Its bodies: ${names}`);
        const part = found[0], indices = all.indices.subarray(part.first * 3, (part.first + part.count) * 3), m = b.material || {};
        const began = performance.now();
        let out;
        try { out = fea({ positions: all.positions, indices }, { size: b.size, E: m.E, nu: m.nu, fixed: b.fixed, loads: b.loads, tol: b.tol, maxIter: b.maxIter }); }
        catch (e) { throw new GraphError(e.message); }
        const ms = Math.round(performance.now() - began);
        // the surface, cut fine enough to carry the map, coloured by the stress under each vertex
        const soup = refine(all.positions, indices, Math.max(out.size, 0.5)), nv = soup.length / 3;
        const top = b.scale > 0 ? b.scale : out.peak.stress || 1, colours = new Float32Array(soup.length), stress = new Float32Array(nv);
        const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
        for (let v = 0; v < nv; v++) {
          stress[v] = out.stressAt(soup[3 * v], soup[3 * v + 1], soup[3 * v + 2]);
          colours.set(heat(stress[v] / top), 3 * v);
          for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], soup[3 * v + k]); max[k] = Math.max(max[k], soup[3 * v + k]); }
        }
        const views = b.views?.length ? b.views : [{ yaw: -35, pitch: 25 }, { yaw: 145, pitch: 25 }];
        const pngs = views.map((v) => renderMesh({ positions: soup, indices: Uint32Array.from({ length: nv }, (_, i) => i) }, null, { min, max }, {
          width: 900, height: 700, yaw: v.yaw ?? -35, pitch: v.pitch ?? 25, theme: 'paper', colors: colours, overlay: (px, w, h) => drawScale(px, w, h, top),
        }));
        const { stressAt, peak, ...numbers } = out;
        const summary = {
          cell: shown, body: part.name, ...numbers, ms,
          peakStress: +peak.stress.toFixed(2), peakAt: peak.at?.map((x) => +x.toFixed(2)) ?? null, p99: +out.p99.toFixed(2), maxDisp: +out.maxDisp.toFixed(5),
          scale: +top.toFixed(2), material: m, safetyFactor: m.yield && peak.stress ? +(m.yield / peak.stress).toFixed(2) : null,
          units: 'mm, N, MPa; stress is von Mises; peak and p99 leave out the elements that touch a fixed node',
        };
        const cellsFile = doc.filePath || process.env.CADGANG_CELLS;
        if (cellsFile) {
          const dir = path.join(path.dirname(cellsFile), 'fea'), name = String(b.name || part.name).replace(/[^\w.-]+/g, '_');
          fs.mkdirSync(dir, { recursive: true });
          summary.files = { ply: path.join(dir, `${name}.ply`), glb: path.join(dir, `${name}.glb`), png: pngs.map((_, i) => path.join(dir, `${name}-${i + 1}.png`)), json: path.join(dir, `${name}.json`) };
          fs.writeFileSync(summary.files.ply, colouredPLY(soup, colours));
          fs.writeFileSync(summary.files.glb, bandedGLB(soup, stress, top));   // the same map as coloured bands, for viewers that ignore vertex colours
          pngs.forEach((png, i) => fs.writeFileSync(summary.files.png[i], png));
          fs.writeFileSync(summary.files.json, JSON.stringify({ ...summary, request: b }, null, 2));
        }
        res.json({ ...summary, images: pngs.map((png) => png.toString('base64')) });
      }, { quick: true });
    } catch (e) { fail(res, e); }
  });

  /**
   * ?section=x|y|z cuts the picture open on that axis, &at=<mm> (default: the middle of the part) &keep=+|- (default:
   * the side away from the camera); the cut is hatched, one tone per body. ?labels=faces|edges|both draws the numbers
   * /topology gives them ('i') on what is seen. X-Render-Note says, URI-encoded, what was cut and what was numbered.
   */
  r.get('/preview.png', async (req, res) => {
    try {
      await withShape(req, ({ shape, shown }) => {
        const tol = req.query.tolerance ? tolerance(req, shape) : tolerance(req, shape) * 4;   // a 640 px look: a quarter of the viewport's triangles rasterise in a quarter of the time
        const { section, labels } = req.query, axis = ['x', 'y', 'z'].indexOf(section), bounds = brepBBox(shape), notes = [];
        if (section != null && axis < 0) throw new GraphError("section is 'x', 'y' or 'z'");
        if (labels != null && !['faces', 'edges', 'both'].includes(labels)) throw new GraphError("labels is 'faces', 'edges' or 'both'");
        const at = req.query.at == null ? (bounds.min[axis] + bounds.max[axis]) / 2 : parseFloat(req.query.at);
        if (section && !Number.isFinite(at)) throw new GraphError('at is a position in mm');
        const t = section ? tessellateBodies(shape, { tolerance: tol }, shown) : tessellate(shape, { tolerance: tol }), edges = tessellateEdges(shape, { tolerance: tol });
        // a face's number is its place in the mesh, which is its place in /topology: unless a face went unmeshed or is in the part twice
        const faces = labels && labels !== 'edges' && (t.faces.length === faceCount(shape) || void notes.push('Faces are not numbered: the mesh and the topology count them differently here.'));
        progress.fn?.('render', shape, { cell: shown, mesh: t, edges });   // what Claude is looking at, in the user's pane too (kernel.js)
        const scene = renderScene(t, edges, bounds, {
          width: parseInt(req.query.width || '640', 10),
          height: parseInt(req.query.height || '480', 10),
          yaw: parseFloat(req.query.yaw ?? '-35'),
          pitch: parseFloat(req.query.pitch ?? '25'),
          theme: 'paper',
          ...(section && { section: { axis, at, keep: { '+': 1, '-': -1 }[req.query.keep] }, bodies: t.bodies }),
          ...(labels && { labels: { faces, edges: labels !== 'faces' && edgePaths(shape) } }),
        }), png = scene.png, cut = scene.section, count = (type) => scene.labels.filter((l) => l.type === type).length;
        if (cut) notes.push(`Section at ${section} = ${+at.toFixed(3)} mm (the part runs ${+bounds.min[axis].toFixed(3)} to ${+bounds.max[axis].toFixed(3)}), kept ${section} ${cut.keep > 0 ? '>' : '<'} ${+at.toFixed(3)}. ${cut.seen ? 'Cut material is hatched, one tone per body.' : 'The cut faces away from this view: turn the view or flip keep to see it.'}`);
        const numbered = [faces && `${count('face')} faces (black on white)`, labels && labels !== 'faces' && `${count('edge')} edges (white on black)`].filter(Boolean);
        if (numbered.length) notes.push(`Numbered ${numbered.join(' and ')}: each number is the 'i' in the topology of '${shown}'.`
          + (scene.skipped.faces + scene.skipped.edges ? ` In view but too small or crowded to number: faces ${scene.skipped.faces}, edges ${scene.skipped.edges} (a larger picture or another angle shows more).` : ''));
        if (notes.length) res.setHeader('X-Render-Note', encodeURIComponent(notes.join(' ')));
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('X-Width', String(Math.max(64, Math.min(1600, parseInt(req.query.width || '640', 10)))));
        res.setHeader('X-Height', String(Math.max(64, Math.min(1200, parseInt(req.query.height || '480', 10)))));
        res.send(png);
      });
    } catch (e) { fail(res, e); }
  });

  /**
   * What the history keeps per version: measures, optionally a rendered look
   * and the viewport mesh. Works on ANY CellDocument (a version's snapshot
   * loaded into a scratch document), so a past version can be looked at in 3D
   * without restoring it.
   */
  r.modelOf = async (document = doc, { png = false, mesh = false, width = 320, height = 240 } = {}) =>
    withShapeOf(document, document.terminal, ({ shape, shown }) => {
      const out = { shown, measures: measuresOf(shape) };
      const diag = Math.hypot(...out.measures.bbox.size) || 1;
      const tol = Math.min(0.1, Math.max(0.01, diag / 2000)) * (mesh ? 1 : 4);   // a version's look is a thumbnail
      if (png || mesh) {
        const t = tessellate(shape, { tolerance: tol });
        const edges = tessellateEdges(shape, { tolerance: tol });
        if (png) out.png = renderMesh(t, edges, brepBBox(shape), { width, height, yaw: -35, pitch: 25, theme: 'paper' });
        if (mesh) out.mesh = { positions: Array.from(t.positions), normals: Array.from(t.normals), indices: Array.from(t.indices), faces: t.faces, edges };
      }
      return out;
    }, { partial: true, quick: true });   // a look and its measures: the clash checks are not part of either, and a version saved after an edit held the kernel for their whole run

  // Anything else under this router is a typo, and answers as JSON like the rest.
  r.use((req, res) => res.status(404).json({ error: `No such API route: ${req.method} ${req.originalUrl}` }));

  return r;
}

/**
 * The entity nearest a clicked point.
 *
 * Distance is to the entity's centre, which is precise for edges — you click
 * within a millimetre or two of the line you mean — and is why this path is
 * used for edges rather than faces. A tie is refused: two entities the same
 * distance from the click means the click did not say which, and guessing here
 * would poison the anchor that every later evaluation trusts.
 */
function nearestTo(list, point, type, source) {
  if (!list.length) throw new GraphError(`'${source}' has no ${type}s to pick`);
  const scored = list
    .map((e) => ({ e, d: Math.hypot(...[0, 1, 2].map((k) => e.d.center[k] - point[k])) }))
    .sort((a, b) => a.d - b.d);
  const [best, next] = scored;
  if (next && next.d - best.d < 1e-6) {
    throw new GraphError(
      `That click is equidistant from two ${type}s — zoom in and click closer to the one you mean`
    );
  }
  return best.e;
}

/**
 * The cell whose geometry a pick is made against: the picking cell's own input.
 *
 * You click the shape the cell is about to modify, not the shape it produces —
 * the whole reason the cell is parked is that it cannot produce anything until
 * the pick is made.
 */
function pickSource(doc, id) {
  const [source] = dependenciesOf(doc, doc.indexOf(id));
  if (!source) {
    throw new GraphError(
      `Cell '${id}' is first in the stack, so there is no geometry to pick on. ` +
      'Selections belong on a cell that modifies an earlier one.'
    );
  }
  return source;
}

/** Cheap facts about a result that a text-only client can act on. */
/**
 * ?bin=1 mesh: [u32 json length][json, space-padded to 4][positions f32][normals f32]
 * [indices u32][edge lines f32]. `bin` in the json holds the four lengths. JSON number
 * arrays were megabytes of text to write and parse on every edit.
 */
/** A ?bin=1 mesh: a 4-byte JSON length, the JSON (meta + `bin`: the four array lengths), then the arrays. */
export function packBinaryMesh(meta, t, edges) {
  const parts = [t.positions, t.normals, t.indices, Float32Array.from(edges?.lines ?? [])];
  const json = Buffer.from(JSON.stringify({ ...meta, edges: edges && { groups: edges.groups }, bin: parts.map((a) => a.length) }));
  const pad = (4 - (json.length % 4)) % 4;
  const head = Buffer.alloc(4);
  head.writeUInt32LE(json.length + pad);
  return Buffer.concat([head, json, Buffer.alloc(pad, 0x20), ...parts.map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength))]);
}
function sendBinaryMesh(res, meta, t, edges) {
  res.type('application/octet-stream').send(packBinaryMesh(meta, t, edges));
}

const measuresCache = new Map();   // shape key → its measures: the pane, the history and Claude's render all ask
function measuresOf(shape) {
  const k = shape?.__key;
  if (k && measuresCache.has(k)) return structuredClone(measuresCache.get(k));
  const { volume, area, bbox: { min, max, size }, bodies } = cellMeasures(shape);   // part by part for an assembly, memoized
  const r4 = (v) => Math.round(v * 1e4) / 1e4;
  const m = { volume: r4(volume), area: r4(area), bbox: { min: min.map(r4), max: max.map(r4), size: size.map(r4) }, bodies };
  if (k) { if (measuresCache.size >= 64) measuresCache.delete(measuresCache.keys().next().value); measuresCache.set(k, structuredClone(m)); }
  return m;
}
