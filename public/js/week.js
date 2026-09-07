// week.js — the home screen: seven day columns you fill and drag between.
//
// The board re-renders wholesale on every store change. That is deliberate: a
// week holds tens of rows, not thousands, and one render path means the drag,
// the tick and the editor can never disagree about what a day contains. It is
// also why nothing on the board holds unsaved text — adding a task opens the
// same form editing one does, so a re-render has no half-typed state to lose.

import * as store from './store.js';
import { occurrencesOn } from './recurring.js';
import { holidayOn } from './holidays.js';
import { openTaskEditor, openNewTask } from './task-editor.js';
import { openDaySheet } from './day-sheet.js';
import { enableSwipe } from './swipe.js';
import { esc, el, toast, playAnim } from './ui.js';
import { detachOccurrence } from './recurring.js';
import {
  todayKey, addDays, weekDays, startOfWeek, rangeLabel, shortDayLabel, parseKey,
  DAY_SHORT, formatMinutes, relativeLabel, monthDayLabel,
} from './dates.js';

let viewKey = todayKey();     // any day inside the week being shown
let dragId = null;            // task id currently being dragged
let pendingSlide = null;      // 'next' | 'prev' — set by navigation, not by edits

/** Moves the board and remembers which way it travelled, so render() can slide
 *  the grid in from that side. Only navigation sets this: a task being ticked
 *  re-renders through the same path and must not animate. */
function moveTo(key) {
  if (key !== viewKey) pendingSlide = key > viewKey ? 'next' : 'prev';
  viewKey = key;
  render();
}

export function goToWeek(key) { moveTo(key); }
export function stepWeek(n)   { moveTo(addDays(viewKey, n * 7)); }
export function goToday()     { moveTo(todayKey()); }
export function currentWeekStart() {
  return startOfWeek(viewKey, store.getSettings().weekStart);
}

// ── Render ───────────────────────────────────────────────────────────────────

export function render() {
  const root = el('weekPage');
  if (!root || !root.classList.contains('active')) return;

  const settings = store.getSettings();
  const days = weekDays(viewKey, settings.weekStart);
  const today = todayKey();

  renderToolbar(days, today);
  renderOverdue(today, days);

  const grid = el('weekGrid');
  grid.innerHTML = days.map(d => dayColumn(d, today, settings)).join('');
  renderTray();

  if (pendingSlide) {
    playAnim(grid, `slide-${pendingSlide}`);
    playAnim(el('weekRange'), `label-${pendingSlide}`);
    pendingSlide = null;
  }

  wireBoard();
}

function renderToolbar(days, today) {
  el('weekRange').innerHTML = `<strong>${esc(rangeLabel(days[0], days[6]))}</strong>`;

  const inThisWeek = days.includes(today);
  el('todayBtn').disabled = inThisWeek;

  const items = days.flatMap(d => dayItems(d));
  const done = items.filter(t => t.done).length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;
  el('weekProgressFill').style.width = `${pct}%`;
  el('weekProgressText').textContent = items.length
    ? `${done} / ${items.length} done`
    : 'Nothing planned yet';
}

/** Unfinished work from before the week you are looking at. Shown as a banner
 *  rather than silently rolled forward, because a task moving days without
 *  being asked is how you lose track of when it was actually due. */
function renderOverdue(today, days) {
  const banner = el('overdueBanner');
  const settings = store.getSettings();
  const cutoff = days[0] > today ? days[0] : today;
  const overdue = settings.carryOver ? store.overdueTasks(cutoff) : [];

  if (!overdue.length) { banner.hidden = true; return; }
  banner.hidden = false;
  const oldest = overdue[0];
  banner.innerHTML = `
    <i class="bi bi-exclamation-triangle" aria-hidden="true" style="color:var(--warning-text)"></i>
    <span class="overdue-text">
      <strong>${overdue.length} unfinished ${overdue.length === 1 ? 'task' : 'tasks'}</strong>
      from earlier — oldest ${esc(relativeLabel(oldest.date, today).toLowerCase())}.
    </span>
    <span class="spacer"></span>
    <button class="btn btn--sm" type="button" id="pullOverdueBtn">
      <i class="bi bi-arrow-down-circle" aria-hidden="true"></i> Move to today
    </button>`;

  el('pullOverdueBtn').addEventListener('click', () => {
    const before = overdue.map(t => ({ id: t.id, date: t.date }));
    store.moveTasks(overdue.map(t => t.id), today);
    toast(`Moved ${before.length} ${before.length === 1 ? 'task' : 'tasks'} to today`, 'success', () => {
      before.forEach(b => store.updateTask(b.id, { date: b.date }));
    });
  });
}

/** Everything shown on one day: recurring occurrences first, then stored tasks
 *  in board order, with finished rows sunk to the bottom when asked for. */
function dayItems(dateKey) {
  const settings = store.getSettings();
  const items = [...occurrencesOn(dateKey), ...store.tasksOn(dateKey)];
  items.sort((a, b) => {
    if (settings.showDoneLast && a.done !== b.done) return a.done ? 1 : -1;
    return (a.order ?? 0) - (b.order ?? 0);
  });
  return items;
}

function dayColumn(dateKey, today, settings) {
  const items = dayItems(dateKey);
  const done = items.filter(t => t.done).length;
  const d = parseKey(dateKey);
  const weekend = d.getDay() === 0 || d.getDay() === 6;

  const holiday = settings.showHolidays ? holidayOn(dateKey) : null;

  const classes = ['day-col'];
  if (dateKey === today) classes.push('day-col--today');
  else if (dateKey < today) classes.push('day-col--past');
  if (weekend) classes.push('day-col--weekend');
  if (holiday) classes.push('day-col--holiday');

  const countLabel = items.length
    ? `${done}/${items.length}`
    : '';

  return `
    <section class="${classes.join(' ')}" data-day="${dateKey}" aria-label="${esc(shortDayLabel(dateKey))}">
      <button class="day-head" type="button" data-day-open="${dateKey}"
              aria-label="Open ${esc(shortDayLabel(dateKey))} full screen">
        <span class="day-name">${DAY_SHORT[d.getDay()]}</span>
        <span class="day-date">${d.getDate()}</span>
        <span class="day-head-count${items.length && done === items.length ? ' all-done' : ''}">${countLabel}</span>
        <span class="day-head-expand" aria-hidden="true"><i class="bi bi-arrows-angle-expand"></i></span>
      </button>
      ${holiday ? `<div class="day-holiday" title="${esc(holiday)}">
        <i class="bi bi-stars" aria-hidden="true"></i><span>${esc(holiday)}</span>
      </div>` : ''}
      <div class="day-tasks" data-drop="${dateKey}">
        ${items.length ? items.map(taskRow).join('') : '<div class="day-empty">—</div>'}
      </div>
      <div class="day-add">
        <button class="day-add-btn" type="button" data-add="${dateKey}"
                aria-label="Add a task on ${esc(shortDayLabel(dateKey))}">
          <i class="bi bi-plus-lg" aria-hidden="true"></i> Add task
        </button>
      </div>
    </section>`;
}

function taskRow(t) {
  const cls = ['task'];
  if (t.done) cls.push('task--done');
  if (t.priority === 'high') cls.push('task--high');
  if (t.priority === 'low')  cls.push('task--low');

  const tags = [];
  if (t.course)   tags.push(`<span class="task-tag task-tag--course">${esc(t.course)}</span>`);
  if (t.minutes)  tags.push(`<span class="task-tag"><i class="bi bi-clock"></i>${esc(formatMinutes(t.minutes))}</span>`);
  if (t.ruleId)   tags.push(`<span class="task-tag"><i class="bi bi-arrow-repeat"></i>repeats</span>`);
  if (t.assignmentId) {
    const a = store.getAssignments().find(x => x.id === t.assignmentId);
    if (a?.due) {
      const late = a.due < todayKey() && !a.done;
      tags.push(`<span class="task-tag ${late ? 'task-tag--overdue' : 'task-tag--due'}"><i class="bi bi-flag"></i>due ${esc(monthDayLabel(a.due))}</span>`);
    }
  }

  return `
    <article class="${cls.join(' ')}" data-task="${esc(t.id)}" draggable="true" tabindex="0">
      <div class="task-main" data-open="${esc(t.id)}">
        <div class="task-title">${esc(t.title)}</div>
        ${tags.length ? `<div class="task-meta">${tags.join('')}</div>` : ''}
      </div>
      <button class="task-check" type="button" data-toggle="${esc(t.id)}"
              aria-label="${t.done ? 'Mark not done' : 'Mark done'}" aria-pressed="${t.done}">
        <span class="task-check-dot"><i class="bi bi-check-lg" aria-hidden="true"></i></span>
      </button>
    </article>`;
}

function renderTray() {
  const items = store.unscheduledTasks();
  const tray = el('trayInner');
  el('trayCount').textContent = items.length ? String(items.length) : '';
  tray.innerHTML = items.length
    ? items.map(taskRow).join('')
    : '<span class="empty-state">Drag a task here to park it without a day, or add one below.</span>';
}

// ── Item lookup ──────────────────────────────────────────────────────────────

/** Resolves a row id back to its item — stored task or virtual occurrence. */
function itemById(id) {
  if (String(id).startsWith('r:')) {
    const [, ruleId, dateKey] = String(id).split(':');
    return occurrencesOn(dateKey).find(o => o.ruleId === ruleId) || null;
  }
  return store.getTasks().find(t => t.id === id) || null;
}

// ── Interaction ──────────────────────────────────────────────────────────────

function wireBoard() {
  const root = el('weekPage');

  root.querySelectorAll('[data-toggle]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggle(btn.dataset.toggle);
    });
  });

  root.querySelectorAll('[data-day-open]').forEach(head =>
    head.addEventListener('click', () => openDaySheet(head.dataset.dayOpen)));

  root.querySelectorAll('[data-open]').forEach(main => {
    main.addEventListener('click', () => {
      const item = itemById(main.dataset.open);
      if (item) openTaskEditor(item, render);
    });
  });

  root.querySelectorAll('[data-task]').forEach(card => {
    card.addEventListener('dragstart', (e) => {
      dragId = card.dataset.task;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      // Firefox refuses to start a drag without payload on the transfer.
      e.dataTransfer.setData('text/plain', dragId);
    });
    card.addEventListener('dragend', () => {
      dragId = null;
      card.classList.remove('dragging');
      root.querySelectorAll('.day-col--dragover').forEach(n => n.classList.remove('day-col--dragover'));
    });
    // Enter opens, Space ticks — the board is fully usable from the keyboard
    // even though the reordering itself is pointer-only.
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const it = itemById(card.dataset.task); if (it) openTaskEditor(it, render); }
      if (e.key === ' ')     { e.preventDefault(); toggle(card.dataset.task); }
    });
  });

  root.querySelectorAll('[data-add]').forEach(btn =>
    btn.addEventListener('click', () => openNewTask(btn.dataset.add, render)));

  [...root.querySelectorAll('[data-drop]'), el('trayInner')].forEach(zone => {
    if (!zone) return;
    zone.addEventListener('dragover', (e) => {
      if (!dragId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      (zone.closest('.day-col') || zone).classList.add('day-col--dragover');
    });
    zone.addEventListener('dragleave', (e) => {
      if (zone.contains(e.relatedTarget)) return;
      (zone.closest('.day-col') || zone).classList.remove('day-col--dragover');
    });
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      (zone.closest('.day-col') || zone).classList.remove('day-col--dragover');
      if (!dragId) return;
      const target = zone.dataset.drop ?? null;         // tray has no data-drop
      const overRow = e.target.closest?.('[data-task]');
      drop(dragId, target, overRow?.dataset.task || null);
      dragId = null;
    });
  });
}

function toggle(id) {
  if (String(id).startsWith('r:')) {
    const [, ruleId, dateKey] = String(id).split(':');
    const now = store.ruleStateFor(ruleId, dateKey);
    store.setRuleState(ruleId, dateKey, now === 'done' ? null : 'done');
    return;
  }
  const t = store.toggleTask(id);
  // Ticking the last open session of an assignment is worth saying out loud —
  // otherwise finishing homework looks identical to finishing a chore.
  if (t?.done && t.assignmentId) {
    const open = store.sessionsFor(t.assignmentId).filter(s => !s.done);
    if (!open.length) {
      const a = store.getAssignments().find(x => x.id === t.assignmentId);
      if (a && !a.done) toast(`All sessions done for “${a.title}”`, 'success');
    }
  }
}

function drop(id, dateKey, beforeId) {
  if (beforeId === id) return;

  if (String(id).startsWith('r:')) {
    // A recurring occurrence has no row to move, so dragging one to another day
    // detaches that single instance and leaves the rule alone.
    const [, ruleId, fromDate] = String(id).split(':');
    if (fromDate === dateKey) return;
    detachOccurrence(ruleId, fromDate, { date: dateKey });
    toast('Moved this occurrence — the repeat is unchanged', 'info');
    return;
  }

  store.moveTask(id, dateKey, beforeId);
}

// ── Page setup ───────────────────────────────────────────────────────────────

export function initWeekPage() {
  el('prevWeekBtn').addEventListener('click', () => stepWeek(-1));
  el('nextWeekBtn').addEventListener('click', () => stepWeek(1));
  el('todayBtn').addEventListener('click', goToday);

  enableSwipe(el('weekGrid').parentElement, {
    onNext: () => stepWeek(1),
    onPrev: () => stepWeek(-1),
  });

  // The day sheet can send you here from the month view; it dispatches rather
  // than importing this module, which would close an import cycle.
  window.addEventListener('openplan:goto-week', (e) => {
    document.querySelector('[data-page="week"]')?.click();
    goToWeek(e.detail);
  });

  el('trayAddBtn').addEventListener('click', () => openNewTask(null, render));

  el('clearDoneBtn').addEventListener('click', () => {
    const n = store.clearCompleted();
    toast(n ? `Cleared ${n} finished ${n === 1 ? 'task' : 'tasks'}` : 'Nothing to clear', n ? 'success' : 'info');
  });
}
