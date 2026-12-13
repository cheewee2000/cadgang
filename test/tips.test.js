// Tips of the day: every hotkey a tip names belongs to a command of the viewer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TIPS, pickTip } from '../web/tips.js';

test('every {label} in a tip is a command in view.js', () => {
  const view = fs.readFileSync(new URL('../web/view.js', import.meta.url), 'utf8');
  const named = [...TIPS.join(' ').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  assert.ok(named.length > 10);
  // "View front" … "View iso" are built from a list in view.js
  for (const l of named) assert.ok(view.includes(`label: '${l}'`) || (/^View (front|iso)$/.test(l) && view.includes('label: `View ${n}`')), l);
});

test('a tip a day until all are shown, then none until a release adds one', () => {
  const tips = ['a', 'b'];
  let { tip, state } = pickTip(undefined, 1, false, tips);
  assert.equal(tip, 'a');
  assert.equal(pickTip(state, 1, false, tips).tip, 'a');   // the same day: the same tip
  ({ tip, state } = pickTip(state, 1, true, tips));        // a click: the next
  assert.equal(tip, 'b');
  ({ tip, state } = pickTip(state, 1, true, tips));
  assert.equal(tip, null);
  assert.equal(pickTip(state, 1, false, tips).tip, null);  // clicked past the last: gone, the same day too
  assert.equal(pickTip(state, 2, false, tips).tip, null);
  assert.equal(pickTip(state, 3, false, [...tips, 'new']).tip, 'new');
  assert.equal(pickTip({ seen: ['a'], day: 1, tip: 'a' }, 2, false, tips).tip, 'b');   // the next day: the next tip
});
