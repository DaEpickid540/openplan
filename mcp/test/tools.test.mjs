// End-to-end tests for the MCP tools: a real MCP client talking to the real
// server (src/tools.js) over an in-memory transport. Only the network is
// faked — Firebase's token exchange, Firestore's REST API (with a small
// in-memory document that applies update masks the way Firestore does), and
// the Schoology Worker binding.
//
//   npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { buildServer, todayIn } from '../src/tools.js';
import { addDays } from '../../public/js/dates.js';

const TZ = 'America/New_York';
const today = todayIn(TZ);
const P = 'personal-suite-ca587';

// ── Fake Firestore ───────────────────────────────────────────────────────────

/** The planner as Firestore holds it: section → key → JSON string. */
function seedCloud() {
  const enc = (o) => JSON.stringify(Object.keys(o).sort().reduce((m, k) => (m[k] = o[k], m), {}));
  const task = (id, title, date, extra = {}) => ({ id, title, date, done: false, doneAt: null, priority: 'normal', notes: '', minutes: 0, course: '', assignmentId: null, ruleId: null, order: 0, createdAt: 1, ...extra });
  const cloud = { tasks: {}, assignments: {}, rules: {}, settings: {}, ruleState: {} };
  for (const t of [
    task('t_today', 'Email Mr. Ruiz', today),
    task('t_old', 'Return library book', addDays(today, -3)),
    task('t_tray', 'Clean desk', null),
    task('t_s1', 'Essay draft (1/2)', today, { assignmentId: 'a_essay', order: 1 }),
    task('t_s2', 'Essay draft (2/2)', addDays(today, 2), { assignmentId: 'a_essay' }),
  ]) cloud.tasks[t.id] = enc(t);
  cloud.assignments.a_essay = enc({ id: 'a_essay', title: 'Essay draft', course: 'English', due: addDays(today, 2), estMin: 60, notes: '', priority: 'normal', done: false, doneAt: null, createdAt: 1 });
  cloud.rules.r_read = enc({ id: 'r_read', title: 'Read 20 min', freq: 'daily', days: [], weekEvery: 1, interval: 2, dayOfMonth: 1, monthEvery: 1, nth: 1, nthDow: 0, start: addDays(today, -30), end: null, priority: 'normal', course: '', minutes: 20, notes: '', active: true, createdAt: 1 });
  cloud.settings.defaultSessionMin = '30';
  cloud.settings.showHolidays = 'true';
  return cloud;
}

function restDoc(cloud) {
  const map = (o) => ({ mapValue: { fields: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { stringValue: v }])) } });
  return { fields: { planner: { mapValue: { fields: Object.fromEntries(Object.entries(cloud).map(([s, o]) => [s, map(o)])) } } } };
}

function unquote(seg) { return seg.startsWith('`') ? seg.slice(1, -1).replace(/\\`/g, '`').replace(/\\\\/g, '\\') : seg; }

/** Applies a commit the way Firestore applies an update mask: every masked
 *  path takes the value in `fields`, or is removed if `fields` lacks it. */
function applyCommit(cloud, body, log) {
  for (const w of body.writes) {
    assert.deepEqual(w.currentDocument, { exists: true }, 'writes must never create the planner');
    assert.deepEqual(w.updateTransforms, [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }]);
    const fields = w.update.fields.planner?.mapValue?.fields || {};
    for (const path of w.updateMask.fieldPaths) {
      const m = /^planner\.(\w+)\.(`(?:[^`\\]|\\.)*`)$/.exec(path);
      assert.ok(m, `field path is planner.<section>.<quoted key>: ${path}`);
      const [, section, quoted] = m;
      const key = unquote(quoted);
      const value = fields[section]?.mapValue?.fields?.[key]?.stringValue;
      log.push({ section, key, value: value ?? null });
      if (value === undefined) delete cloud[section][key]; else cloud[section][key] = value;
    }
  }
}

// ── Fake Schoology Worker ────────────────────────────────────────────────────

const PERIOD = '1163711';
const G = (id, title, score, max, ts) => ({ id, title, due: addDays(today, -10), max, score, exception: 0, categoryId: 'c', periodId: PERIOD, graded: true, ts, comment: '', url: null });
const U = (id, title, max, due) => ({ id, title, due, max, score: null, exception: 0, categoryId: 'c', periodId: PERIOD, graded: false, ts: null, comment: '', url: null });
const SECTIONS = {
  10: { categories: [{ id: 'c', title: 'All', weight: 0, calc: 'points', drop: 0 }], final: { [PERIOD]: 83.8 }, items: [G('g1', 'Unit 1 Test', 83.8, 100, 5), U('u1', 'Unit 3 Test', 100, addDays(today, 6))], periods: [{ id: PERIOD, title: 'Semester 1' }], source: 'user' },
  30: { categories: [{ id: 'c', title: 'All', weight: 0, calc: 'points', drop: 0 }], final: {}, items: [U('u3', 'DBQ', 50, addDays(today, 3))], periods: [], source: 'none' },
  20: { categories: [{ id: 'c', title: 'All', weight: 0, calc: 'points', drop: 0 }], final: { [PERIOD]: 95 }, items: [G('g2', 'Lab 1', 19, 20, 4), U('u2', 'Mole lab', 20, addDays(today, 1))], periods: [{ id: PERIOD, title: 'Semester 1' }], source: 'user' },
};

function setup({ refreshOk = true } = {}) {
  const cloud = seedCloud();
  const writes = [];
  const schoologyCalls = [];
  const env = {
    FIREBASE_PROJECT: P,
    FIREBASE_API_KEY: 'test-key',
    TIMEZONE: TZ,
    SCHOOLOGY: {
      async fetch(url, init) {
        const body = JSON.parse(init.body);
        assert.equal(init.headers.Authorization, 'Bearer id-token', 'the Schoology Worker gets the user\'s ID token');
        assert.deepEqual([body.key, body.secret], ['sk', 'ss'], 'and the key saved in their user doc');
        const path = new URL(url).pathname;
        schoologyCalls.push(path);
        if (path === '/grades/sections') {
          return Response.json({ user: { id: '42' }, sections: [
            { id: '10', course: 'AP Physics:1 A', section: 'Section 1', archived: false },
            { id: '20', course: 'Chemistry A', section: '', archived: false },
            { id: '30', course: 'AP US History A', section: '', archived: false },
            { id: '99', course: '1st Grade Homeroom', section: '', archived: true, current: false },
            { id: '40', course: 'AP Physics:1 B', section: '', archived: false, current: false },
          ] });
        }
        assert.ok(!['99', '40'].includes(body.sectionId), 'past and next-term classes are not read');
        return Response.json({ id: body.sectionId, ...SECTIONS[body.sectionId] });
      },
    },
  };
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.startsWith('https://securetoken.googleapis.com/')) {
      return refreshOk
        ? Response.json({ id_token: 'id-token', user_id: 'u1', expires_in: '3600', refresh_token: 'rt' })
        : Response.json({ error: { message: 'TOKEN_EXPIRED' } }, { status: 400 });
    }
    const root = `https://firestore.googleapis.com/v1/projects/${P}/databases/(default)/documents`;
    assert.equal(init.headers?.Authorization, 'Bearer id-token', 'Firestore is called as the user');
    if (url === `${root}/openplan-users/u1`) {
      return Response.json({ fields: { plannerId: { stringValue: 'u1' }, schoology: { mapValue: { fields: { key: { stringValue: 'sk' }, secret: { stringValue: 'ss' } } } } } });
    }
    if (url === `${root}/openplan/u1`) return Response.json(restDoc(cloud));
    if (url === `${root}:commit`) {
      const body = JSON.parse(init.body);
      assert.equal(body.writes[0].update.name, `projects/${P}/databases/(default)/documents/openplan/u1`);
      applyCommit(cloud, body, writes);
      return Response.json({ writeResults: [{}] });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { env, cloud, writes, schoologyCalls };
}

async function connect(env, uid = 'u1') {
  const server = buildServer(env, { uid, email: 'me@example.com', refreshToken: 'rt' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    return res.isError ? { error: text } : JSON.parse(text);
  };
  return { client, call };
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('lists the tools, and every one that removes something says so', async () => {
  const { env } = setup();
  const { client } = await connect(env);
  const { tools } = await client.listTools();
  const names = tools.map(t => t.name).sort();
  assert.deepEqual(names, ['add_homework', 'add_recurring', 'add_task', 'clear_completed', 'delete_homework',
    'delete_recurring', 'delete_task', 'edit_routine_day', 'export_planner', 'get_assignment_grade', 'get_gradebook', 'get_grades', 'get_schedule',
    'get_settings', 'get_upcoming_work', 'list_homework', 'list_recurring', 'move_tasks', 'plan_schoology_assignment',
    'replan_homework', 'set_recurring_done', 'skip_routine_day', 'update_homework', 'update_recurring',
    'update_settings', 'update_task']);
  const destructive = ['clear_completed', 'delete_homework', 'delete_recurring', 'delete_task', 'replan_homework'];
  for (const t of tools) {
    if (/^(get|list|export)_/.test(t.name)) assert.equal(t.annotations.readOnlyHint, true, `${t.name} is read-only`);
    else assert.equal(t.annotations.destructiveHint, destructive.includes(t.name), `${t.name} destructiveHint`);
  }
});

test('get_schedule: tasks, routines, overdue and the tray, in the user\'s time zone', async () => {
  const { env } = setup();
  const { call } = await connect(env);
  const s = await call('get_schedule', { days: 3 });
  assert.equal(s.today, today);
  assert.equal(s.days.length, 3);
  assert.equal(s.days[0].date, today);
  assert.deepEqual(s.days[0].tasks.map(t => t.id), ['t_today', 't_s1'], 'board order');
  assert.deepEqual(s.days[0].routines.map(r => r.id), [`r_read|${today}`]);
  assert.equal(s.days[0].routines[0].recurring, 'Every day');
  assert.deepEqual(s.overdue.map(t => t.id), ['t_old']);
  assert.deepEqual(s.unscheduled.map(t => t.id), ['t_tray']);
});

test('add_task writes one canonical item, shaped like the app\'s own', async () => {
  const { env, cloud, writes } = setup();
  const { call } = await connect(env);
  const r = await call('add_task', { title: 'Study for quiz', date: addDays(today, 1), minutes: 45, priority: 'high', course: 'Chem' });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].section, 'tasks');
  const stored = JSON.parse(cloud.tasks[r.added.id]);
  assert.deepEqual(Object.keys(stored), Object.keys(stored).slice().sort(), 'keys sorted, as sync.js canonicalises');
  assert.deepEqual(Object.keys(stored).sort(), ['assignmentId', 'course', 'createdAt', 'date', 'done', 'doneAt', 'id', 'minutes', 'notes', 'order', 'priority', 'ruleId', 'title']);
  assert.match(stored.id, /^t_[0-9a-z]+$/);
  assert.equal(stored.order, 0);
  const s = await call('get_schedule', { start_date: addDays(today, 1), days: 1 });
  assert.equal(s.days[0].tasks[0].title, 'Study for quiz');
});

test('update_task moves to the end of the new day and ticks off', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  await call('update_task', { id: 't_tray', date: today, done: true });
  const t = JSON.parse(cloud.tasks.t_tray);
  assert.equal(t.date, today);
  assert.equal(t.order, 2, 'after the two tasks already on today');
  assert.equal(t.done, true);
  assert.ok(t.doneAt > 0);
  const err = await call('update_task', { id: `r_read|${today}`, done: true });
  assert.match(err.error, /set_recurring_done/);
});

test('set_recurring_done ticks one day, and un-ticking clears only that field', async () => {
  const { env, cloud, writes } = setup();
  const { call } = await connect(env);
  await call('set_recurring_done', { id: `r_read|${today}` });
  assert.equal(cloud.ruleState[`r_read|${today}`], '"done"');
  await call('set_recurring_done', { id: `r_read|${today}`, done: false });
  assert.equal(cloud.ruleState[`r_read|${today}`], undefined);
  assert.deepEqual(writes.map(w => w.key), [`r_read|${today}`, `r_read|${today}`], 'nothing else touched');
});

test('add_recurring creates a rule shaped like the app\'s, for each cadence', async () => {
  const { env, cloud, writes } = setup();
  const { call } = await connect(env);

  const gym = await call('add_recurring', { title: 'Gym', freq: 'weekly', days: ['Mon', 'wednesday', 5], minutes: 60, course: 'PE' });
  assert.equal(writes.length, 1);
  assert.equal(gym.added.rule, 'Mon, Wed, Fri');
  assert.equal(gym.added.next.length, 3);
  const stored = JSON.parse(cloud.rules[gym.added.id]);
  assert.match(stored.id, /^r_[0-9a-z]+$/);
  assert.deepEqual(Object.keys(stored).sort(), ['active', 'course', 'createdAt', 'dayOfMonth', 'days', 'end', 'freq', 'id',
    'interval', 'minutes', 'monthEvery', 'notes', 'nth', 'nthDow', 'priority', 'start', 'title', 'weekEvery'], 'store.addRule\'s fields');
  assert.deepEqual(stored.days, [1, 3, 5]);
  assert.equal(stored.start, today, 'dated, so it can count from somewhere');

  const cases = [
    [{ freq: 'weekly', days: ['Tue'], week_every: 2 }, 'Every other Tuesday'],
    [{ freq: 'interval', interval: 3 }, 'Every 3 days'],
    [{ freq: 'monthly', day_of_month: 15, month_every: 3 }, 'Every quarter on the 15th'],
    [{ freq: 'nth', nth: -1, weekday: 'Friday' }, 'The last Friday of every month'],
    [{ freq: 'daily' }, 'Every day'],
  ];
  for (const [fields, said] of cases) {
    const r = await call('add_recurring', { title: 'x', ...fields });
    assert.equal(r.added.rule, said);
  }
  const interval = Object.values(cloud.rules).map(JSON.parse).find(r => r.freq === 'interval');
  const sched = await call('get_schedule', { days: 7 });
  const hits = sched.days.filter(d => (d.routines || []).some(r => r.id.startsWith(interval.id))).map(d => d.date);
  assert.deepEqual(hits, [today, addDays(today, 3), addDays(today, 6)], 'and it shows on the board');

  const future = await call('add_recurring', { title: 'Summer reading', freq: 'daily', start: addDays(today, 40) });
  assert.equal(future.added.next[0], addDays(today, 40), 'a future rule lists dates from its start');

  assert.match((await call('add_recurring', { title: 'x', freq: 'weekly', days: ['Funday'] })).error, /not a weekday/);
  assert.match((await call('add_recurring', { title: 'x', freq: 'daily', start: today, end: addDays(today, -1) })).error, /end is before start/);
});

test('update_recurring edits, pauses and resumes; delete_recurring takes its ticks too', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  const u = await call('update_recurring', { id: 'r_read', freq: 'weekly', days: ['Sat', 'Sun'], title: 'Read 30 min', minutes: 30 });
  assert.equal(u.updated.rule, 'Weekends');
  assert.equal(JSON.parse(cloud.rules.r_read).title, 'Read 30 min');
  const paused = await call('update_recurring', { id: 'r_read', active: false });
  assert.equal(paused.updated.active, false);
  assert.deepEqual(paused.updated.next, []);
  const list = await call('list_recurring');
  assert.equal(list.routines[0].active, false);
  assert.deepEqual(list.routines[0].days, ['Sunday', 'Saturday']);
  await call('update_recurring', { id: 'r_read', active: true, freq: 'daily' });

  await call('set_recurring_done', { id: `r_read|${today}` });
  await call('skip_routine_day', { id: `r_read|${addDays(today, 1)}` });
  const d = await call('delete_recurring', { id: 'r_read' });
  assert.equal(d.deleted.title, 'Read 30 min');
  assert.equal(cloud.rules.r_read, undefined);
  assert.deepEqual(Object.keys(cloud.ruleState), [], 'no ticks left for a later rule to inherit');
  assert.match((await call('update_recurring', { id: 'r_read', title: 'x' })).error, /No recurring rule/);
});

test('skip_routine_day and edit_routine_day change one day only', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  const tomorrow = addDays(today, 1);
  await call('skip_routine_day', { id: `r_read|${today}` });
  let s = await call('get_schedule', { days: 2 });
  assert.equal(s.days[0].routines, undefined, 'gone today');
  assert.equal(s.days[1].routines.length, 1, 'still there tomorrow');
  await call('skip_routine_day', { id: `r_read|${today}`, skip: false });
  s = await call('get_schedule', { days: 1 });
  assert.equal(s.days[0].routines.length, 1, 'and back');
  assert.match((await call('skip_routine_day', { id: `r_read|${today}`, skip: false })).error, /not skipped/);

  await call('set_recurring_done', { id: `r_read|${tomorrow}` });
  const e = await call('edit_routine_day', { id: `r_read|${tomorrow}`, title: 'Read on the bus', date: addDays(today, 2) });
  const task = JSON.parse(cloud.tasks[e.task.id]);
  assert.equal(task.title, 'Read on the bus');
  assert.equal(task.date, addDays(today, 2));
  assert.equal(task.minutes, 20, 'the rule\'s fields carry over');
  assert.equal(task.done, true, 'and so does the tick');
  assert.equal(cloud.ruleState[`r_read|${tomorrow}`], '"skip"');
  assert.match((await call('edit_routine_day', { id: `r_read|${tomorrow}`, title: 'again' })).error, /already moved/);
  assert.equal(JSON.parse(cloud.rules.r_read).title, 'Read 20 min', 'the rule itself is untouched');
});

test('delete_task, move_tasks and clear_completed', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  const m = await call('move_tasks', { overdue: true });
  assert.deepEqual(m.moved.map(t => t.id), ['t_old']);
  const old = JSON.parse(cloud.tasks.t_old);
  assert.equal(old.date, today);
  assert.equal(old.order, 2, 'after today\'s two');
  await call('move_tasks', { ids: ['t_today', 't_tray'], date: addDays(today, 5) });
  assert.deepEqual(['t_today', 't_tray'].map(id => JSON.parse(cloud.tasks[id])).map(t => [t.date, t.order]),
    [[addDays(today, 5), 0], [addDays(today, 5), 1]]);

  const d = await call('delete_task', { id: 't_today' });
  assert.equal(d.deleted.title, 'Email Mr. Ruiz');
  assert.equal(cloud.tasks.t_today, undefined);
  assert.match((await call('delete_task', { id: `r_read|${today}` })).error, /skip_routine_day/);

  await call('update_task', { id: 't_tray', done: true });
  await call('update_task', { id: 't_s2', done: true });
  const c = await call('clear_completed', { before: addDays(today, 3) });
  assert.equal(c.cleared, 1, 'only the one dated before');
  assert.equal(cloud.tasks.t_s2, undefined);
  assert.ok(cloud.tasks.t_tray);
  assert.equal((await call('clear_completed')).cleared, 1);
});

test('replan_homework replaces the sessions; delete_homework takes them with it', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  const r = await call('replan_homework', { id: 'a_essay', plan: 'day', day: addDays(today, 1), estimate_minutes: 50 });
  assert.equal(r.removedSessions, 2);
  assert.deepEqual(r.sessions, [{ date: addDays(today, 1), minutes: 50 }]);
  const sessions = Object.values(cloud.tasks).map(JSON.parse).filter(t => t.assignmentId === 'a_essay');
  assert.equal(sessions.length, 1);
  assert.equal(JSON.parse(cloud.assignments.a_essay).estMin, 50);

  const d = await call('delete_homework', { id: 'a_essay' });
  assert.equal(d.sessionsDeleted, 1);
  assert.equal(cloud.assignments.a_essay, undefined);
  assert.ok(!Object.values(cloud.tasks).map(JSON.parse).some(t => t.assignmentId === 'a_essay'), 'no orphaned sessions');
});

test('settings read and write, and export holds everything', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  assert.equal((await call('get_settings')).defaultSessionMin, 30);
  const s = await call('update_settings', { week_start: 'monday', default_session_minutes: 45, show_holidays: false });
  assert.deepEqual([s.weekStart, s.defaultSessionMin, s.showHolidays, s.carryOver], [1, 45, false, true]);
  assert.equal(cloud.settings.weekStart, '1');
  assert.equal(cloud.settings.defaultSessionMin, '45');
  const r = await call('add_homework', { title: 'Problem set', due: addDays(today, 6), estimate_minutes: 90 });
  assert.ok(r.sessions.every(x => x.minutes === 45), 'the planner uses the new session length');

  const e = await call('export_planner');
  assert.equal(e.tasks.length, 5 + r.sessions.length);
  assert.equal(e.rules[0].id, 'r_read');
  assert.ok(e.exportedAt);
});

test('add_homework spreads sessions from today to the due date', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  const r = await call('add_homework', { title: 'Lab report', course: 'Chem', due: addDays(today, 4), estimate_minutes: 90 });
  assert.deepEqual(r.sessions.map(s => s.date), [today, addDays(today, 2), addDays(today, 4)]);
  assert.ok(r.sessions.every(s => s.minutes === 30));
  const sessions = Object.values(cloud.tasks).map(JSON.parse).filter(t => t.assignmentId === r.added.id);
  assert.equal(sessions.length, 3);
  assert.equal(JSON.parse(cloud.tasks.t_today).order, 0, 'existing tasks untouched');
  const one = await call('add_homework', { title: 'Reading log', plan: 'day', day: addDays(today, 1), estimate_minutes: 40 });
  assert.deepEqual(one.sessions, [{ date: addDays(today, 1), minutes: 40 }]);
});

test('update_homework done finishes its open sessions', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  await call('update_homework', { id: 'a_essay', done: true });
  assert.equal(JSON.parse(cloud.assignments.a_essay).done, true);
  assert.equal(JSON.parse(cloud.tasks.t_s1).done, true);
  assert.equal(JSON.parse(cloud.tasks.t_s2).done, true);
  assert.equal(JSON.parse(cloud.tasks.t_today).done, false);
});

test('get_grades: closest to the line first, past classes never read', async () => {
  const { env, schoologyCalls } = setup();
  const { call } = await connect(env);
  const g = await call('get_grades');
  assert.deepEqual(g.classes.map(c => c.course), ['AP Physics:1 A', 'Chemistry A', 'AP US History A'], 'graded classes by cushion, then the rest');
  assert.equal(g.classes[0].letter, 'B');
  assert.equal(g.classes[0].cushion, -6.2);
  assert.equal(g.gpaUnweighted, 3.5);
  assert.equal(g.classesAtA, '1/2');
  assert.match(g.classes[0].next[0].need, /Need .* to keep an A|full score/);
  assert.deepEqual(schoologyCalls, ['/grades/sections', '/grades/section', '/grades/section', '/grades/section']);
  // A class Schoology holds no grades for is named, not passed off as ungraded.
  assert.deepEqual(g.noGradesInSchoology, ['AP US History A']);
  assert.match(g.noGradesNote, /Ask the user/);
  assert.equal(g.classes.find(c => c.course === 'AP US History A').gradesInSchoology, false);
  assert.equal(g.classesAtA, '1/2', 'and it does not count toward the GPA');
  await call('get_grades');
  assert.equal(schoologyCalls.length, 4, 'served from the 10-minute cache');
  const hi = await call('get_grades', { a_cutoff: 93, refresh: true });
  assert.equal(hi.aCutoff, 93);
  assert.equal(schoologyCalls.length, 8);
});

test('get_assignment_grade finds work by name and says what it did to the class', async () => {
  const { env } = setup();
  const { call } = await connect(env);
  const r = await call('get_assignment_grade', { query: 'my grade on the unit 1 test', course: 'physics' });
  const m = r.matches[0];
  assert.equal(m.title, 'Unit 1 Test');
  assert.equal(m.status, 'graded');
  assert.equal(m.percent, 83.8);
  assert.equal(m.letter, 'B');
  assert.equal(m.effectOnClass.classGradeNow, 83.8);
  assert.equal(m.effectOnClass.classGradeWithFullMarks, 100);

  const up = await call('get_assignment_grade', { query: 'unit 3' });
  assert.equal(up.matches[0].status, 'not graded yet');
  assert.match(up.matches[0].needForA, /./);

  const chem = await call('get_assignment_grade', { course: 'chem' });
  assert.deepEqual(chem.matches.map(x => x.title), ['Lab 1'], 'just a class: its graded work');

  assert.match((await call('get_assignment_grade', { query: 'zebra essay' })).error, /No Schoology assignment matches/);
});

test('get_gradebook lists categories by what they cost, with every assignment', async () => {
  const { env } = setup();
  const { call } = await connect(env);
  const g = await call('get_gradebook', { course: 'physics', include_ungraded: true });
  const c = g.classes.find(x => x.course === 'AP Physics:1 A');
  assert.equal(c.grade, 83.8);
  assert.match(c.gradingMethod, /Total points/);
  assert.equal(c.categories[0].name, 'All');
  assert.equal(c.categories[0].costingClass, 16.2, 'what the class is losing');
  assert.deepEqual(c.categories[0].assignments.map(a => a.title), ['Unit 1 Test', 'Unit 3 Test']);
  const graded = await call('get_gradebook', { course: 'physics' });
  assert.deepEqual(graded.classes.find(x => x.course === 'AP Physics:1 A').categories[0].assignments.map(a => a.title), ['Unit 1 Test']);
  assert.match((await call('get_gradebook', { course: 'basket weaving' })).error, /No current class/);
});

test('plan_schoology_assignment plans once, then refuses to replan', async () => {
  const { env, cloud } = setup();
  const { call } = await connect(env);
  const up = await call('get_upcoming_work');
  assert.deepEqual(up.upcoming.map(u => u.title), ['Mole lab', 'DBQ', 'Unit 3 Test']);
  assert.equal(up.upcoming[0].onBoard, false);

  const r = await call('plan_schoology_assignment', { item: 'unit 3' });
  assert.equal(r.planned.course, 'AP Physics:1 A');
  assert.equal(r.sessions.length, 4, '2h at 30m sessions');
  const a = JSON.parse(cloud.assignments[r.planned.homeworkId]);
  assert.equal(a.schoologyId, 'u1');

  const again = await call('plan_schoology_assignment', { item: 'u1' });
  assert.match(again.error, /already on the board.*replan_homework/);
  const after = await call('get_upcoming_work');
  assert.match(after.upcoming.find(u => u.id === 'u1').onBoard, /0\/4 sessions done/);
});

test('mistakes come back as readable tool errors', async () => {
  const { env } = setup();
  const { call } = await connect(env);
  assert.match((await call('update_task', { id: 'nope' })).error, /No task with id/);
  assert.match((await call('update_homework', { id: 'a_essay', priority: 'urgent' })).error ?? '', /./);
  assert.match((await call('set_recurring_done', { id: `r_read|${addDays(today, -60)}` })).error, /does not happen/);
});

test('a revoked sign-in says to reconnect', async () => {
  const { env } = setup({ refreshOk: false });
  // Its own account: ID tokens are cached per account, and u1's is still
  // valid from the tests above — exactly as a live one would be.
  const { call } = await connect(env, 'u-revoked');
  assert.match((await call('get_schedule')).error, /reconnect the OpenPlan connector/i);
});
