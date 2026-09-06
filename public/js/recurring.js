// recurring.js — turns repeat rules into the occurrences a day shows.
//
// Occurrences are NOT stored. A rule plus a date is enough to say whether the
// task exists that day, so the only thing written down is what you did to a
// particular occurrence (ticked it, or detached it into a one-off) — see
// store.ruleState. Materialising every occurrence instead would mean a planner
// that grows without bound and a "repeats daily" rule you can never edit,
// because yesterday's copies would already be frozen.

import * as store from './store.js';
import {
  parseKey, addDays, daysBetween, weeksBetween, monthsBetween, nthWeekdayOfMonth,
  dow, DAY_SHORT, DAY_NAMES,
} from './dates.js';

/** Does `rule` fire on `dateKey`? */
export function matchesRule(rule, dateKey) {
  if (!rule || rule.active === false) return false;
  if (rule.start && dateKey < rule.start) return false;
  if (rule.end && dateKey > rule.end) return false;

  switch (rule.freq) {
    case 'daily':
      return true;

    case 'weekly': {
      const days = rule.days || [];
      // An empty weekday list would otherwise mean "never", which reads as a
      // broken rule rather than a deliberate one; fall back to the weekday the
      // rule started on.
      const onDay = days.length
        ? days.includes(dow(dateKey))
        : (rule.start ? dow(dateKey) === dow(rule.start) : false);
      if (!onDay) return false;

      // Week interval: 1 is every week, 2 biweekly, 3 triweekly, and so on,
      // counted from the week the rule starts in. Rules written before this
      // existed have no weekEvery and fall through as every week.
      const every = Math.max(1, Number(rule.weekEvery) || 1);
      if (every === 1) return true;
      if (!rule.start) return true;
      return weeksBetween(rule.start, dateKey) % every === 0;
    }

    case 'nth': {
      // "The 2nd Tuesday", "the last Friday" — of every month, or every Nth.
      const target = nthWeekdayOfMonth(dateKey, Number(rule.nthDow) || 0, Number(rule.nth) || 1);
      if (target !== dateKey) return false;
      return monthAligned(rule, dateKey);
    }

    case 'interval': {
      // Counted from the start date, which store.addRule guarantees exists —
      // "every 3 days" is meaningless without a day to count from.
      const n = Math.max(1, Number(rule.interval) || 1);
      if (!rule.start) return false;
      const gap = daysBetween(rule.start, dateKey);
      return gap >= 0 && gap % n === 0;
    }

    case 'monthly': {
      const d = parseKey(dateKey);
      const want = Math.max(1, Math.min(31, Number(rule.dayOfMonth) || 1));
      const lastOfMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      // "The 31st" in a 30-day month falls on the last day rather than being
      // skipped — a monthly chore should not silently miss February.
      if (d.getDate() !== Math.min(want, lastOfMonth)) return false;
      return monthAligned(rule, dateKey);
    }

    default:
      return false;
  }
}

/** Month interval check shared by the two month-based frequencies: 1 is every
 *  month, 3 quarterly, 12 annually, counted from the rule's start month. */
function monthAligned(rule, dateKey) {
  const every = Math.max(1, Number(rule.monthEvery) || 1);
  if (every === 1 || !rule.start) return true;
  const gap = monthsBetween(rule.start, dateKey);
  return gap >= 0 && gap % every === 0;
}

/** A virtual task for one rule on one day, shaped like a stored task so the
 *  board can render both without caring which it has. */
function occurrence(rule, dateKey, index) {
  const st = store.ruleStateFor(rule.id, dateKey);
  return {
    id: `r:${rule.id}:${dateKey}`,
    virtual: true,
    ruleId: rule.id,
    title: rule.title,
    date: dateKey,
    done: st === 'done',
    doneAt: null,
    priority: rule.priority || 'normal',
    notes: rule.notes || '',
    minutes: rule.minutes || 0,
    course: rule.course || '',
    assignmentId: null,
    // Routine leads the day: it is the part you do not decide about each
    // morning, so it should not push the day's real work down the column.
    order: -1000 + index,
  };
}

/** Every recurring occurrence on `dateKey`, minus the ones detached or
 *  dismissed for that day. */
export function occurrencesOn(dateKey) {
  const out = [];
  store.getRules().forEach((rule, i) => {
    if (!matchesRule(rule, dateKey)) return;
    if (store.ruleStateFor(rule.id, dateKey) === 'skip') return;
    out.push(occurrence(rule, dateKey, i));
  });
  return out;
}

/** The next `count` dates a rule fires on, starting at `fromKey`.
 *  Bounded by a scan window so a rule that can never fire again (its end date
 *  has passed) returns quickly instead of walking the calendar forever. The
 *  window has to clear the longest cadence on offer — an annual rule needs
 *  three years to show three dates. */
export function nextOccurrences(rule, fromKey, count = 3, windowDays = 1200) {
  const out = [];
  let key = fromKey;
  for (let i = 0; i < windowDays && out.length < count; i++) {
    if (rule.end && key > rule.end) break;
    if (matchesRule(rule, key)) out.push(key);
    key = addDays(key, 1);
  }
  return out;
}

/** Plain English for any rule: "Every weekday", "Every other Mon, Wed",
 *  "Every 9 days", "The last Friday of every month", "Quarterly on the 15th". */
export function describeRule(rule) {
  switch (rule.freq) {
    case 'daily':
      return 'Every day';

    case 'weekly': {
      // An empty day list means "the weekday it started on" — matchesRule says
      // so, and the description has to agree or the two drift apart.
      let days = [...(rule.days || [])].sort((a, b) => a - b);
      if (!days.length && rule.start) days = [dow(rule.start)];
      if (!days.length) return 'Weekly';

      const every = Math.max(1, Number(rule.weekEvery) || 1);
      if (every === 1) return dayListLabel(days);

      // One day has an idiom worth using; more than one does not, and the
      // named sets ("Every weekday") only fit with "of".
      if (every === 2 && days.length === 1) return `Every other ${DAY_NAMES[days[0]]}`;

      const cadence = every === 2 ? 'every other week' : `every ${every}${ordinal(every)} week`;
      const which = dayListLabel(days);
      return ['Every day', 'Every weekday', 'Weekends'].includes(which)
        ? `${which} of ${cadence}`
        : `${capitalise(cadence)} on ${which}`;
    }

    case 'interval': {
      const n = Math.max(1, Number(rule.interval) || 1);
      if (n === 1) return 'Every day';
      if (n === 2) return 'Every other day';
      return `Every ${n} days`;
    }

    case 'nth': {
      const nth = Number(rule.nth) || 1;
      const name = DAY_NAMES[Number(rule.nthDow) || 0];
      const which = nth === -1 ? 'last' : `${nth}${ordinal(nth)}`;
      return `The ${which} ${name} of ${monthCadence(rule)}`;
    }

    case 'monthly': {
      const n = Math.max(1, Math.min(31, Number(rule.dayOfMonth) || 1));
      const every = Math.max(1, Number(rule.monthEvery) || 1);
      const day = `the ${n}${ordinal(n)}`;
      return every === 1 ? `Monthly on ${day}` : `${capitalise(monthCadence(rule))} on ${day}`;
    }

    default:
      return 'Repeats';
  }
}

function dayListLabel(days) {
  if (days.length === 1) return DAY_NAMES[days[0]];
  if (days.length === 7) return 'Every day';
  if (days.length === 5 && days.every(d => d >= 1 && d <= 5)) return 'Every weekday';
  if (days.length === 2 && days.includes(0) && days.includes(6)) return 'Weekends';
  return days.map(d => DAY_SHORT[d]).join(', ');
}

/** "every month" / "every other month" / "every quarter" / "every 5 months" */
function monthCadence(rule) {
  const every = Math.max(1, Number(rule.monthEvery) || 1);
  if (every === 1) return 'every month';
  if (every === 2) return 'every other month';
  if (every === 3) return 'every quarter';
  if (every === 12) return 'every year';
  return `every ${every} months`;
}

function capitalise(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function ordinal(n) {
  if (n % 100 >= 11 && n % 100 <= 13) return 'th';
  return { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
}

/** Turns one occurrence into a real, editable task and tells the rule to stop
 *  producing that day. This is what "edit just this one" means. */
export function detachOccurrence(ruleId, dateKey, patch = {}) {
  const rule = store.getRules().find(r => r.id === ruleId);
  if (!rule) return null;
  const wasDone = store.ruleStateFor(ruleId, dateKey) === 'done';
  store.setRuleState(ruleId, dateKey, 'skip');
  const task = store.addTask({
    title: rule.title,
    date: dateKey,
    priority: rule.priority,
    notes: rule.notes,
    minutes: rule.minutes,
    course: rule.course,
    ...patch,
  });
  if (wasDone) store.updateTask(task.id, { done: true, doneAt: Date.now() });
  return task;
}
