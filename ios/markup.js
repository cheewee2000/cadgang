// Put into the Mac's page (/view?follow) by App.swift, with CSS = ios/markup.css.
// The phone is a markup tool first: only the model, the Mac's tabs and the markup tools show. MORE brings back
// every tool the page has (LESS hides them again), and the choice is kept. MAC goes back to the list of Macs.
if (location.pathname === '/view') {
  const KEY = 'cadgang-ios-ui', root = document.documentElement;
  root.classList.add('ios');
  const vp = document.querySelector('meta[name=viewport]');
  if (vp) vp.content += ', viewport-fit=cover';   // env(safe-area-inset-*) are zero without it
  document.head.append(Object.assign(document.createElement('style'), { textContent: CSS }));
  const btn = (title, onclick) => Object.assign(document.createElement('button'), { className: 'ghost', title, onclick });
  const more = btn('Every tool, or only the markup tools', () => set(!root.classList.contains('markup')));
  const mac = Object.assign(btn('Show another Mac', () => { location.href = 'cadgang://macs'; }), { textContent: 'MAC' });
  const box = Object.assign(document.createElement('span'), { className: 'ios-tools' });
  box.append(more, mac);
  const set = (markup) => {
    root.classList.toggle('markup', markup);
    more.textContent = markup ? 'MORE' : 'LESS';
    if (markup) document.querySelector('#markupTools')?.append(box); else document.querySelector('footer')?.prepend(box);   // first in the footer: it scrolls sideways, and the way back must not be off its end
    try { localStorage.setItem(KEY, markup ? 'markup' : 'full'); } catch {}
  };
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch {}
  set(saved !== 'full');
}
