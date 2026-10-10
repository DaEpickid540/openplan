// planner.js — reading and changing the planner, as pure functions over the
// decoded document. Every change comes back as item-level writes
// ([{ section, key, value }]) for firestore.js to commit, and every new item
// is shaped field for field like the one store.js would have made, so the app
// cannot tell who wrote it.
//
// Nothing here deletes. The connector was set up as "read, add and edit, no
// deletes": a bad tool call can move or mislabel a task, never remove one.

import { ToolError } from './firestore.js';
import { matchesRule, describeRule, nextOccurrences } from '../../public/js/recurring.js';
import { holidayOn } from '../../public/js/holidays.js';
import { planSessions } from '../../public/js/sessions.js';
import { addDays, isValidKey, DAY_NAMES, dow, formatMinutes } from '../../public/js/dates.js';

export const DEFAULT_SETTINGS = { weekStart: 0, defaultSessionMin: 30, showHolidays: true };

export function settingsOf(state) {
  return { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
}

/** store.uid's format, so ids from here sort and look like the app's own. */
function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function nextOrder(tasks, dateKey) {
  const peers = tasks.filter(t => t.date === dateKey);
  return peers.length ? Math.max(...peers.map(t => t.order ?? 0)) + 1 : 0;
}

function checkDate(key, label = 'date') {
  if (key == null) return null;
  if (!isValidKey(key)) throw new ToolError(`${label} must be YYYY-MM-DD, got "${key}".`);
  return key;
}

const PRIORITIES = ['low', 'normal', 'high'];

// ── Reading ──────────────────────────────────────────────────────────────────

/** A task as Claude sees it: the fields that matter, nothing internal. */
function taskView(t) {
  return {
    id: t.id,
    title: t.title,
    done: !!t.done,
    ...(t.priority && t.priority !== 'normal' ? { priority: t.priority } : {}),
    ...(t.minutes ? { minutes: t.minutes } : {}),
    ...(t.course ? { course: t.course } : {}),
    ...(t.notes ? { notes: t.notes } : {}),
    ...(t.assignmentId ? { homeworkId: t.assignmentId } : {}),
  };
}

/** Routine occurrences on one day: computed from the rules, never stored,
 *  minus any the user detached or dismissed ('skip'). */
function occurrencesOn(state, dateKey) {
  const out = [];
  for (const rule of state.rules) {
    if (!matchesRule(rule, dateKey)) continue;
    const st = state.ruleState[`${rule.id}|${dateKey}`];
    if (st === 'skip') continue;
    out.push({
      id: `${rule.id}|${dateKey}`,
      title: rule.title,
      done: st === 'done',
      recurring: describeRule(rule),
      ...(rule.minutes ? { minutes: rule.minutes } : {}),
      ...(rule.course ? { course: rule.course } : {}),
    });
  }
  return out;
}

/** The days from `start`, each with its routines, its tasks in board order,
 *  and its holiday; plus, when the range includes today, the overdue banner
 *  and the unscheduled tray. */
export function schedule(state, start, days, today) {
  checkDate(start, 'start_date');
  const settings = settingsOf(state);
  const out = { today, days: [] };
  for (let i = 0; i < days; i++) {
    const date = addDays(start, i);
    const holiday = settings.showHolidays ? holidayOn(date) : null;
    const tasks = state.tasks
      .filter(t => t.date === date)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map(taskView);
    const routines = occurrencesOn(state, date);
    out.days.push({
      date,
      weekday: DAY_NAMES[dow(date)],
      ...(holiday ? { holiday } : {}),
      ...(routines.length ? { routines } : {}),
      tasks,
    });
  }
  const end = addDays(start, days - 1);
  if (start <= today && today <= end) {
    out.overdue = state.tasks.filter(t => t.date && !t.done && t.date < today)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(t => ({ ...taskView(t), date: t.date }));
    out.unscheduled = state.tasks.filter(t => !t.date && !t.done).map(taskView);
  }
  return out;
}

export function homework(state, status, today) {
  return state.assignments
    .filter(a => status === 'all' || (status === 'done' ? a.done : !a.done))
    .sort((a, b) => Number(!!a.done) - Number(!!b.done) || (a.due || '9999').localeCompare(b.due || '9999'))
    .map(a => {
      const sessions = state.tasks.filter(t => t.assignmentId === a.id)
        .sort((x, y) => String(x.date).localeCompare(String(y.date)));
      return {
        id: a.id,
        title: a.title,
        ...(a.course ? { course: a.course } : {}),
        due: a.due || null,
        ...(a.due && !a.done && a.due < today ? { overdue: true } : {}),
        done: !!a.done,
        ...(a.estMin ? { estimate: formatMinutes(a.estMin) } : {}),
        ...(a.priority && a.priority !== 'normal' ? { priority: a.priority } : {}),
        ...(a.notes ? { notes: a.notes } : {}),
        ...(a.schoologyId ? { fromSchoology: true } : {}),
        sessions: sessions.map(t => ({ id: t.id, date: t.date, minutes: t.minutes, done: !!t.done })),
      };
    });
}

export function recurring(state, today) {
  return state.rules.map(r => ({
    id: r.id,
    title: r.title,
    rule: describeRule(r),
    active: r.active !== false,
    ...(r.course ? { course: r.course } : {}),
    ...(r.minutes ? { minutes: r.minutes } : {}),
    next: r.active === false ? [] : nextOccurrences(r, today, 3),
  }));
}

// ── Changing ─────────────────────────────────────────────────────────────────

export function addTask(state, fields) {
  const date = checkDate(fields.date ?? null);
  const task = {
    id: newId('t'),
    title: String(fields.title || '').trim() || 'Untitled',
    date,
    done: false,
    doneAt: null,
    priority: PRIORITIES.includes(fields.priority) ? fields.priority : 'normal',
    notes: fields.notes || '',
    minutes: Number(fields.minutes) || 0,
    course: fields.course || '',
    assignmentId: null,
    ruleId: null,
    order: nextOrder(state.tasks, date),
    createdAt: Date.now(),
  };
  return { task, changes: [{ section: 'tasks', key: task.id, value: task }] };
}

/** Edits a stored task. Moving it (a new `date`, or null for the tray) puts it
 *  at the end of that day, the way a drop with no target does. */
export function updateTask(state, id, patch) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) {
    if (String(id).includes('|')) throw new ToolError(`"${id}" is a recurring routine, not a task. Use set_recurring_done to tick it off.`);
    throw new ToolError(`No task with id "${id}". Get ids from get_schedule.`);
  }
  const next = { ...t };
  if (patch.title !== undefined) next.title = String(patch.title).trim() || t.title;
  if (patch.notes !== undefined) next.notes = patch.notes;
  if (patch.minutes !== undefined) next.minutes = Number(patch.minutes) || 0;
  if (patch.course !== undefined) next.course = patch.course;
  if (patch.priority !== undefined) {
    if (!PRIORITIES.includes(patch.priority)) throw new ToolError('priority must be low, normal or high.');
    next.priority = patch.priority;
  }
  if (patch.date !== undefined && patch.date !== t.date) {
    next.date = checkDate(patch.date);
    next.order = nextOrder(state.tasks.filter(x => x.id !== id), next.date);
  }
  if (patch.done !== undefined && !!patch.done !== !!t.done) {
    next.done = !!patch.done;
    next.doneAt = next.done ? Date.now() : null;
  }
  return { task: next, changes: [{ section: 'tasks', key: id, value: next }] };
}

/** Ticks a routine off for one day (or un-ticks it). An occurrence detached
 *  into a one-off task is a task now, and is refused here. */
export function setRoutineDone(state, ruleId, date, done) {
  checkDate(date);
  const rule = state.rules.find(r => r.id === ruleId);
  if (!rule) throw new ToolError(`No recurring rule with id "${ruleId}".`);
  if (!matchesRule(rule, date)) throw new ToolError(`"${rule.title}" does not happen on ${date}.`);
  const key = `${ruleId}|${date}`;
  if (state.ruleState[key] === 'skip') throw new ToolError('That occurrence was moved or dismissed in the app; it is not on that day any more.');
  return { changes: [{ section: 'ruleState', key, value: done ? 'done' : null }] };
}

function newAssignment(fields) {
  return {
    id: newId('a'),
    title: String(fields.title || '').trim() || 'Untitled',
    course: fields.course || '',
    due: fields.due || null,
    estMin: Number(fields.estMin) || 0,
    notes: fields.notes || '',
    priority: PRIORITIES.includes(fields.priority) ? fields.priority : 'normal',
    done: false,
    doneAt: null,
    createdAt: Date.now(),
    ...(fields.schoologyId ? { schoologyId: String(fields.schoologyId) } : {}),
  };
}

/** Session tasks for an assignment, shaped like store.replaceSessions'. */
function sessionTasks(state, assignment, plan) {
  const orders = new Map();
  return plan.map(s => {
    const base = orders.has(s.date) ? orders.get(s.date) : nextOrder(state.tasks, s.date);
    orders.set(s.date, base + 1);
    return {
      id: newId('t'),
      title: s.title,
      date: s.date,
      done: false,
      doneAt: null,
      priority: s.priority || 'normal',
      notes: '',
      minutes: s.minutes || 0,
      course: s.course || '',
      assignmentId: assignment.id,
      ruleId: null,
      order: base,
      createdAt: Date.now(),
    };
  });
}

/** `plan`: 'none', 'spread' (sessions across the days before it is due — the
 *  Homework page's planner) or 'day' (all of it on `day`). */
export function planFor(state, assignment, plan, day, today) {
  if (plan === 'none') return [];
  if (plan === 'day') {
    const date = checkDate(day || today, 'day');
    return [{ date, minutes: assignment.estMin || settingsOf(state).defaultSessionMin, title: assignment.title, course: assignment.course, priority: assignment.priority }];
  }
  return planSessions(assignment, settingsOf(state), today);
}

export function addAssignment(state, fields, plan, day, today) {
  checkDate(fields.due ?? null, 'due');
  const assignment = newAssignment(fields);
  const sessions = sessionTasks(state, assignment, planFor(state, assignment, plan, day, today));
  return {
    assignment,
    sessions,
    changes: [
      { section: 'assignments', key: assignment.id, value: assignment },
      ...sessions.map(t => ({ section: 'tasks', key: t.id, value: t })),
    ],
  };
}

/** Edits an assignment. Marking it done finishes its open sessions too, as
 *  ticking it in the app does. */
export function updateAssignment(state, id, patch) {
  const a = state.assignments.find(x => x.id === id);
  if (!a) throw new ToolError(`No homework with id "${id}". Get ids from list_homework.`);
  const next = { ...a };
  for (const k of ['title', 'course', 'notes']) if (patch[k] !== undefined) next[k] = patch[k];
  if (patch.due !== undefined) next.due = checkDate(patch.due, 'due');
  if (patch.estMin !== undefined) next.estMin = Number(patch.estMin) || 0;
  if (patch.priority !== undefined) {
    if (!PRIORITIES.includes(patch.priority)) throw new ToolError('priority must be low, normal or high.');
    next.priority = patch.priority;
  }
  const changes = [];
  if (patch.done !== undefined && !!patch.done !== !!a.done) {
    next.done = !!patch.done;
    next.doneAt = next.done ? Date.now() : null;
    if (next.done) {
      for (const t of state.tasks) {
        if (t.assignmentId === id && !t.done) changes.push({ section: 'tasks', key: t.id, value: { ...t, done: true, doneAt: Date.now() } });
      }
    }
  }
  changes.unshift({ section: 'assignments', key: id, value: next });
  return { assignment: next, changes };
}

/** Puts a Schoology item on the board the way the Plan button does. Planning
 *  something already planned would mean deleting its sessions, which this
 *  connector does not do — so it says so instead. */
export function planSchoologyItem(state, { section, item, plan, day, minutes, priority }, today) {
  const existing = state.assignments.find(a => a.schoologyId === item.id);
  if (existing && state.tasks.some(t => t.assignmentId === existing.id)) {
    throw new ToolError(`"${item.title}" is already on the board (homework id ${existing.id}). Replanning replaces its sessions, so do that from the Grades page in the app.`);
  }
  const est = Number(minutes) || (item.max >= 80 ? 120 : item.max >= 40 ? 60 : 30);
  const fields = { title: item.title, course: section.course, due: item.due, estMin: est, priority: priority || 'normal', schoologyId: item.id };
  if (existing) {
    const assignment = { ...existing, estMin: est, priority: fields.priority, due: item.due || existing.due };
    const sessions = sessionTasks(state, assignment, planFor(state, assignment, plan, day, today));
    return {
      assignment, sessions,
      changes: [{ section: 'assignments', key: assignment.id, value: assignment }, ...sessions.map(t => ({ section: 'tasks', key: t.id, value: t }))],
    };
  }
  return addAssignment(state, fields, plan, day, today);
}
