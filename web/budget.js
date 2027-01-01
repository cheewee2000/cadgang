/**
 * The interaction budget: a model that turns slowly is drawn lighter while the camera moves.
 *
 * Decided by the frame time this Mac measures, not by a triangle count: `frames` moving frames in a row slower than
 * `slowMs` make the model heavy. A heavy model is light (view.js: no edge overlay, one device pixel per CSS pixel)
 * from the first frame of a move until `restMs` after the last, then drawn in full again.
 * ponytail: once heavy it stays heavy until reset() (a new file), since a light frame says nothing about what a
 * full one would cost; measure a full frame now and then if a model that stops being slow ever matters.
 */
export function orbitBudget({ slowMs = 28, frames = 6, restMs = 250 } = {}) {
  let t = 0, was = false, slow = 0, heavy = false, moved = -Infinity;
  return {
    reset() { slow = 0; heavy = false; },
    /** One frame at `now` ms; `moving`: the camera is not where the last frame left it. True: draw this one light. */
    frame(now, moving) {
      if (moving && was) slow = now - t > slowMs ? slow + 1 : 0;
      if (slow >= frames) heavy = true;
      if (moving) moved = now;
      t = now; was = moving;
      return heavy && now - moved < restMs;
    },
  };
}
