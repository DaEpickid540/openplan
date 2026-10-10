// tools.js — the MCP server: what Claude can see and do in OpenPlan.
//
// Read tools fetch fresh on every call; write tools load the planner, change
// only the items they name, and commit those fields alone. There is no
// delete tool, by design.

import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { ToolError, idTokenFor, loadPlanner, writeItems } from './firestore.js';
import * as planner from './planner.js';
import { loadGrades, gradesReport, upcomingReport, findItem } from './grades.js';

/** 'YYYY-MM-DD' in the planner owner's time zone. Workers run in UTC, and a
 *  planner that thinks tomorrow starts at 8pm is worse than none. */
export function todayIn(tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }] });

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const priority = z.enum(['low', 'normal', 'high']);

export function buildServer(env, props) {
  const tz = env.TIMEZONE || 'America/New_York';

  const server = new McpServer(
    { name: 'openplan', title: 'OpenPlan', version: '1.0.0' },
    {
      instructions: [
        'OpenPlan is the user\'s week planner (tasks per day, homework with work sessions, recurring routines) with their Schoology grades.',
        `Dates are YYYY-MM-DD in ${tz}; every tool result that needs it states "today".`,
        'Task ids come from get_schedule, homework ids from list_homework. Routine occurrences have ids like "<ruleId>|<date>" and are ticked with set_recurring_done.',
        'Nothing can be deleted through this connector. To remove something, tell the user to do it in the app.',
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
    description: 'Days on the planner from start_date (default today): each day\'s tasks in board order, recurring routines, and holidays. When the range includes today, also the overdue unfinished tasks and the unscheduled tray.',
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
    description: 'Repeating routines, each described in plain English with its next three dates.',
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

  server.registerTool('plan_schoology_assignment', {
    title: 'Plan a Schoology assignment',
    description: 'Puts an ungraded Schoology assignment on the board, like the Plan button on the Grades page: homework linked to the Schoology item, plus work sessions spread before the due date or all on one day. Refuses if it is already planned (replanning would delete sessions; do that in the app).',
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

  return server;
}
