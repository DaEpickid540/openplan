// month.js — the month calendar, and the day sheet behind a cell.
//
// The week board is where you work; the month is where you look ahead. So this
// view is read-mostly: it shows what each day holds and, crucially, where the
// due dates land — the thing a seven-day board structurally cannot tell you.
// Editing happens in the day sheet a cell opens, which reuses the same task
// rows and the same editor as the board.

import * as store from './store.js';
import { occurrencesOn } from './recurring.js';
import { parseQuickAdd } from './quickadd.js';
import { openTaskEditor } from './task-editor.js';
import { goToWeek } from './week.js';
import { esc, el, showModal, closeModal } from './ui.js';
import {
  todayKey, addMonths, monthGridDays, monthTitle, sameMonth, weekdayHeadings,
  parseKey, longLabel, formatMinutes, DAY_NAMES, DAY_SHORT, DAY_MIN,
} from './dates.js';

const MAX_PILLS = 3;   // rows shown in a cell before it collapses to "+N more"

let viewKey = todayKey();

export function stepMonth(n) { viewKey = addMonths(viewKey, n); render(); }
export function goThisMonth() { viewKey = todayKey(); render(); }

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

  el('monthGrid').innerHTML = days.map(d => cell(d, today)).join('');
  renderSummary(days, today);
  wire();
}

/** Everything on a day, in the order a cell should list it: what is due first,
 *  then routine, then the day's own tasks. */
function itemsOn(dateKey) {
  const due = store.getAssignments()
    .filter(a => a.due === dateKey)
    .map(a => ({ kind: 'due', id: a.id, title: a.title, done: a.done, course: a.course, priority: a.priority }));
  const tasks = [...occurrencesOn(dateKey), ...store.tasksOn(dateKey)]
    .map(t => ({ kind: 'task', ...t }));
  return { due, tasks };
}

function cell(dateKey, today) {
  const { due, tasks } = itemsOn(dateKey);
  const all = [...due, ...tasks];
  const outside = !sameMonth(dateKey, viewKey);
  const d = parseKey(dateKey);
  const weekend = d.getDay() === 0 || d.getDay() === 6;

  const classes = ['month-cell'];
  if (dateKey === today) classes.push('month-cell--today');
  if (outside) classes.push('month-cell--outside');
  if (weekend) classes.push('month-cell--weekend');
  if (dateKey < today) classes.push('month-cell--past');

  const shown = all.slice(0, MAX_PILLS);
  const hidden = all.length - shown.length;
  const openTasks = tasks.filter(t => !t.done).length;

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
  if (item.kind === 'due') return ' month-dot--due';
  if (item.done) return ' month-dot--done';
  if (item.priority === 'high') return ' month-dot--high';
  return '';
}

function pill(item) {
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
  let open = 0, done = 0;
  inMonth.forEach(d => {
    const { tasks } = itemsOn(d);
    tasks.forEach(t => (t.done ? done++ : open++));
  });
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

// ── Day sheet ────────────────────────────────────────────────────────────────

/** The modal a cell opens: the day's full list, a quick-add, and a way through
 *  to the week board. It re-renders itself in place after each change rather
 *  than closing — ticking three things off a Saturday should not cost three
 *  round trips through the calendar. */
export function openDaySheet(dateKey) {
  const box = showModal({
    title: longLabel(dateKey),
    sub: DAY_NAMES[parseKey(dateKey).getDay()],
    body: `
      <div class="modal-body">
        <div class="sheet-list" id="sheetList"></div>
        <div class="field">
          <label class="field-label" for="sheetAdd">Add to this day</label>
          <input id="sheetAdd" class="text-input" type="text" autocomplete="off"
                 placeholder="Something to do — #Class ~30m ! work here too" />
        </div>
      </div>
      <div class="modal-actions">
        <button class="btn btn--ghost btn--sm" type="button" data-act="week">
          <i class="bi bi-calendar3-week" aria-hidden="true"></i> Open in week view
        </button>
        <span class="spacer"></span>
        <button class="btn btn--primary" type="button" data-act="done">Done</button>
      </div>`,
  });

  const list = box.querySelector('#sheetList');

  const paint = () => {
    const { due, tasks } = itemsOn(dateKey);
    list.innerHTML = [
      due.length ? `<div class="section-label">Due today</div>` : '',
      ...due.map(a => `
        <div class="sheet-row sheet-row--due">
          <i class="bi bi-flag-fill" aria-hidden="true"></i>
          <span class="sheet-row-title${a.done ? ' sheet-row-title--done' : ''}">${esc(a.title)}</span>
          ${a.course ? `<span class="badge badge--info">${esc(a.course)}</span>` : ''}
        </div>`),
      tasks.length ? `<div class="section-label">Tasks</div>` : '',
      ...tasks.map(t => `
        <div class="sheet-row">
          <button class="task-check" type="button" data-sheet-toggle="${esc(t.id)}"
                  aria-label="${t.done ? 'Mark not done' : 'Mark done'}" aria-pressed="${t.done}">
            <i class="bi bi-check-lg" aria-hidden="true"></i>
          </button>
          <button class="sheet-row-open" type="button" data-sheet-open="${esc(t.id)}">
            <span class="sheet-row-title${t.done ? ' sheet-row-title--done' : ''}">${esc(t.title)}</span>
            ${sheetMeta(t)}
          </button>
        </div>`),
      (!due.length && !tasks.length)
        ? '<p class="empty-state">Nothing on this day yet.</p>' : '',
    ].join('');

    list.querySelectorAll('[data-sheet-toggle]').forEach(b =>
      b.addEventListener('click', () => { toggleItem(b.dataset.sheetToggle); paint(); }));

    list.querySelectorAll('[data-sheet-open]').forEach(b =>
      b.addEventListener('click', () => {
        const item = itemById(b.dataset.sheetOpen, dateKey);
        // The editor is a modal too, so it replaces this sheet; reopening on
        // close puts the user back where they were.
        if (item) openTaskEditor(item, () => openDaySheet(dateKey));
      }));
  };

  const add = box.querySelector('#sheetAdd');
  add.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const parsed = parseQuickAdd(add.value);
    if (!parsed.title) return;
    store.addTask({ ...parsed, date: dateKey });
    add.value = '';
    paint();
  });

  box.querySelector('[data-act=done]').addEventListener('click', () => closeModal());
  box.querySelector('[data-act=week]').addEventListener('click', () => {
    closeModal();
    document.querySelector('[data-page="week"]').click();
    goToWeek(dateKey);
  });

  paint();
  add.focus();
}

function sheetMeta(t) {
  const bits = [];
  if (t.course)  bits.push(`<span class="task-tag task-tag--course">${esc(t.course)}</span>`);
  if (t.minutes) bits.push(`<span class="task-tag"><i class="bi bi-clock"></i>${esc(formatMinutes(t.minutes))}</span>`);
  if (t.ruleId)  bits.push(`<span class="task-tag"><i class="bi bi-arrow-repeat"></i>repeats</span>`);
  return bits.length ? `<span class="task-meta">${bits.join('')}</span>` : '';
}

function itemById(id, dateKey) {
  if (String(id).startsWith('r:')) {
    const ruleId = String(id).split(':')[1];
    return occurrencesOn(dateKey).find(o => o.ruleId === ruleId) || null;
  }
  return store.getTasks().find(t => t.id === id) || null;
}

function toggleItem(id) {
  if (String(id).startsWith('r:')) {
    const [, ruleId, dateKey] = String(id).split(':');
    const now = store.ruleStateFor(ruleId, dateKey);
    store.setRuleState(ruleId, dateKey, now === 'done' ? null : 'done');
    return;
  }
  store.toggleTask(id);
}

// ── Page setup ───────────────────────────────────────────────────────────────

export function initMonthPage() {
  el('prevMonthBtn').addEventListener('click', () => stepMonth(-1));
  el('nextMonthBtn').addEventListener('click', () => stepMonth(1));
  el('thisMonthBtn').addEventListener('click', goThisMonth);
  el('monthAddBtn').addEventListener('click', () => openDaySheet(todayKey()));
}
