// task-editor.js — the one form for a task, whether it is being created or
// changed.
//
// Creating and editing share a single form on purpose. They used to differ: new
// tasks came from a one-line box on the board and existing ones from this
// modal, which meant the fields a task could have depended on how it happened
// to be born, and half of them were only reachable by adding a task and then
// immediately opening it.
//
// It also edits recurring occurrences. An occurrence has no row of its own, so
// saving one detaches it into a real task for that day (see
// recurring.detachOccurrence) and the rule keeps producing every other day
// untouched.

import * as store from './store.js';
import { detachOccurrence } from './recurring.js';
import { parseQuickAdd } from './quickadd.js';
import { esc, showModal, closeModal, toast, confirmDialog } from './ui.js';
import { todayKey, addDays, daysBetween, longLabel, DAY_NAMES, parseKey } from './dates.js';

/** Opens the form for an existing task or recurring occurrence. */
export function openTaskEditor(task, onDone = () => {}) {
  return openForm({ task, isNew: false, onDone });
}

/** Opens the form for a new task, already dated to the day it was started from.
 *  `date` may be null, which is how something lands in the unscheduled tray. */
export function openNewTask(date = null, onDone = () => {}, preset = {}) {
  return openForm({
    task: { title: '', date, priority: 'normal', course: '', minutes: 0, notes: '', ...preset },
    isNew: true,
    onDone,
  });
}

function dayLabel(date) {
  if (!date) return 'Unscheduled';
  return `${DAY_NAMES[parseKey(date).getDay()]}, ${longLabel(date)}`;
}

/** The form shows a multi-day task's last day; the task itself stores a length. */
function endOf(task) {
  const span = store.spanOf(task);
  return task.date && span > 1 ? addDays(task.date, span - 1) : '';
}

function openForm({ task, isNew, onDone }) {
  const courseList = store.courses();
  const groups = store.getGroups();
  const isVirtual = !isNew && !!task.virtual;

  const box = showModal({
    title: isNew ? 'New task' : (isVirtual ? 'Edit this occurrence' : 'Edit task'),
    sub: isVirtual
      ? 'Changes apply to this day only. The repeat rule itself is unchanged.'
      : dayLabel(task.date),
    body: `
      <div class="modal-body">
        <div class="field">
          <label class="field-label" for="teTitle">Task</label>
          <input id="teTitle" class="text-input" value="${esc(task.title)}" autocomplete="off"
                 placeholder="${isNew ? 'What needs doing?' : ''}" />
          <p class="field-hint">
            Shorthand: <kbd>#Class</kbd> <kbd>~45m</kbd> <kbd>!</kbd> high <kbd>?</kbd> low —
            these move into the fields below as you leave this box.
          </p>
        </div>

        <div class="field-grid">
          <div class="field">
            <label class="field-label" for="teDate">Day</label>
            <input id="teDate" class="text-input" type="date" value="${esc(task.date || '')}" />
          </div>
          <div class="field">
            <label class="field-label" for="teEnd">Ends <span class="muted-text">(multi-day)</span></label>
            <input id="teEnd" class="text-input" type="date" value="${esc(endOf(task))}"
                   min="${esc(task.date || '')}" ${task.date ? '' : 'disabled'} />
          </div>
        </div>

        <div class="field-grid">
          <div class="field">
            <label class="field-label" for="tePriority">Priority</label>
            <select id="tePriority" class="select-input">
              <option value="low">Low</option>
              <option value="normal">Normal</option>
              <option value="high">High</option>
            </select>
          </div>
          <div class="field">
            <label class="field-label" for="teGroup">Group</label>
            <select id="teGroup" class="select-input">
              <option value="">No group</option>
              ${groups.map(g => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}
              <option value="__new">+ New group…</option>
            </select>
            <input id="teNewGroup" class="text-input" autocomplete="off" placeholder="Group name" hidden
                   style="margin-top:6px" />
          </div>
        </div>

        <div class="field-grid">
          <div class="field">
            <label class="field-label" for="teCourse">Class / project</label>
            <input id="teCourse" class="text-input" list="courseOptions" value="${esc(task.course || '')}" autocomplete="off" placeholder="Optional" />
            <datalist id="courseOptions">${courseList.map(c => `<option value="${esc(c)}"></option>`).join('')}</datalist>
          </div>
          <div class="field">
            <label class="field-label" for="teMinutes">Time needed (min)</label>
            <input id="teMinutes" class="text-input" type="number" min="0" step="5" value="${task.minutes || ''}" placeholder="Optional" />
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="teNotes">Notes</label>
          <textarea id="teNotes" class="text-input" placeholder="Anything you need to remember">${esc(task.notes || '')}</textarea>
        </div>

        <div class="row-wrap">
          <span class="field-label">${isNew ? 'Put it on' : 'Move to'}</span>
          <button class="btn btn--xs" type="button" data-shift="today">Today</button>
          <button class="btn btn--xs" type="button" data-shift="tomorrow">Tomorrow</button>
          <button class="btn btn--xs" type="button" data-shift="+7">Next week</button>
          <button class="btn btn--xs" type="button" data-shift="none">No day</button>
        </div>
      </div>

      <div class="modal-actions">
        ${isNew ? '' : `
        <button class="btn btn--danger btn--sm" type="button" data-act="delete">
          <i class="bi bi-trash3" aria-hidden="true"></i> ${isVirtual ? 'Skip this day' : 'Delete'}
        </button>`}
        <span class="spacer"></span>
        <button class="btn btn--ghost" type="button" data-act="cancel">Cancel</button>
        <button class="btn btn--primary" type="button" data-act="save">${isNew ? 'Add task' : 'Save'}</button>
      </div>`,
  });

  const $ = (sel) => box.querySelector(sel);
  $('#tePriority').value = task.priority || 'normal';
  $('#teGroup').value = groups.some(g => g.id === task.groupId) ? task.groupId : '';

  $('#teGroup').addEventListener('change', () => {
    const fresh = $('#teGroup').value === '__new';
    $('#teNewGroup').hidden = !fresh;
    if (fresh) $('#teNewGroup').focus();
  });

  // Moving the start day carries the end with it, so a three-day task stays
  // three days long; with no day at all there is nothing for an end to follow.
  let lastStart = $('#teDate').value;
  const setStart = (value) => {
    const dateEl = $('#teDate'), endEl = $('#teEnd');
    dateEl.value = value;
    if (endEl.value && lastStart && value) {
      endEl.value = addDays(endEl.value, daysBetween(lastStart, value));
    }
    if (!value) endEl.value = '';
    endEl.disabled = !value;
    endEl.min = value || '';
    lastStart = value;
  };
  $('#teDate').addEventListener('change', () => setStart($('#teDate').value));

  box.querySelectorAll('[data-shift]').forEach(btn => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.shift;
      if (kind === 'today')         setStart(todayKey());
      else if (kind === 'tomorrow') setStart(addDays(todayKey(), 1));
      else if (kind === '+7')       setStart(addDays(task.date || todayKey(), 7));
      else                          setStart('');
    });
  });

  /** Pulls any shorthand out of the title and into the fields it names.
   *
   *  Runs when the title loses focus and again just before saving, so the
   *  tokens are visibly absorbed rather than silently applied — and so a title
   *  typed and submitted with Enter, which never blurs, is handled too. It is
   *  idempotent: once the tokens are gone there is nothing left to find.
   *
   *  A title that is ONLY shorthand is left alone. Stripping it would clear the
   *  field the person is still typing into and look like the app eating input. */
  const absorbShorthand = () => {
    const raw = $('#teTitle').value;
    const parsed = parseQuickAdd(raw);
    if (!parsed.title || parsed.title === raw.trim()) return;

    $('#teTitle').value = parsed.title;
    if (parsed.course) $('#teCourse').value = parsed.course;
    if (parsed.minutes) $('#teMinutes').value = String(parsed.minutes);
    // parseQuickAdd only returns a non-normal priority when a marker was found,
    // so this cannot quietly overwrite a priority chosen from the dropdown.
    if (parsed.priority !== 'normal') $('#tePriority').value = parsed.priority;
  };

  $('#teTitle').addEventListener('blur', absorbShorthand);

  const collect = () => {
    const date = $('#teDate').value || null;
    const end = $('#teEnd').value;
    return {
      title: $('#teTitle').value.trim(),
      date,
      // An end on or before the start is just a one-day task.
      span: date && end && end > date ? daysBetween(date, end) + 1 : 1,
      priority: $('#tePriority').value,
      course: $('#teCourse').value.trim(),
      minutes: Number($('#teMinutes').value) || 0,
      notes: $('#teNotes').value,
      groupId: $('#teGroup').value || null,
    };
  };

  const save = () => {
    absorbShorthand();
    const fields = collect();
    // An untitled new task is almost always a stray Enter, so it is a no-op
    // rather than an "Untitled" row someone then has to find and delete.
    if (!fields.title) { $('#teTitle').focus(); return; }

    if (fields.groupId === '__new') {
      const name = $('#teNewGroup').value.trim();
      if (!name) { $('#teNewGroup').focus(); return; }
      fields.groupId = store.addGroup({ name }).id;
    }

    if (isNew) {
      store.addTask(fields);
      toast('Task added', 'success');
    } else if (isVirtual) {
      detachOccurrence(task.ruleId, task.date, fields);
      toast('Saved for this day only', 'success');
    } else {
      store.updateTask(task.id, fields);
      toast('Task updated', 'success');
    }
    closeModal();
    onDone();
  };

  $('[data-act=save]').addEventListener('click', save);
  $('[data-act=cancel]').addEventListener('click', () => closeModal());

  $('#teTitle').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
  });
  $('#teNewGroup').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
  });

  $('[data-act=delete]')?.addEventListener('click', async () => {
    if (isVirtual) {
      store.setRuleState(task.ruleId, task.date, 'skip');
      closeModal();
      toast('Skipped for this day', 'info', () => {
        store.setRuleState(task.ruleId, task.date, null);
        onDone();
      });
      onDone();
      return;
    }
    // A homework session is part of a plan, so it gets a confirmation the way a
    // one-off task does not — deleting one silently would leave the assignment
    // looking planned when it no longer is.
    if (task.assignmentId && !(await confirmDialog({
      title: 'Delete this session?',
      message: 'This row is part of a homework plan. Deleting it leaves the rest of the plan in place.',
    }))) return;
    const removed = store.deleteTask(task.id);
    closeModal();
    toast('Task deleted', 'danger', () => { store.restoreTask(removed); onDone(); });
    onDone();
  });
}
