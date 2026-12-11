// month.js — the month calendar.
//
// The week board is where you work; the month is where you look ahead. So this
// view is read-only: it shows what each day holds and, crucially, where the due
// dates land — the thing a seven-day board structurally cannot tell you.
// Editing happens in the day sheet a cell opens (day-sheet.js), which the week
// board opens from its day headings too.

import * as store from './store.js';
import { openDaySheet, itemsOn } from './day-sheet.js';
import { holidayOn } from './holidays.js';
import { enableSwipe } from './swipe.js';
import { esc, el, playAnim } from './ui.js';
import {
  todayKey, addMonths, monthGridDays, monthTitle, sameMonth, weekdayHeadings,
  parseKey, longLabel, DAY_SHORT, DAY_MIN,
} from './dates.js';

const MAX_PILLS = 3;   // rows shown in a cell before it collapses to "+N more"

let viewKey = todayKey();
let pendingSlide = null;   // 'next' | 'prev' — set by navigation, not by edits

/** Moves the calendar and remembers which way, so render() can slide the grid
 *  in from that side. Edits re-render through the same path and must not
 *  animate, which is why only these entry points set it. */
function moveTo(key) {
  if (!sameMonth(key, viewKey)) pendingSlide = key > viewKey ? 'next' : 'prev';
  viewKey = key;
  render();
}

export function stepMonth(n) { moveTo(addMonths(viewKey, n)); }

/** The month equivalent of week.onDayChange: follow today across midnight
 *  only if the calendar was showing today's month. */
export function onDayChange(prevToday, newToday) {
  if (sameMonth(viewKey, prevToday)) viewKey = newToday;
}
export function goThisMonth() { moveTo(todayKey()); }
export { openDaySheet };

// ── Render ───────────────────────────────────────────────────────────────────

export function render() {
  const root = el('monthPage');
  if (!root || !root.classList.contains('active')) return;

  const { weekStart } = store.getSettings();
  const today = todayKey();
  const days = monthGridDays(viewKey, weekStart);

  el('monthTitle').textContent = monthTitle(viewKey);
  el('thisMonthBtn').disabled = sameMonth(viewKey, today);

  // Both label sets are rendered and CSS picks one, so the header never has to
  // be re-rendered on resize.
  const short = weekdayHeadings(weekStart, DAY_SHORT);
  const min = weekdayHeadings(weekStart, DAY_MIN);
  el('monthDow').innerHTML = short
    .map((d, i) => `<div class="month-dow-cell"><span class="month-dow-long">${d}</span><span class="month-dow-short">${min[i]}</span></div>`)
    .join('');

  const grid = el('monthGrid');
  grid.innerHTML = days.map(d => cell(d, today)).join('');
  renderSummary(days, today);

  if (pendingSlide) {
    playAnim(grid, `slide-${pendingSlide}`);
    playAnim(el('monthTitle'), `label-${pendingSlide}`);
    pendingSlide = null;
  }

  wire();
}

function cell(dateKey, today) {
  const { due, tasks } = itemsOn(dateKey);
  const holiday = store.getSettings().showHolidays ? holidayOn(dateKey) : null;
  // The holiday leads the cell: it is context for everything under it, not
  // another item competing with them.
  const all = [...(holiday ? [{ kind: 'holiday', title: holiday }] : []), ...due, ...tasks];
  const outside = !sameMonth(dateKey, viewKey);
  const d = parseKey(dateKey);
  const weekend = d.getDay() === 0 || d.getDay() === 6;

  const classes = ['month-cell'];
  if (dateKey === today) classes.push('month-cell--today');
  if (outside) classes.push('month-cell--outside');
  if (weekend) classes.push('month-cell--weekend');
  if (dateKey < today) classes.push('month-cell--past');
  if (holiday) classes.push('month-cell--holiday');

  const shown = all.slice(0, MAX_PILLS);
  const hidden = all.length - shown.length;
  const openTasks = tasks.filter(t => !t.done).length;   // holidays are not work

  return `
    <button class="${classes.join(' ')}" type="button" data-cell="${dateKey}"
            aria-label="${esc(longLabel(dateKey))}, ${all.length} ${all.length === 1 ? 'item' : 'items'}">
      <span class="month-cell-head">
        <span class="month-date">${d.getDate()}</span>
        ${openTasks ? `<span class="month-cell-count">${openTasks}</span>` : ''}
      </span>
      <span class="month-pills">
        ${shown.map(pill).join('')}
        ${hidden > 0 ? `<span class="month-more">+${hidden} more</span>` : ''}
      </span>
      <span class="month-dots">
        ${all.slice(0, 6).map(i => `<span class="month-dot${dotClass(i)}"></span>`).join('')}
      </span>
    </button>`;
}

function dotClass(item) {
  if (item.kind === 'holiday') return ' month-dot--holiday';
  if (item.kind === 'due') return ' month-dot--due';
  if (item.done) return ' month-dot--done';
  if (item.priority === 'high') return ' month-dot--high';
  return '';
}

function pill(item) {
  if (item.kind === 'holiday') {
    // No icon here, unlike the week board's strip: a month cell is ~85px wide
    // and the glyph costs exactly the room "Christmas Eve" needs. The tint and
    // the top position already say what it is.
    return `<span class="month-pill month-pill--holiday">${esc(item.title)}</span>`;
  }
  if (item.kind === 'due') {
    return `<span class="month-pill month-pill--due${item.done ? ' month-pill--done' : ''}">
      <i class="bi bi-flag-fill" aria-hidden="true"></i>${esc(item.title)}
    </span>`;
  }
  const cls = ['month-pill'];
  if (item.done) cls.push('month-pill--done');
  if (item.priority === 'high') cls.push('month-pill--high');
  if (item.ruleId) cls.push('month-pill--repeat');
  return `<span class="${cls.join(' ')}">${esc(item.title)}</span>`;
}

/** A one-line read on the month: how much is still open, and what is due. */
function renderSummary(days, today) {
  const inMonth = days.filter(d => sameMonth(d, viewKey));
  // A multi-day task sits in several cells but is one task, so count it once.
  const seen = new Map();
  inMonth.forEach(d => itemsOn(d).tasks.forEach(t => seen.set(t.id, t)));
  let open = 0, done = 0;
  seen.forEach(t => (t.done ? done++ : open++));
  const dueCount = store.getAssignments()
    .filter(a => !a.done && a.due && sameMonth(a.due, viewKey)).length;

  el('monthSummary').innerHTML = [
    `${done + open ? `${done} / ${done + open} done` : 'Nothing planned'}`,
    dueCount ? `${dueCount} due` : '',
  ].filter(Boolean).map(s => `<span>${esc(s)}</span>`).join('<span class="month-summary-sep">·</span>');
}

function wire() {
  el('monthGrid').querySelectorAll('[data-cell]').forEach(c =>
    c.addEventListener('click', () => openDaySheet(c.dataset.cell)));
}


// ── Page setup ───────────────────────────────────────────────────────────────

export function initMonthPage() {
  el('prevMonthBtn').addEventListener('click', () => stepMonth(-1));
  el('nextMonthBtn').addEventListener('click', () => stepMonth(1));
  el('thisMonthBtn').addEventListener('click', goThisMonth);
  el('monthAddBtn').addEventListener('click', () => openDaySheet(todayKey()));

  // Same gesture as the week board — a calendar that did not answer a swipe
  // while the board beside it did would just read as broken.
  enableSwipe(el('monthGrid').parentElement, {
    onNext: () => stepMonth(1),
    onPrev: () => stepMonth(-1),
  });
}
