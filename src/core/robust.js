/**
 * ROBUSTNESS: which parameters break the part. A part that builds at its current values often fails the moment
 * someone drags a dimension: a fillet that no longer fits, a query that catches another face, a hole that walks off
 * the plate. So each number is nudged down and up, one at a time, on a copy of the document, and what came out is
 * read against what comes out now. The kernel work is server/cells.js's (GET /robustness); this is the part that
 * needs no kernel: which nudges to try, what one did, and the answer in words.
 */
import { CELL_KIND, evaluationOrder } from './cells.js';

const num = (v) => String(+v.toPrecision(6));

/**
 * The nudges to try, in stack order, down then up: [{ cell, param, value, to, label }], and what is left alone and
 * why. A parameter carries no range, step or type of its own (a cell declares plain values), so a count is told
 * from a dimension only by `whole`: the names ('n' or 'cell.n') of parameters to move by one instead of a fraction.
 */
export function nudges(doc, { cells = null, percent = 10, whole = [] } = {}) {
  const trials = [], skipped = [], used = new Set(evaluationOrder(doc, doc.terminal).map((c) => c.id));
  for (const id of cells ?? []) doc.get(id);   // a cell that is not there is said, not passed over
  for (const cell of doc.cells) {
    if (cells && !cells.includes(cell.id)) continue;
    for (const [param, value] of Object.entries(cell.params ?? {})) {
      const skip = (why) => skipped.push({ cell: cell.id, param, why });
      if (typeof value !== 'number') skip(typeof value);
      else if (!used.has(cell.id)) skip('its cell is not part of the output');
      else if (cell.kind === CELL_KIND.assert) skip("a check's own limit");
      else if (whole.includes(param) || whole.includes(`${cell.id}.${param}`)) {
        for (const d of [-1, 1]) if (value + d >= 1) trials.push({ cell: cell.id, param, value, to: value + d, label: d < 0 ? '−1' : '+1' });
      } else if (value === 0) skip('0: a fraction of it is no change');
      else for (const d of [-1, 1]) trials.push({ cell: cell.id, param, value, to: +(value * (1 + d * percent / 100)).toPrecision(12), label: `${d < 0 ? '−' : '+'}${num(percent)}%` });
    }
  }
  return { trials, skipped };
}

const flat = (text) => String(text).replace(/-?\d+(\.\d+)?/g, '#');   // a warning is the same warning whatever it measured

/**
 * What a nudge did. `base` and `now` are the document as it stands and nudged, each
 *   { cells: [{ id, kind, status, error, logs }], assertions, out: null | { bodies, voids, volume, valid, faces, print, parts } }
 * (`out` null: the output has no solid). One of
 *   { verdict: 'fails', failed, kind, error, then? } the cell `failed` built and no longer does (`then`: the cells after it that fell with it)
 *   { verdict: 'changed', why: [...] }               it builds, and something that should have held did not
 *   { verdict: 'same' }                              nothing a query, a measure or a check can see moved
 *   { verdict: 'builds', faces? }                    (`faces`: [before, after] when the face count moved)
 * `parts` is the output's named parts, [{ name, count }] (brep.js partsOf): which of them gained or lost a solid.
 */
export function verdict(base, now) {
  const was = new Map(base.cells.map((c) => [c.id, c]));
  const broke = now.cells.filter((c) => c.status !== 'ok' && c.status !== 'skipped' && was.get(c.id)?.status === 'ok');
  if (broke.length) return { verdict: 'fails', failed: broke[0].id, kind: broke[0].kind, error: broke[0].error, ...(broke.length > 1 && { then: broke.slice(1).map((c) => c.id) }) };
  if (!now.out) return { verdict: 'changed', why: ['the output has no solid'] };
  const why = [];
  if (base.out.valid && !now.out.valid) why.push("the output no longer passes the kernel's validity check");
  if (!(now.out.volume > 0)) why.push('the output is empty');
  if (now.out.bodies !== base.out.bodies) {
    const solids = (o) => { const m = new Map(); for (const part of o.parts) m.set(part.name, (m.get(part.name) ?? 0) + part.count); return m; };
    const a = solids(base.out), b = solids(now.out), moved = [...new Set([...a.keys(), ...b.keys()])].filter((n) => a.get(n) !== b.get(n));
    why.push(`bodies ${base.out.bodies} → ${now.out.bodies}${moved.length ? ` (${moved.slice(0, 4).map((n) => `'${n}' ${a.get(n) ?? 0} → ${b.get(n) ?? 0}`).join(', ')})` : ''}`);
  }
  if (now.out.voids > base.out.voids) why.push(`${now.out.voids - base.out.voids} closed void${now.out.voids - base.out.voids === 1 ? '' : 's'} inside a body that ${now.out.voids - base.out.voids === 1 ? 'was' : 'were'} not there (a hole or pocket that no longer reaches the outside)`);
  const warned = (c) => (c?.logs ?? []).filter((l) => l.level === 'warn').map((l) => l.text);
  for (const c of now.cells) {
    const before = warned(was.get(c.id)).map(flat);
    for (const text of warned(c)) if (!before.includes(flat(text))) why.push(`new warning in '${c.id}': ${text}`);
  }
  if (why.length) return { verdict: 'changed', why };
  const seen = (s) => JSON.stringify([s.out.print, s.assertions, s.cells.map((c) => c.logs)]);
  if (seen(now) === seen(base)) return { verdict: 'same' };
  return { verdict: 'builds', ...(now.out.faces !== base.out.faces && { faces: [base.out.faces, now.out.faces] }) };
}

/**
 * The answer in words, the count first. `trials` are nudges() entries with their verdicts (none: not reached).
 * A parameter is brittle when a nudge of it fails or changes what should have held, and does nothing when every
 * nudge of it that ran left the output the same.
 */
export function summarize({ trials, skipped, percent, ms, stopped = null, checks = true }) {
  const names = [...new Set(trials.map((t) => `${t.cell}.${t.param}`))], of = (name) => trials.filter((t) => `${t.cell}.${t.param}` === name);
  const ran = trials.filter((t) => t.verdict), bad = (t) => t.verdict === 'fails' || t.verdict === 'changed';
  const brittle = names.filter((n) => of(n).some(bad)), left = names.filter((n) => !brittle.includes(n) && of(n).some((t) => t.verdict));
  const dead = left.filter((n) => of(n).every((t) => !t.verdict || t.verdict === 'same')), fine = left.filter((n) => !dead.includes(n));
  const what = (t) => (t.verdict === 'fails'
    ? `${t.kind === CELL_KIND.assert ? 'check' : 'cell'} '${t.failed}' fails${t.then ? ` (and ${t.then.join(', ')} after it)` : ''}: ${t.error}`
    : `builds, but ${t.why.join('; ')}`);
  const lines = [`${brittle.length} of ${names.length} parameter${names.length === 1 ? '' : 's'} ${brittle.length === 1 || names.length === 1 ? 'is' : 'are'} brittle (${ran.length} nudge${ran.length === 1 ? '' : 's'} of ±${num(percent)}%${trials.some((t) => /1$/.test(t.label)) ? ' or ±1' : ''}, ${(ms / 1000).toFixed(1)} s)${brittle.length ? ':' : '.'}`];
  for (const t of trials.filter(bad)) lines.push(`- ${t.cell}.${t.param} ${t.label} (${num(t.value)} → ${num(t.to)}): ${what(t)}`);
  if (dead.length) lines.push(`Does nothing (${dead.length}): ${dead.join(', ')}. The output is the same with each nudged.`);
  const faces = (n) => of(n).filter((t) => t.faces).map((t) => `faces ${t.faces.join('→')} at ${t.label}`).join(', ');
  if (fine.length) lines.push(`Fine (${fine.length}): ${fine.map((n) => (faces(n) ? `${n} (${faces(n)})` : n)).join(', ')}`);
  if (!checks) lines.push('The checks are off, so no assertion cell was run on any of these.');
  if (skipped.length) lines.push(`Skipped (${skipped.length}): ${skipped.map((s) => `${s.cell}.${s.param} (${s.why})`).join(', ')}`);
  const missed = trials.filter((t) => !t.verdict);
  if (missed.length) lines.push(`Not reached (${missed.length}, ${stopped}): ${missed.map((t) => `${t.cell}.${t.param} ${t.label}`).join(', ')}`);
  return { summary: lines.join('\n'), brittle, dead, fine };
}
