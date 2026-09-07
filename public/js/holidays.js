// holidays.js — which days are holidays, computed rather than fetched.
//
// Every entry below is a rule, not a date, so this works for any year the
// calendar can reach with no data file to keep current and no network call. An
// API would have meant a planner that cannot tell you it is Thanksgiving while
// the wifi is down, for a set of dates that has not changed in decades.
//
// These only ever LABEL a day. Nothing here clears a day, moves work off it, or
// touches a repeating rule: whether a holiday is a day off is a question about
// your life, not about the calendar, and the planner has no business guessing.
//
// Currently US holidays. Adding another country means one more table here and
// one more option on the setting — the machinery is not US-specific.

import { toKey, nthWeekdayOfMonth } from './dates.js';

/** Fixed date. */
const on = (month, day, name) => ({ name, resolve: (y) => toKey(new Date(y, month - 1, day)) });

/** Nth weekday of a month; nth of -1 is the last one. */
const nth = (month, weekday, n, name) => ({
  name,
  resolve: (y) => nthWeekdayOfMonth(toKey(new Date(y, month - 1, 1)), weekday, n),
});

const US = [
  on(1, 1, "New Year's Day"),
  nth(1, 1, 3, 'Martin Luther King Jr. Day'),
  on(2, 2, 'Groundhog Day'),
  on(2, 14, "Valentine's Day"),
  nth(2, 1, 3, "Presidents' Day"),
  on(3, 17, "St. Patrick's Day"),
  nth(5, 0, 2, "Mother's Day"),
  nth(5, 1, -1, 'Memorial Day'),
  on(6, 19, 'Juneteenth'),
  nth(6, 0, 3, "Father's Day"),
  on(7, 4, 'Independence Day'),
  nth(9, 1, 1, 'Labor Day'),
  nth(10, 1, 2, 'Indigenous Peoples’ Day'),
  on(10, 31, 'Halloween'),
  on(11, 11, 'Veterans Day'),
  nth(11, 4, 4, 'Thanksgiving'),
  on(12, 24, 'Christmas Eve'),
  on(12, 25, 'Christmas Day'),
  on(12, 31, "New Year's Eve"),
];

// Resolving a year walks ~19 rules; a month grid asks about 42 days and the
// board about 7, so without this the same year would be recomputed hundreds of
// times per render. Keyed by year, and it never needs invalidating because the
// rules do not change.
const cache = new Map();

function forYear(year) {
  if (cache.has(year)) return cache.get(year);
  const map = new Map();
  US.forEach(rule => {
    const key = rule.resolve(year);
    // nthWeekdayOfMonth returns null for a weekday a month does not have that
    // many of — impossible for anything above, but the guard keeps a future
    // "5th Monday" rule from writing an undefined key.
    if (key) map.set(key, rule.name);
  });
  cache.set(year, map);
  return map;
}

/** The holiday on `dateKey`, or null. */
export function holidayOn(dateKey) {
  if (!dateKey) return null;
  const year = Number(String(dateKey).slice(0, 4));
  if (!year) return null;
  return forYear(year).get(dateKey) || null;
}
