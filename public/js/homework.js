// homework.js — assignments with due dates, and the planner that turns one
// into work sessions on the week board.
//
// An assignment is not a task. It is a thing with a deadline and a size, and
// the useful move is breaking it into sittings that land on days you will
// actually see. That split is what planSessions does; the sessions it writes
// are ordinary tasks, so they tick off, drag and edit like everything else.

import * as store from './store.js';
import { esc, el, toast, showModal, closeModal, confirmDialog } from './ui.js';
import {
  todayKey, addDays, daysBetween, longLabel, monthDayLabel, relativeLabel,
  formatMinutes, isValidKey,
} from './dates.js';

let filter = 'open';   // open | all | done
let query = '';

// ── Session planning ─────────────────────────────────────────────────────────

/** Splits an assignment into evenly spaced work sessions between today and its
 *  due date. Returns [{ date, minutes, title }].
 *
 *  Two rules do the real work here: sessions never land after the due date, and
 *  a plan is spread across the days that are LEFT, not the days it would ideally
 *  take. Adding an assignment the night before it is due should produce one
 *  session tonight, not four sessions in the past. */
export function planSessions(assignment, settings = store.getSettings()) {
  const start = todayKey();
  const due = isValidKey(assignment.due) ? assignment.due : null;
  const total = Math.max(5, Number(assignment.estMin) || settings.defaultSessionMin);
  const chunk = Math.max(5, Number(settings.defaultSessionMin) || 30);

  // No due date, or one already past: it is all happening today.
  if (!due || due <= start) {
    return [{ date: start, minutes: total, title: assignment.title }];
  }

  const span = daysBetween(start, due) + 1;             // today … due, inclusive
  const wanted = Math.max(1, Math.ceil(total / chunk));
  const count = Math.min(wanted, span);
  const per = Math.max(5, Math.round((total / count) / 5) * 5);

  return Array.from({ length: count }, (_, i) => {
    // Evenly spaced, first session today: an early start beats a tidy schedule
    // that begins on Thursday for something due Friday.
    const offset = count === 1 ? 0 : Math.round((i * (span - 1)) / (count - 1));
    return {
      date: addDays(start, offset),
      minutes: per,
      title: count === 1 ? assignment.title : `${assignment.title} (${i + 1}/${count})`,
      course: assignment.course,
      priority: assignment.priority,
    };
  });
}

function applyPlan(assignment) {
  const previous = store.sessionsFor(assignment.id).map(t => ({
    title: t.title, date: t.date, minutes: t.minutes, course: t.course, priority: t.priority,
  }));
  const plan = planSessions(assignment);
  store.replaceSessions(assignment.id, plan);
  const span = plan.length === 1
    ? relativeLabel(plan[0].date).toLowerCase()
    : `${monthDayLabel(plan[0].date)} – ${monthDayLabel(plan[plan.length - 1].date)}`;
  toast(
    `Planned ${plan.length} ${plan.length === 1 ? 'session' : 'sessions'} (${span})`,
    'success',
    () => store.replaceSessions(assignment.id, previous),
  );
}

// ── Render ───────────────────────────────────────────────────────────────────

export function render() {
  const root = el('homeworkPage');
  if (!root || !root.classList.contains('active')) return;

  const all = store.getAssignments();
  const today = todayKey();

  renderStats(all, today);

  const q = query.trim().toLowerCase();
  const visible = all
    .filter(a => (filter === 'all' ? true : filter === 'done' ? a.done : !a.done))
    .filter(a => !q || `${a.title} ${a.course} ${a.notes}`.toLowerCase().includes(q))
    .sort(byDue);

  const list = el('hwList');
  if (!visible.length) {
    list.innerHTML = emptyBlock(all.length);
    el('hwEmptyAdd')?.addEventListener('click', () => openAssignmentEditor());
    return;
  }

  const groups = groupByDue(visible, today);
  list.innerHTML = groups.map(g => `
    <div class="hw-group">
      <div class="hw-group-head">
        <span class="hw-group-title">${esc(g.label)}</span>
        <span class="hw-group-rule"></span>
        <span class="count-badge">${g.items.length}</span>
      </div>
      <div class="hw-list">${g.items.map(a => card(a, today)).join('')}</div>
    </div>`).join('');

  wire();
}

function byDue(a, b) {
  if (a.done !== b.done) return a.done ? 1 : -1;
  if (!a.due && !b.due) return b.createdAt - a.createdAt;
  if (!a.due) return 1;
  if (!b.due) return -1;
  return a.due.localeCompare(b.due);
}

function groupByDue(items, today) {
  const buckets = new Map();
  const push = (label, item) => {
    if (!buckets.has(label)) buckets.set(label, []);
    buckets.get(label).push(item);
  };

  items.forEach(a => {
    if (a.done) return push('Finished', a);
    if (!a.due) return push('No due date', a);
    const n = daysBetween(today, a.due);
    if (n < 0)      push('Overdue', a);
    else if (n === 0) push('Due today', a);
    else if (n === 1) push('Due tomorrow', a);
    else if (n <= 7)  push('This week', a);
    else              push('Later', a);
  });

  const order = ['Overdue', 'Due today', 'Due tomorrow', 'This week', 'Later', 'No due date', 'Finished'];
  return order.filter(l => buckets.has(l)).map(label => ({ label, items: buckets.get(label) }));
}

function renderStats(all, today) {
  const open = all.filter(a => !a.done);
  const overdue = open.filter(a => a.due && a.due < today);
  const thisWeek = open.filter(a => a.due && daysBetween(today, a.due) >= 0 && daysBetween(today, a.due) <= 7);
  const unplanned = open.filter(a => !store.sessionsFor(a.id).length);
  const minutes = open.reduce((sum, a) => sum + (Number(a.estMin) || 0), 0);

  el('hwStats').innerHTML = `
    <div class="stat-tile"><div class="stat-value">${open.length}</div><div class="stat-label">Open</div></div>
    <div class="stat-tile stat-tile--danger"><div class="stat-value">${overdue.length}</div><div class="stat-label">Overdue</div></div>
    <div class="stat-tile stat-tile--accent"><div class="stat-value">${thisWeek.length}</div><div class="stat-label">Due in 7 days</div></div>
    <div class="stat-tile"><div class="stat-value">${unplanned.length}</div><div class="stat-label">Not planned</div></div>
    <div class="stat-tile"><div class="stat-value">${formatMinutes(minutes) || '0m'}</div><div class="stat-label">Work left</div></div>`;
}

function card(a, today) {
  const sessions = store.sessionsFor(a.id);
  const doneSessions = sessions.filter(s => s.done).length;
  const late = !a.done && a.due && a.due < today;
  const soon = !a.done && a.due && daysBetween(today, a.due) >= 0 && daysBetween(today, a.due) <= 2;

  const cls = ['hw-card'];
  if (a.done) cls.push('hw-card--done');
  else if (late) cls.push('hw-card--overdue');
  else if (soon) cls.push('hw-card--soon');

  const meta = [];
  if (a.course) meta.push(`<span class="badge badge--info">${esc(a.course)}</span>`);
  if (a.due) {
    meta.push(`<span class="badge ${late ? 'badge--danger' : soon ? 'badge--warning' : 'badge--neutral'}">
      <i class="bi bi-calendar-event" aria-hidden="true"></i> ${esc(relativeLabel(a.due, today))}
    </span>`);
    meta.push(`<span class="muted-text">${esc(longLabel(a.due))}</span>`);
  }
  if (a.estMin) meta.push(`<span class="muted-text"><i class="bi bi-clock" aria-hidden="true"></i> ${esc(formatMinutes(a.estMin))}</span>`);
  if (a.priority === 'high') meta.push('<span class="badge badge--danger">High</span>');

  const dots = sessions.length ? `
    <div class="hw-sessions">
      <span class="hw-session-dots">${sessions
        .slice()
        .sort((x, y) => String(x.date).localeCompare(String(y.date)))
        .map(s => `<span class="hw-session-dot${s.done ? ' done' : ''}" title="${esc(s.date ? monthDayLabel(s.date) : 'unscheduled')}"></span>`)
        .join('')}</span>
      <span>${doneSessions}/${sessions.length} sessions done</span>
    </div>` : '';

  return `
    <article class="${cls.join(' ')}" data-hw="${esc(a.id)}">
      <button class="task-check" type="button" data-hw-toggle="${esc(a.id)}"
              aria-label="${a.done ? 'Mark not done' : 'Mark done'}" aria-pressed="${a.done}"
              style="margin-top:4px">
        <i class="bi bi-check-lg" aria-hidden="true"></i>
      </button>
      <div class="hw-card-main">
        <div class="hw-title">${esc(a.title)}</div>
        <div class="hw-meta">${meta.join('')}</div>
        ${a.notes ? `<div class="hw-notes">${esc(a.notes)}</div>` : ''}
        ${dots}
      </div>
      <div class="hw-actions">
        <button class="btn btn--xs" type="button" data-hw-plan="${esc(a.id)}">
          <i class="bi bi-calendar2-week" aria-hidden="true"></i> ${sessions.length ? 'Replan' : 'Plan sessions'}
        </button>
        <button class="btn btn--xs" type="button" data-hw-edit="${esc(a.id)}">
          <i class="bi bi-pencil" aria-hidden="true"></i> Edit
        </button>
        <button class="btn btn--xs" type="button" data-hw-del="${esc(a.id)}" aria-label="Delete assignment">
          <i class="bi bi-trash3" aria-hidden="true"></i>
        </button>
      </div>
    </article>`;
}

function emptyBlock(total) {
  if (total) {
    return `<div class="empty-block">
      <i class="bi bi-funnel" aria-hidden="true"></i>
      <div class="empty-block-title">Nothing matches</div>
      <div class="empty-block-sub">No assignments match this filter or search.</div>
    </div>`;
  }
  return `<div class="empty-block">
    <i class="bi bi-journal-text" aria-hidden="true"></i>
    <div class="empty-block-title">No homework yet</div>
    <div class="empty-block-sub">Add an assignment with a due date and an estimate, and OpenPlan will spread the work across the days you have left.</div>
    <button class="btn btn--primary" type="button" id="hwEmptyAdd"><i class="bi bi-plus-lg" aria-hidden="true"></i> Add assignment</button>
  </div>`;
}

// ── Interaction ──────────────────────────────────────────────────────────────

function wire() {
  const root = el('homeworkPage');
  const find = (id) => store.getAssignments().find(a => a.id === id);

  root.querySelectorAll('[data-hw-toggle]').forEach(b =>
    b.addEventListener('click', () => store.toggleAssignment(b.dataset.hwToggle)));

  root.querySelectorAll('[data-hw-edit]').forEach(b =>
    b.addEventListener('click', () => openAssignmentEditor(find(b.dataset.hwEdit))));

  root.querySelectorAll('[data-hw-plan]').forEach(b =>
    b.addEventListener('click', () => {
      const a = find(b.dataset.hwPlan);
      if (a) applyPlan(a);
    }));

  root.querySelectorAll('[data-hw-del]').forEach(b =>
    b.addEventListener('click', async () => {
      const a = find(b.dataset.hwDel);
      if (!a) return;
      const sessions = store.sessionsFor(a.id).length;
      if (sessions && !(await confirmDialog({
        title: 'Delete this assignment?',
        message: `Its ${sessions} planned ${sessions === 1 ? 'session' : 'sessions'} will come off the week board too.`,
      }))) return;
      const removed = store.deleteAssignment(a.id);
      toast('Assignment deleted', 'danger', () => {
        const back = store.addAssignment(removed.assignment);
        store.replaceSessions(back.id, removed.sessions);
      });
    }));
}

export function openAssignmentEditor(assignment = null) {
  const isNew = !assignment;
  const a = assignment || {
    title: '', course: '', due: '', estMin: '', notes: '', priority: 'normal',
  };
  const courseList = store.courses();

  const box = showModal({
    title: isNew ? 'New assignment' : 'Edit assignment',
    sub: isNew ? 'A due date and a rough estimate are all the planner needs.' : '',
    body: `
      <div class="modal-body">
        <div class="field">
          <label class="field-label" for="aeTitle">Assignment</label>
          <input id="aeTitle" class="text-input" value="${esc(a.title)}" placeholder="Ch. 7 problem set" autocomplete="off" />
        </div>
        <div class="field-grid">
          <div class="field">
            <label class="field-label" for="aeCourse">Class</label>
            <input id="aeCourse" class="text-input" list="hwCourseOptions" value="${esc(a.course)}" placeholder="e.g. Chemistry" autocomplete="off" />
            <datalist id="hwCourseOptions">${courseList.map(c => `<option value="${esc(c)}"></option>`).join('')}</datalist>
          </div>
          <div class="field">
            <label class="field-label" for="aeDue">Due</label>
            <input id="aeDue" class="text-input" type="date" value="${esc(a.due || '')}" />
          </div>
        </div>
        <div class="field-grid">
          <div class="field">
            <label class="field-label" for="aeEst">Estimated work (min)</label>
            <input id="aeEst" class="text-input" type="number" min="0" step="15" value="${a.estMin || ''}" placeholder="90" />
          </div>
          <div class="field">
            <label class="field-label" for="aePriority">Priority</label>
            <select id="aePriority" class="select-input">
              <option value="low">Low</option>
              <option value="normal">Normal</option>
              <option value="high">High</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label class="field-label" for="aeNotes">Notes</label>
          <textarea id="aeNotes" class="text-input" placeholder="Page numbers, rubric, links…">${esc(a.notes || '')}</textarea>
        </div>
        ${isNew ? `
        <label class="settings-row" style="border:none;padding:0;cursor:pointer">
          <span>
            <span class="settings-label">Plan work sessions now</span>
            <span class="settings-hint">Splits the estimate across the days before it is due.</span>
          </span>
          <span class="toggle">
            <input type="checkbox" id="aePlan" checked />
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
          </span>
        </label>` : ''}
      </div>
      <div class="modal-actions">
        <button class="btn btn--ghost" type="button" data-act="cancel">Cancel</button>
        <button class="btn btn--primary" type="button" data-act="save">${isNew ? 'Add assignment' : 'Save'}</button>
      </div>`,
  });

  const $ = (s) => box.querySelector(s);
  $('#aePriority').value = a.priority || 'normal';

  const save = () => {
    const fields = {
      title: $('#aeTitle').value.trim(),
      course: $('#aeCourse').value.trim(),
      due: $('#aeDue').value || null,
      estMin: Number($('#aeEst').value) || 0,
      notes: $('#aeNotes').value,
      priority: $('#aePriority').value,
    };
    if (!fields.title) { $('#aeTitle').focus(); return; }

    if (isNew) {
      const created = store.addAssignment(fields);
      if ($('#aePlan')?.checked) applyPlan(created);
      else toast('Assignment added', 'success');
    } else {
      store.updateAssignment(assignment.id, fields);
      toast('Assignment updated', 'success');
    }
    closeModal();
  };

  $('[data-act=save]').addEventListener('click', save);
  $('[data-act=cancel]').addEventListener('click', () => closeModal());
  $('#aeTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
}

export function initHomeworkPage() {
  el('hwAddBtn').addEventListener('click', () => openAssignmentEditor());

  el('hwSearch').addEventListener('input', (e) => { query = e.target.value; render(); });

  el('hwFilters').querySelectorAll('[data-filter]').forEach(chip => {
    chip.addEventListener('click', () => {
      filter = chip.dataset.filter;
      el('hwFilters').querySelectorAll('[data-filter]').forEach(c =>
        c.classList.toggle('selected', c.dataset.filter === filter));
      render();
    });
  });
}
