// sessions.js — splitting an assignment into work sessions. Pure: no store, no
// DOM, and "today" is passed in, so the same planner runs in the browser and
// in the MCP server (which runs in UTC and has to be told what today is
// where you are).

import { todayKey, addDays, daysBetween, isValidKey } from './dates.js';

/** Splits an assignment into evenly spaced work sessions between `start`
 *  (today) and its due date. Returns [{ date, minutes, title, course, priority }].
 *
 *  Two rules do the real work here: sessions never land after the due date, and
 *  a plan is spread across the days that are LEFT, not the days it would ideally
 *  take. Adding an assignment the night before it is due should produce one
 *  session tonight, not four sessions in the past. */
export function planSessions(assignment, settings, start = todayKey()) {
  const due = isValidKey(assignment.due) ? assignment.due : null;
  const sessionMin = Number(settings?.defaultSessionMin) || 30;
  const total = Math.max(5, Number(assignment.estMin) || sessionMin);
  const chunk = Math.max(5, sessionMin);

  // No due date, or one already past: it is all happening today.
  if (!due || due <= start) {
    return [{ date: start, minutes: total, title: assignment.title, course: assignment.course, priority: assignment.priority }];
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
