// load.js — how full a stretch of days is, as one blunt word.
//
// Pure and DOM-free on purpose: the week board shows it in its toolbar, and
// the connector (mcp/src/planner.js) imports this same file so Claude reports
// exactly the tier the app shows.
//
// The measure is open work per remaining day. A task without a time estimate
// counts as DEFAULT_MINUTES — a guess, but a list of twelve unestimated tasks
// is not an empty day, and counting them as zero would say it was.

export const DEFAULT_MINUTES = 25;

// Upper bounds in minutes of open work per day, lightest first.
export const LOAD_TIERS = [
  { level: 0, max: 0,        label: 'Empty schedule' },
  { level: 1, max: 30,       label: 'Light' },
  { level: 2, max: 60,       label: 'Manageable' },
  { level: 3, max: 100,      label: 'Busy' },
  { level: 4, max: 150,      label: 'Stacked' },
  { level: 5, max: Infinity, label: "You're fucked" },
];

/**
 * `openItems` — the unfinished tasks and routine days still ahead (each with
 * an optional `minutes`), each counted once however many days it spans.
 * `dayCount` — how many days they are spread over (today onwards).
 * Returns null when there are no days left to judge.
 */
export function classifyLoad(openItems, dayCount) {
  if (!dayCount) return null;
  const minutes = openItems.reduce((sum, t) => sum + (Number(t.minutes) || DEFAULT_MINUTES), 0);
  const perDay = minutes / dayCount;
  const tier = openItems.length
    ? LOAD_TIERS.find(t => t.level > 0 && perDay <= t.max)
    : LOAD_TIERS[0];
  return {
    level: tier.level,
    label: tier.label,
    openItems: openItems.length,
    minutes: Math.round(minutes),
    minutesPerDay: Math.round(perDay),
    days: dayCount,
  };
}
