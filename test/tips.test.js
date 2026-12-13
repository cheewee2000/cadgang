// Tips of the day: every hotkey a tip names belongs to a command of the viewer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TIPS } from '../web/tips.js';

test('every {label} in a tip is a command in view.js', () => {
  const view = fs.readFileSync(new URL('../web/view.js', import.meta.url), 'utf8');
  const named = [...TIPS.join(' ').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  assert.ok(named.length > 10);
  // "View front" … "View iso" are built from a list in view.js
  for (const l of named) assert.ok(view.includes(`label: '${l}'`) || (/^View (front|iso)$/.test(l) && view.includes('label: `View ${n}`')), l);
});
