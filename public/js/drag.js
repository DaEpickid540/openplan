// drag.js — moving task rows around the board with a mouse, a pen or a finger.
//
// Pointer events rather than HTML5 drag-and-drop: the native API never fires
// for touch, so on a phone or tablet the board could not be rearranged at all.
// A mouse picks a row up once it has moved a few pixels; a finger has to hold
// still on it for a moment first, so an ordinary scroll or a swipe to the next
// week that happens to start on a task is never mistaken for a drag.
//
// The board re-renders wholesale on every change (see week.js), so nothing
// here holds on to row elements past the end of a gesture, and listeners are
// delegated from a root that outlives the renders.

const MOUSE_SLOP   = 5;     // px a mouse moves before a press becomes a drag
const TOUCH_HOLD   = 320;   // ms a finger rests on a row before it lifts
const TOUCH_SLOP   = 8;     // px a finger may wander during that hold
const EDGE         = 56;    // px from an edge where auto-scroll kicks in
const SCROLL_SPEED = 14;    // px per frame at the very edge

/** Read by swipe.js, so a long-press drag sideways moves the task, not the week. */
export const dragState = { active: false };

let guardInstalled = false;

/** Lets a touch drag stop the page scrolling under the finger. Has to be a
 *  non-passive listener that already exists when the gesture starts. */
function installTouchGuard() {
  if (guardInstalled) return;
  guardInstalled = true;
  document.addEventListener('touchmove', (e) => {
    if (dragState.active) e.preventDefault();
  }, { passive: false });
}

/**
 * Makes rows matching `rowSelector` inside `root` draggable.
 *
 * Drop targets are elements carrying `data-zone`; rows inside a zone (its own,
 * not a nested zone's) are what the drop is placed between. `resolveZone(el)`
 * may map any element under the pointer to a zone, so a drop on a column's
 * heading still lands in that column.
 *
 * `onDrop({ id, fromZone, toZone, beforeId })` is called once per completed
 * drag; nothing is called for a drag that ends outside every zone.
 */
export function enableRowDrag(root, { rowSelector, resolveZone, onDrop, ignore = 'button, a, input' }) {
  if (!root) return;
  installTouchGuard();

  let press = null;      // the pointer that went down on a row, before it lifts
  let drag = null;       // the drag in progress, once it has
  let suppressClickUntil = 0;

  const rowsOf = (zone) => [...zone.querySelectorAll(rowSelector)]
    .filter(r => r.closest('[data-zone]') === zone && !r.classList.contains('dragging'));

  root.addEventListener('pointerdown', (e) => {
    if (press || drag) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const row = e.target.closest(rowSelector);
    if (!row || !root.contains(row)) return;
    // The tick button and other controls inside a row keep their own job.
    if (e.target.closest(ignore) && e.target.closest(ignore) !== row) return;

    press = {
      id: row.dataset.task,
      row,
      pointerId: e.pointerId,
      touch: e.pointerType !== 'mouse',
      x: e.clientX, y: e.clientY,
      timer: null,
    };
    if (press.touch) {
      press.timer = setTimeout(() => { if (press) begin(press.x, press.y); }, TOUCH_HOLD);
    }
  });

  window.addEventListener('pointermove', (e) => {
    if (drag && e.pointerId === drag.pointerId) {
      e.preventDefault();
      track(e.clientX, e.clientY);
      return;
    }
    if (!press || e.pointerId !== press.pointerId) return;
    const moved = Math.hypot(e.clientX - press.x, e.clientY - press.y);
    if (press.touch) {
      // Moving before the hold completes is a scroll or a swipe: let it be.
      if (moved > TOUCH_SLOP) cancelPress();
    } else if (moved > MOUSE_SLOP) {
      begin(e.clientX, e.clientY);
    }
  }, { passive: false });

  window.addEventListener('pointerup', (e) => {
    if (drag && e.pointerId === drag.pointerId) finish(true);
    else if (press && e.pointerId === press.pointerId) cancelPress();
  });

  window.addEventListener('pointercancel', (e) => {
    if (drag && e.pointerId === drag.pointerId) finish(false);
    else if (press && e.pointerId === press.pointerId) cancelPress();
  });

  window.addEventListener('keydown', (e) => {
    if (drag && e.key === 'Escape') { e.preventDefault(); finish(false); }
  });

  // The click a mouse fires on release would otherwise open the editor of the
  // row that was just dropped.
  window.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // A long press on a phone otherwise opens the browser's own menu.
  root.addEventListener('contextmenu', (e) => {
    if (drag || (press && press.touch && e.target.closest(rowSelector))) e.preventDefault();
  });

  function cancelPress() {
    if (press?.timer) clearTimeout(press.timer);
    press = null;
  }

  function begin(x, y) {
    const { row, id, pointerId, touch } = press;
    cancelPress();
    if (!row.isConnected) return;

    const rect = row.getBoundingClientRect();
    const ghost = row.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.removeAttribute('data-task');
    ghost.style.width = `${rect.width}px`;
    document.body.appendChild(ghost);

    const line = document.createElement('div');
    line.className = 'drop-line';

    drag = {
      id, row, ghost, line, pointerId,
      fromZone: row.closest('[data-zone]'),
      offX: x - rect.left, offY: y - rect.top,
      x, y, zone: null, host: null, beforeId: null, raf: 0,
    };
    dragState.active = true;
    row.classList.add('dragging');
    document.body.classList.add('board-dragging');
    if (touch) navigator.vibrate?.(12);

    track(x, y);
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function track(x, y) {
    drag.x = x; drag.y = y;
    drag.ghost.style.transform = `translate(${x - drag.offX}px, ${y - drag.offY}px)`;

    const under = document.elementFromPoint(x, y);
    const zone = under ? resolveZone(under) : null;
    if (zone !== drag.zone) {
      drag.zone?.classList.remove('zone--over');
      zone?.classList.add('zone--over');
      drag.zone = zone;
      // The container under the pointer (a day column) may show extra targets
      // — its empty groups — while it is the one being aimed at. Only that one:
      // growing every column at once would move the whole board under a finger.
      const host = zone?.closest('[data-drop-host]') || null;
      if (host !== drag.host) {
        drag.host?.classList.remove('drop-host--active');
        host?.classList.add('drop-host--active');
        drag.host = host;
      }
    }
    if (!zone) { drag.line.remove(); drag.beforeId = null; return; }

    // The first row whose middle is below the pointer is the one to go before.
    // A wrapping zone (the tray) has no meaningful vertical order, so a drop
    // there just goes on the end.
    let before = null;
    if (!zone.hasAttribute('data-zone-wrap')) {
      before = rowsOf(zone).find(r => {
        const b = r.getBoundingClientRect();
        return y < b.top + b.height / 2;
      }) || null;
    }
    drag.beforeId = before ? before.dataset.task : null;

    if (zone.hasAttribute('data-zone-wrap')) { drag.line.remove(); return; }
    if (before) {
      if (drag.line.nextSibling !== before) before.before(drag.line);
    } else if (drag.line.parentNode !== zone || drag.line.nextSibling) {
      zone.appendChild(drag.line);
    }
  }

  /** Scrolls the page, and the scrolling list under the pointer, while the
   *  drag sits near an edge — a day's list scrolls on its own once it is full. */
  function autoScroll() {
    if (!drag) return;
    const { x, y } = drag;
    const speed = (d) => (d < EDGE ? Math.ceil(SCROLL_SPEED * (1 - d / EDGE)) : 0);

    const up = speed(y), down = speed(window.innerHeight - y);
    if (up || down) window.scrollBy(0, down - up);

    const list = drag.zone?.closest('.day-tasks');
    if (list && list.scrollHeight > list.clientHeight) {
      const b = list.getBoundingClientRect();
      const lu = speed(y - b.top), ld = speed(b.bottom - y);
      if ((lu || ld) && y >= b.top && y <= b.bottom) list.scrollTop += ld - lu;
    }
    if (up || down) track(x, y);
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function finish(commit) {
    const d = drag;
    drag = null;
    dragState.active = false;
    cancelAnimationFrame(d.raf);
    d.ghost.remove();
    d.line.remove();
    d.row.classList.remove('dragging');
    d.zone?.classList.remove('zone--over');
    d.host?.classList.remove('drop-host--active');
    document.body.classList.remove('board-dragging');
    suppressClickUntil = Date.now() + 350;

    if (commit && d.zone) {
      onDrop({ id: d.id, fromZone: d.fromZone, toZone: d.zone, beforeId: d.beforeId });
    }
  }
}
