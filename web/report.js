// A review in one file: the picture of the view as it stood, and under it every note with the part it is on,
// when it was written and where it stands. Self-contained HTML (the picture is inside it), so it can be mailed.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
export function reviewReport({ title, when, png, notes, drawn = 0 }) {
  const open = notes.filter((n) => n.status !== 'done').length;
  const rows = notes.map((n, i) => `<tr><td>${i + 1}</td><td>${esc(n.text)}</td><td>${esc(n.on)}</td><td>${esc(n.at)}</td><td>${esc(n.status)}</td></tr>`).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}: review</title>
<style>
body { font: 400 12px/1.5 'Space Mono', ui-monospace, Menlo, monospace; color: #000; background: #fff; margin: 24px; }
h1 { font: inherit; text-transform: uppercase; margin: 0 0 12px; }
img { display: block; max-width: 100%; border: 1px solid #000; margin: 0 0 12px; }
table { border-collapse: collapse; width: 100%; }
th, td { border: 1px solid #000; padding: 4px 8px; text-align: left; vertical-align: top; font-weight: 400; }
th { text-transform: uppercase; }
</style></head><body>
<h1>${esc(title)} · review · ${esc(when)}</h1>
<img src="${esc(png)}" alt="The view with its markups">
<p>${notes.length} ${notes.length === 1 ? 'note' : 'notes'}, ${open} open${drawn ? `; ${drawn} drawn ${drawn === 1 ? 'mark' : 'marks'} in the picture` : ''}.</p>
${notes.length ? `<table><tr><th>#</th><th>Note</th><th>On</th><th>Written</th><th>Status</th></tr>\n${rows}\n</table>` : ''}
</body></html>
`;
}
