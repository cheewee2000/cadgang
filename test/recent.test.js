import test from 'node:test';
import assert from 'node:assert/strict';
import { recentLabel } from '../web/recent.js';

test('a recent entry is named so one can be told from the next', () => {
  assert.deepEqual(recentLabel(['/Users/a/Team/Desk Lamp/cadgang/cells.json']),
    { what: 'Desk Lamp', where: '~/Team', title: 'Desk Lamp — Team' });
  assert.deepEqual(recentLabel(['/Users/a/Cutlery/set.step', '/Users/a/Cutlery/sub/stamp.step', '/x/y.glb']),
    { what: 'set.step + 2 more', where: '~/Cutlery', title: 'set.step + 2 more — Cutlery' });
  assert.equal(recentLabel(['/cells.json']).title, 'cells.json');
});
