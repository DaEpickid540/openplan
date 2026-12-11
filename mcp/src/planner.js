// planner.js — reading and changing the planner, as pure functions over the
// decoded document. Every change comes back as item-level writes
// ([{ section, key, value }]) for firestore.js to commit, and every new item
// is shaped field for field like the one store.js would have made, so the app
// cannot tell who wrote it.
//
// A delete is a change whose value is null: that item's field is removed from
// the planner map, exactly as sync.js removes it when the app deletes. The
// tools that do this are marked destructive, so Claude asks before using them.

import { ToolError } from './firestore.js';
import { matchesRule, describeRule, nextOccurrences } from '../../public/js/recurring.js';
import { holidayOn } from '../../public/js/holidays.js';
import { planSessions } from '../../public/js/sessions.js';
import { addDays, isValidKey, DAY_NAMES, dow, formatMinutes, weekDays } from '../../public/js/dates.js';
import { classifyLoad } from '../../public/js/load.js';

// store.js's defaults, minus its migration stamp.
export const DEFAULT_SETTINGS = { weekStart: 0, carryOver: true, defaultSessionMin: 30, showDoneLast: true, showHolidays: true };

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

/** store.spanOf / store.taskEnd: a multi-day task stores how many days it
 *  covers, and shows on each of them. */
function spanOf(t) {
  return Math.max(1, Math.floor(Number(t?.span) || 1));
}
export function taskEnd(t) {
  if (!t?.date) return null;
  const n = spanOf(t);
  return n > 1 ? addDays(t.date, n - 1) : t.date;
}
function covers(t, dateKey) {
  return !!t.date && t.date <= dateKey && dateKey <= taskEnd(t);
}

// ── Reading ──────────────────────────────────────────────────────────────────

/** A task as Claude sees it: the fields that matter, nothing internal. */
function taskView(t, groups = []) {
  const group = t.groupId ? groups.find(g => g.id === t.groupId) : null;
  return {
    id: t.id,
    title: t.title,
    done: !!t.done,
    ...(t.priority && t.priority !== 'normal' ? { priority: t.priority } : {}),
    ...(t.minutes ? { minutes: t.minutes } : {}),
    ...(t.course ? { course: t.course } : {}),
    ...(t.notes ? { notes: t.notes } : {}),
    ...(t.assignmentId ? { homeworkId: t.assignmentId } : {}),
    ...(spanOf(t) > 1 ? { days: spanOf(t), startDate: t.date, endDate: taskEnd(t) } : {}),
    ...(group ? { group: group.name } : {}),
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
  const groups = Array.isArray(settings.taskGroups) ? settings.taskGroups : [];
  const out = { today, days: [] };
  for (let i = 0; i < days; i++) {
    const date = addDays(start, i);
    const holiday = settings.showHolidays ? holidayOn(date) : null;
    const tasks = state.tasks
      .filter(t => covers(t, date))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map(t => taskView(t, groups));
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
    out.overdue = state.tasks.filter(t => t.date && !t.done && taskEnd(t) < today)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(t => ({ ...taskView(t, groups), date: t.date }));
    out.unscheduled = state.tasks.filter(t => !t.date && !t.done).map(t => taskView(t, groups));
  }

  // The tier the board's toolbar shows for the current week ("Empty schedule"
  // … "You're fucked"), from today to the end of the week — and, when the
  // range asked for is different, the same measure over its days still ahead.
  out.load = loadOver(state, weekDays(today, settings.weekStart).filter(d => d >= today));
  const ahead = out.days.map(d => d.date).filter(d => d >= today);
  if (ahead.length && (ahead[0] !== today || ahead.length !== out.load?.days)) {
    out.rangeLoad = loadOver(state, ahead);
  }
  return out;
}

/** load.js's tier over these days: each unfinished task or routine day once,
 *  however many of the days it covers — the same count the board makes. */
function loadOver(state, dates) {
  const open = new Map();
  for (const d of dates) {
    state.tasks.filter(t => !t.done && covers(t, d)).forEach(t => open.set(t.id, t));
    occurrencesOn(state, d).filter(o => !o.done).forEach(o => open.set(o.id, o));
  }
  return classifyLoad([...open.values()], dates.length);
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

/** A rule as Claude sees it: the cadence in plain English, the fields it
 *  would pass back to update_recurring, and the next dates it fires. */
function ruleView(r, today) {
  return {
    id: r.id,
    title: r.title,
    rule: describeRule(r),
    active: r.active !== false,
    freq: r.freq,
    ...(r.freq === 'weekly' ? { days: (r.days || []).map(d => DAY_NAMES[d]), weekEvery: Number(r.weekEvery) || 1 } : {}),
    ...(r.freq === 'interval' ? { interval: Number(r.interval) || 1 } : {}),
    ...(r.freq === 'monthly' ? { dayOfMonth: Number(r.dayOfMonth) || 1 } : {}),
    ...(r.freq === 'nth' ? { nth: Number(r.nth) || 1, weekday: DAY_NAMES[Number(r.nthDow) || 0] } : {}),
    ...(['monthly', 'nth'].includes(r.freq) ? { monthEvery: Number(r.monthEvery) || 1 } : {}),
    start: r.start || null,
    ...(r.end ? { end: r.end } : {}),
    ...(r.priority && r.priority !== 'normal' ? { priority: r.priority } : {}),
    ...(r.course ? { course: r.course } : {}),
    ...(r.minutes ? { minutes: r.minutes } : {}),
    ...(r.notes ? { notes: r.notes } : {}),
    next: r.active === false ? [] : nextOccurrences(r, r.start && r.start > today ? r.start : today, 3),
  };
}

export function recurring(state, today) {
  return state.rules.map(r => ruleView(r, today));
}

/** The whole planner, as the Settings page's Export writes it. */
export function exportPlanner(state) {
  return { version: 1, ...state, exportedAt: new Date().toISOString() };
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
    if (String(id).includes('|')) throw new ToolError(`"${id}" is a recurring routine, not a task. Use set_recurring_done to tick it off, or edit_routine_day to change that day.`);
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

/** Deletes a stored task. A routine occurrence is not stored, so taking one
 *  off a day is skip_routine_day instead. */
export function deleteTask(state, id) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) {
    if (String(id).includes('|')) throw new ToolError(`"${id}" is a recurring routine, not a task. Use skip_routine_day to take it off that day.`);
    throw new ToolError(`No task with id "${id}". Get ids from get_schedule.`);
  }
  return { task: t, changes: [{ section: 'tasks', key: id, value: null }] };
}

/** store.moveTasks — what "Move to today" on the overdue banner does: the
 *  tasks go to the end of `date` (null = the tray) in the order given. */
export function moveTasks(state, ids, date) {
  checkDate(date);
  const set = new Set(ids);
  const moving = [...set].map(id => {
    const t = state.tasks.find(x => x.id === id);
    if (!t) throw new ToolError(`No task with id "${id}". Get ids from get_schedule.`);
    return t;
  });
  let order = nextOrder(state.tasks.filter(t => !set.has(t.id)), date);
  const moved = moving.map(t => ({ ...t, date, order: order++ }));
  return { moved, changes: moved.map(t => ({ section: 'tasks', key: t.id, value: t })) };
}

/** store.clearCompleted: every finished task, or with `before` only those
 *  dated before that day (finished tray tasks always go). */
export function clearCompleted(state, before) {
  checkDate(before ?? null, 'before');
  const gone = state.tasks.filter(t => t.done && !(before && t.date && t.date >= before));
  return { removed: gone, changes: gone.map(t => ({ section: 'tasks', key: t.id, value: null })) };
}

function findRule(state, ruleId) {
  const rule = state.rules.find(r => r.id === ruleId);
  if (!rule) throw new ToolError(`No recurring rule with id "${ruleId}". Get ids from list_recurring.`);
  return rule;
}

/** "<ruleId>|<date>", checked: the rule exists and fires that day. */
function occurrenceOf(state, occurrenceId) {
  const [ruleId, date] = String(occurrenceId).split('|');
  checkDate(date);
  const rule = findRule(state, ruleId);
  if (!matchesRule(rule, date)) throw new ToolError(`"${rule.title}" does not happen on ${date}.`);
  const key = `${ruleId}|${date}`;
  return { rule, date, key, st: state.ruleState[key] || null };
}

/** Ticks a routine off for one day (or un-ticks it). An occurrence detached
 *  into a one-off task is a task now, and is refused here. */
export function setRoutineDone(state, ruleId, date, done) {
  const { key, st } = occurrenceOf(state, `${ruleId}|${date}`);
  if (st === 'skip') throw new ToolError('That occurrence was moved or skipped; it is not on that day any more.');
  return { changes: [{ section: 'ruleState', key, value: done ? 'done' : null }] };
}

/** Takes one day's occurrence off the board, or puts it back: the task
 *  editor's Delete on a routine, and its Undo. */
export function skipRoutineDay(state, occurrenceId, skip) {
  const { key, st } = occurrenceOf(state, occurrenceId);
  if (!skip && st !== 'skip') throw new ToolError('That day is not skipped.');
  return { changes: [{ section: 'ruleState', key, value: skip ? 'skip' : null }] };
}

/** recurring.detachOccurrence — "edit just this one": the day's occurrence
 *  becomes an ordinary task carrying `patch` (a new date moves it), and the
 *  rule stops showing that day. A tick carries over unless `patch` says. */
export function editRoutineDay(state, occurrenceId, patch) {
  const { rule, date, key, st } = occurrenceOf(state, occurrenceId);
  if (st === 'skip') throw new ToolError('That occurrence was already moved or skipped; it is not on that day any more.');
  const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  const { task } = addTask(state, {
    title: rule.title, date, priority: rule.priority, notes: rule.notes, minutes: rule.minutes, course: rule.course, ...given,
  });
  const done = given.done !== undefined ? !!given.done : st === 'done';
  if (done) { task.done = true; task.doneAt = Date.now(); }
  return { task, changes: [{ section: 'ruleState', key, value: 'skip' }, { section: 'tasks', key: task.id, value: task }] };
}

const FREQS = ['daily', 'weekly', 'interval', 'monthly', 'nth'];

/** 0-6 (Sunday = 0), or a weekday name: "Mon", "monday", "Tues". */
function weekday(value) {
  if (Number.isInteger(value) && value >= 0 && value <= 6) return value;
  const s = String(value).trim().toLowerCase();
  if (/^[0-6]$/.test(s)) return Number(s);
  const i = s.length >= 2 ? DAY_NAMES.findIndex(d => d.toLowerCase().startsWith(s.slice(0, 3))) : -1;
  if (i === -1) throw new ToolError(`"${value}" is not a weekday.`);
  return i;
}

function whole(value, label, min, max = Infinity) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ToolError(`${label} must be a whole number ${max < Infinity ? `from ${min} to ${max}` : `of at least ${min}`}.`);
  }
  return n;
}

/** Claude's fields over `rule`, each checked the way the repeating-task
 *  editor constrains its inputs. */
function applyRule(rule, f) {
  const next = { ...rule };
  if (f.title !== undefined) next.title = String(f.title).trim() || rule.title;
  if (f.freq !== undefined) {
    if (!FREQS.includes(f.freq)) throw new ToolError(`freq must be one of ${FREQS.join(', ')}.`);
    next.freq = f.freq;
  }
  if (f.days !== undefined) next.days = [...new Set(f.days.map(weekday))].sort((a, b) => a - b);
  if (f.weekEvery !== undefined) next.weekEvery = whole(f.weekEvery, 'week_every', 1);
  if (f.interval !== undefined) next.interval = whole(f.interval, 'interval', 1);
  if (f.dayOfMonth !== undefined) next.dayOfMonth = whole(f.dayOfMonth, 'day_of_month', 1, 31);
  if (f.monthEvery !== undefined) next.monthEvery = whole(f.monthEvery, 'month_every', 1);
  if (f.nth !== undefined) {
    if (![1, 2, 3, 4, -1].includes(Number(f.nth))) throw new ToolError('nth must be 1, 2, 3, 4, or -1 for the last one.');
    next.nth = Number(f.nth);
  }
  if (f.nthDow !== undefined) next.nthDow = weekday(f.nthDow);
  if (f.start !== undefined) next.start = checkDate(f.start, 'start') || rule.start;
  if (f.end !== undefined) next.end = checkDate(f.end, 'end');
  if (next.end && next.start && next.end < next.start) throw new ToolError('end is before start.');
  if (f.priority !== undefined) {
    if (!PRIORITIES.includes(f.priority)) throw new ToolError('priority must be low, normal or high.');
    next.priority = f.priority;
  }
  for (const k of ['course', 'notes']) if (f[k] !== undefined) next[k] = f[k];
  if (f.minutes !== undefined) next.minutes = Number(f.minutes) || 0;
  if (f.active !== undefined) next.active = !!f.active;
  return next;
}

/** A new repeating task, field for field what store.addRule makes. Refuses a
 *  rule that would never show up, which the editor's preview warns about. */
export function addRule(state, fields, today) {
  const blank = {
    id: newId('r'), title: 'Untitled', freq: 'weekly', days: [], weekEvery: 1, interval: 2,
    dayOfMonth: 1, monthEvery: 1, nth: 1, nthDow: 0, start: today, end: null,
    priority: 'normal', course: '', minutes: 0, notes: '', active: true, createdAt: Date.now(),
  };
  const rule = applyRule(blank, fields);
  const from = rule.start > today ? rule.start : today;
  if (!nextOccurrences(rule, from, 1).length) {
    throw new ToolError(`"${describeRule(rule)}" never happens from ${from}${rule.end ? ` to ${rule.end}` : ''}. Check the dates and days.`);
  }
  return { rule: ruleView(rule, today), changes: [{ section: 'rules', key: rule.id, value: rule }] };
}

/** Edits a rule. As in the app, ticks and skipped days stay: they are keyed
 *  by date, not by the cadence. `active: false` pauses it. */
export function updateRule(state, id, fields, today) {
  const rule = applyRule(findRule(state, id), fields);
  return { rule: ruleView(rule, today), changes: [{ section: 'rules', key: id, value: rule }] };
}

/** store.deleteRule: the rule, and every tick or skip it left behind so a
 *  later rule with the same id cannot inherit them. */
export function deleteRule(state, id) {
  const rule = findRule(state, id);
  const changes = [{ section: 'rules', key: id, value: null }];
  for (const k of Object.keys(state.ruleState)) {
    if (k.startsWith(`${id}|`)) changes.push({ section: 'ruleState', key: k, value: null });
  }
  return { rule, changes };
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

/** store.deleteAssignment: the assignment and the sessions it put on the
 *  board, so no orphaned "Study for X" rows are left behind. */
export function deleteAssignment(state, id) {
  const a = state.assignments.find(x => x.id === id);
  if (!a) throw new ToolError(`No homework with id "${id}". Get ids from list_homework.`);
  const sessions = state.tasks.filter(t => t.assignmentId === id);
  return {
    assignment: a,
    sessions,
    changes: [{ section: 'assignments', key: id, value: null }, ...sessions.map(t => ({ section: 'tasks', key: t.id, value: null }))],
  };
}

/** The Homework page's Replan: drops the assignment's sessions, finished or
 *  not, and plans fresh ones, optionally after a new estimate or due date. */
export function replanAssignment(state, id, { plan, day, estMin, due }, today) {
  const a = state.assignments.find(x => x.id === id);
  if (!a) throw new ToolError(`No homework with id "${id}". Get ids from list_homework.`);
  const assignment = { ...a };
  if (estMin !== undefined) assignment.estMin = Number(estMin) || 0;
  if (due !== undefined) assignment.due = checkDate(due, 'due');
  const old = state.tasks.filter(t => t.assignmentId === id);
  const rest = { ...state, tasks: state.tasks.filter(t => t.assignmentId !== id) };
  const sessions = sessionTasks(rest, assignment, planFor(rest, assignment, plan, day, today));
  return {
    assignment, sessions, removed: old,
    changes: [
      { section: 'assignments', key: id, value: assignment },
      ...old.map(t => ({ section: 'tasks', key: t.id, value: null })),
      ...sessions.map(t => ({ section: 'tasks', key: t.id, value: t })),
    ],
  };
}

/** Planner settings, one field each, clamped as the Settings page clamps. */
export function updateSettings(state, patch) {
  const changes = [];
  const set = (key, value) => changes.push({ section: 'settings', key, value });
  if (patch.weekStart !== undefined) set('weekStart', patch.weekStart === 1 ? 1 : 0);
  for (const k of ['carryOver', 'showDoneLast', 'showHolidays']) if (patch[k] !== undefined) set(k, !!patch[k]);
  if (patch.defaultSessionMin !== undefined) set('defaultSessionMin', Math.max(5, Math.min(240, Number(patch.defaultSessionMin) || 30)));
  return { settings: { ...settingsOf(state), ...Object.fromEntries(changes.map(c => [c.key, c.value])) }, changes };
}

/** Puts a Schoology item on the board the way the Plan button does. Planning
 *  something already planned replaces its sessions, so that is left to
 *  replan_homework, which says as much in its name. */
export function planSchoologyItem(state, { section, item, plan, day, minutes, priority }, today) {
  const existing = state.assignments.find(a => a.schoologyId === item.id);
  if (existing && state.tasks.some(t => t.assignmentId === existing.id)) {
    throw new ToolError(`"${item.title}" is already on the board (homework id ${existing.id}). To plan it again, call replan_homework with that id.`);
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
