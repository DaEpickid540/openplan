// day-sheet.js — the full-screen sheet for one day.
//
// Opened from a month cell and from a day heading on the week board, so it
// lives in its own module rather than inside either of them. It reaches the
// week view by dispatching an event instead of importing it: month.js already
// imports week.js, and an import back the other way would close a cycle.

import * as store from './store.js';
import { occurrencesOn } from './recurring.js';
import { parseQuickAdd } from './quickadd.js';
import { openTaskEditor } from './task-editor.js';
import { esc, showModal, closeModal } from './ui.js';
import { parseKey, longLabel, formatMinutes, relativeLabel, DAY_NAMES } from './dates.js';

/** Everything on a day, in the order it should be listed: what is due first,
 *  then routine, then the day's own tasks. Shared with the month grid. */
export function itemsOn(dateKey) {
  const due = store.getAssignments()
    .filter(a => a.due === dateKey)
    .map(a => ({ kind: 'due', id: a.id, title: a.title, done: a.done, course: a.course, priority: a.priority }));
  const tasks = [...occurrencesOn(dateKey), ...store.tasksOn(dateKey)]
    .map(t => ({ kind: 'task', ...t }));
  return { due, tasks };
}

/** The day, full screen: its complete list, a quick-add, and a way through to
 *  the week board. It repaints in place after each change rather than closing —
 *  ticking three things off a Saturday should not cost three round trips. */
export function openDaySheet(dateKey) {
  const box = showModal({
    title: longLabel(dateKey),
    sub: `${DAY_NAMES[parseKey(dateKey).getDay()]} · ${relativeLabel(dateKey)}`,
    fullscreen: true,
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
      due.length ? '<div class="section-label">Due today</div>' : '',
      ...due.map(a => `
        <div class="sheet-row sheet-row--due">
          <i class="bi bi-flag-fill" aria-hidden="true"></i>
          <span class="sheet-row-title${a.done ? ' sheet-row-title--done' : ''}">${esc(a.title)}</span>
          ${a.course ? `<span class="badge badge--info">${esc(a.course)}</span>` : ''}
        </div>`),
      tasks.length ? '<div class="section-label">Tasks</div>' : '',
      ...tasks.map(t => `
        <div class="sheet-row">
          <button class="sheet-row-open" type="button" data-sheet-open="${esc(t.id)}">
            <span class="sheet-row-title${t.done ? ' sheet-row-title--done' : ''}">${esc(t.title)}</span>
            ${sheetMeta(t)}
          </button>
          <button class="task-check" type="button" data-sheet-toggle="${esc(t.id)}"
                  aria-label="${t.done ? 'Mark not done' : 'Mark done'}" aria-pressed="${t.done}">
            <span class="task-check-dot"><i class="bi bi-check-lg" aria-hidden="true"></i></span>
          </button>
        </div>`),
      (!due.length && !tasks.length)
        ? '<p class="empty-state">Nothing on this day yet. Add something below.</p>' : '',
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
    window.dispatchEvent(new CustomEvent('openplan:goto-week', { detail: dateKey }));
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
