// gradecalc.js — the grade arithmetic behind the Grades page. Pure functions,
// no DOM and no storage, so the numbers can be checked on their own.
//
// The model follows Schoology's gradebook: items sit in categories; a
// category is either "points" (earned ÷ possible) or "percent" (every item
// counts the same however many points it is worth), and may drop its lowest
// N; a weighted section averages its categories by weight, renormalised over
// the categories that have anything graded yet, and an unweighted one is
// simply total points. Schoology's own figure is still shown wherever it gives
// one — this model exists for the questions Schoology cannot answer, like
// "what do I need on Friday's test".

export const EXCUSED = 1;
export const INCOMPLETE = 2;
export const MISSING = 3;

export const DEFAULT_SCALE = { A: 90, B: 80, C: 70, D: 60 };
const POINTS = { A: 4, B: 3, C: 2, D: 1, F: 0 };

/** The scored entries that count toward a section's grade in one period,
 *  with any what-if scores applied.
 *
 *  `whatIf` maps item id → hypothetical score and may carry `extra`, a list of
 *  made-up items ({ categoryId, score, max }) for work not posted yet.
 *  Incomplete and missing count as zero: assuming the worst is the only safe
 *  default for a page whose job is protecting a 4.0. */
export function countedEntries(section, periodId, whatIf = {}) {
  const out = [];
  for (const item of section.items) {
    if (periodId && item.periodId && item.periodId !== periodId) continue;

    const hyp = whatIf[item.id];
    let score;
    if (hyp !== undefined && hyp !== null && hyp !== '' && Number.isFinite(Number(hyp))) {
      score = Number(hyp);
    } else if (item.exception === EXCUSED) {
      continue;
    } else if (item.exception === INCOMPLETE || item.exception === MISSING) {
      score = 0;
    } else if (!item.graded || item.score == null) {
      continue;
    } else {
      score = item.score;
    }
    out.push({ id: item.id, categoryId: item.categoryId, score, max: Number(item.max) || 0 });
  }
  for (const [i, x] of (whatIf.extra || []).entries()) {
    if (!(Number(x.max) > 0) || !Number.isFinite(Number(x.score))) continue;
    out.push({ id: `extra-${i}`, categoryId: x.categoryId, score: Number(x.score), max: Number(x.max) });
  }
  return out;
}

/** One category's percentage (0–1), or null if nothing in it counts yet. */
export function categoryFraction(cat, entries) {
  let list = entries;
  // Drop-lowest only ever drops items with a real denominator, and never
  // drops a category down to nothing.
  if (cat?.drop > 0) {
    const scored = list.filter(e => e.max > 0).sort((a, b) => a.score / a.max - b.score / b.max);
    if (scored.length > cat.drop) {
      const dropped = new Set(scored.slice(0, cat.drop));
      list = list.filter(e => !dropped.has(e));
    }
  }
  if (cat?.calc === 'percent') {
    const scored = list.filter(e => e.max > 0);
    if (!scored.length) return null;
    return scored.reduce((s, e) => s + e.score / e.max, 0) / scored.length;
  }
  const max = list.reduce((s, e) => s + e.max, 0);
  if (!(max > 0)) return null;
  return list.reduce((s, e) => s + e.score, 0) / max;
}

export function isWeighted(section) {
  return section.categories.some(c => c.weight > 0);
}

/** Per-category breakdown plus the overall percentage (0–100, or null). */
export function breakdown(section, periodId, whatIf = {}) {
  const entries = countedEntries(section, periodId, whatIf);
  const weighted = isWeighted(section);

  const rows = section.categories.map(cat => {
    const mine = entries.filter(e => e.categoryId === cat.id);
    return { cat, count: mine.length, fraction: categoryFraction(cat, mine) };
  });

  let percent = null;
  if (weighted) {
    // Weights are renormalised over categories with something graded, which
    // is what the gradebook does early in a term when the final exam
    // category is still empty.
    const live = rows.filter(r => r.fraction != null && r.cat.weight > 0);
    const w = live.reduce((s, r) => s + r.cat.weight, 0);
    if (w > 0) percent = 100 * live.reduce((s, r) => s + r.cat.weight * r.fraction, 0) / w;
  } else {
    // Total points across the section, including anything filed under a
    // category the categories endpoint did not return.
    const max = entries.reduce((s, e) => s + e.max, 0);
    if (max > 0) percent = 100 * entries.reduce((s, e) => s + e.score, 0) / max;
  }
  return { percent, weighted, rows, entries };
}

export function sectionPercent(section, periodId, whatIf = {}) {
  return breakdown(section, periodId, whatIf).percent;
}

/** The score `itemId` needs for the section to finish at `target` percent.
 *
 *  Solved by bisection rather than algebra: with drop-lowest in play the
 *  grade is not linear in the score, but it is never decreasing, and that is
 *  all bisection needs.
 *
 *  Returns { need, max, status } where status is 'safe' (a zero still keeps
 *  the target), 'reachable', or 'out-of-reach' (a perfect score falls short),
 *  plus the grade at zero and at full marks. */
export function neededScore(section, periodId, itemId, target, whatIf = {}) {
  const item = section.items.find(i => i.id === itemId);
  const max = Number(item?.max) || 0;
  const at = (x) => sectionPercent(section, periodId ?? item?.periodId, { ...whatIf, [itemId]: x });

  const atZero = at(0);
  const atFull = at(max);
  if (atZero == null || atFull == null || !(max > 0)) return { need: null, max, status: 'unknown', atZero, atFull };
  if (atZero >= target) return { need: 0, max, status: 'safe', atZero, atFull };
  if (atFull < target) return { need: null, max, status: 'out-of-reach', atZero, atFull };

  let lo = 0, hi = max;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (at(mid) >= target) hi = mid; else lo = mid;
  }
  // Rounded up to the half point, because the honest answer to "what do I
  // need" is never a figure that falls a hair short.
  // The epsilon keeps bisection's last hair of overshoot (85.5000001) from
  // rounding an exact 85.5 up to 86.
  return { need: Math.min(max, Math.ceil(hi * 2 - 1e-6) / 2), max, status: 'reachable', atZero, atFull };
}

// ── Letters and GPA ──────────────────────────────────────────────────────────

export function letterFor(percent, scale = DEFAULT_SCALE, round = false) {
  if (percent == null) return null;
  const p = round ? Math.round(percent) : percent;
  if (p >= scale.A) return 'A';
  if (p >= scale.B) return 'B';
  if (p >= scale.C) return 'C';
  if (p >= scale.D) return 'D';
  return 'F';
}

export function gpaPoints(letter) { return letter ? POINTS[letter] : null; }

/** Unweighted GPA over the classes that have a grade, or null if none do. */
export function gpa(letters) {
  const pts = letters.map(gpaPoints).filter(p => p != null);
  return pts.length ? pts.reduce((s, p) => s + p, 0) / pts.length : null;
}

/** Percentage points above (positive) or below (negative) the A cutoff.
 *  With rounding on, 89.5 already counts as 90, so the cushion is measured
 *  from half a point lower. */
export function cushion(percent, scale = DEFAULT_SCALE, round = false) {
  if (percent == null) return null;
  return percent - (round ? scale.A - 0.5 : scale.A);
}
