// dates.js — every date in OpenPlan is a plain 'YYYY-MM-DD' key in the user's
// own timezone. Never `new Date(key)` without going through parseKey(): the
// bare Date constructor reads a bare ISO date as UTC midnight, which lands on
// the previous day for anyone west of Greenwich — that is how a planner ends up
// putting Monday's homework on Sunday.

export const DAY_NAMES  = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const DAY_SHORT  = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const DAY_MIN    = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
export const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

const MS_DAY = 86400000;

/** 'YYYY-MM-DD' for a Date, in local time. */
export function toKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** A local-midnight Date for a 'YYYY-MM-DD' key. */
export function parseKey(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function todayKey() { return toKey(new Date()); }

export function isValidKey(key) {
  return typeof key === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(key);
}

/** Key `n` days after `key` (n may be negative). */
export function addDays(key, n) {
  const d = parseKey(key);
  d.setDate(d.getDate() + n);
  return toKey(d);
}

export function addMonths(key, n) {
  const d = parseKey(key);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  // Clamp for short months: 31 Jan + 1 month is 28/29 Feb, not 3 March.
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return toKey(d);
}

/** Whole days from `a` to `b`. Positive when `b` is later. */
export function daysBetween(a, b) {
  return Math.round((parseKey(b) - parseKey(a)) / MS_DAY);
}

/** 0 = Sunday … 6 = Saturday. */
export function dow(key) { return parseKey(key).getDay(); }

/** The key that starts the week containing `key`, given a week-start weekday. */
export function startOfWeek(key, weekStart = 1) {
  const d = parseKey(key);
  const shift = (d.getDay() - weekStart + 7) % 7;
  d.setDate(d.getDate() - shift);
  return toKey(d);
}

/** The seven day keys of the week containing `key`. */
export function weekDays(key, weekStart = 1) {
  const first = startOfWeek(key, weekStart);
  return Array.from({ length: 7 }, (_, i) => addDays(first, i));
}

/** The first of the month containing `key`. */
export function startOfMonth(key) {
  const d = parseKey(key);
  return toKey(new Date(d.getFullYear(), d.getMonth(), 1));
}

export function daysInMonth(key) {
  const d = parseKey(key);
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
}

export function sameMonth(a, b) { return a.slice(0, 7) === b.slice(0, 7); }

/** Every day key the month grid shows: whole weeks, so the first row starts on
 *  the week-start weekday and the last row ends on its eve. The leading and
 *  trailing days belong to the neighbouring months and are rendered dimmed —
 *  a calendar with ragged ends is harder to read than one with a few greys. */
export function monthGridDays(key, weekStart = 1) {
  const first = startOfMonth(key);
  const gridStart = startOfWeek(first, weekStart);
  const total = daysBetween(gridStart, first) + daysInMonth(key);
  const rows = Math.ceil(total / 7);
  return Array.from({ length: rows * 7 }, (_, i) => addDays(gridStart, i));
}

/** Whole months from `a` to `b`, ignoring the day of the month. */
export function monthsBetween(a, b) {
  const x = parseKey(a), y = parseKey(b);
  return (y.getFullYear() - x.getFullYear()) * 12 + (y.getMonth() - x.getMonth());
}

/** Whole weeks from `a` to `b`, measured between the Mondays of their weeks.
 *
 *  Deliberately anchored to Monday rather than to the user's week-start
 *  setting: this is what decides whether a biweekly rule fires on a given week,
 *  and that answer must not change because someone switched their board to
 *  start on Sunday. The setting is a display choice; this is data.
 */
export function weeksBetween(a, b) {
  return Math.round((parseKey(startOfWeek(b, 1)) - parseKey(startOfWeek(a, 1))) / (MS_DAY * 7));
}

/** The date of the nth `weekday` in the month containing `key`, as a day key.
 *  `nth` is 1-4, or -1 for the last one. Returns null when the month has no
 *  such day — plenty of months have only four Mondays, and a "5th Monday" rule
 *  should skip those rather than silently landing somewhere else. */
export function nthWeekdayOfMonth(key, weekday, nth) {
  const d = parseKey(key);
  const year = d.getFullYear(), month = d.getMonth();
  const last = new Date(year, month + 1, 0).getDate();

  if (nth === -1) {
    const lastDow = new Date(year, month, last).getDay();
    return toKey(new Date(year, month, last - ((lastDow - weekday + 7) % 7)));
  }

  const firstDow = new Date(year, month, 1).getDay();
  const day = 1 + ((weekday - firstDow + 7) % 7) + (nth - 1) * 7;
  return day > last ? null : toKey(new Date(year, month, day));
}

/** "September 2026" */
export function monthTitle(key) {
  const d = parseKey(key);
  return `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`;
}

/** Weekday labels in the order the grid shows them. */
export function weekdayHeadings(weekStart = 1, labels = DAY_SHORT) {
  return Array.from({ length: 7 }, (_, i) => labels[(weekStart + i) % 7]);
}

/** "Mon 8" — the day-column heading. */
export function shortDayLabel(key) {
  const d = parseKey(key);
  return `${DAY_SHORT[d.getDay()]} ${d.getDate()}`;
}

/** "Mar 8" */
export function monthDayLabel(key) {
  const d = parseKey(key);
  return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`;
}

/** "Mar 8, 2026" */
export function longLabel(key) {
  const d = parseKey(key);
  return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

/** "Mar 3 – 9" / "Feb 26 – Mar 4" / "Dec 29, 2025 – Jan 4, 2026" */
export function rangeLabel(startKey, endKey) {
  const a = parseKey(startKey), b = parseKey(endKey);
  if (a.getFullYear() !== b.getFullYear()) {
    return `${MONTH_SHORT[a.getMonth()]} ${a.getDate()}, ${a.getFullYear()} – ${MONTH_SHORT[b.getMonth()]} ${b.getDate()}, ${b.getFullYear()}`;
  }
  if (a.getMonth() !== b.getMonth()) {
    return `${MONTH_SHORT[a.getMonth()]} ${a.getDate()} – ${MONTH_SHORT[b.getMonth()]} ${b.getDate()}`;
  }
  return `${MONTH_SHORT[a.getMonth()]} ${a.getDate()} – ${b.getDate()}`;
}

/** "Today" / "Tomorrow" / "Yesterday" / "in 4 days" / "5 days ago" / a date. */
export function relativeLabel(key, from = todayKey()) {
  const n = daysBetween(from, key);
  if (n === 0)  return 'Today';
  if (n === 1)  return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  if (n > 1 && n <= 6)   return DAY_NAMES[dow(key)];
  if (n < -1 && n >= -6) return `${-n} days ago`;
  return monthDayLabel(key);
}

/** "1h 30m" from a minute count. */
export function formatMinutes(min) {
  const m = Math.max(0, Math.round(Number(min) || 0));
  if (!m) return '';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}
