// A parts list from the bodies, like parts on one line with a count. Two bodies are one part when their
// names agree but for a trailing number (`part`), and so do their material, finish, colour and weight.
export function partsList(bodies) {   // [{ name, part, material, finish, color, grams }] in the Bodies panel's order
  const rows = new Map();
  for (const b of bodies) {
    const k = [b.part, b.material, b.finish, b.color, b.grams.toFixed(2)].join('\t');   // the weight as the list prints it: lines that would read the same are one line
    const r = rows.get(k) ?? rows.set(k, { ...b, names: new Set(), qty: 0, total: 0 }).get(k);
    r.qty++; r.total += b.grams; r.names.add(b.name);
  }
  // one name throughout is the part's own name ("M3x8"); names that differ by their number share the stem ("CAP")
  return [...rows.values()].map((r) => ({ part: r.names.size === 1 ? r.name : r.part, qty: r.qty, material: r.material, finish: r.finish, color: r.color, each: r.total / r.qty, total: r.total }));
}
/** The list as tab-separated text: pasted into a spreadsheet it lands in cells. */
export const partsTsv = (rows) => [['Part', 'Qty', 'Material', 'Finish', 'Colour', 'Each (g)', 'Total (g)'],
  ...rows.map((r) => [r.part, r.qty, r.material, r.finish, r.color, +r.each.toFixed(2), +r.total.toFixed(2)])]
  .map((r) => r.map((c) => String(c).replace(/[\t\n]/g, ' ')).join('\t')).join('\n');
