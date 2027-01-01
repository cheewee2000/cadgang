import test from 'node:test';
import assert from 'node:assert/strict';
import { orbitBudget } from '../web/budget.js';

test('a model that turns at 60 fps is never drawn light', () => {
  const b = orbitBudget();
  for (let i = 0, t = 0; i < 300; i++, t += 16.7) assert.equal(b.frame(t, true), false);
});

test('six slow moving frames make it light; it is full again a moment after the camera stops, and light at once on the next move', () => {
  const b = orbitBudget();
  let t = 0;
  const lights = []; for (let i = 0; i < 8; i++) lights.push(b.frame(t += 40, true));
  assert.deepEqual(lights, [false, false, false, false, false, false, true, true]);
  assert.equal(b.frame(t += 40, false), true);     // just stopped
  assert.equal(b.frame(t += 300, false), false);   // at rest
  assert.equal(b.frame(t += 16, true), true);      // the next move starts light
  b.reset();
  assert.equal(b.frame(t += 16, true), false);     // a new file starts over
});

test('one long frame (the window came back from behind another) does not count', () => {
  const b = orbitBudget();
  let t = 0;
  for (let i = 0; i < 50; i++) assert.equal(b.frame(t += i % 5 ? 16 : 900, true), false);
});
