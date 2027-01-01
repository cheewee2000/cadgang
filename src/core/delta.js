/**
 * DELTA: what one edit to a cell document did to the bodies of its output, short enough for a model to read on
 * every edit (the idea is build123d-mcp's: the delta comes back with the edit, not after a render).
 *
 * The matching is compare.js's, on bodies measured once (server/cells.js keeps the measures, not the meshes).
 * Before it, a body whose `key` and name are in both lists is unchanged without being compared. The key is the
 * hash of everything that built the body (cells.js), so the kernel did not rebuild it. That matters for the flag
 * below: the viewport's mesh follows the model's size, and a sheet re-meshed a little coarser must not read
 * "changed" when the edit was to another part.
 */
import { compareBodies } from './compare.js';

const num = (v) => String(+v.toFixed(Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 1 ? 2 : 3));
const signed = (v) => (v > 0 ? '+' : '') + num(v);
const SIDES = ['min x', 'min y', 'min z', 'max x', 'max y', 'max z'];
const size = (box) => [0, 1, 2].map((k) => num(box[k + 3] - box[k])).join(' × ');

/** One change from compareBodies, as the words after the body's name. */
function told(c) {
  const was = c.was ? ` (was ${c.was})` : '';
  if (c.change === 'added') return `added, ${num(c.volume)} mm³, ${size(c.box)} mm`;
  if (c.change === 'removed') return `removed (${num(c.volume)} mm³)`;
  if (c.change === 'renamed') return `renamed from ${c.was}`;
  if (c.change === 'moved') return ([c.distance ? `moved [${c.by.map(num).join(', ')}] mm` : null, c.turned ? `turned ${num(c.turned)}°` : null].filter(Boolean).join(', ') || 'moved') + was;
  const parts = [];
  if (c.volume.delta) parts.push(`volume ${signed(c.volume.delta)} mm³${c.volume.percent == null ? '' : ` (${signed(c.volume.percent)}%)`}`);
  const sides = c.box.delta.map((d, k) => (d ? `${SIDES[k]} ${signed(d)}` : null)).filter(Boolean);
  if (sides.length) parts.push(`box ${sides.join(', ')}`);
  if (c.faces) parts.push(`faces ${c.faces.old}→${c.faces.new}`);
  return (parts.join(', ') || 'shape changed, same volume and box') + was;
}

/**
 * `olds` and `news`: the output's bodies before and after the edit, each {name, key?, faces?, ...measureBody()}.
 *
 * What the edit was meant to change is `expect`, a list of body names. Left out, it is the edited cell's own
 * bodies: a cell's solids are named for the cell (`cell`), so an edit to 'lid' is expected to change the bodies
 * named 'lid'. A cell that names no body of the output (a cell of shared dimensions, a step in the middle of a
 * chain) expects nothing in particular, and the changes are only listed.
 *
 * Returns one short string when no body changed, else
 *   { changed?, alsoChanged?, expectedButUnchanged?, unchanged }
 * `changed` and `alsoChanged` are lines, one per body ("lid: volume -1200 mm³ (-8.3%), box max z -1"), bodies that
 * read the same on one line ("screw ×4: moved [0, 0, -1] mm"), at most `cap` and then "+ N more". `alsoChanged`
 * is every changed body that was not expected to.
 */
export function editDelta(olds, news, { expect = null, cell = null, cap = 10 } = {}) {
  const id = (b) => `${b.key}\n${b.name}`;
  const count = (list) => { const m = new Map(); for (const b of list) if (b.key) m.set(id(b), (m.get(id(b)) ?? 0) + 1); return m; };
  const rest = (list, pool) => list.filter((b) => { const left = b.key ? pool.get(id(b)) ?? 0 : 0; if (left) pool.set(id(b), left - 1); return !left; });
  const O = rest(olds, count(news)), N = rest(news, count(olds));
  const r = compareBodies(O, N), unchanged = news.length - N.length + r.counts.unchanged;
  if (!r.changes.length) return `no body changed (${news.length})`;

  // 'lid, aluminum' is the lid: the material rides in the name. So is 'lid 2': a part's further solids are numbered (brep.js namedSolids)
  const called = (name, x) => name === x || (name ?? '').startsWith(`${x},`) || ((name ?? '').startsWith(`${x} `) && /^[1-9]\d*$/.test(name.slice(x.length + 1)));
  if (!expect && cell != null && [...olds, ...news].some((b) => called(b.name, cell))) expect = [cell];
  const meant = (c) => !expect || expect.some((x) => called(c.name, x) || called(c.was, x));
  const lines = (list) => {
    const seen = new Map();   // bodies that read the same are one line
    for (const c of list) { const k = `${c.name || '(unnamed)'}\n${told(c)}`; seen.set(k, (seen.get(k) ?? 0) + 1); }
    const all = [...seen].map(([k, n]) => { const [name, what] = k.split('\n'); return `${name}${n > 1 ? ` ×${n}` : ''}: ${what}`; });
    return all.length > cap ? [...all.slice(0, cap), `+ ${all.length - cap} more`] : all;
  };
  const changed = r.changes.filter(meant), also = r.changes.filter((c) => !meant(c));
  const missed = (expect ?? []).filter((x) => !changed.some((c) => called(c.name, x) || called(c.was, x)));
  return {
    ...(changed.length && { changed: lines(changed) }),
    ...(also.length && { alsoChanged: lines(also) }),
    ...(missed.length && { expectedButUnchanged: missed }),
    unchanged,
  };
}
