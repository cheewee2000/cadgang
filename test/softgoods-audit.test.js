// Four things a soft-goods design got wrong (found by an audit): each failed before its fix.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SoftgoodsDocument, validateSoftgoodsDocument } from '../src/core/softgoods-document.js';
import { gradePattern } from '../src/core/softgoods-operations.js';
import { cutContours } from '../src/core/softgoods-export.js';

const rect = () => { const d = new SoftgoodsDocument(null); d.addRectangle({ id: 'p', width: 400, height: 300 }); return d; };

test('sizes XL and 2XL, and a numeric size, are each their own graded piece', () => {
  const p = rect().data.patterns[0], ids = ['XL', '2XL', '38'].map((size) => gradePattern(p, { size, rules: [] }).id);
  assert.equal(new Set(ids).size, 3, ids.join(' '));   // XL and 2XL were both p_xl: one export file written over the other; '38' threw
});

test('the cut line turns an inside corner where a curve runs into it, without a slit across the next allowance', () => {
  // an L: 300 x 300 with a 150 x 150 bite; the bite's horizontal edge is a gentle curve, 10 mm allowances
  const P = [['a', 0, 0], ['b', 300, 0], ['c', 300, 150], ['d', 150, 150], ['e', 150, 300], ['f', 0, 300], ['h1', 250, 160], ['h2', 200, 160]].map(([id, x, y]) => ({ id, x, y }));
  const S = [['ab', 'line', 'a', 'b'], ['bc', 'line', 'b', 'c'], ['cd', 'bezier', 'c', 'd', 'h1', 'h2'], ['de', 'line', 'd', 'e'], ['ef', 'line', 'e', 'f'], ['fa', 'line', 'f', 'a']].map(([id, type, a, b, c1, c2]) => ({ id, type, a, b, ...(c1 ? { c1, c2 } : {}) }));
  const L = { id: 'L', points: P, segments: S, contours: [S.map((s) => s.id)], allowances: Object.fromEntries(S.map((s) => [s.id, 10])), grain: { angle: 90 } };
  validateSoftgoodsDocument({ version: 1, patterns: [L] });
  const cut = cutContours(L)[0], inside = cut.filter((q) => q[1] > 155 && q[1] < 200 && q[0] > 100).map((q) => q[0]);
  assert.ok(Math.min(...inside) > 159.5, `the cut line ran to x = ${Math.min(...inside).toFixed(2)}; the corner of the cut is at 160`);
});

test('a refused point move leaves the design as it was', () => {
  const d = rect(), p = d.data.patterns[0];
  p.points.push({ id: 'i1', x: 100, y: 50 }, { id: 'i2', x: 200, y: 50 }); p.internalLines.push(['i1', 'i2']);   // a fold line inside the 400 x 300 piece
  validateSoftgoodsDocument(structuredClone(d.data));
  assert.throws(() => d.updatePoint('p', 'i2', 500, 50), /leaves the outline/);
  const i2 = p.points.find((q) => q.id === 'i2');
  assert.deepEqual([i2.x, i2.y], [200, 50]);   // it stayed at 500 in memory, and the next save wrote a design that would not load
  d.updatePoint('p', 'i2', 250, 50);
  assert.deepEqual([i2.x, i2.y], [250, 50]);
});
