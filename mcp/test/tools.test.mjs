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

test('lists the tools, and none of them deletes', async () => {
  const { env } = setup();
  const { client } = await connect(env);
  const { tools } = await client.listTools();
  const names = tools.map(t => t.name).sort();
  assert.deepEqual(names, ['add_homework', 'add_task', 'get_grades', 'get_schedule', 'get_upcoming_work',
    'list_homework', 'list_recurring', 'plan_schoology_assignment', 'set_recurring_done', 'update_homework', 'update_task']);
  assert.ok(!names.some(n => /delete|remove|clear/.test(n)));
  for (const t of tools) {
    if (/^(get|list)_/.test(t.name)) assert.equal(t.annotations.readOnlyHint, true, `${t.name} is read-only`);
    else assert.equal(t.annotations.destructiveHint, false, `${t.name} is not destructive`);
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
  // The only field this connector ever removes is a routine tick.
  assert.ok(writes.filter(w => w.value === null).every(w => w.section === 'ruleState'));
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
  assert.match(again.error, /already on the board/);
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
