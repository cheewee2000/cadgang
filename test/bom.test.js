import test from 'node:test';
import assert from 'node:assert/strict';
import { partsList, partsTsv } from '../web/bom.js';

const b = (name, part, grams, material = 'Steel') => ({ name, part, material, finish: 'Satin', color: 'Grey', grams });

test('like parts share a line, unlike ones do not', () => {
  const rows = partsList([b('CAP_1', 'CAP', 2), b('lid', 'lid', 40, 'Aluminum'), b('CAP_2', 'CAP', 2), b('M3x8', 'M3x8', 1), b('M3x8', 'M3x8', 1), b('CAP_3', 'CAP', 5)]);
  assert.deepEqual(rows.map((r) => [r.part, r.qty, r.total]), [['CAP', 2, 4], ['lid', 1, 40], ['M3x8', 2, 2], ['CAP_3', 1, 5]]);
  assert.equal(partsTsv(rows).split('\n')[1], 'CAP\t2\tSteel\tSatin\tGrey\t2\t4');
});

test('bodies whose lines would print the same are one line, with their real weights added up', () => {
  // a board's unnamed pads: each weighs next to nothing and no two quite the same
  const rows = partsList([b('body', 'body', 0.0011), b('body', 'body', 0.0034), b('body', 'body', 0.0041), b('body', 'body', 0.02)]);
  assert.deepEqual(rows.map((r) => [r.part, r.qty]), [['body', 3], ['body', 1]]);
  assert.ok(Math.abs(rows[0].total - 0.0086) < 1e-9);
  assert.equal(new Set(partsTsv(rows).split('\n')).size, 3, 'no two lines read the same');
});
