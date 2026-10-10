// grade-model.js — how the Grades page reads a class: which period it is in,
// its headline percentage, how far it sits from the A line, and what is still
// to come. Pure (prefs are passed in), so the page and the MCP server give the
// same answer for the same data.

import * as calc from './gradecalc.js';

/** A class's own current period: the one holding its most recently graded
 *  work, else the last one Schoology gives it a final grade in, else the one
 *  most of its posted work is filed under (a class with nothing graded yet).
 *
 *  Per class, not one for the whole page: Schoology files a semester class, a
 *  quarter class and a full-year class under different periods, and a single
 *  page-wide period shows only the classes that happen to share it — which
 *  is how every class but one came up empty. Ties (and items Schoology sends
 *  without a timestamp) go to the period listed later. */
export function latestPeriod(section, periods) {
  const order = new Map(periods.map((p, n) => [p.id, n]));
  let best = null, bestKey = [-1, -1];
  for (const i of section.items) {
    if (!i.graded || !i.periodId) continue;
    const key = [i.ts || 0, order.get(i.periodId) ?? -1];
    if (key[0] > bestKey[0] || (key[0] === bestKey[0] && key[1] > bestKey[1])) { best = i.periodId; bestKey = key; }
  }
  if (best) return best;
  const finals = periods.map(p => p.id).filter(id => section.final?.[id] != null && id !== 'final');
  if (finals.length) return finals[finals.length - 1];

  const counts = new Map();
  for (const i of section.items) if (i.periodId) counts.set(i.periodId, (counts.get(i.periodId) || 0) + 1);
  let top = null;
  for (const [id, n] of counts) if (!top || n > counts.get(top)) top = id;
  return top ?? (section.final?.final != null ? 'final' : null);
}

export function hasPeriod(section, periodId) {
  if (!periodId) return false;
  return section.final?.[periodId] != null
    || section.items.some(i => i.graded && i.periodId === periodId);
}

/** Everything shown about one class in one period. `prefs` carries scale,
 *  round and excluded. */
export function summarise(section, periodId, prefs) {
  const model = calc.sectionPercent(section, periodId);
  const official = section.final?.[periodId] ?? null;
  const percent = official ?? model;
  // Calibrate only when the model is close: a big gap means Schoology is doing
  // something this model does not (period weighting, a manual override), and
  // shifting what-ifs by a gap that size would be inventing numbers.
  const offset = official != null && model != null && Math.abs(official - model) <= 5 ? official - model : 0;
  const letter = calc.letterFor(percent, prefs.scale, prefs.round);
  const cushion = calc.cushion(percent, prefs.scale, prefs.round);
  const excluded = (prefs.excluded || []).includes(section.id);
  return { section, period: periodId, model, official, percent, offset, letter, cushion, excluded };
}

/** The score cutoff the model must hit for the displayed grade to be an A. */
export function modelTarget(sum, prefs) {
  return (prefs.round ? prefs.scale.A - 0.5 : prefs.scale.A) - sum.offset;
}

/** Posted, not graded yet, in this period (or in none), by due date. */
export function upcoming(section, periodId) {
  return section.items
    .filter(i => !i.graded && (!i.periodId || i.periodId === periodId))
    .sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
}

export function fmtPct(p, digits = 1) { return p == null ? '—' : `${p.toFixed(digits)}%`; }
export function fmtNum(n) { return n == null ? '—' : String(Math.round(n * 100) / 100); }

export function needText(need, item) {
  switch (need.status) {
    case 'safe': return 'Safe even with a zero';
    case 'reachable': return `Need ${fmtNum(need.need)}/${fmtNum(item.max)} (${Math.round(100 * need.need / item.max)}%) to keep an A`;
    case 'out-of-reach': return `A full score only reaches ${fmtPct(need.atFull)} — not enough alone`;
    default: return '';
  }
}
