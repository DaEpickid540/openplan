// swipe.js — horizontal swipe-to-step, for the week board and the month grid.
//
// Touch only. Mouse drags are left alone deliberately: on the board they move
// tasks (drag.js), and treating both the same would make every attempt to move
// a task to Thursday also change the week. A touch that held a task long enough
// to pick it up is a task drag too, which is what dragState tells this file.
//
// The gesture follows the finger rather than firing on release, because a swipe
// you cannot see is a swipe you cannot abort. Past the threshold the grid is
// handed to the caller's step function, which re-renders and plays the existing
// slide-in; short of it, the grid springs back.

import { dragState } from './drag.js';

const LOCK_SLOPE   = 1.2;  // horizontal must beat vertical by this much to win
const AXIS_DEADZONE = 8;    // px of movement before the axis is decided at all
const MIN_DISTANCE = 56;    // px of travel before a swipe counts
const MAX_DURATION = 800;   // ms — slower than this is a scroll, not a flick
const FOLLOW       = 0.5;   // grid px per finger px, so it reads as resistance
const MAX_FOLLOW   = 90;    // px the grid can trail, however far the finger goes

/** Wires swipe-to-step on `frame`, moving `frame.firstElementChild` as the
 *  finger travels. Returns nothing; the listeners live as long as the page. */
export function enableSwipe(frame, { onNext, onPrev }) {
  if (!frame) return;
  const grid = () => frame.firstElementChild;

  let startX = 0, startY = 0, startT = 0;
  let axis = null;        // null until the gesture commits to 'x' or 'y'
  let tracking = false;
  let dx = 0;

  const setOffset = (px) => {
    const node = grid();
    if (!node) return;
    node.style.transition = '';
    node.style.transform = px ? `translateX(${px}px)` : '';
    node.style.opacity = px ? String(Math.max(0.55, 1 - Math.abs(px) / 260)) : '';
  };

  const springBack = () => {
    const node = grid();
    if (!node) return;
    node.style.transition = 'transform 0.2s ease, opacity 0.2s ease';
    node.style.transform = '';
    node.style.opacity = '';
    // The inline transition has to go, or the next render's slide-in animation
    // fights it and the grid eases in from wherever the finger left it.
    setTimeout(() => { node.style.transition = ''; }, 220);
  };

  const clearOffset = () => {
    const node = grid();
    if (!node) return;
    node.style.transition = '';
    node.style.transform = '';
    node.style.opacity = '';
  };

  frame.addEventListener('touchstart', (e) => {
    // Two fingers is a pinch or a browser gesture, not ours.
    if (e.touches.length !== 1) { tracking = false; return; }
    const t = e.touches[0];
    startX = t.clientX;
    startY = t.clientY;
    startT = Date.now();
    axis = null;
    dx = 0;
    tracking = true;
  }, { passive: true });

  frame.addEventListener('touchmove', (e) => {
    if (!tracking || e.touches.length !== 1) return;
    // A finger that held a task long enough to pick it up is moving the task.
    if (dragState.active) { tracking = false; setOffset(0); return; }
    const t = e.touches[0];
    dx = t.clientX - startX;
    const dy = t.clientY - startY;

    if (!axis) {
      if (Math.abs(dx) < AXIS_DEADZONE && Math.abs(dy) < AXIS_DEADZONE) return;
      // Vertical wins ties: scrolling the board is the far more common intent,
      // and a scroll that stutters because it was mistaken for a swipe is worse
      // than a swipe that needs a more deliberate flick.
      axis = Math.abs(dx) > Math.abs(dy) * LOCK_SLOPE ? 'x' : 'y';
      if (axis === 'y') { tracking = false; return; }
    }

    // touch-action: pan-y already tells the browser we own the horizontal, but
    // preventDefault stops overscroll navigation on the browsers that offer it.
    e.preventDefault();
    const damped = Math.sign(dx) * Math.min(MAX_FOLLOW, Math.abs(dx) * FOLLOW);
    setOffset(damped);
  }, { passive: false });

  frame.addEventListener('touchend', (e) => {
    if (!tracking || axis !== 'x') { tracking = false; return; }
    tracking = false;

    const far = Math.abs(dx) >= MIN_DISTANCE;
    const quick = Date.now() - startT <= MAX_DURATION;

    if (far && quick) {
      // Suppresses the click the browser would otherwise synthesise, so a swipe
      // that happens to start on a task does not also open its editor.
      e.preventDefault();
      clearOffset();
      (dx < 0 ? onNext : onPrev)();
    } else {
      springBack();
    }
  }, { passive: false });

  frame.addEventListener('touchcancel', () => {
    tracking = false;
    axis = null;
    springBack();
  }, { passive: true });
}
