// tools.js — the MCP server: what Claude can see and do in OpenPlan.
//
// Read tools fetch fresh on every call; write tools load the planner, change
// only the items they name, and commit those fields alone. Tools that remove
// something carry destructiveHint, so Claude confirms with the user first.

import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { ToolError, idTokenFor, loadPlanner, writeItems } from './firestore.js';
import * as planner from './planner.js';
import { loadGrades, gradesReport, upcomingReport, assignmentReport, gradebookReport, findItem } from './grades.js';

/** 'YYYY-MM-DD' in the planner owner's time zone. Workers run in UTC, and a
 *  planner that thinks tomorrow starts at 8pm is worse than none. */
export function todayIn(tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }] });

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE = { ...WRITE, destructiveHint: true };

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const priority = z.enum(['low', 'normal', 'high']);
const occurrenceId = z.string().regex(/^[^|]+\|\d{4}-\d{2}-\d{2}$/, '<ruleId>|<YYYY-MM-DD>');
const weekday = z.union([z.number().int().min(0).max(6), z.string()]);

/** The cadence fields add_recurring and update_recurring share. */
const ruleShape = {
  title: z.string().min(1),
  freq: z.enum(['daily', 'weekly', 'interval', 'monthly', 'nth']).describe(
    'daily; weekly (on `days`, every `week_every` weeks); interval (every `interval` days from start); '
    + 'monthly (on `day_of_month`, every `month_every` months: 3 = quarterly, 12 = yearly); '
    + 'nth (the `nth` `weekday` of the month, e.g. 2nd Tuesday or -1 = last Friday; every `month_every` months).'),
  days: z.array(weekday).optional().describe('weekly: weekdays, as names ("Mon", "Wednesday") or 0-6 with Sunday = 0. Empty = the weekday it starts on.'),
  week_every: z.number().int().min(1).max(52).optional().describe('weekly: 1 every week, 2 every other week…'),
  interval: z.number().int().min(1).max(365).optional().describe('interval: every N days.'),
  day_of_month: z.number().int().min(1).max(31).optional().describe('monthly: 31 means the last day in shorter months.'),
  month_every: z.number().int().min(1).max(24).optional(),
  nth: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(-1)]).optional().describe('nth: 1-4, or -1 for the last.'),
  weekday: weekday.optional().describe('nth: which weekday.'),
  start: dateKey.optional().describe('First day it can happen, and what intervals count from. Defaults to today.'),
  end: dateKey.nullable().optional().describe('Last day, or null for no end.'),
  minutes: z.number().int().min(0).max(1440).optional(),
  priority: priority.optional(),
  course: z.string().optional(),
  notes: z.string().optional(),
};

/** Tool argument names → the rule's stored field names. */
function ruleFields(args) {
  const { week_every, day_of_month, month_every, weekday: nthDow, ...rest } = args;
  return { ...rest, weekEvery: week_every, dayOfMonth: day_of_month, monthEvery: month_every, nthDow };
}

export function buildServer(env, props) {
  const tz = env.TIMEZONE || 'America/New_York';

  const server = new McpServer(
    { name: 'openplan', title: 'OpenPlan', version: '1.0.0' },
    {
      instructions: [
        'OpenPlan is the user\'s week planner (tasks per day, homework with work sessions, recurring routines) with their Schoology grades.',
        `Dates are YYYY-MM-DD in ${tz}; every tool result that needs it states "today".`,
        'Task ids come from get_schedule, homework ids from list_homework, routine ids from list_recurring.',
        'Repeating tasks ("every Monday", "every other day", "the 1st of each month") are routines: create them with add_recurring, never as one task per day.',
        'One day of a routine has an id like "<ruleId>|<date>": tick it with set_recurring_done, take it off that day with skip_routine_day, or change just that day with edit_routine_day.',
        'Tools that delete (delete_task, delete_homework, delete_recurring, replan_homework, clear_completed) cannot be undone from here: say what will go and get the user\'s go-ahead first.',
        'The user is working toward a 4.0: when grades come up, lead with the class closest to (or below) the A line and what the next assignment needs.',
      ].join(' '),
    },
  );

  /** Wraps a handler: signs in as the user, loads what it needs, and turns
   *  expected failures into readable tool errors rather than protocol errors. */
  const tool = (fn) => async (args) => {
    try {
      const token = await idTokenFor(env, props);
      return json(await fn({ args, token, today: todayIn(tz) }));
    } catch (err) {
      if (err instanceof ToolError) return { isError: true, content: [{ type: 'text', text: err.message }] };
      console.error('[openplan-mcp]', err);
      return { isError: true, content: [{ type: 'text', text: `Something went wrong: ${err.message || err}` }] };
    }
  };

  const open = (token) => loadPlanner(env, token, props.uid);

  // ── Read ──────────────────────────────────────────────────────────────────

  server.registerTool('get_schedule', {
    title: 'Get schedule',
    description: 'Days on the planner from start_date (default today): each day\'s tasks in board order, recurring routines, and holidays. When the range includes today, also the overdue unfinished tasks and the unscheduled tray. Always includes `load`: the workload tier the board shows for the rest of this week (level 0-5: Empty schedule, Light, Manageable, Busy, Stacked, You\'re fucked), from open minutes per remaining day, with unestimated tasks counted as 25 min; `rangeLoad` is the same measure over the requested days when they differ. On an empty schedule, suggest a study session for the class closest to the A line.',
    inputSchema: z.object({
      start_date: dateKey.optional().describe('First day, YYYY-MM-DD. Defaults to today.'),
      days: z.number().int().min(1).max(31).optional().describe('How many days. Defaults to 7.'),
    }),
    annotations: READ,
  }, tool(async ({ args, token, today }) => {
    const { state } = await open(token);
    return planner.schedule(state, args.start_date || today, args.days || 7, today);
  }));

  server.registerTool('list_homework', {
    title: 'List homework',
    description: 'Homework assignments with due dates, estimates and their planned work sessions.',
    inputSchema: z.object({
      status: z.enum(['open', 'done', 'all']).optional().describe('Defaults to open.'),
    }),
    annotations: READ,
  }, tool(async ({ args, token, today }) => {
    const { state } = await open(token);
    return { today, homework: planner.homework(state, args.status || 'open', today) };
  }));

  server.registerTool('list_recurring', {
    title: 'List recurring routines',
    description: 'Repeating routines: each described in plain English, with its cadence fields (as update_recurring takes them), whether it is paused, and its next three dates.',
    inputSchema: z.object({}),
    annotations: READ,
  }, tool(async ({ token, today }) => {
    const { state } = await open(token);
    return { today, routines: planner.recurring(state, today) };
  }));

  server.registerTool('get_grades', {
    title: 'Get grades',
    description: 'Current Schoology grades for every class: percentage, letter, cushion above or below the A line (negative = below), unweighted GPA, and the next assignments with the score each needs to keep an A. Sorted closest-to-the-line first.',
    inputSchema: z.object({
      course: z.string().optional().describe('Only classes whose name contains this.'),
      a_cutoff: z.number().min(50).max(100).optional().describe('Where an A starts at the user\'s school. Defaults to 90.'),
      refresh: z.boolean().optional().describe('Skip the 10-minute cache and read Schoology again.'),
    }),
    annotations: { ...READ, openWorldHint: true },
  }, tool(async ({ args, token, today }) => {
    const { userDoc } = await open(token);
    const data = await loadGrades(env, token, props.uid, userDoc, { fresh: !!args.refresh });
    return { today, ...gradesReport(data, { course: args.course, aCutoff: args.a_cutoff }, today) };
  }));

  server.registerTool('get_assignment_grade', {
    title: 'Find an assignment\'s grade',
    description: 'Looks up specific Schoology assignments by words from their name ("unit 4 test", "ch 13 quiz", "momentum lab"), graded or not. For each match: score, points, percent, letter, category, teacher comment, and its effect on the class (class grade now, without it, and with full marks on it; movedClassBy < 0 means it is pulling the class down). Ungraded matches say what they need to keep the A. Pass course to narrow by class; with only course, lists that class\'s most recent graded work. Best matches first. Report the number plainly, then what it means for the A.',
    inputSchema: z.object({
      query: z.string().optional().describe('Words from the assignment\'s name, or its id. Leave out filler like "my grade on".'),
      course: z.string().optional().describe('Only classes whose name contains this, e.g. "APUSH" or "Physics".'),
      limit: z.number().int().min(1).max(15).optional().describe('Most matches to return. Defaults to 5.'),
      a_cutoff: z.number().min(50).max(100).optional(),
      refresh: z.boolean().optional().describe('Skip the 10-minute cache, e.g. right after a grade was posted.'),
    }),
    annotations: { ...READ, openWorldHint: true },
  }, tool(async ({ args, token, today }) => {
    if (!args.query && !args.course) throw new ToolError('Give query (words from the assignment name) or course.');
    const { userDoc } = await open(token);
    const data = await loadGrades(env, token, props.uid, userDoc, { fresh: !!args.refresh });
    return { today, ...assignmentReport(data, { query: args.query, course: args.course, aCutoff: args.a_cutoff, limit: args.limit }) };
  }));

  server.registerTool('get_gradebook', {
    title: 'Get a class gradebook',
    description: 'One class\'s full gradebook: every grading category with its weight (a 0% category does not count), its average, drop-lowest, and costingClass (how many points of the class grade it is losing; these add up to 100 minus the grade), plus every assignment in it with score, percent, status and teacher comment. Categories are sorted by what they cost, so the first one is where the grade is leaking. Use it to explain why a grade is what it is or where to focus.',
    inputSchema: z.object({
      course: z.string().describe('The class, or part of its name, e.g. "APUSH" or "Chem".'),
      include_ungraded: z.boolean().optional().describe('Also list posted work not graded yet. Defaults to false.'),
      a_cutoff: z.number().min(50).max(100).optional(),
      refresh: z.boolean().optional().describe('Skip the 10-minute cache and read Schoology again.'),
    }),
    annotations: { ...READ, openWorldHint: true },
  }, tool(async ({ args, token, today }) => {
    const { userDoc } = await open(token);
    const data = await loadGrades(env, token, props.uid, userDoc, { fresh: !!args.refresh });
    return { today, ...gradebookReport(data, { course: args.course, aCutoff: args.a_cutoff, includeUngraded: !!args.include_ungraded }) };
  }));

  server.registerTool('get_upcoming_work', {
    title: 'Get upcoming Schoology work',
    description: 'Assignments posted in Schoology and not graded yet, due within the next `days`: points, what each needs to keep the class\'s A, and whether it is already on the planner.',
    inputSchema: z.object({
      days: z.number().int().min(1).max(60).optional().describe('Look ahead this many days. Defaults to 14. Undated work is always included.'),
      course: z.string().optional(),
      a_cutoff: z.number().min(50).max(100).optional(),
    }),
    annotations: { ...READ, openWorldHint: true },
  }, tool(async ({ args, token, today }) => {
    const { state, userDoc } = await open(token);
    const data = await loadGrades(env, token, props.uid, userDoc);
    return { today, upcoming: upcomingReport(data, state, { days: args.days || 14, course: args.course, aCutoff: args.a_cutoff }, today) };
  }));

  server.registerTool('get_settings', {
    title: 'Get planner settings',
    description: 'The planner\'s settings: weekStart (0 Sunday, 1 Monday), carryOver (overdue banner), showDoneLast, showHolidays, defaultSessionMin (one homework session).',
    inputSchema: z.object({}),
    annotations: READ,
  }, tool(async ({ token }) => {
    const { state } = await open(token);
    return planner.settingsOf(state);
  }));

  server.registerTool('export_planner', {
    title: 'Export planner',
    description: 'The whole planner as JSON (tasks, homework, routines, routine ticks, settings), the same as Export on the Settings page. For backups or questions get_schedule cannot answer, such as finished tasks from weeks ago.',
    inputSchema: z.object({}),
    annotations: READ,
  }, tool(async ({ token }) => {
    const { state } = await open(token);
    return planner.exportPlanner(state);
  }));

  // ── Write ─────────────────────────────────────────────────────────────────

  server.registerTool('add_task', {
    title: 'Add task',
    description: 'Adds a task to a day on the board, or to the unscheduled tray when date is null or omitted.',
    inputSchema: z.object({
      title: z.string().min(1),
      date: dateKey.nullable().optional(),
      minutes: z.number().int().min(0).max(1440).optional().describe('How long it takes.'),
      priority: priority.optional(),
      course: z.string().optional().describe('Class or project tag.'),
      notes: z.string().optional(),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { task, changes } = planner.addTask(state, args);
    await writeItems(env, token, plannerId, changes);
    return { added: { id: task.id, title: task.title, date: task.date } };
  }));

  server.registerTool('update_task', {
    title: 'Update task',
    description: 'Edits a task: rename it, move it to another day (null = unscheduled tray), change its time, priority, class or notes, or tick it done / not done.',
    inputSchema: z.object({
      id: z.string(),
      title: z.string().optional(),
      date: dateKey.nullable().optional(),
      minutes: z.number().int().min(0).max(1440).optional(),
      priority: priority.optional(),
      course: z.string().optional(),
      notes: z.string().optional(),
      done: z.boolean().optional(),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { id, ...patch } = args;
    const { task, changes } = planner.updateTask(state, id, patch);
    await writeItems(env, token, plannerId, changes);
    return { updated: { id: task.id, title: task.title, date: task.date, done: task.done } };
  }));

  server.registerTool('set_recurring_done', {
    title: 'Tick off a routine',
    description: 'Marks one day\'s occurrence of a recurring routine done (or not done). The id is the routine occurrence id from get_schedule, "<ruleId>|<YYYY-MM-DD>".',
    inputSchema: z.object({
      id: z.string().regex(/^[^|]+\|\d{4}-\d{2}-\d{2}$/, '<ruleId>|<YYYY-MM-DD>'),
      done: z.boolean().optional().describe('Defaults to true.'),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const [ruleId, date] = args.id.split('|');
    const done = args.done !== false;
    const { changes } = planner.setRoutineDone(state, ruleId, date, done);
    await writeItems(env, token, plannerId, changes);
    return { id: args.id, done };
  }));

  server.registerTool('move_tasks', {
    title: 'Move tasks',
    description: 'Moves several tasks to one day (null = unscheduled tray), after what is already there. With overdue: true, moves every unfinished task dated before today, like "Move to today" on the overdue banner.',
    inputSchema: z.object({
      ids: z.array(z.string()).optional(),
      overdue: z.boolean().optional().describe('Include all overdue unfinished tasks.'),
      date: dateKey.nullable().optional().describe('Defaults to today.'),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token, today }) => {
    const { state, plannerId } = await open(token);
    const ids = [...(args.ids || [])];
    if (args.overdue) {
      state.tasks.filter(t => t.date && !t.done && planner.taskEnd(t) < today)
        .sort((a, b) => a.date.localeCompare(b.date))
        .forEach(t => ids.push(t.id));
    }
    if (!ids.length) return { moved: [], note: args.overdue ? 'Nothing is overdue.' : 'No ids given.' };
    const date = args.date === undefined ? today : args.date;
    const { moved, changes } = planner.moveTasks(state, ids, date);
    await writeItems(env, token, plannerId, changes);
    return { date, moved: moved.map(t => ({ id: t.id, title: t.title })) };
  }));

  server.registerTool('delete_task', {
    title: 'Delete task',
    description: 'Deletes a task (including one homework work session; the rest of that plan stays). Cannot be undone from here. For a day of a routine, use skip_routine_day.',
    inputSchema: z.object({ id: z.string() }),
    annotations: DESTRUCTIVE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { task, changes } = planner.deleteTask(state, args.id);
    await writeItems(env, token, plannerId, changes);
    return { deleted: { id: task.id, title: task.title, date: task.date, ...(task.assignmentId ? { homeworkId: task.assignmentId } : {}) } };
  }));

  server.registerTool('clear_completed', {
    title: 'Clear finished tasks',
    description: 'Deletes finished tasks, like "Clear done" on the board: all of them, or with `before`, only those dated before that day. Cannot be undone from here.',
    inputSchema: z.object({ before: dateKey.optional() }),
    annotations: DESTRUCTIVE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { removed, changes } = planner.clearCompleted(state, args.before);
    await writeItems(env, token, plannerId, changes);
    return { cleared: removed.length };
  }));

  // ── Recurring ─────────────────────────────────────────────────────────────

  server.registerTool('add_recurring', {
    title: 'Add a recurring task',
    description: 'Creates a repeating task (a routine) that shows on every matching day of the board: daily, on chosen weekdays every N weeks, every N days, on a day of the month, or on the nth weekday of the month. Returns it in plain English with its next dates; check those match what the user asked.',
    inputSchema: z.object(ruleShape),
    annotations: WRITE,
  }, tool(async ({ args, token, today }) => {
    const { state, plannerId } = await open(token);
    const { rule, changes } = planner.addRule(state, ruleFields(args), today);
    await writeItems(env, token, plannerId, changes);
    return { today, added: rule };
  }));

  server.registerTool('update_recurring', {
    title: 'Update a recurring task',
    description: 'Edits a routine for every day it happens: title, cadence, dates, time, class, notes, or active: false to pause it (true resumes). Days already ticked or skipped stay as they are. To change only one day, use edit_routine_day.',
    inputSchema: z.object({
      id: z.string(),
      ...Object.fromEntries(Object.entries(ruleShape).map(([k, v]) => [k, v.optional()])),
      active: z.boolean().optional(),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token, today }) => {
    const { state, plannerId } = await open(token);
    const { id, ...rest } = args;
    const { rule, changes } = planner.updateRule(state, id, ruleFields(rest), today);
    await writeItems(env, token, plannerId, changes);
    return { today, updated: rule };
  }));

  server.registerTool('delete_recurring', {
    title: 'Delete a recurring task',
    description: 'Deletes a routine from every day, with its ticks and skips. Days already turned into one-off tasks with edit_routine_day stay. To stop it for a while instead, update_recurring with active: false; to end it from a date, set end. Cannot be undone from here.',
    inputSchema: z.object({ id: z.string() }),
    annotations: DESTRUCTIVE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { rule, changes } = planner.deleteRule(state, args.id);
    await writeItems(env, token, plannerId, changes);
    return { deleted: { id: rule.id, title: rule.title } };
  }));

  server.registerTool('skip_routine_day', {
    title: 'Skip a routine for one day',
    description: 'Takes one day\'s occurrence of a routine off the board without touching the rest ("<ruleId>|<YYYY-MM-DD>" from get_schedule). skip: false puts a skipped day back.',
    inputSchema: z.object({
      id: occurrenceId,
      skip: z.boolean().optional().describe('Defaults to true.'),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const skip = args.skip !== false;
    const { changes } = planner.skipRoutineDay(state, args.id, skip);
    await writeItems(env, token, plannerId, changes);
    return { id: args.id, skipped: skip };
  }));

  server.registerTool('edit_routine_day', {
    title: 'Edit one day of a routine',
    description: 'Changes just one day of a routine, like "Save for this day only" in the app: that day becomes an ordinary task with the changes (a new date moves it), and the routine carries on unchanged everywhere else. Returns the new task\'s id.',
    inputSchema: z.object({
      id: occurrenceId,
      title: z.string().optional(),
      date: dateKey.nullable().optional().describe('Move it to this day (null = unscheduled tray).'),
      minutes: z.number().int().min(0).max(1440).optional(),
      priority: priority.optional(),
      course: z.string().optional(),
      notes: z.string().optional(),
      done: z.boolean().optional(),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { id, ...patch } = args;
    const { task, changes } = planner.editRoutineDay(state, id, patch);
    await writeItems(env, token, plannerId, changes);
    return { task: { id: task.id, title: task.title, date: task.date, done: task.done } };
  }));

  // ── Homework ──────────────────────────────────────────────────────────────

  server.registerTool('add_homework', {
    title: 'Add homework',
    description: 'Adds a homework assignment and, by default, plans work sessions for it on the board: "spread" splits the estimate across the days before it is due (the app\'s session planner), "day" puts it all on one day, "none" adds it without sessions.',
    inputSchema: z.object({
      title: z.string().min(1),
      course: z.string().optional(),
      due: dateKey.optional(),
      estimate_minutes: z.number().int().min(5).max(1440).optional(),
      priority: priority.optional(),
      notes: z.string().optional(),
      plan: z.enum(['spread', 'day', 'none']).optional().describe('Defaults to spread.'),
      day: dateKey.optional().describe('For plan "day": which day. Defaults to today.'),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token, today }) => {
    const { state, plannerId } = await open(token);
    const fields = { title: args.title, course: args.course, due: args.due, estMin: args.estimate_minutes, priority: args.priority, notes: args.notes };
    const { assignment, sessions, changes } = planner.addAssignment(state, fields, args.plan || 'spread', args.day, today);
    await writeItems(env, token, plannerId, changes);
    return { added: { id: assignment.id, title: assignment.title, due: assignment.due }, sessions: sessions.map(t => ({ date: t.date, minutes: t.minutes })) };
  }));

  server.registerTool('update_homework', {
    title: 'Update homework',
    description: 'Edits a homework assignment. Marking it done also finishes its open work sessions, as in the app.',
    inputSchema: z.object({
      id: z.string(),
      title: z.string().optional(),
      course: z.string().optional(),
      due: dateKey.nullable().optional(),
      estimate_minutes: z.number().int().min(0).max(1440).optional(),
      priority: priority.optional(),
      notes: z.string().optional(),
      done: z.boolean().optional(),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { id, estimate_minutes, ...rest } = args;
    const patch = { ...rest, ...(estimate_minutes !== undefined ? { estMin: estimate_minutes } : {}) };
    const { assignment, changes } = planner.updateAssignment(state, id, patch);
    await writeItems(env, token, plannerId, changes);
    return { updated: { id: assignment.id, title: assignment.title, due: assignment.due, done: assignment.done } };
  }));

  server.registerTool('replan_homework', {
    title: 'Replan homework',
    description: 'Replaces a homework assignment\'s work sessions with a fresh plan, like Replan in the app: optionally with a new estimate or due date first. Its old sessions are deleted, finished ones included. "none" just removes them.',
    inputSchema: z.object({
      id: z.string(),
      plan: z.enum(['spread', 'day', 'none']).optional().describe('Defaults to spread.'),
      day: dateKey.optional().describe('For plan "day". Defaults to today.'),
      estimate_minutes: z.number().int().min(5).max(1440).optional(),
      due: dateKey.nullable().optional(),
    }),
    annotations: DESTRUCTIVE,
  }, tool(async ({ args, token, today }) => {
    const { state, plannerId } = await open(token);
    const { assignment, sessions, removed, changes } = planner.replanAssignment(state, args.id, {
      plan: args.plan || 'spread', day: args.day, estMin: args.estimate_minutes, due: args.due,
    }, today);
    await writeItems(env, token, plannerId, changes);
    return {
      homework: { id: assignment.id, title: assignment.title, due: assignment.due },
      removedSessions: removed.length,
      sessions: sessions.map(t => ({ date: t.date, minutes: t.minutes })),
    };
  }));

  server.registerTool('delete_homework', {
    title: 'Delete homework',
    description: 'Deletes a homework assignment and every work session it put on the board. Cannot be undone from here. To just finish it, use update_homework with done: true.',
    inputSchema: z.object({ id: z.string() }),
    annotations: DESTRUCTIVE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { assignment, sessions, changes } = planner.deleteAssignment(state, args.id);
    await writeItems(env, token, plannerId, changes);
    return { deleted: { id: assignment.id, title: assignment.title }, sessionsDeleted: sessions.length };
  }));

  server.registerTool('plan_schoology_assignment', {
    title: 'Plan a Schoology assignment',
    description: 'Puts an ungraded Schoology assignment on the board, like the Plan button on the Grades page: homework linked to the Schoology item, plus work sessions spread before the due date or all on one day. Refuses if it is already planned; replan_homework replans it.',
    inputSchema: z.object({
      item: z.string().describe('The assignment id from get_upcoming_work, or words from its title.'),
      course: z.string().optional().describe('Narrows a title search to one class.'),
      plan: z.enum(['spread', 'day']).optional().describe('Defaults to spread.'),
      day: dateKey.optional().describe('For plan "day".'),
      minutes: z.number().int().min(5).max(1440).optional().describe('Total time it needs. Defaults from its points (30m / 1h / 2h).'),
      priority: priority.optional(),
    }),
    annotations: { ...WRITE, openWorldHint: true },
  }, tool(async ({ args, token, today }) => {
    const { state, plannerId, userDoc } = await open(token);
    const data = await loadGrades(env, token, props.uid, userDoc);
    const { section, item } = findItem(data, { course: args.course, item: args.item });
    const { assignment, sessions, changes } = planner.planSchoologyItem(state, {
      section, item, plan: args.plan || 'spread', day: args.day, minutes: args.minutes, priority: args.priority,
    }, today);
    await writeItems(env, token, plannerId, changes);
    return {
      planned: { homeworkId: assignment.id, title: assignment.title, course: section.course, due: assignment.due },
      sessions: sessions.map(t => ({ date: t.date, minutes: t.minutes })),
    };
  }));

  // ── Settings ──────────────────────────────────────────────────────────────

  server.registerTool('update_settings', {
    title: 'Update planner settings',
    description: 'Changes planner settings, as on the Settings page. Only the ones given change.',
    inputSchema: z.object({
      week_start: z.enum(['sunday', 'monday']).optional(),
      carry_over: z.boolean().optional().describe('Show unfinished past tasks in the overdue banner.'),
      show_done_last: z.boolean().optional().describe('Sink finished tasks to the bottom of their day.'),
      show_holidays: z.boolean().optional(),
      default_session_minutes: z.number().int().min(5).max(240).optional().describe('Length of one homework work session.'),
    }),
    annotations: WRITE,
  }, tool(async ({ args, token }) => {
    const { state, plannerId } = await open(token);
    const { settings, changes } = planner.updateSettings(state, {
      weekStart: args.week_start === undefined ? undefined : (args.week_start === 'monday' ? 1 : 0),
      carryOver: args.carry_over,
      showDoneLast: args.show_done_last,
      showHolidays: args.show_holidays,
      defaultSessionMin: args.default_session_minutes,
    });
    await writeItems(env, token, plannerId, changes);
    return settings;
  }));

  return server;
}
