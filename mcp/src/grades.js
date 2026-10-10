// grades.js — Schoology grades for the MCP tools, read through the Schoology
// Worker over a service binding and summarised with the same model the Grades
// page uses (public/js/grade-model.js), so Claude and the page agree.
//
// Through the binding rather than in-process because of the free plan's 50
// subrequests per call: each class read is its own Worker invocation with its
// own allowance, and costs this one a single subrequest.

import { ToolError } from './firestore.js';
import * as calc from '../../public/js/gradecalc.js';
import { latestPeriod, hasPeriod, summarise, modelTarget, upcoming, needText, fmtPct } from '../../public/js/grade-model.js';

// Classes read at once: each costs Schoology three or four requests, and it
// allows 50 per 5 seconds. Three at a time was seen drawing 429s.
const CONCURRENCY = 2;
const CACHE_MS = 10 * 60 * 1000;

// uid → { at, data }. Grades move slowly and a conversation asks several
// questions in a row; one read serves them all. Per isolate only, never stored.
const cache = new Map();

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

/** The account's Schoology key, from its private user doc (Settings saved it). */
function credentialsFrom(userDoc) {
  const f = userDoc?.fields?.schoology?.mapValue?.fields;
  const key = f?.key?.stringValue, secret = f?.secret?.stringValue;
  if (!key || !secret) throw new ToolError('No Schoology key is saved. Add it in OpenPlan under Settings → Schoology.');
  return { key, secret };
}

/** Every current class, read class by class: the same document the Grades
 *  page builds. Past classes (recovered from grade history) are skipped. */
export async function loadGrades(env, token, uid, userDoc, { fresh = false } = {}) {
  const hit = cache.get(uid);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const cred = credentialsFrom(userDoc);
  const call = async (path, extra = {}) => {
    const res = await env.SCHOOLOGY.fetch(`https://schoology${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...cred, ...extra }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ToolError(body.error || `The Schoology service answered ${res.status}.`);
    return body;
  };

  const index = await call('/grades/sections');
  // This term's classes only: past ones and next semester's have nothing to
  // say about a 4.0 now, and reading them spends Schoology's rate limit.
  const current = index.sections.filter(s => !s.archived && s.current !== false);
  const sections = await pool(current, CONCURRENCY, async (s) => {
    try { return { ...s, ...(await call('/grades/section', { userId: index.user.id, sectionId: s.id, gradeSectionId: s.gradeSectionId })) }; }
    catch (err) { return { ...s, categories: [], final: {}, items: [], periods: [], source: 'error', error: err.message }; }
  });
  const failed = sections.filter(s => s.source === 'error');
  if (sections.length && failed.length === sections.length) throw new ToolError(failed[0].error);

  const titles = new Map();
  for (const s of sections) for (const p of s.periods || []) {
    if (!titles.has(p.id) || (!titles.get(p.id) && p.title)) titles.set(p.id, p.title);
  }
  const periods = [...titles].sort(([a], [b]) => Number(a === 'final') - Number(b === 'final'))
    .map(([id, title]) => ({ id, title: title || 'Grading period' }));

  const data = { fetchedAt: Date.now(), periods, sections, failed: failed.map(s => s.course) };
  cache.set(uid, { at: Date.now(), data });
  return data;
}

export function prefsFor(aCutoff) {
  const A = Number(aCutoff) || 90;
  return { scale: { A, B: A - 10, C: A - 20, D: A - 30 }, round: false, excluded: [] };
}

/** One class, as the page's card has it. */
function classSummary(data, section, prefs, today) {
  const period = latestPeriod(section, data.periods);
  const sum = summarise(section, period, prefs);
  const target = modelTarget(sum, prefs);
  const coming = upcoming(section, period).filter(i => !i.due || i.due >= today);
  return {
    sum,
    view: {
      course: section.course,
      ...(section.section ? { section: section.section } : {}),
      period: data.periods.find(p => p.id === period)?.title || null,
      grade: sum.percent == null ? null : Number(sum.percent.toFixed(2)),
      letter: sum.letter,
      cushion: sum.cushion == null ? null : Number(sum.cushion.toFixed(2)),
      ...(sum.official != null && sum.model != null && Math.abs(sum.official - sum.model) > 5
        ? { note: `Schoology reports ${fmtPct(sum.official)}, the local model ${fmtPct(sum.model)}; needed scores for this class are rough.` } : {}),
      gradedCount: section.items.filter(i => i.graded && i.periodId === period).length,
      ...(section.source === 'none' ? { gradesInSchoology: false } : {}),
      next: coming.slice(0, 3).map(i => ({
        title: i.title, due: i.due, points: i.max,
        need: needText(calc.neededScore(section, period, i.id, target), i),
      })),
    },
  };
}

function matchesCourse(section, course) {
  return !course || section.course.toLowerCase().includes(String(course).toLowerCase());
}

export function gradesReport(data, { course, aCutoff }, today) {
  const prefs = prefsFor(aCutoff);
  const classes = data.sections
    .filter(s => matchesCourse(s, course))
    .map(s => classSummary(data, s, prefs, today))
    .filter(c => hasPeriod(c.sum.section, c.sum.period) || c.view.next.length);
  if (course && !classes.length) throw new ToolError(`No current class matches "${course}".`);

  const letters = classes.map(c => c.sum.letter).filter(Boolean);
  // Classes Schoology answered for but holds no grades for. Said outright, so
  // Claude asks rather than guessing which of the two it is.
  // Only classes that are actually running — set up with categories or with
  // work posted. Next semester's sections and empty clubs have neither, and
  // listing them would bury the real ones.
  const noGrades = [...new Set(data.sections
    .filter(s => matchesCourse(s, course) && s.source === 'none' && (s.categories.length || s.items.length))
    .map(s => s.course))];
  return {
    aCutoff: prefs.scale.A,
    gpaUnweighted: letters.length ? Number(calc.gpa(letters).toFixed(2)) : null,
    classesAtA: `${letters.filter(l => l === 'A').length}/${letters.length}`,
    classes: classes
      .sort((a, b) => (a.sum.cushion ?? Infinity) - (b.sum.cushion ?? Infinity))
      .map(c => c.view),
    ...(noGrades.length ? {
      noGradesInSchoology: noGrades,
      noGradesNote: 'Schoology returned no grades for these classes: nothing graded yet, or not graded in Schoology. Ask the user before assuming either.',
    } : {}),
    ...(data.failed.length ? { couldNotRead: data.failed } : {}),
    updated: new Date(data.fetchedAt).toISOString(),
  };
}

/** Everything posted and not graded yet within `days`, with what each needs
 *  and whether it is already on the board. */
export function upcomingReport(data, state, { days, course, aCutoff }, today) {
  const prefs = prefsFor(aCutoff);
  const until = new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  const planned = new Map(state.assignments.filter(a => a.schoologyId).map(a => [a.schoologyId, a]));
  const out = [];
  for (const section of data.sections) {
    if (!matchesCourse(section, course)) continue;
    const period = latestPeriod(section, data.periods);
    const sum = summarise(section, period, prefs);
    const target = modelTarget(sum, prefs);
    for (const item of upcoming(section, period)) {
      if (item.due && (item.due < today || item.due > until)) continue;
      const a = planned.get(item.id);
      const sessions = a ? state.tasks.filter(t => t.assignmentId === a.id) : [];
      out.push({
        id: item.id,
        course: section.course,
        title: item.title,
        due: item.due,
        points: item.max,
        need: needText(calc.neededScore(section, period, item.id, target), item),
        onBoard: a ? (a.done ? 'done' : sessions.length ? `${sessions.filter(t => t.done).length}/${sessions.length} sessions done` : 'in homework, no sessions') : false,
      });
    }
  }
  return out.sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
}

/** Finds the Schoology item a plan request names, by id or by title words. */
export function findItem(data, { course, item }) {
  const q = String(item).toLowerCase();
  const hits = [];
  for (const section of data.sections) {
    if (!matchesCourse(section, course)) continue;
    for (const i of section.items) {
      if (i.graded) continue;
      if (i.id === String(item) || (i.title || '').toLowerCase().includes(q)) hits.push({ section, item: i });
    }
  }
  if (!hits.length) throw new ToolError(`No ungraded Schoology assignment matches "${item}"${course ? ` in ${course}` : ''}. get_upcoming_work lists them.`);
  if (hits.length > 1 && !hits.some(h => h.item.id === String(item))) {
    throw new ToolError(`"${item}" matches ${hits.length} assignments: ${hits.slice(0, 6).map(h => `${h.item.title} (${h.section.course}, id ${h.item.id})`).join('; ')}. Use the id.`);
  }
  return hits.find(h => h.item.id === String(item)) || hits[0];
}
