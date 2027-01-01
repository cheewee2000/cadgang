/**
 * The v2 document: an ordered stack of cells.
 *
 * A cell is a prompt, the program that prompt compiled to, the parameters that
 * program exposes, and the picks and sketches it depends on. Two rules give the
 * model its character:
 *
 * **The prompt is source; the code is a lockfile.** Editing a prompt does not
 * rebuild geometry. It marks the cell `stale` and waits for an explicit
 * recompile. Without this, opening the same file twice could produce two
 * different parts, and a CAD document that is not reproducible is not a CAD
 * document.
 *
 * **Cells are ordered, not a free DAG.** Natural language leans on a running
 * current solid — "subtract that from the body" — so a cell's default input is
 * the previous cell's result, with explicit `refs` when the flow branches.
 * Because refs may only point backwards, cycles are structurally impossible
 * rather than something to detect.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GraphError } from './errors.js';
import { compileCell as compileOnly, normalizeParams } from './sandbox.js';
import { importStamp } from './ops.js';
import { cellApi, dryRunCell, checkCellResult, clearMeasureMemo, clearShapeMemo, childKeys, adoptChildren, keptShape, cellShapes } from './cellapi.js';
import { trackBrepShape, nameParts, partsOf, setParts, brepHeapBytes, BREP_ROOM_BYTES, beginBrepScope, settleBrep, progress, brepToBuffer, brepFromBuffer, KERNEL_VERSION } from './brep.js';

/** Compile, then dry-run: a program that calls what the API lacks is refused here, before it lands or builds. */
function compileCell(code, opts) { const compiled = compileOnly(code, opts); dryRunCell(compiled); return compiled; }

const CELL_ID = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const PROMPT_LIMIT = 20000;

/** A prompt is a paragraph, not a payload. */
function promptText(prompt) {
  const text = String(prompt ?? '');
  if (text.length > PROMPT_LIMIT) {
    throw new GraphError(`A prompt is at most ${PROMPT_LIMIT} characters; this one is ${text.length}`);
  }
  return text;
}
const UNDO_LIMIT = 100;
const UNDO_COALESCE_MS = 800;
const SELECTION_TYPES = new Set(['face', 'edge']);

/**
 * Where a cell stands relative to its own prompt. Note what is NOT here:
 * evaluation failure. A cell that throws is reported by `evaluateCells`, not
 * written back into the document — otherwise every viewport render of a broken
 * model would be a document write, and undo would fill with states the user
 * never authored.
 */
export const CELL_STATUS = Object.freeze({
  ok: 'ok',                       // code matches prompt
  stale: 'stale',                 // prompt edited since the code was compiled
  diverged: 'diverged',           // code hand-edited since it was compiled
  awaitingPick: 'awaiting_pick',  // declares a selection the user has not made
});

/**
 * What a cell is for.
 *
 * An assertion cell is a first-class member of the stack rather than a comment
 * or a test file, because the claim has to re-run on every parameter change —
 * and the moment it stops being part of the document is the moment it stops
 * being true.
 */
export const CELL_KIND = Object.freeze({
  model: 'model',    // builds geometry; its result feeds the next cell
  assert: 'assert',  // measures the geometry and passes it through unchanged
});

function validateKind(kind) {
  const k = String(kind ?? CELL_KIND.model);
  if (!Object.values(CELL_KIND).includes(k)) {
    throw new GraphError(`Cell kind '${kind}' must be one of: ${Object.values(CELL_KIND).join(', ')}`);
  }
  return k;
}

function validateId(id) {
  if (!CELL_ID.test(String(id ?? ''))) {
    throw new GraphError(`Cell id '${id}' must match ${CELL_ID} — it is used as a reference name`);
  }
  if (id.length > 64) {
    throw new GraphError(`Cell id '${id.slice(0, 20)}…' is ${id.length} characters; keep ids under 64`);
  }
  return String(id);
}

/**
 * A selection is unresolved until the user has picked. Resolution stores a
 * query plus an anchor (never an index), so a later evaluation can re-resolve
 * and check that it still matches the same entity.
 */
function validateSelections(selections) {
  if (selections == null) return {};
  if (typeof selections !== 'object' || Array.isArray(selections)) {
    throw new GraphError('selections must be an object of name -> declaration');
  }
  const out = {};
  for (const [name, decl] of Object.entries(selections)) {
    const spec = typeof decl === 'string' ? { type: decl } : { ...decl };
    if (!SELECTION_TYPES.has(spec.type)) {
      throw new GraphError(`Selection '${name}' must be of type ${[...SELECTION_TYPES].join(' or ')}`);
    }
    out[name] = spec;
  }
  return out;
}

const isResolved = (spec) => Boolean(spec && spec.query);

export const hasUnresolvedSelections = (cell) =>
  Object.values(cell.selections || {}).some((s) => !isResolved(s));

/** The status a cell should carry, given its own fields. */
function deriveStatus(cell, base = CELL_STATUS.ok) {
  return hasUnresolvedSelections(cell) ? CELL_STATUS.awaitingPick : base;
}

export class CellDocument {
  constructor(filePath = null) {
    this._listeners = new Set();
    this._load(filePath);
  }

  /** (Re)open the document at filePath — the project folder changed. */
  openAt(filePath) {
    this._load(filePath);
    for (const fn of this._listeners) fn(this);
  }

  /** Off, the assertion cells are skipped (status 'skipped'): a quick edit to one part need not re-run
   *  the clash checks. Not saved with the document — a kernel starts with checks on. Exports always run them. */
  setChecks(on) {
    this.checks = on !== false;
    this.revision++;
    for (const fn of this._listeners) fn(this);
  }

  _load(filePath) {
    this.filePath = filePath;
    this.checks = true;
    this.revision = 0;
    this.cells = [];
    this.attachments = [];
    this.output = null;
    this._counter = 0;
    this._undo = [];
    this._redo = [];
    this._lastSig = null;
    this._lastPushT = 0;
    if (filePath && fs.existsSync(filePath)) {
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        this.revision = data.revision ?? 0;
        // A document written before assertion cells existed has no `kind`;
        // everything in it modelled, so that is what it becomes.
        this.cells = (Array.isArray(data.cells) ? data.cells : [])
          .map((c) => ({ kind: CELL_KIND.model, ...c }));
        this.output = data.output ?? null;
        this.attachments = Array.isArray(data.attachments) ? data.attachments : [];
        this._counter = data.counter ?? this.cells.length;
      } catch {
        // Corrupt file: start empty rather than refuse to boot.
      }
    }
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  toJSON() {
    return {
      version: 2,
      revision: this.revision,
      output: this.output,
      cells: this.cells,
      counter: this._counter,
      ...(this.attachments.length && { attachments: this.attachments }),
    };
  }

  /**
   * A file the viewer draws beside the cells and the kernel never loads: a PCB's detailed STEP (thousands of
   * bodies, part models that are meshes), a scan, a vendor's model. Not part of a cell's geometry, so no check
   * sees it. file: relative to the project folder, or absolute. at: [x, y, z] mm. rot: degrees about x, then y,
   * then z (the fixed axes, about the file's own origin), before the move. replaces: words from the names of the
   * cells' bodies this file draws in full (the block that stands in for a connector in the fit check): the viewer
   * unticks those, and the cells and their checks keep them. Attaching a file again replaces its entry; remove:
   * true takes it off.
   */
  attach({ file, at = [0, 0, 0], rot = [0, 0, 0], replaces = [], remove = false } = {}) {
    if (typeof file !== 'string' || !file.trim()) throw new GraphError('Name the file to attach');
    const three = (v, what) => { if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) throw new GraphError(`${what} must be three numbers`); return v; };
    const rest = this.attachments.filter((a) => a.file !== file);
    if (remove && rest.length === this.attachments.length) throw new GraphError(`'${file}' is not attached`);
    const abs = this.filePath && path.resolve(path.dirname(path.dirname(this.filePath)), file);   // <project>/cadgang/cells.json
    if (!remove && abs && !fs.existsSync(abs)) throw new GraphError(`No file at ${abs}`);
    if (!Array.isArray(replaces) || !replaces.every((w) => typeof w === 'string' && w.trim())) throw new GraphError('replaces must be a list of words from body names');
    this.attachments = remove ? rest : [...rest, { file, at: three(at, 'at'), rot: three(rot, 'rot'), ...(replaces.length && { replaces }) }];
    this._touch();
    return this.toJSON();
  }

  _touch() {
    this.revision++;
    if (this.filePath) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.toJSON(), null, 2));
    }
    for (const fn of this._listeners) fn(this);
  }

  // ------------------------------------------------------------------ lookup

  indexOf(id) {
    return this.cells.findIndex((c) => c.id === id);
  }

  get(id) {
    const cell = this.cells[this.indexOf(id)];
    if (!cell) throw new GraphError(`Cell '${id}' does not exist`);
    return cell;
  }

  /**
   * The cell geometry resolves to: the explicit output, else the last cell
   * that builds anything.
   *
   * Assertion cells are skipped. The natural place to put a check is at the
   * bottom of the stack, and a document whose output was its own last check
   * would be naming a pass-through as the thing it produces.
   */
  get terminal() {
    if (this.output) return this.output;
    for (let i = this.cells.length - 1; i >= 0; i--) {
      if (this.cells[i].kind !== CELL_KIND.assert) return this.cells[i].id;
    }
    return this.cells.length ? this.cells[this.cells.length - 1].id : null;
  }

  // --------------------------------------------------------------- undo/redo

  _snapshot() {
    return { cells: structuredClone(this.cells), output: this.output, counter: this._counter };
  }

  _pushUndo(sig = null) {
    const now = Date.now();
    if (sig && sig === this._lastSig && now - this._lastPushT < UNDO_COALESCE_MS) {
      this._lastPushT = now;
      return;
    }
    this._undo.push(this._snapshot());
    if (this._undo.length > UNDO_LIMIT) this._undo.shift();
    this._redo = [];
    this._lastSig = sig;
    this._lastPushT = now;
  }

  _restore(s) {
    this.cells = s.cells;
    this.output = s.output;
    this._counter = s.counter;
    this._lastSig = null;
    this._touch();
  }

  undo() {
    if (!this._undo.length) throw new GraphError('Nothing to undo');
    this._redo.push(this._snapshot());
    this._restore(this._undo.pop());
    return this.toJSON();
  }

  /** Replace the stack with a saved snapshot ({cells, output, counter}) — one undo step. */
  restore(snapshot) {
    this._pushUndo();
    this._restore({ cells: structuredClone(snapshot.cells), output: snapshot.output ?? null, counter: snapshot.counter ?? snapshot.cells.length });
    return this.toJSON();
  }

  redo() {
    if (!this._redo.length) throw new GraphError('Nothing to redo');
    this._undo.push(this._snapshot());
    this._restore(this._redo.pop());
    return this.toJSON();
  }

  // -------------------------------------------------------------- validation

  /**
   * Refs must name cells that already exist and sit earlier in the stack.
   * `atIndex` is where the referring cell lives (or will live).
   */
  _validateRefs(refs, atIndex, selfId = null) {
    if (refs == null) return [];
    if (!Array.isArray(refs)) throw new GraphError('refs must be an array of cell ids');
    return refs.map((ref) => {
      if (ref === selfId) throw new GraphError(`Cell '${selfId}' cannot reference itself`);
      const at = this.indexOf(ref);
      if (at < 0) throw new GraphError(`Cell references unknown cell '${ref}'`);
      if (at >= atIndex) {
        throw new GraphError(
          `Cell may only reference earlier cells, and '${ref}' comes later in the stack`
        );
      }
      return ref;
    });
  }

  // ----------------------------------------------------------------- mutators

  /**
   * Append (or insert) a cell.
   *
   * `code` is optional: a cell may be created from a prompt alone and compiled
   * later, which is exactly the state the authoring loop passes through when
   * Claude writes the prompt before it has looked at the topology.
   */
  addCell({
    id, prompt = '', code = null, params, refs = [], selections, sketch = null,
    kind = CELL_KIND.model, compiledBy = null, at = null,
  } = {}) {
    const cellId = id ? validateId(id) : `cell_${this._counter + 1}`;
    if (this.indexOf(cellId) >= 0) throw new GraphError(`Cell id '${cellId}' already exists`);
    const index = at == null ? this.cells.length : clampIndex(at, this.cells.length);
    const cleanRefs = this._validateRefs(refs, index);
    const cleanSelections = validateSelections(selections);
    // Compile before mutating: a program that will not compile should not land
    // in the document at all.
    const declared = code == null ? {} : compileCell(code, { id: cellId }).params;

    this._pushUndo();
    this._counter++;
    const cell = {
      id: cellId,
      kind: validateKind(kind),
      prompt: promptText(prompt),
      refs: cleanRefs,
      selections: cleanSelections,
      sketch,
      params: { ...declared, ...normalizeParams(params, cellId) },
      code,
      compiledBy,
      compiledAt: code == null ? null : new Date().toISOString(),
      status: CELL_STATUS.ok,
    };
    cell.status = deriveStatus(cell);
    this.cells.splice(index, 0, cell);
    this._touch();
    return cell;
  }

  /**
   * Edit a cell's fields.
   *
   * The status rules are the point of this method. A prompt edit makes the code
   * `stale`; a code edit makes it `diverged`; a parameter change does neither,
   * because turning a knob is not a change of intent.
   */
  updateCell(id, { prompt, code, params, refs, selections, sketch, kind } = {}) {
    const cell = this.get(id);
    const index = this.indexOf(id);
    const cleanRefs = refs !== undefined ? this._validateRefs(refs, index, id) : null;
    const cleanSelections = selections !== undefined ? validateSelections(selections) : null;
    const declared = code !== undefined && code != null ? compileCell(code, { id }).params : null;
    const cleanParams = params !== undefined ? normalizeParams(params, id) : null;
    if (cleanParams) {
      const known = { ...(declared ?? {}), ...cell.params };
      for (const key of Object.keys(cleanParams)) {
        if (!(key in known)) {
          throw new GraphError(
            `Cell '${id}' has no parameter '${key}'. Declared: ${Object.keys(known).join(', ') || '(none)'}`
          );
        }
      }
    }

    // A slider dragging one parameter should be one undo step, not fifty.
    const onlyParams = params !== undefined &&
      [prompt, code, refs, selections, sketch, kind].every((v) => v === undefined);
    this._pushUndo(onlyParams ? `params:${id}:${Object.keys(cleanParams).sort().join(',')}` : null);

    if (cleanRefs) cell.refs = cleanRefs;
    if (cleanSelections) cell.selections = cleanSelections;
    if (sketch !== undefined) cell.sketch = sketch;
    if (kind !== undefined) cell.kind = validateKind(kind);
    if (declared) cell.params = { ...declared, ...cell.params };
    if (cleanParams) cell.params = { ...cell.params, ...cleanParams };

    let base = cell.status === CELL_STATUS.awaitingPick ? CELL_STATUS.ok : cell.status;
    if (prompt !== undefined && promptText(prompt) !== cell.prompt) {
      cell.prompt = promptText(prompt);
      if (cell.code != null) base = CELL_STATUS.stale;
    }
    if (code !== undefined && code !== cell.code) {
      cell.code = code;
      base = CELL_STATUS.diverged;
    }
    cell.status = deriveStatus(cell, base);
    this._touch();
    return cell;
  }

  /**
   * Commit a compile: new code that the recorded prompt is the source of.
   *
   * This is the only path back to `ok`, and it is deliberately separate from
   * `updateCell` — the difference between "the model regenerated this from the
   * prompt" and "someone edited the code by hand" is the provenance the
   * lockfile exists to record.
   */
  commitCompile(id, { code, prompt, params, compiledBy = null } = {}) {
    const cell = this.get(id);
    if (typeof code !== 'string' || !code.trim()) {
      throw new GraphError(`commitCompile needs the compiled code for cell '${id}'`);
    }
    const declared = compileCell(code, { id }).params;
    const overrides = normalizeParams(params ?? {}, id);

    this._pushUndo();
    if (prompt !== undefined) cell.prompt = String(prompt);
    cell.code = code;
    // Declared defaults win on keys the program no longer exposes; surviving
    // keys keep whatever the user had dialled in.
    cell.params = { ...declared };
    for (const [key, value] of Object.entries(overrides)) cell.params[key] = value;
    cell.compiledBy = compiledBy;
    cell.compiledAt = new Date().toISOString();
    cell.status = deriveStatus(cell, CELL_STATUS.ok);
    this._touch();
    return cell;
  }

  /**
   * Record a user's pick for a declared selection.
   *
   * Two things are stored and they do different jobs. `query` is the
   * human-readable record of what was resolved — it is what the transcript
   * shows and what a model reads back. `anchor` is the mechanism: kind, unit
   * position, measure and heading, which is what actually re-finds the entity
   * on a later version of the shape. Neither is an index, because an index
   * stops meaning anything the moment OCCT renumbers the topology.
   */
  resolveSelection(id, name, { query, anchor = null }) {
    const cell = this.get(id);
    const spec = cell.selections?.[name];
    if (!spec) throw new GraphError(`Cell '${id}' does not declare a selection named '${name}'`);
    if (typeof query !== 'string' || !query.trim()) {
      throw new GraphError('A resolved selection needs a query expression');
    }
    if (!anchor?.kind) {
      throw new GraphError('A resolved selection needs an anchor — pick through the viewport');
    }
    if (anchor.type !== spec.type) {
      throw new GraphError(
        `Selection '${name}' wants a ${spec.type}, but the pick was a ${anchor.type}`
      );
    }
    this._pushUndo();
    cell.selections[name] = { ...spec, query, anchor, pickedAt: new Date().toISOString() };
    cell.status = deriveStatus(cell, cell.status === CELL_STATUS.awaitingPick ? CELL_STATUS.ok : cell.status);
    this._touch();
    return cell;
  }

  deleteCell(id) {
    const index = this.indexOf(id);
    if (index < 0) throw new GraphError(`Cell '${id}' does not exist`);
    const users = this.cells.filter((c) => (c.refs || []).includes(id)).map((c) => c.id);
    if (users.length) {
      throw new GraphError(
        `Cannot delete '${id}': cell(s) ${users.join(', ')} reference it. Rewire them first.`
      );
    }
    this._pushUndo();
    this.cells.splice(index, 1);
    if (this.output === id) this.output = null;
    this._touch();
  }

  /**
   * Reorder the stack.
   *
   * Refuses any move that would put a cell before something it references, or
   * after something that references it — the backwards-only rule is what makes
   * cycles impossible, so it is enforced here rather than repaired later.
   */
  moveCell(id, to) {
    const from = this.indexOf(id);
    if (from < 0) throw new GraphError(`Cell '${id}' does not exist`);
    const target = clampIndex(to, this.cells.length - 1);
    if (target === from) return this.cells[from];

    const reordered = [...this.cells];
    const [moved] = reordered.splice(from, 1);
    reordered.splice(target, 0, moved);
    const position = new Map(reordered.map((c, i) => [c.id, i]));
    for (const cell of reordered) {
      for (const ref of cell.refs || []) {
        if (position.get(ref) >= position.get(cell.id)) {
          throw new GraphError(
            `Moving '${id}' would put '${cell.id}' before the cell it references ('${ref}')`
          );
        }
      }
    }
    this._pushUndo();
    this.cells = reordered;
    this._touch();
    return moved;
  }

  setOutput(id) {
    if (id !== null && this.indexOf(id) < 0) throw new GraphError(`Cell '${id}' does not exist`);
    this._pushUndo();
    this.output = id;
    this._touch();
  }

  clear() {
    this._pushUndo();
    this.cells = [];
    this.output = null;
    this._counter = 0;
    this._touch();
  }
}

function clampIndex(value, max) {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new GraphError('Index must be an integer');
  return Math.max(0, Math.min(max, n));
}

// ------------------------------------------------------------------ evaluation

/**
 * What a cell consumes: its explicit refs, or — the common case — the previous
 * cell in the stack, which is the "that" natural language keeps pointing at.
 */
export function dependenciesOf(doc, index) {
  const cell = doc.cells[index];
  if (cell.refs?.length) return [...cell.refs];
  // Walk back past assertion cells. A check is not a step in the model, so it
  // must not become a link in the chain — otherwise inserting one would make
  // every cell below it depend on what the check happened to be about, and a
  // check that changes the model is not a check.
  for (let i = index - 1; i >= 0; i--) {
    if (doc.cells[i].kind !== CELL_KIND.assert) return [doc.cells[i].id];
  }
  return [];
}

/**
 * The cells that must run to produce `targetId`, in stack order.
 *
 * A branch the target does not consume is skipped: a document whose tail is an
 * abandoned experiment should not pay for it on every parameter drag.
 *
 * Assertion cells are the exception, and they have to be. A check is not
 * consumed by anything — that is its nature — so under the rule above a check
 * written as a side branch would quietly never run, and "assertions fail the
 * document" would be false exactly when it mattered. Every assertion cell at or
 * before the target runs, and drags its own dependencies in with it. An
 * assertion cell AFTER the target does not: it is asking about geometry that
 * this evaluation is not producing.
 */
export function evaluationOrder(doc, targetId) {
  const targetIndex = doc.indexOf(targetId);
  if (targetIndex < 0) throw new GraphError(`Cell '${targetId}' does not exist`);
  const needed = new Set([targetId]);
  // An assertion cell is included when everything it asks about sits at or
  // before the target — which is not the same as the CELL sitting before it.
  // The natural place to write a check is at the bottom of the stack, past the
  // last cell that builds anything, and bounding on the check's own position
  // would skip exactly those.
  doc.cells.forEach((cell, i) => {
    if (cell.kind !== CELL_KIND.assert) return;
    if (dependenciesOf(doc, i).every((d) => doc.indexOf(d) <= targetIndex)) needed.add(cell.id);
  });
  for (let i = doc.cells.length - 1; i >= 0; i--) {
    if (!needed.has(doc.cells[i].id)) continue;
    for (const dep of dependenciesOf(doc, i)) needed.add(dep);
  }
  return doc.cells.filter((c) => needed.has(c.id));
}

/**
 * The dependency graph, derived rather than authored.
 *
 * v1's node graph was the document; here it is a read-only picture OF the
 * document, and that is the whole point of deriving it here instead of in the
 * browser: `dependenciesOf` is the one place that knows what "the previous
 * result" means, including that assertion cells are not in the chain. A second
 * copy of that rule in the client would be wrong the first time this one
 * changed — which it already has, once.
 *
 * `lane` is the column to draw a cell in. The trunk — everything the output
 * actually consumes — is lane 0. A cell off the trunk inherits its parent's
 * lane if the parent is also off it, and otherwise opens a new one. Lanes are
 * never reused: a document with many abandoned branches gets a wide picture,
 * which is honest about what it is.
 */
export function dependencyGraph(doc, targetId = doc.terminal) {
  if (!targetId) return { nodes: [], edges: [], target: null };
  const targetIndex = doc.indexOf(targetId);
  if (targetIndex < 0) throw new GraphError(`Cell '${targetId}' does not exist`);

  // What the output consumes — NOT evaluationOrder, which deliberately also
  // pulls in assertion cells nothing consumes.
  const trunk = new Set([targetId]);
  for (let i = targetIndex; i >= 0; i--) {
    if (!trunk.has(doc.cells[i].id)) continue;
    for (const dep of dependenciesOf(doc, i)) trunk.add(dep);
  }

  const lanes = new Map();
  let widest = 0;
  const edges = [];
  const nodes = doc.cells.map((cell, i) => {
    const deps = dependenciesOf(doc, i);
    for (const dep of deps) edges.push({ from: dep, to: cell.id, explicit: Boolean(cell.refs?.length) });

    let lane = 0;
    if (!trunk.has(cell.id)) {
      const parent = deps.map((d) => lanes.get(d)).find((l) => l > 0);
      lane = parent ?? ++widest;
    }
    lanes.set(cell.id, lane);
    return {
      id: cell.id,
      index: i,
      kind: cell.kind || CELL_KIND.model,
      lane,
      onTrunk: trunk.has(cell.id),
      isOutput: cell.id === targetId,
      deps,
    };
  });

  return { nodes, edges, target: targetId, lanes: widest + 1 };
}

/** Compiled programs, keyed by source text — a param drag must not recompile. */
const compiledCache = new Map();
const COMPILE_CACHE_LIMIT = 64;

function compiledFor(cell) {
  const cached = compiledCache.get(cell.code);
  if (cached) return cached;
  const compiled = compileCell(cell.code, { id: cell.id });
  if (compiledCache.size >= COMPILE_CACHE_LIMIT) {
    compiledCache.delete(compiledCache.keys().next().value);
  }
  compiledCache.set(cell.code, compiled);
  return compiled;
}

/**
 * Built shapes per cell, across requests, so an edit re-runs only the edited cell
 * and what depends on it. Keyed by a hash of everything the cell reads (code,
 * kind, params, selections, sketch) plus its inputs' keys, so a change upstream
 * misses everything below it. Entries hold an UNTRACKED clone — no request scope
 * frees it — and a hit hands out a fresh tracked clone, since a clone shares the
 * OCCT geometry (and its triangulation) for a few bytes. Only successful
 * modelling cells are kept; assertions and failures always re-run.
 */
const RESULT_CACHE_LIMIT = 48; // ponytail: count cap, not bytes — a byte budget if the heap limit trips
const resultCache = new Map();
cellShapes.of = (k) => resultCache.get(k)?.shape ?? null;   // a moved copy of this part is meshed as this part's mesh, moved (cellapi.js)

// ponytail: the files a cell imports are read off its code, so a name built at run time (importStep(p.file)) is not seen
// and that cell still answers from its cache when the file changes. Have the run report its imports if that comes up.
const IMPORTS = /\bimportStep\(\s*(['"`])([^'"`$]+)\1/g;
// The kernel's version is in every key: another OCCT makes another shape from the same code, numbers its faces its own way
// and writes a BRep an older one may not read. So nothing kept under a key (a part on disk, its mesh, its measures)
// outlives the kernel that made it.
function cellKey(cell, inputKeys) {
  const files = typeof cell.code === 'string' && cell.code.includes('importStep') ? [...cell.code.matchAll(IMPORTS)].map((m) => importStamp(m[2])) : [];
  return crypto.createHash('sha1').update(JSON.stringify([
    KERNEL_VERSION, cell.code, cell.kind, cell.params, cell.selections, cell.sketch, inputKeys, ...(files.length ? [files] : []),
  ])).digest('base64');
}

const versionsOf = new Map();   // cell id -> the keys of its cached versions
// A cached assembly's parts, found by their keys when asked. The entry's own shape knows them too: it is what stands in
// when a later cell puts this assembly inside another, and without them it was one body there, its parts' names lost.
const kidsOf = (kids) => () => kids.map((k) => resultCache.get(k)?.shape ?? keptShape(k));

function cacheResult(key, value, logs, checks, flats = [], id = null, dir = null) {
  if (resultCache.size >= RESULT_CACHE_LIMIT) forget(resultCache.keys().next().value);
  const shape = setParts(value.clone(), partsOf(value)); shape.__key = key;   // keyed, so it can stand in as a part of a cached assembly
  const entry = { shape, kids: childKeys(value), logs, checks, flats, id };
  if (entry.kids) adoptChildren(shape, kidsOf(entry.kids));
  resultCache.set(key, entry);
  if (id) (versionsOf.get(id) ?? versionsOf.set(id, new Set()).get(id)).add(key);
  if (dir) diskWrite(dir, key, entry);
}

/**
 * The same cache on disk (~/Library/Caches/cadgang/cells/<document>/<key>.brep + .json), so a fresh
 * kernel — after the app restarts, or the OCCT heap fills and the kernel is replaced — finds the parts
 * that did not change instead of rebuilding the whole stack. Binary BRep: a part reads back in a
 * fraction of what it took to build. CADGANG_DISK_CACHE=0 turns it off.
 */
const DISK_CACHE = process.env.CADGANG_DISK_CACHE !== '0';
const DISK_CACHE_FILES = 400;   // ponytail: newest-by-mtime count cap, a byte budget if a project's cache folder ever matters
// Under ~/Library/Caches, not beside the document: a project folder lives in Dropbox, and a cache does not belong there.
const diskDir = (doc) => DISK_CACHE && doc.filePath ? path.join(os.homedir(), 'Library', 'Caches', 'cadgang', 'cells', crypto.createHash('sha1').update(path.resolve(doc.filePath)).digest('hex').slice(0, 16)) : null;
// A part on disk is good for the version that built it: a kernel fix changes what the same code makes (a thread's length, a
// fillet), and the old shape came back for it. The first open after an update builds again.
const APP = (() => { try { return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; } catch { return ''; } })();
const diskName = (key) => key.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function diskWrite(dir, key, { shape, kids, logs, checks, flats, id }) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, diskName(key));
    fs.writeFileSync(base + '.brep', brepToBuffer(shape));
    fs.writeFileSync(base + '.json', JSON.stringify({ app: APP, id, kids, logs, checks, flats, parts: partsOf(shape) }));
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.brep'));
    if (files.length > DISK_CACHE_FILES) {
      const at = (f) => { try { return fs.statSync(path.join(dir, f)).mtimeMs; } catch { return 0; } };
      for (const f of files.sort((a, b) => at(a) - at(b)).slice(0, files.length - DISK_CACHE_FILES)) for (const ext of ['.brep', '.json']) { try { fs.unlinkSync(path.join(dir, f.replace(/\.brep$/, ext))); } catch { /* gone */ } }
    }
  } catch (e) { console.error(`cells: cache of ${id} not written: ${e.message}`); }
}
function diskRead(dir, key) {
  const base = path.join(dir, diskName(key));
  if (!fs.existsSync(base + '.brep')) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(base + '.json', 'utf8'));
    if (meta.app !== APP) return null;
    const shape = setParts(brepFromBuffer(fs.readFileSync(base + '.brep')), meta.parts); shape.__key = key;
    const entry = { shape, kids: meta.kids, logs: meta.logs || [], checks: meta.checks || [], flats: meta.flats || [], id: meta.id };
    if (entry.kids) adoptChildren(shape, kidsOf(entry.kids));
    if (resultCache.size >= RESULT_CACHE_LIMIT) forget(resultCache.keys().next().value);
    resultCache.set(key, entry);
    if (entry.id) (versionsOf.get(entry.id) ?? versionsOf.set(entry.id, new Set()).get(entry.id)).add(key);
    return entry;
  } catch (e) { console.error(`cells: cache ${base} not read: ${e.message}`); return null; }
}

function forget(key) {
  const gone = resultCache.get(key);
  if (!gone) return;
  resultCache.delete(key);
  versionsOf.get(gone.id)?.delete(key);
  try { gone.shape.delete(); } catch { /* already freed */ }
}

/**
 * A small model keeps its older versions, so reverting an edit is instant. A
 * big one drops them before it rebuilds: the OCCT heap never shrinks, and a
 * 35 s part kept alive twice is what tips the server over its restart limit —
 * which costs the cold rebuild the cache was meant to save.
 */
function makeRoom(id) {
  if (brepHeapBytes() <= BREP_ROOM_BYTES) return;
  for (const key of [...versionsOf.get(id) ?? []]) forget(key);
}

/** Drop every cached shape (tests, and anything that changes what a cell means). */
export function clearCellCache() {
  for (const key of [...resultCache.keys()]) forget(key);
  clearMeasureMemo(); clearShapeMemo();
}

/**
 * Run the document up to `targetId` and return its shape.
 *
 * The caller owns the OCCT scope: every shape produced here — including the one
 * returned — belongs to whatever `beginBrepScope()` is active, and is freed when
 * that scope is disposed. Callers must convert to plain JS (a tessellation, a
 * STEP buffer, a measurement) before disposing, exactly as the v1 API layer
 * does.
 *
 * Failure is per-cell and named. `stopOnError: false` keeps going so the report
 * can show every broken cell in one pass, which is what the authoring loop
 * wants — but geometry is then only whatever the last successful cell produced.
 */
export function evaluateCells(doc, targetId = doc.terminal, opts = {}) {
  const steps = evaluateCellsSteps(doc, targetId, opts);
  let s = steps.next();
  while (!s.done) s = steps.next();
  return s.value;
}

/**
 * The same, letting the kernel collect between cells. A cell's build leaves hundreds of MB of
 * replicad intermediates that only a garbage-collection turn frees, and a synchronous evaluation
 * never gets one: the OCCT heap (a 2 GB cap then, 4 GB since OCCT 8; it never shrinks) then holds every cell's garbage at once,
 * and a 19-cell document peaks at 1.7 GB, over the kernel's restart line, on every cold build.
 */
export async function evaluateCellsSettled(doc, targetId = doc.terminal, opts = {}) {
  const steps = evaluateCellsSteps(doc, targetId, opts);
  let s = steps.next();
  while (!s.done) {
    if (brepHeapBytes() > BREP_ROOM_BYTES) await settleBrep();
    s = steps.next();
  }
  return s.value;
}

// quick: the geometry without its checks, for a window that is waiting to draw. Assertion cells are skipped and a
// modelling cell's own clash measures answer 0; a cell that asked for one is kept apart (key + '|q') so the
// checked run still happens, and a cell that asked for none is simply the result.
// ponytail: a cell that shapes its part by a clash volume draws wrong until the checked run lands.
// cachedOnly: read, never build. One modelling cell that is not in the cache (memory or disk) and the answer is null:
// the "before" of an edit's delta (server/cells.js) is worth a lookup, not a second build of the old model.
// trial: a what-if on a copy of the document (robust.js). It reads the cache and leaves it as it was: what it builds is
// not kept, and no older version of a cell is dropped to make room for it, so the real values still answer at once.
function* evaluateCellsSteps(doc, targetId, { stopOnError = true, checks = doc.checks !== false, quick = false, cachedOnly = false, trial = false } = {}) {
  if (!targetId) throw new GraphError('Document has no cells to evaluate');
  const order = evaluationOrder(doc, targetId);
  const results = new Map();
  const keys = new Map(); // cell id -> cache key of what it handed on
  const report = [];
  let previous = null;
  let previousKey = null;
  let lastGood = null;
  let broke = [];   // the modelling cells that did not build since the last one that did

  for (const cell of order) {
    const index = doc.indexOf(cell.id);
    const entry = {
      id: cell.id, kind: cell.kind || CELL_KIND.model,
      status: 'ok', error: null, logs: [], checks: [], ms: 0,
    };
    // sheet metal flats (sm parts' DXF) ride along for the DXF export, kept out of the JSON report
    Object.defineProperty(entry, 'flats', { value: [], enumerable: false });
    report.push(entry);
    const modelling = cell.kind !== CELL_KIND.assert;
    // A cell that names no cell reads the last one that BUILT as `input`. With a broken cell between them that is a
    // stand-in, and the part made on it looks right and is not: the cell says so, like one short a named ref below.
    // Said afresh each run and kept out of the cache: delete the broken cell and the same input is the real one.
    // ponytail: "reads input" is the word twice in its code (once taken from the arguments, once used), so a cell that
    // only lists it is not warned and one that writes api.input once is missed; a getter on the api if that matters.
    const standIn = !cell.refs?.length && broke.length && lastGood && (cell.code || '').split(/\binput\b/).length > 2 && { level: 'warn',
      text: `${broke.map((id) => `'${id}'`).join(', ')} above this cell did not build, so its input is '${lastGood}', the last cell that did: what this cell made is built on that one. Fix ${broke.map((id) => `'${id}'`).join(', ')} first, or name the cell it should read in refs.` };

    if (cell.code == null) {
      entry.status = 'error';
      entry.error = `Cell '${cell.id}' has a prompt but no compiled program yet`;
      if (stopOnError) throw new GraphError(entry.error.includes(`'${cell.id}'`) ? entry.error : `Cell '${cell.id}': ${entry.error}`);
      if (modelling) broke.push(cell.id);
      continue;
    }
    if (hasUnresolvedSelections(cell)) {
      entry.status = 'awaiting_pick';
      const names = Object.entries(cell.selections)
        .filter(([, s]) => !isResolved(s))
        .map(([n, s]) => `${n} (${s.type})`);
      entry.error = `Cell '${cell.id}' is waiting for a pick: ${names.join(', ')}`;
      if (stopOnError) throw new GraphError(entry.error.includes(`'${cell.id}'`) ? entry.error : `Cell '${cell.id}': ${entry.error}`);
      if (modelling) broke.push(cell.id);
      continue;
    }

    const inputs = {};
    for (const dep of dependenciesOf(doc, index)) inputs[dep] = results.get(dep) ?? null;
    const input = cell.refs?.length ? inputs[cell.refs[0]] : previous;
    // Keyed by what the program can see: its refs, or the previous result when it names `input` /
    // `inputs`. A part written from scratch under another part is its own thing, and an edit above
    // it must not rebuild it — a document of parts is the common case, and so is editing one of them.
    const inputKeys = cell.refs?.length ? dependenciesOf(doc, index).map((dep) => keys.get(dep) ?? null)
      : /\binputs?\b/.test(cell.code || '') ? [previousKey] : [];
    const key = cellKey(cell, inputKeys);
    // An assertion hands on its input, so it hands on its input's key too.
    if (cell.kind === CELL_KIND.assert) keys.set(cell.id, cell.refs?.length ? keys.get(cell.refs[0]) ?? null : previousKey);

    const started = Date.now();
    const asserting = cell.kind === CELL_KIND.assert;
    if (asserting && (!checks || quick)) { entry.status = 'skipped'; results.set(cell.id, input); continue; }
    const dir = diskDir(doc);
    const unchecked = quick && !resultCache.has(key) && resultCache.has(key + '|q');
    const hit = !asserting && (unchecked ? resultCache.get(key + '|q') : resultCache.get(key) || (dir && diskRead(dir, key)));
    if (hit) {
      resultCache.delete(unchecked ? key + '|q' : key); // re-insert: Map order is the LRU order
      resultCache.set(unchecked ? key + '|q' : key, hit);
      entry.logs = hit.logs.map((l) => ({ ...l }));
      if (standIn) entry.logs.push(standIn);
      entry.checks.push(...hit.checks.map((c) => ({ ...c })));
      entry.flats.push(...(hit.flats || []).map((f) => ({ ...f })));
      entry.cached = true;
      // a clone keeps the part names; but a part named for the cell that first built it (nameParts) is this cell's here:
      // two cells with the same program are one cache entry, and the second came out named as the first
      const named = partsOf(hit.shape)?.map((p) => (hit.id && hit.id !== cell.id && p.name === hit.id ? { ...p, name: cell.id } : p));
      results.set(cell.id, setParts(trackBrepShape(hit.shape.clone()), named));
      results.get(cell.id).__key = key;   // the shape's identity for the measure memo (cellapi.js)
      if (hit.kids) adoptChildren(results.get(cell.id), kidsOf(hit.kids));   // and its parts, while they are cached
      keys.set(cell.id, key);
      previous = results.get(cell.id);
      previousKey = key;
      lastGood = cell.id; broke = [];
      entry.ms = Date.now() - started;
      continue;
    }
    if (cachedOnly) return null;
    // Each cell builds in its own scope: its result moves out to the caller's, its scraps go at once.
    // A cell's intermediates run to hundreds of MB, and the OCCT heap capped at 2 GB (4 GB since OCCT 8) — summed over a
    // document they fill it in one evaluation, and the kernel restarts, cold, every request.
    const cellScope = beginBrepScope(), unmeasured = quick ? { skipped: false } : null;
    try {
      if (!asserting && !trial) makeRoom(cell.id);
      yield;   // a settling driver collects here, before this cell builds on the last one's leftovers
      const compiled = compiledFor(cell);
      progress.cell = cell.id; progress.asserting = asserting;
      try { progress.fn?.('cell', null); } catch { /* cosmetic: the pane lights the cell that is building */ }
      const value = compiled.run(cellApi({
        params: cell.params, input, inputs, selections: cell.selections, sketch: cell.sketch,
        checked: entry.checks, flats: entry.flats, logs: compiled.logs, quick: unmeasured,
      }));
      entry.logs = compiled.logs.map((l) => ({ ...l }));
      // A ref that did not build came in as null, and compound() leaves a null out: the assembly builds, a part short.
      // That stays (one broken part must not blank the assembly), and the log says which part, so nobody has to count bodies.
      const missing = (cell.refs ?? []).filter((dep) => !results.get(dep)).map((dep) => `'${dep}'`);
      if (missing.length) entry.logs.push({ level: 'warn', text: `${missing.join(', ')} did not build, so this cell ran with null in ${missing.length === 1 ? 'its' : 'their'} place: what it made is missing ${missing.length === 1 ? 'that part' : 'those parts'}. Fix ${missing.join(', ')} first.` });
      // An assertion cell measures; it does not model. Its result is whatever
      // came in, so a check can be dropped anywhere in the stack without
      // becoming a link in the chain that later cells depend on.
      results.set(cell.id, asserting ? input : nameParts(checkCellResult(value, cell.id, entry.logs), cell.id));   // its solids are named for the cell in a STEP file
      // An assertion cell is TRANSPARENT to the running "that": it does not
      // become the previous result, so the next cell sees what it would have
      // seen if the check were not there. Otherwise dropping a check into the
      // middle of a stack would redirect everything below it — and a check
      // that changes the model is not a check.
      if (!asserting) {
        keys.set(cell.id, key);
        results.get(cell.id).__key = key;
        previous = results.get(cell.id);
        previousKey = key;
        lastGood = cell.id; broke = [];
        if (trial) { /* kept nowhere */ }
        else if (unmeasured?.skipped) { cacheResult(key + '|q', previous, entry.logs, entry.checks, entry.flats, cell.id, null); resultCache.get(key + '|q').shape.__key = key; }   // the same part to the mesh and measure memos
        else cacheResult(key, previous, entry.logs, entry.checks, entry.flats, cell.id, dir);
      }
      if (standIn) entry.logs = [...entry.logs, standIn];   // a new list: the cached one stays without it
    } catch (err) {
      // A lost pick is not a bug in the code — it is a question only the human
      // can answer, so it reports as awaiting_pick and the UI offers a re-pick
      // rather than showing a modelling error nobody can act on.
      entry.status = err.repick ? 'awaiting_pick' : asserting ? 'failed' : 'error';
      entry.error = err.message;
      // A failed assertion fails the DOCUMENT, not the stack. Stopping here
      // would hide the geometry that the check is about — and looking at the
      // part is the first thing anyone does when told a wall is too thin. So
      // the shape passes through, later cells still build, and the refusal
      // happens where it has teeth: at export.
      if (asserting) {
        results.set(cell.id, input);
      } else if (broke.push(cell.id) && stopOnError) {
        const msg = String(err.message || err);
        throw new GraphError(msg.includes(`'${cell.id}'`) ? msg : `Cell '${cell.id}': ${msg}`);
      }
    } finally {
      progress.cell = null; progress.asserting = false;
      cellScope.dispose(results.get(cell.id));
      entry.ms = Date.now() - started;
    }
  }

  // Every check every cell made, in stack order. Assertion cells are the usual
  // source, but a modelling cell that states its own intent with assert.* lands
  // here too — the distinction is where the claim is written, not how it counts.
  const assertions = report.flatMap((e) =>
    e.checks.map((c) => ({ cell: e.id, ...c })));

  return {
    value: results.get(targetId) ?? null,
    results,
    report,
    assertions,
    // The one flag exports look at. A document with a failed assertion still
    // renders; it just does not ship.
    // An assertion cell that could not even run its claim has not passed it.
    assertionsPass: assertions.every((c) => c.ok) && !report.some((e) => e.status === 'failed' || e.status === 'skipped'),   // a check not run is a claim unmet
    target: targetId,
    // The deepest cell that actually produced a shape. When the newest cell is
    // broken — the normal state mid-edit — this is what the viewport should
    // still be showing, rather than going blank and hiding the four cells that
    // worked. Exports deliberately do not use it: shipping a partial model as
    // if it were the model is a different kind of wrong.
    lastGood,
  };
}
