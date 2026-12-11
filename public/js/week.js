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
import { enableRowDrag } from './drag.js';
import { openGroupManager } from './groups.js';
import { classifyLoad } from './load.js';
import { tightestClass } from './grades.js';
import { esc, el, toast, playAnim } from './ui.js';
import { detachOccurrence } from './recurring.js';
import {
  todayKey, addDays, weekDays, startOfWeek, rangeLabel, shortDayLabel, parseKey,
  DAY_SHORT, formatMinutes, relativeLabel, monthDayLabel, daysBetween,
} from './dates.js';

let viewKey = todayKey();     // any day inside the week being shown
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

/** Called by app.js when the date changes under an open page. If the board
 *  was showing the week that held the old today, it follows today into the
 *  new one; a week someone navigated to on purpose is left where it is. */
export function onDayChange(prevToday, newToday) {
  const ws = store.getSettings().weekStart;
  if (startOfWeek(viewKey, ws) === startOfWeek(prevToday, ws)) viewKey = newToday;
}

// ── Render ───────────────────────────────────────────────────────────────────

export function render() {
  const root = el('weekPage');
  if (!root || !root.classList.contains('active')) return;

  const settings = store.getSettings();
  const days = weekDays(viewKey, settings.weekStart);
  const today = todayKey();

  renderToolbar(days, today);
  renderOverdue(today);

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

  // A multi-day task shows on each of its days but is one task to finish, so
  // it counts once.
  const items = [...new Map(days.flatMap(d => dayItems(d)).map(t => [t.id, t])).values()];
  const done = items.filter(t => t.done).length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;
  el('weekProgressFill').style.width = `${pct}%`;
  el('weekProgressText').textContent = items.length
    ? `${done} / ${items.length} done`
    : 'Nothing planned yet';

  renderLoad(days, today);
}

/** The blunt one-word read on how much is left this week, from "Empty
 *  schedule" to "You're fucked" (load.js). Judged on what is still ahead, so a
 *  past week shows nothing and the current one gets lighter as you tick. An
 *  empty stretch offers a study session instead. */
function renderLoad(days, today) {
  const box = el('weekLoad');
  if (!box) return;
  const ahead = days.filter(d => d >= today);
  const open = [...new Map(ahead.flatMap(d => dayItems(d)).map(t => [t.id, t])).values()]
    .filter(t => !t.done);
  const load = classifyLoad(open, ahead.length);
  if (!load) { box.hidden = true; return; }

  box.hidden = false;
  box.dataset.level = String(load.level);
  const bars = [1, 2, 3, 4, 5]
    .map(n => `<span class="week-load-bar${n <= load.level ? ' on' : ''}"></span>`).join('');

  if (load.level === 0) {
    const study = studySuggestion();
    box.title = `Nothing open for the rest of ${ahead.length === 7 ? 'this week' : 'the week'}.`;
    box.innerHTML = `
      <span class="week-load-bars" aria-hidden="true">${bars}</span>
      <span class="week-load-label">Empty schedule</span>
      <button class="btn btn--xs week-load-study" type="button" data-study="${ahead[0]}">
        <i class="bi bi-book" aria-hidden="true"></i> ${esc(study.title)}?
      </button>`;
    return;
  }

  box.title = `About ${formatMinutes(load.minutes) || '0m'} of open work over ${load.days} ${load.days === 1 ? 'day' : 'days'} `
    + `(~${formatMinutes(load.minutesPerDay) || '0m'} a day). Tasks with no time set count as 25m.`;
  box.innerHTML = `
    <span class="week-load-bars" aria-hidden="true">${bars}</span>
    <span class="week-load-label">${esc(load.label)}</span>`;
}

/** What an empty slot should suggest: the class closest to losing its A when
 *  grades are loaded, a plain study session when they are not. */
function studySuggestion() {
  const tight = tightestClass();
  return tight
    ? { title: `Study ${tight.course}`, course: tight.course }
    : { title: 'Study session', course: '' };
}

function openStudy(dateKey) {
  const s = studySuggestion();
  openNewTask(dateKey, render, {
    title: s.title,
    course: s.course,
    minutes: store.getSettings().defaultSessionMin || 30,
  });
}

/** Unfinished work from before today. Shown as a banner rather than silently
 *  rolled forward, because a task moving days without being asked is how you
 *  lose track of when it was actually due.
 *
 *  The cutoff is always today, whichever week is on screen: measuring from the
 *  first day of a future week used to call the rest of THIS week "unfinished
 *  from earlier" the moment you looked ahead. */
function renderOverdue(today) {
  const banner = el('overdueBanner');
  const settings = store.getSettings();
  const overdue = settings.carryOver ? store.overdueTasks(today) : [];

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
    <section class="${classes.join(' ')}" data-day="${dateKey}" data-drop-host aria-label="${esc(shortDayLabel(dateKey))}">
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
      <div class="day-tasks">
        ${dayLists(dateKey, items)}
      </div>
      <div class="day-add">
        <button class="day-add-btn" type="button" data-add="${dateKey}"
                aria-label="Add a task on ${esc(shortDayLabel(dateKey))}">
          <i class="bi bi-plus-lg" aria-hidden="true"></i> Add task
        </button>
      </div>
    </section>`;
}

/** A day's rows: the ungrouped ones first, then one box per group.
 *
 *  Every group is rendered in every column, and the ones with nothing in them
 *  are hidden by CSS until a drag starts. That way a group is a drop target on
 *  any day without seven empty boxes cluttering the board the rest of the time. */
function dayLists(dateKey, items) {
  const groups = store.getGroups();
  const known = new Set(groups.map(g => g.id));
  const loose = items.filter(t => !t.groupId || !known.has(t.groupId));

  // Empty groups go last, so revealing them during a drag only adds room at
  // the bottom of a column and never shifts a row the pointer is aiming at.
  const withRows = groups.map(g => ({ g, rows: items.filter(t => t.groupId === g.id) }));
  const ordered = [...withRows.filter(x => x.rows.length), ...withRows.filter(x => !x.rows.length)];

  const boxes = ordered.map(({ g, rows }) => {
    const done = rows.filter(t => t.done).length;
    return `
      <div class="task-group${rows.length ? '' : ' task-group--empty'}" style="--group-color:${esc(g.color)}">
        <button class="task-group-head" type="button" data-group-edit="${esc(g.id)}"
                aria-label="Edit group ${esc(g.name)}">
          <span class="task-group-dot" aria-hidden="true"></span>
          <span class="task-group-name">${esc(g.name)}</span>
          <span class="task-group-count${rows.length && done === rows.length ? ' all-done' : ''}">${rows.length ? `${done}/${rows.length}` : ''}</span>
        </button>
        <div class="task-list" data-zone data-day="${dateKey}" data-group="${esc(g.id)}">
          ${rows.map(t => taskRow(t, dateKey)).join('')}
        </div>
      </div>`;
  }).join('');

  return `
    <div class="task-list task-list--loose" data-zone data-day="${dateKey}" data-group="">
      ${loose.map(t => taskRow(t, dateKey)).join('')}
      ${items.length ? '' : emptyDay(dateKey)}
    </div>
    ${boxes}`;
}

/** An empty day still to come offers a study session; a past one is a dash. */
function emptyDay(dateKey) {
  if (dateKey < todayKey()) return '<div class="day-empty">—</div>';
  return `<button class="day-empty day-empty--study" type="button" data-study="${dateKey}">
    <i class="bi bi-book" aria-hidden="true"></i> Free day — study?
  </button>`;
}

/** One row. `dateKey` is the column it is drawn in (null in the tray), which
 *  is what a multi-day task needs to say which of its days this is. */
function taskRow(t, dateKey = null) {
  const cls = ['task'];
  if (t.done) cls.push('task--done');
  if (t.priority === 'high') cls.push('task--high');
  if (t.priority === 'low')  cls.push('task--low');

  const span = store.spanOf(t);
  const tags = [];
  if (span > 1) {
    cls.push('task--multi');
    if (dateKey && t.date) {
      const n = daysBetween(t.date, dateKey) + 1;
      if (n > 1) cls.push('task--cont');
      if (n < span) cls.push('task--continues');
      tags.push(`<span class="task-tag task-tag--span" title="Multi-day task"><i class="bi bi-calendar-range"></i>day ${n}/${span}</span>`);
    } else {
      tags.push(`<span class="task-tag task-tag--span"><i class="bi bi-calendar-range"></i>${span} days</span>`);
    }
  }
  // Inside a column the box already says which group a row is in; the tray
  // has no boxes, so it says so on the row.
  if (!dateKey && t.groupId) {
    const g = store.getGroups().find(x => x.id === t.groupId);
    if (g) tags.push(`<span class="task-tag task-tag--group" style="--group-color:${esc(g.color)}">${esc(g.name)}</span>`);
  }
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
    <article class="${cls.join(' ')}" data-task="${esc(t.id)}" tabindex="0">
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
    ? items.map(t => taskRow(t, null)).join('')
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

  root.querySelectorAll('[data-group-edit]').forEach(head =>
    head.addEventListener('click', () => openGroupManager(head.dataset.groupEdit)));

  root.querySelectorAll('[data-task]').forEach(card => {
    // Enter opens, Space ticks — the board is fully usable from the keyboard
    // even though the reordering itself is pointer-only.
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const it = itemById(card.dataset.task); if (it) openTaskEditor(it, render); }
      if (e.key === ' ')     { e.preventDefault(); toggle(card.dataset.task); }
    });
  });

  root.querySelectorAll('[data-add]').forEach(btn =>
    btn.addEventListener('click', () => openNewTask(btn.dataset.add, render)));

  root.querySelectorAll('[data-study]').forEach(btn =>
    btn.addEventListener('click', () => openStudy(btn.dataset.study)));
}

/** Whatever is under the pointer, as the list a drop there would land in. A
 *  group's heading means that group; anywhere else in a column (its heading,
 *  the gap under the last row) means the column's ungrouped list. */
function resolveZone(node) {
  if (!el('weekPage').contains(node)) return null;
  return node.closest('[data-zone]')
    || node.closest('.task-group')?.querySelector('[data-zone]')
    || node.closest('.day-col')?.querySelector('.task-list--loose')
    || (node.closest('.tray') ? el('trayInner') : null);
}

function onRowDrop({ id, fromZone, toZone, beforeId }) {
  if (beforeId === id) return;
  const toDay = toZone.dataset.day || null;
  const fromDay = fromZone?.dataset.day || null;
  // The tray has no groups of its own, so a task parked there keeps its group
  // for when it comes back.
  const keepGroup = toZone.hasAttribute('data-keep-group');
  const groupId = keepGroup ? undefined : (toZone.dataset.group || null);
  drop(id, toDay, beforeId, { fromDay, groupId, keepGroup });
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

function drop(id, dateKey, beforeId, { fromDay = null, groupId = null, keepGroup = false } = {}) {
  if (String(id).startsWith('r:')) {
    // A recurring occurrence has no row to move, so dragging one to another day
    // (or into a group) detaches that single instance and leaves the rule alone.
    const [, ruleId, fromDate] = String(id).split(':');
    if (fromDate === dateKey && !groupId) return;
    detachOccurrence(ruleId, fromDate, { date: dateKey, ...(groupId ? { groupId } : {}) });
    toast('Moved this occurrence — the repeat is unchanged', 'info');
    return;
  }

  store.moveTask(id, dateKey, beforeId, keepGroup ? { fromDay } : { fromDay, groupId });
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

  enableRowDrag(el('weekPage'), {
    rowSelector: '[data-task]',
    resolveZone,
    onDrop: onRowDrop,
  });

  el('groupsBtn')?.addEventListener('click', () => openGroupManager());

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
