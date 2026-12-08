// store.js — the whole data layer.
//
// Everything lives in one localStorage key as one JSON document, and every
// mutation goes through here so exactly one place writes it and exactly one
// place notifies the UI. Pages never touch localStorage directly; if this ever
// grows a backend, this file is the only one that changes.

import { todayKey, addDays, daysBetween } from './dates.js';

// Data is stored per signed-in user. Two Google accounts on one browser get
// their own planner, which they must: a shared key would mean signing in as
// someone else silently adopts — and then overwrites — their week.
const LEGACY_KEY = 'openplan-data';
const VERSION = 1;

// Bumped when a default changes in a way existing documents should follow.
// v2: the week starts on Sunday rather than Monday.
const SETTINGS_VERSION = 2;

let KEY = LEGACY_KEY;

/** Brings a STORED settings object up to the current defaults.
 *
 *  Only documents that never deviated from an old default are moved: the
 *  version stamp goes on afterwards, so a value the user has since chosen
 *  deliberately is never overwritten a second time. Runs on load AND on a
 *  document arriving from Firestore, since either can be the stale copy.
 *
 *  Must be given the raw stored object, never one already merged over
 *  DEFAULT_SETTINGS — the defaults carry the current version stamp, and
 *  merging first hides the very absence this function looks for. */
function migrateSettings(settings) {
  const next = { ...settings };
  if ((Number(next.settingsVersion) || 1) < 2) {
    // 1 was the old default, not a choice anyone had made; 0 (Sunday) is the
    // new one. Anything else was deliberate and is left alone.
    if (next.weekStart === 1 || next.weekStart === undefined) next.weekStart = 0;
    next.settingsVersion = 2;
  }
  return next;
}

export const DEFAULT_SETTINGS = {
  weekStart: 0,          // 0 = Sunday, 1 = Monday
  carryOver: true,       // surface unfinished past tasks in the overdue banner
  defaultSessionMin: 30, // one homework work-session, in minutes
  showDoneLast: true,    // sink finished tasks to the bottom of their day
  showHolidays: true,    // label holidays on the board and the calendar
  // The board's task groups, [{ id, name, color }] in display order. Kept in
  // settings so they sync and import through the section that already exists.
  taskGroups: [],
  settingsVersion: SETTINGS_VERSION,
};

let state = null;
const listeners = new Set();

// ── Load / save ──────────────────────────────────────────────────────────────

function blank() {
  return {
    version: VERSION,
    settings: { ...DEFAULT_SETTINGS },
    tasks: [],
    assignments: [],
    rules: [],
    // 'ruleId|YYYY-MM-DD' → 'done' | 'skip'. Recurring occurrences are computed
    // on the fly rather than written out, so this is the only per-occurrence
    // state there is: what you ticked off, and what you detached or dismissed.
    ruleState: {},
  };
}

/** Reads the document, repairing anything a hand-edited import may have broken.
 *  A planner that throws on load is a planner that has lost your week, so every
 *  field falls back rather than failing. */
function load() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(KEY) || 'null');
  } catch {
    console.warn('[store] saved data was not valid JSON — starting fresh');
  }
  const base = blank();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: VERSION,
    settings: { ...base.settings, ...migrateSettings(raw.settings || {}) },
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    assignments: Array.isArray(raw.assignments) ? raw.assignments : [],
    rules: Array.isArray(raw.rules) ? raw.rules : [],
    ruleState: (raw.ruleState && typeof raw.ruleState === 'object') ? raw.ruleState : {},
  };
}

function persist() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch (err) {
    // Quota is the realistic failure. Say so rather than losing the edit
    // silently — the in-memory state is still correct for this session.
    console.error('[store] could not save', err);
    emitError('Could not save — browser storage is full or blocked.');
  }
}

function emitError(msg) {
  window.dispatchEvent(new CustomEvent('openplan:error', { detail: msg }));
}

/** Points the store at one user's document and loads it.
 *
 *  Called on every sign-in and sign-out, so the in-memory state can never be
 *  left over from the previous account. A planner written before sign-in
 *  existed is adopted by the first user to sign in and then left alone: doing
 *  it once, and only into an empty document, is what stops a second account on
 *  the same browser inheriting the first one's week.
 */
export function useUser(uid) {
  KEY = uid ? `openplan-data:${uid}` : LEGACY_KEY;

  try {
    if (uid && !localStorage.getItem(KEY)) {
      const legacy = localStorage.getItem(LEGACY_KEY);
      if (legacy) {
        localStorage.setItem(KEY, legacy);
        localStorage.removeItem(LEGACY_KEY);
      }
    }
  } catch (err) {
    // Storage blocked or full: skip the one-time migration rather than
    // failing sign-in; load() below already copes with no saved data.
    console.warn('[store] could not migrate legacy data', err);
  }

  state = load();
  notify();
  return state;
}

export function init() {
  state = load();
  // Another tab editing the same document should not leave this one stale.
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    state = load();
    notify();
  });
  return state;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify() { listeners.forEach(fn => fn(state)); }

// Called after every LOCAL mutation, and deliberately not after a remote one:
// echoing a change straight back to where it came from is how a sync loop
// starts. sync.js registers here.
let onLocalChange = null;

export function setLocalChangeHandler(fn) { onLocalChange = fn; }

function commit() {
  persist();
  notify();
  onLocalChange?.();
}

export function getState() { return state; }

/** The planner as a plain, serialisable document — what gets written to
 *  Firestore, and the shape `replaceAll` expects back. */
export function snapshot() {
  return {
    version: VERSION,
    settings: state.settings,
    tasks: state.tasks,
    assignments: state.assignments,
    rules: state.rules,
    ruleState: state.ruleState,
  };
}

/** Adopts a document that came from somewhere else (the cloud). Persists and
 *  repaints, but does NOT fire the local-change handler, so applying a remote
 *  update never schedules a push of what we were just handed. */
export function replaceAll(doc) {
  const base = blank();
  state = {
    version: VERSION,
    settings: { ...base.settings, ...migrateSettings(doc.settings || {}) },
    tasks: Array.isArray(doc.tasks) ? doc.tasks : [],
    assignments: Array.isArray(doc.assignments) ? doc.assignments : [],
    rules: Array.isArray(doc.rules) ? doc.rules : [],
    ruleState: (doc.ruleState && typeof doc.ruleState === 'object') ? doc.ruleState : {},
  };
  persist();
  notify();
}

/** Is this document empty enough that adopting another one loses nothing? */
export function isEmpty() {
  return !state.tasks.length && !state.assignments.length && !state.rules.length;
}

export function uid(prefix = 'i') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// ── Settings ─────────────────────────────────────────────────────────────────

export function getSettings() { return state.settings; }

export function setSetting(key, value) {
  state.settings = { ...state.settings, [key]: value };
  commit();
}

// ── Tasks ────────────────────────────────────────────────────────────────────

export function getTasks() { return state.tasks; }

/** How many days a task covers. A multi-day task stores its length rather than
 *  an end date, so every way of moving it (a drop, "Move to today", the tray,
 *  the connector) keeps the span without having to know it exists. */
export function spanOf(t) {
  return Math.max(1, Math.floor(Number(t?.span) || 1));
}

/** The last day a task covers: its own date for an ordinary task. */
export function taskEnd(t) {
  if (!t?.date) return null;
  const n = spanOf(t);
  return n > 1 ? addDays(t.date, n - 1) : t.date;
}

/** Tasks showing on one day key — multi-day tasks on every day they cover —
 *  in board order. */
export function tasksOn(dateKey) {
  return state.tasks
    .filter(t => t.date && t.date <= dateKey && dateKey <= taskEnd(t))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

export function unscheduledTasks() {
  return state.tasks
    .filter(t => !t.date && !t.done)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/** Undone tasks that ended strictly before `beforeKey`. A multi-day task still
 *  running is not overdue, even though it started earlier. */
export function overdueTasks(beforeKey) {
  return state.tasks
    .filter(t => t.date && !t.done && taskEnd(t) < beforeKey)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function nextOrder(dateKey) {
  const peers = state.tasks.filter(t => t.date === dateKey);
  return peers.length ? Math.max(...peers.map(t => t.order ?? 0)) + 1 : 0;
}

export function addTask(fields = {}) {
  const task = {
    id: uid('t'),
    title: String(fields.title || '').trim() || 'Untitled',
    date: fields.date ?? null,
    done: false,
    doneAt: null,
    priority: fields.priority || 'normal',
    notes: fields.notes || '',
    minutes: Number(fields.minutes) || 0,
    course: fields.course || '',
    assignmentId: fields.assignmentId || null,
    ruleId: fields.ruleId || null,
    span: spanOf(fields),
    groupId: fields.groupId || null,
    order: fields.order ?? nextOrder(fields.date ?? null),
    createdAt: Date.now(),
  };
  state.tasks.push(task);
  commit();
  return task;
}

export function updateTask(id, patch) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return null;
  Object.assign(t, patch);
  commit();
  return t;
}

export function deleteTask(id) {
  const i = state.tasks.findIndex(x => x.id === id);
  if (i === -1) return null;
  const [removed] = state.tasks.splice(i, 1);
  commit();
  return removed;
}

/** Re-inserts a deleted task with its id and order intact, so undo restores
 *  the row where it was rather than appending it to the end of the day. */
export function restoreTask(task) {
  if (!task || state.tasks.some(t => t.id === task.id)) return;
  state.tasks.push(task);
  commit();
}

export function toggleTask(id) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return null;
  t.done = !t.done;
  t.doneAt = t.done ? Date.now() : null;
  commit();
  return t;
}

/** Moves a task to `dateKey` (null = the unscheduled tray), placing it before
 *  `beforeId` when the drop landed on top of another row.
 *
 *  `fromDay` is the column the row was picked up from. A multi-day task can be
 *  grabbed on any of its days, and it moves by the distance dragged — picking
 *  up day 2 of 3 and dropping it on Friday puts day 2 on Friday — rather than
 *  snapping its first day to wherever the drop landed.
 *
 *  `groupId`, when given (null included), is the group the row was dropped
 *  into; when left out, the task keeps the group it had. */
export function moveTask(id, dateKey, beforeId = null, opts = {}) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return null;

  if (dateKey && opts.fromDay && t.date && spanOf(t) > 1) {
    t.date = addDays(t.date, daysBetween(opts.fromDay, dateKey));
  } else {
    t.date = dateKey;
  }
  if ('groupId' in opts) t.groupId = opts.groupId || null;

  // Order is shared by everything visible in the same place: the rows of that
  // day (multi-day ones included) in the same group, or the tray.
  const group = t.groupId || null;
  const peers = (dateKey ? tasksOn(dateKey) : state.tasks.filter(x => !x.date))
    .filter(x => x.id !== id && (dateKey ? (x.groupId || null) === group : true))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const at = beforeId ? peers.findIndex(x => x.id === beforeId) : -1;
  if (at === -1) peers.push(t); else peers.splice(at, 0, t);
  peers.forEach((x, i) => { x.order = i; });

  commit();
  return t;
}

/** Bulk reschedule — used by "pull overdue into today". */
export function moveTasks(ids, dateKey) {
  const set = new Set(ids);
  let order = nextOrder(dateKey);
  state.tasks.forEach(t => {
    if (set.has(t.id)) { t.date = dateKey; t.order = order++; }
  });
  commit();
}

export function clearCompleted(beforeKey = null) {
  const before = state.tasks.length;
  state.tasks = state.tasks.filter(t => !t.done || (beforeKey && t.date && t.date >= beforeKey));
  commit();
  return before - state.tasks.length;
}

// ── Task groups ──────────────────────────────────────────────────────────────

export const GROUP_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'];

export function getGroups() {
  const g = state.settings.taskGroups;
  return Array.isArray(g) ? g.filter(x => x && x.id) : [];
}

function setGroups(groups) {
  state.settings = { ...state.settings, taskGroups: groups };
}

export function addGroup(fields = {}) {
  const groups = getGroups();
  const g = {
    id: uid('g'),
    name: String(fields.name || '').trim() || 'New group',
    color: fields.color || GROUP_COLORS[groups.length % GROUP_COLORS.length],
  };
  setGroups([...groups, g]);
  commit();
  return g;
}

export function updateGroup(id, patch) {
  setGroups(getGroups().map(g => (g.id === id ? { ...g, ...patch } : g)));
  commit();
}

/** Moves a group one place earlier (-1) or later (+1) on the board. */
export function shiftGroup(id, by) {
  const groups = [...getGroups()];
  const i = groups.findIndex(g => g.id === id);
  const j = i + by;
  if (i === -1 || j < 0 || j >= groups.length) return;
  [groups[i], groups[j]] = [groups[j], groups[i]];
  setGroups(groups);
  commit();
}

/** Deleting a group keeps its tasks; they just go back to being ungrouped. */
export function deleteGroup(id) {
  setGroups(getGroups().filter(g => g.id !== id));
  state.tasks.forEach(t => { if (t.groupId === id) t.groupId = null; });
  commit();
}

// ── Assignments (homework) ───────────────────────────────────────────────────

export function getAssignments() { return state.assignments; }

export function addAssignment(fields = {}) {
  const a = {
    id: uid('a'),
    title: String(fields.title || '').trim() || 'Untitled',
    course: fields.course || '',
    due: fields.due || null,
    estMin: Number(fields.estMin) || 0,
    notes: fields.notes || '',
    priority: fields.priority || 'normal',
    done: false,
    doneAt: null,
    createdAt: Date.now(),
    // Set only on assignments added from the Grades page, so it can tell
    // which Schoology items are already on the planner.
    ...(fields.schoologyId ? { schoologyId: String(fields.schoologyId) } : {}),
  };
  state.assignments.push(a);
  commit();
  return a;
}

export function updateAssignment(id, patch) {
  const a = state.assignments.find(x => x.id === id);
  if (!a) return null;
  Object.assign(a, patch);
  commit();
  return a;
}

/** Deleting an assignment also removes the work sessions it put on the board —
 *  leaving orphaned "Study for X" rows behind is worse than losing them. */
export function deleteAssignment(id) {
  const i = state.assignments.findIndex(x => x.id === id);
  if (i === -1) return null;
  const [removed] = state.assignments.splice(i, 1);
  const sessions = state.tasks.filter(t => t.assignmentId === id);
  state.tasks = state.tasks.filter(t => t.assignmentId !== id);
  commit();
  return { assignment: removed, sessions };
}

export function toggleAssignment(id) {
  const a = state.assignments.find(x => x.id === id);
  if (!a) return null;
  a.done = !a.done;
  a.doneAt = a.done ? Date.now() : null;
  // Finishing the assignment finishes whatever sessions are still open for it.
  if (a.done) {
    state.tasks.forEach(t => {
      if (t.assignmentId === id && !t.done) { t.done = true; t.doneAt = Date.now(); }
    });
  }
  commit();
  return a;
}

export function sessionsFor(assignmentId) {
  return state.tasks.filter(t => t.assignmentId === assignmentId);
}

export function replaceSessions(assignmentId, sessions) {
  state.tasks = state.tasks.filter(t => t.assignmentId !== assignmentId);
  sessions.forEach(s => {
    state.tasks.push({
      id: uid('t'),
      title: s.title,
      date: s.date,
      done: false,
      doneAt: null,
      priority: s.priority || 'normal',
      notes: '',
      minutes: s.minutes || 0,
      course: s.course || '',
      assignmentId,
      ruleId: null,
      order: nextOrder(s.date),
      createdAt: Date.now(),
    });
  });
  commit();
}

/** Every course name in use, for the datalist on the assignment form. */
export function courses() {
  const set = new Set();
  state.assignments.forEach(a => a.course && set.add(a.course));
  state.tasks.forEach(t => t.course && set.add(t.course));
  state.rules.forEach(r => r.course && set.add(r.course));
  return [...set].sort((a, b) => a.localeCompare(b));
}

// ── Recurring rules ──────────────────────────────────────────────────────────

export function getRules() { return state.rules; }

export function addRule(fields = {}) {
  const r = {
    id: uid('r'),
    title: String(fields.title || '').trim() || 'Untitled',
    freq: fields.freq || 'weekly',   // daily | weekly | interval | monthly | nth
    days: Array.isArray(fields.days) ? fields.days : [],
    weekEvery: Number(fields.weekEvery) || 1,    // 1 weekly, 2 biweekly, 3 triweekly…
    interval: Number(fields.interval) || 2,      // freq 'interval': every N days
    dayOfMonth: Number(fields.dayOfMonth) || 1,
    monthEvery: Number(fields.monthEvery) || 1,  // 1 monthly, 3 quarterly, 12 yearly
    nth: Number(fields.nth) || 1,                // 1-4, or -1 for the last one
    nthDow: Number(fields.nthDow) || 0,
    // Always dated: "every 3 days" and the weekly fallback both count from the
    // start, so a rule without one silently never fires.
    start: fields.start || todayKey(),
    end: fields.end || null,
    priority: fields.priority || 'normal',
    course: fields.course || '',
    minutes: Number(fields.minutes) || 0,
    notes: fields.notes || '',
    active: fields.active !== false,
    createdAt: Date.now(),
  };
  state.rules.push(r);
  commit();
  return r;
}

export function updateRule(id, patch) {
  const r = state.rules.find(x => x.id === id);
  if (!r) return null;
  Object.assign(r, patch);
  commit();
  return r;
}

export function deleteRule(id) {
  const i = state.rules.findIndex(x => x.id === id);
  if (i === -1) return null;
  const [removed] = state.rules.splice(i, 1);
  // Drop this rule's per-occurrence state too, so a later rule reusing the id
  // (an import, say) cannot inherit ticks that were never its own.
  Object.keys(state.ruleState).forEach(k => {
    if (k.startsWith(`${id}|`)) delete state.ruleState[k];
  });
  commit();
  return removed;
}

export function ruleStateFor(ruleId, dateKey) {
  return state.ruleState[`${ruleId}|${dateKey}`] || null;
}

export function setRuleState(ruleId, dateKey, value) {
  const k = `${ruleId}|${dateKey}`;
  if (value) state.ruleState[k] = value;
  else delete state.ruleState[k];
  commit();
}

// ── Export / import ──────────────────────────────────────────────────────────

export function exportJSON() {
  return JSON.stringify({ ...state, exportedAt: new Date().toISOString() }, null, 2);
}

/** Replaces everything with the contents of a previously exported file.
 *  Returns { ok, error } rather than throwing, because the caller is a file
 *  picker and needs something to show the user. */
export function importJSON(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'That file is not valid JSON.' };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tasks)) {
    return { ok: false, error: 'That does not look like an OpenPlan export.' };
  }
  const base = blank();
  state = {
    version: VERSION,
    settings: { ...base.settings, ...(parsed.settings || {}) },
    tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
    assignments: Array.isArray(parsed.assignments) ? parsed.assignments : [],
    rules: Array.isArray(parsed.rules) ? parsed.rules : [],
    ruleState: (parsed.ruleState && typeof parsed.ruleState === 'object') ? parsed.ruleState : {},
  };
  commit();
  return { ok: true };
}

export function clearAll() {
  state = blank();
  commit();
}
