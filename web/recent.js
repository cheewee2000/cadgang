// What a RECENT entry is called. Every cells document is <project>/cadgang/cells.json, so it goes by
// its project folder; anything else by its file name. `where` is the folder that holds it.
export function recentLabel(paths) {
  const parts = paths[0].split('/');
  const cells = paths[0].endsWith('/cadgang/cells.json');
  const dir = parts.slice(0, cells ? -3 : -1);
  const what = (cells ? parts.at(-3) : parts.at(-1)) + (paths.length > 1 ? ` + ${paths.length - 1} more` : '');
  return { what, where: dir.join('/').replace(/^\/Users\/[^/]+/, '~'), title: dir.length > 1 ? `${what} — ${dir.at(-1)}` : what };
}
