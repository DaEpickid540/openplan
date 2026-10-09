// grades.js — the Grades page: every class against the A cutoff, and the
// one question that matters for keeping a 4.0 — what do I need on the next
// thing to stay where I am?
//
// Classes are sorted by cushion, smallest first, because the class to worry
// about is the one closest to the line, not the one with the lowest number.
// The headline percentage is Schoology's own wherever it reports one; the
// model in gradecalc.js is only used for what Schoology cannot say (needed
// scores and what-ifs), and is nudged by the gap between the two so a what-if
// starts from the number you actually see in Schoology.

import * as store from './store.js';
import * as sgy from './schoology.js';
import * as calc from './gradecalc.js';
import { esc, el, toast, showModal, closeModal, confirmDialog } from './ui.js';
import { todayKey, toKey, addDays, daysBetween, relativeLabel, monthDayLabel, longLabel, formatMinutes } from './dates.js';
import { planSessions } from './homework.js';
import { drawChart } from './grade-charts.js';

// What-if scores per section, in memory only. They are a scratchpad, and a
// scratchpad that survives a reload is one you forget is not real.
const whatIfs = new Map();

// ── Derived numbers ──────────────────────────────────────────────────────────

/** The period picked from the chips, or null for "Current". */
function pickedPeriod(data) {
  const p = sgy.getPrefs().period;
  return p && data.periods.some(x => x.id === p) ? p : null;
}

/** A class's own current period: the one holding its most recently graded
 *  work, else the last one Schoology gives it a final grade in, else the one
 *  most of its posted work is filed under (a class with nothing graded yet).
 *
 *  Per class, not one for the whole page: Schoology files a semester class, a
 *  quarter class and a full-year class under different periods, and a single
 *  page-wide period shows only the classes that happen to share it — which
 *  is how every class but one came up empty. Ties (and items Schoology sends
 *  without a timestamp) go to the period listed later. */
function latestPeriod(section, data) {
  const order = new Map(data.periods.map((p, n) => [p.id, n]));
  let best = null, bestKey = [-1, -1];
  for (const i of section.items) {
    if (!i.graded || !i.periodId) continue;
    const key = [i.ts || 0, order.get(i.periodId) ?? -1];
    if (key[0] > bestKey[0] || (key[0] === bestKey[0] && key[1] > bestKey[1])) { best = i.periodId; bestKey = key; }
  }
  if (best) return best;
  const finals = data.periods.map(p => p.id).filter(id => section.final?.[id] != null && id !== 'final');
  if (finals.length) return finals[finals.length - 1];

  const counts = new Map();
  for (const i of section.items) if (i.periodId) counts.set(i.periodId, (counts.get(i.periodId) || 0) + 1);
  let top = null;
  for (const [id, n] of counts) if (!top || n > counts.get(top)) top = id;
  return top ?? (section.final?.final != null ? 'final' : null);
}

function periodFor(section, data) {
  return pickedPeriod(data) ?? latestPeriod(section, data);
}

function periodTitle(data, id) {
  return data.periods.find(p => p.id === id)?.title || '';
}

function hasPeriod(section, periodId) {
  if (!periodId) return false;
  return section.final?.[periodId] != null
    || section.items.some(i => i.graded && i.periodId === periodId);
}

/** Everything the page shows about one class in one period. */
function summarise(section, periodId) {
  const prefs = sgy.getPrefs();
  const model = calc.sectionPercent(section, periodId);
  const official = section.final?.[periodId] ?? null;
  const percent = official ?? model;
  // Calibrate only when the model is close: a big gap means Schoology is doing
  // something this model does not (period weighting, a manual override), and
  // shifting what-ifs by a gap that size would be inventing numbers.
  const offset = official != null && model != null && Math.abs(official - model) <= 5 ? official - model : 0;
  const letter = calc.letterFor(percent, prefs.scale, prefs.round);
  const cushion = calc.cushion(percent, prefs.scale, prefs.round);
  const excluded = prefs.excluded.includes(section.id);
  return { section, period: periodId, model, official, percent, offset, letter, cushion, excluded };
}

/** The score cutoff the model must hit for the displayed grade to be an A. */
function modelTarget(sum) {
  const prefs = sgy.getPrefs();
  return (prefs.round ? prefs.scale.A - 0.5 : prefs.scale.A) - sum.offset;
}

function upcoming(section, periodId) {
  return section.items
    .filter(i => !i.graded && (!i.periodId || i.periodId === periodId))
    .sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
}

/** The next ungraded item that carries real risk, for the class card. */
function nextRisk(sum) {
  const today = todayKey();
  const next = upcoming(sum.section, sum.period).find(i => !i.due || i.due >= today);
  if (!next) return null;
  return { item: next, need: calc.neededScore(sum.section, sum.period, next.id, modelTarget(sum)) };
}

function fmtPct(p, digits = 1) { return p == null ? '—' : `${p.toFixed(digits)}%`; }
function fmtNum(n) { return n == null ? '—' : String(Math.round(n * 100) / 100); }

function cushionBadge(c) {
  if (c == null) return '<span class="badge badge--neutral">No grade yet</span>';
  if (c < 0) return `<span class="badge badge--danger">${Math.abs(c).toFixed(1)} below A</span>`;
  if (c < 2) return `<span class="badge badge--warning">+${c.toFixed(1)} over A</span>`;
  return `<span class="badge badge--success">+${c.toFixed(1)} over A</span>`;
}

function needText(need, item) {
  switch (need.status) {
    case 'safe': return 'Safe even with a zero';
    case 'reachable': return `Need ${fmtNum(need.need)}/${fmtNum(item.max)} (${Math.round(100 * need.need / item.max)}%) to keep an A`;
    case 'out-of-reach': return `A full score only reaches ${fmtPct(need.atFull)} — not enough alone`;
    default: return '';
  }
}

/** Classes below the A line in the period showing, for the nav badge. */
export function belowACount() {
  const data = sgy.getData();
  if (!data) return 0;
  return data.sections
    .filter(s => !sgy.isHidden(s))
    .map(s => summarise(s, periodFor(s, data)))
    .filter(x => hasPeriod(x.section, x.period))
    .filter(x => !x.excluded && x.cushion != null && x.cushion < 0).length;
}

// ── Page render ──────────────────────────────────────────────────────────────

export function render() {
  const root = el('gradesPage');
  if (!root || !root.classList.contains('active')) return;

  sgy.refreshIfStale();
  const data = sgy.getData();
  const body = el('gradesBody');

  if (!sgy.isConfigured()) {
    el('gradesToolbar').hidden = true;
    // Until the account's saved key has been looked up, "connect Schoology"
    // would be a prompt to redo something that may already be done.
    if (sgy.credentialStatus() === 'unknown') {
      body.innerHTML = '<div class="empty-block"><span class="auth-spinner" aria-hidden="true"></span><div class="empty-block-sub">Checking your Schoology connection…</div></div>';
      return;
    }
    body.innerHTML = `
      <div class="empty-block">
        <i class="bi bi-mortarboard" aria-hidden="true"></i>
        <div class="empty-block-title">Connect Schoology</div>
        <div class="empty-block-sub">
          Add your Schoology API key and secret in Settings. You can make them at
          your district's Schoology site, under /api.
        </div>
        <button class="btn btn--primary" type="button" data-goto="settings">
          <i class="bi bi-gear" aria-hidden="true"></i> Open Settings
        </button>
      </div>`;
    body.querySelector('[data-goto]').addEventListener('click', () => { location.hash = 'settings'; });
    return;
  }

  el('gradesToolbar').hidden = false;
  renderToolbar(data);
  if (data && sgy.getPrefs().view === 'upcoming') { renderUpcoming(data, body); return; }

  if (!data) {
    body.innerHTML = sgy.isLoading()
      ? '<div class="empty-block"><span class="auth-spinner" aria-hidden="true"></span><div class="empty-block-sub">Loading your grades from Schoology…</div></div>'
      : `<div class="empty-block">
           <i class="bi bi-exclamation-triangle" aria-hidden="true"></i>
           <div class="empty-block-title">Could not load grades</div>
           <div class="empty-block-sub">${esc(sgy.getError() || 'Nothing loaded yet.')}</div>
           <button class="btn btn--primary" type="button" data-retry><i class="bi bi-arrow-clockwise" aria-hidden="true"></i> Try again</button>
         </div>`;
    body.querySelector('[data-retry]')?.addEventListener('click', () => sgy.refresh());
    return;
  }

  const picked = pickedPeriod(data);
  const hiddenByUser = data.sections.filter(s => sgy.isHidden(s)).length;
  const all = data.sections.filter(s => !sgy.isHidden(s)).map(s => summarise(s, periodFor(s, data)));
  const shown = all.filter(x => hasPeriod(x.section, x.period) || upcoming(x.section, x.period).length);
  const counted = shown.filter(x => !x.excluded && x.letter);
  const empty = all.length - shown.length;

  shown.sort((a, b) => {
    if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
    if (a.cushion == null) return 1;
    if (b.cushion == null) return -1;
    return a.cushion - b.cushion;
  });

  const err = sgy.getError();
  body.innerHTML = `
    ${err ? `<div class="grade-alert"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i> ${esc(err)}</div>` : ''}
    <div class="stat-row">${stats(counted, shown)}</div>
    ${shown.length ? `<div class="grade-list">${shown.map(x => card(x, picked ? '' : periodTitle(data, x.period))).join('')}</div>`
      : `<div class="empty-block"><i class="bi bi-inbox" aria-hidden="true"></i><div class="empty-block-title">${picked ? 'Nothing graded in this period' : 'Nothing graded yet'}</div></div>`}
    ${empty || hiddenByUser ? `<p class="empty-state grade-footnote">
      ${[
        empty ? `${empty} ${empty === 1 ? 'class has' : 'classes have'} ${picked ? 'nothing in this period' : 'no grades or graded work posted'}` : '',
        hiddenByUser ? `${hiddenByUser} hidden` : '',
      ].filter(Boolean).join(' · ')}
      · <button class="link-btn" type="button" data-manage>Manage classes</button></p>` : ''}`;

  body.querySelector('[data-manage]')?.addEventListener('click', openClassManager);

  body.querySelectorAll('[data-hide]').forEach(btn =>
    btn.addEventListener('click', (e) => {
      // The card behind the button opens the class; hiding it must not.
      e.stopPropagation();
      hideWithUndo(data.sections.find(s => s.id === btn.dataset.hide));
    }));

  body.querySelectorAll('[data-sec]').forEach(node => {
    const open = () => openClass(node.dataset.sec, node.dataset.period || null);
    node.addEventListener('click', open);
    node.addEventListener('keydown', (e) => {
      if (e.target !== node) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
}

function hideWithUndo(section) {
  if (!section) return;
  sgy.setHidden(section, true);
  toast(`Hid ${section.course}`, 'info', () => sgy.setHidden(section, false));
}

// ── Class manager ────────────────────────────────────────────────────────────

/** Every class Schoology knows about, with a switch each. Current classes
 *  first; past ones (recovered from grade history, hidden by default) below. */
function openClassManager() {
  const data = sgy.getData();
  if (!data) return;
  // Showing a class that was never fetched leaves it empty until the next
  // refresh, so closing the manager runs one if that happened.
  let needsRefresh = false;

  const row = (s) => `
    <label class="settings-row" style="cursor:pointer">
      <span>
        <span class="settings-label">${esc(s.course)}</span>
        ${s.section ? `<span class="settings-hint">${esc(s.section)}</span>` : ''}
      </span>
      <span class="toggle">
        <input type="checkbox" data-show="${esc(s.id)}" ${sgy.isHidden(s) ? '' : 'checked'}
               aria-label="Show ${esc(s.course)}" />
        <span class="toggle-track"><span class="toggle-thumb"></span></span>
      </span>
    </label>`;

  const byName = (a, b) => a.course.localeCompare(b.course);
  const current = data.sections.filter(s => !s.archived).sort(byName);
  const past = data.sections.filter(s => s.archived).sort(byName);

  const box = showModal({
    title: 'Classes',
    sub: 'Hidden classes are off this page, out of your GPA, and not loaded from Schoology.',
    body: `
      <div class="modal-body">
        <div>
          <div class="section-label">This year <span class="count-badge">${current.length}</span></div>
          <div class="grade-manage">${current.map(row).join('')}</div>
        </div>
        ${past.length ? `
        <div>
          <div class="section-label">Past classes <span class="count-badge">${past.length}</span></div>
          <p class="small-text muted-text" style="margin-bottom:6px">
            From your Schoology grade history. Hidden unless you switch one on.
          </p>
          <div class="grade-manage">${past.map(row).join('')}</div>
        </div>` : ''}
      </div>
      <div class="modal-actions">
        <button class="btn btn--primary" type="button" data-act="close">Done</button>
      </div>`,
    onClose: () => { if (needsRefresh) sgy.refresh(); },
  });

  box.querySelectorAll('[data-show]').forEach(input =>
    input.addEventListener('change', () => {
      const s = data.sections.find(x => x.id === input.dataset.show);
      if (!s) return;
      sgy.setHidden(s, !input.checked);
      if (input.checked && s.source === 'skipped') needsRefresh = true;
    }));
  box.querySelector('[data-act=close]').addEventListener('click', () => closeModal());
}

function renderToolbar(data) {
  const view = sgy.getPrefs().view === 'upcoming' ? 'upcoming' : 'classes';
  el('gradesView').querySelectorAll('[data-view]').forEach(c => {
    const on = c.dataset.view === view;
    c.classList.toggle('selected', on);
    c.setAttribute('aria-pressed', String(on));
  });

  const chips = el('gradePeriods');
  chips.hidden = view === 'upcoming';
  if (data?.periods?.length && view === 'classes') {
    const picked = pickedPeriod(data);
    // "Current" puts every class in its own latest period; a named period
    // lines them all up on that one instead.
    chips.innerHTML = `<button class="chip${picked ? '' : ' selected'}" type="button" data-period=""
        title="Each class in its own most recent grading period">Current</button>`
      + data.periods.map(p =>
        `<button class="chip${p.id === picked ? ' selected' : ''}" type="button" data-period="${esc(p.id)}">${esc(p.title)}</button>`).join('');
    chips.querySelectorAll('[data-period]').forEach(c =>
      c.addEventListener('click', () => sgy.setPrefs({ period: c.dataset.period || null })));
  } else {
    chips.innerHTML = '';
  }

  const loading = sgy.isLoading();
  const prog = sgy.getProgress();
  el('gradesUpdated').textContent = loading
    ? (prog ? `Reading class ${Math.min(prog.done + 1, prog.total)} of ${prog.total}…` : 'Updating…')
    : data?.fetchedAt ? `Updated ${agoLabel(data.fetchedAt)}` : '';
  const btn = el('gradesRefreshBtn');
  btn.disabled = loading;
  btn.querySelector('i').classList.toggle('spin', loading);
}

function agoLabel(ts) {
  const min = Math.round((Date.now() - ts) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return monthDayLabel(new Date(ts).toISOString().slice(0, 10));
}

function stats(counted, shown) {
  const gpa = calc.gpa(counted.map(x => x.letter));
  const atA = counted.filter(x => x.letter === 'A').length;
  const tight = counted.filter(x => x.cushion != null).sort((a, b) => a.cushion - b.cushion)[0];

  const today = todayKey();
  const dueSoon = shown.filter(x => !x.excluded)
    .flatMap(x => upcoming(x.section, x.period))
    .filter(i => i.due && daysBetween(today, i.due) >= 0 && daysBetween(today, i.due) <= 7).length;

  const perfect = counted.length && atA === counted.length;
  return `
    <div class="stat-tile ${perfect ? 'stat-tile--success' : 'stat-tile--danger'}">
      <div class="stat-value">${gpa == null ? '—' : gpa.toFixed(2)}</div><div class="stat-label">GPA (unweighted)</div>
    </div>
    <div class="stat-tile"><div class="stat-value">${atA}/${counted.length}</div><div class="stat-label">Classes at an A</div></div>
    <div class="stat-tile ${tight && tight.cushion < 2 ? 'stat-tile--danger' : ''}">
      <div class="stat-value">${tight ? `${tight.cushion >= 0 ? '+' : ''}${tight.cushion.toFixed(1)}` : '—'}</div>
      <div class="stat-label">Tightest${tight ? ` · ${esc(tight.section.course)}` : ' margin'}</div>
    </div>
    <div class="stat-tile stat-tile--accent"><div class="stat-value">${dueSoon}</div><div class="stat-label">Graded work due in 7 days</div></div>`;
}

function card(x, periodLabel) {
  const prefs = sgy.getPrefs();
  const s = x.section;
  const cls = ['grade-card'];
  if (x.excluded) cls.push('grade-card--off');
  else if (x.cushion != null && x.cushion < 0) cls.push('grade-card--below');
  else if (x.cushion != null && x.cushion < 2) cls.push('grade-card--close');
  else if (x.cushion != null) cls.push('grade-card--ok');

  // The bar runs 50–100 so the part of the range that matters gets the width.
  const pos = (p) => Math.max(0, Math.min(100, (p - 50) * 2));
  const risk = x.excluded ? null : nextRisk(x);
  const graded = s.items.filter(i => i.graded && i.periodId === x.period).length;

  const meta = [cushionBadge(x.cushion)];
  if (x.excluded) meta.push('<span class="badge badge--neutral">Not in GPA</span>');
  if (risk) {
    meta.push(`<span class="grade-next"><i class="bi bi-flag" aria-hidden="true"></i>
      ${esc(risk.item.title)}${risk.item.due ? ` · ${esc(relativeLabel(risk.item.due))}` : ''} —
      <strong>${esc(needText(risk.need, risk.item))}</strong></span>`);
  }

  return `
    <article class="${cls.join(' ')}" data-sec="${esc(s.id)}" data-period="${esc(x.period || '')}" tabindex="0" role="button"
             aria-label="${esc(s.course)}: ${esc(fmtPct(x.percent))}, open details">
      <div class="grade-card-main">
        <div class="grade-course">${esc(s.course)}</div>
        <div class="grade-sub">${esc([s.section, periodLabel, `${graded} graded`].filter(Boolean).join(' · '))}</div>
        <div class="grade-bar" aria-hidden="true">
          ${x.percent != null ? `<span class="grade-bar-fill" style="width:${pos(x.percent)}%"></span>` : ''}
          <span class="grade-bar-cut" style="left:${pos(prefs.scale.A)}%"></span>
        </div>
        <div class="hw-meta">${meta.join('')}</div>
      </div>
      <button class="icon-btn icon-btn--bare grade-hide" type="button" data-hide="${esc(s.id)}"
              aria-label="Hide ${esc(s.course)}" title="Hide this class">
        <i class="bi bi-eye-slash" aria-hidden="true"></i>
      </button>
      <div class="grade-figure">
        <span class="grade-letter">${esc(x.letter || '—')}</span>
        <span class="grade-pct">${esc(fmtPct(x.percent))}</span>
      </div>
    </article>`;
}

// ── Upcoming ─────────────────────────────────────────────────────────────────
//
// Everything posted and not graded yet, across every visible class, by due
// date, with what it needs to keep each class's A and whether it is on the
// planner yet. Past-due ungraded work is listed too, last: usually it is
// handed in and waiting on the teacher, but now and then it is missing, and
// that is the one case worth catching early.

function upcomingEntries(data) {
  const out = [];
  for (const s of data.sections) {
    if (sgy.isHidden(s)) continue;
    const sum = summarise(s, periodFor(s, data));
    for (const item of upcoming(s, sum.period)) {
      out.push({ sum, item, need: calc.neededScore(s, sum.period, item.id, modelTarget(sum)) });
    }
  }
  return out.sort((a, b) => (a.item.due || '9999').localeCompare(b.item.due || '9999'));
}

/** The planner assignment made from this Schoology item, if there is one. */
function linkedAssignment(itemId) {
  return store.getAssignments().find(a => a.schoologyId === itemId) || null;
}

function plannedBadge(itemId) {
  const a = linkedAssignment(itemId);
  if (!a) return '';
  if (a.done) return '<span class="badge badge--success"><i class="bi bi-check2" aria-hidden="true"></i> Done</span>';
  const sessions = store.sessionsFor(a.id);
  if (!sessions.length) return '<span class="badge badge--neutral">In Homework</span>';
  const done = sessions.filter(t => t.done).length;
  return `<span class="badge badge--success"><i class="bi bi-calendar2-check" aria-hidden="true"></i>
    On your board · ${done}/${sessions.length} ${sessions.length === 1 ? 'session' : 'sessions'}</span>`;
}

function renderUpcoming(data, body) {
  const today = todayKey();
  const entries = upcomingEntries(data);

  const groups = new Map();
  const push = (label, e) => { if (!groups.has(label)) groups.set(label, []); groups.get(label).push(e); };
  for (const e of entries) {
    const due = e.item.due;
    if (!due) push('No due date', e);
    else if (due < today) push('Past due, not graded yet', e);
    else {
      const n = daysBetween(today, due);
      push(n === 0 ? 'Due today' : n === 1 ? 'Due tomorrow' : n <= 7 ? 'This week' : 'Later', e);
    }
  }
  const order = ['Due today', 'Due tomorrow', 'This week', 'Later', 'No due date', 'Past due, not graded yet'];

  const soon = entries.filter(e => e.item.due && e.item.due >= today && daysBetween(today, e.item.due) <= 7);
  const unplanned = entries.filter(e => (!e.item.due || e.item.due >= today) && !linkedAssignment(e.item.id));
  const tough = entries.filter(e => (!e.item.due || e.item.due >= today)
    && (e.need.status === 'out-of-reach' || (e.need.status === 'reachable' && e.need.need / e.item.max >= 0.9)));

  const err = sgy.getError();
  body.innerHTML = `
    ${err ? `<div class="grade-alert"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i> ${esc(err)}</div>` : ''}
    <div class="stat-row">
      <div class="stat-tile stat-tile--accent"><div class="stat-value">${soon.length}</div><div class="stat-label">Due in 7 days</div></div>
      <div class="stat-tile"><div class="stat-value">${unplanned.length}</div><div class="stat-label">Not on your board</div></div>
      <div class="stat-tile ${tough.length ? 'stat-tile--danger' : ''}"><div class="stat-value">${tough.length}</div><div class="stat-label">Need 90%+ to keep an A</div></div>
    </div>
    ${entries.length ? order.filter(l => groups.has(l)).map(label => `
      <div class="hw-group">
        <div class="hw-group-head">
          <span class="hw-group-title">${esc(label)}</span>
          <span class="hw-group-rule"></span>
          <span class="count-badge">${groups.get(label).length}</span>
        </div>
        <div class="grade-rows">${groups.get(label).map(e => upcomingRow(e, today)).join('')}</div>
      </div>`).join('')
    : `<div class="empty-block">
        <i class="bi bi-cup-hot" aria-hidden="true"></i>
        <div class="empty-block-title">Nothing posted that has not been graded</div>
        <div class="empty-block-sub">New Schoology assignments show up here after a refresh.</div>
      </div>`}`;

  body.querySelectorAll('[data-plan]').forEach(btn => btn.addEventListener('click', () => {
    const [sid, iid] = btn.dataset.plan.split('|');
    const section = data.sections.find(s => s.id === sid);
    const item = section?.items.find(i => i.id === iid);
    if (item) openPlanner(section, item);
  }));
}

function upcomingRow({ sum, item, need }, today) {
  const s = sum.section;
  const linked = linkedAssignment(item.id);
  const title = item.url
    ? `<a href="${esc(item.url)}" target="_blank" rel="noopener">${esc(item.title)}</a>`
    : esc(item.title);
  // The full date only where the badge said a word ("Tomorrow", "Friday");
  // past a week the badge already is the date.
  const rel = item.due ? relativeLabel(item.due, today) : '';
  const full = item.due ? longLabel(item.due) : '';
  const when = item.due
    ? `<span class="badge ${item.due < today ? 'badge--warning' : daysBetween(today, item.due) <= 1 ? 'badge--danger' : 'badge--neutral'}">${esc(rel)}</span>
       ${full.startsWith(rel) ? '' : `<span>${esc(full)}</span>`}`
    : '';
  return `
    <div class="grade-row">
      <div class="grade-row-main">
        <div class="grade-row-title">${title}</div>
        <div class="hw-meta">
          <span class="badge badge--info">${esc(s.course)}</span>
          ${when}
          <span>${fmtNum(item.max)} pts</span>
          ${plannedBadge(item.id)}
        </div>
        ${item.due && item.due < today ? '' : `<div class="grade-need grade-need--${need.status}">${esc(needText(need, item))}</div>`}
      </div>
      <div class="grade-row-side">
        <button class="btn btn--xs${linked ? '' : ' btn--primary'}" type="button" data-plan="${esc(s.id)}|${esc(item.id)}">
          <i class="bi bi-calendar2-plus" aria-hidden="true"></i> ${linked ? 'Replan' : 'Plan'}
        </button>
      </div>
    </div>`;
}

/** A first guess at how long something takes, from what it is worth. Only a
 *  default — the field is right there to change. */
function defaultEstimate(max) {
  return max >= 80 ? 120 : max >= 40 ? 60 : 30;
}

/** Puts a Schoology item on the planner: as a homework assignment (so it is
 *  tracked, and ticks off with its sessions) plus work sessions on the board,
 *  either spread over the days before it is due or all on one chosen day.
 *  Planning the same item again replaces its sessions rather than adding a
 *  second assignment. `returnTo` reopens whatever the planner was opened from. */
function openPlanner(section, item, returnTo = null) {
  const today = todayKey();
  const existing = linkedAssignment(item.id);
  const due = item.due;
  const est = existing?.estMin || defaultEstimate(item.max || 0);
  const oneDayDefault = due && due > today ? addDays(due, -1) : today;
  const prefs = sgy.getPrefs();
  const data = sgy.getData();
  const sum = summarise(section, periodFor(section, data));
  const need = calc.neededScore(section, sum.period, item.id, modelTarget(sum));
  const highStakes = need.status === 'out-of-reach' || (need.status === 'reachable' && need.need / item.max >= 0.85);
  let mode = 'spread';

  const box = showModal({
    title: existing ? 'Replan on your board' : 'Plan on your board',
    sub: `${section.course} · ${item.title}`,
    onClose: () => returnTo?.(),
    body: `
      <div class="modal-body">
        <div class="hw-meta" style="margin-top:-6px">
          ${due ? `<span class="badge badge--neutral"><i class="bi bi-calendar-event" aria-hidden="true"></i> Due ${esc(longLabel(due))}</span>` : '<span class="badge badge--neutral">No due date</span>'}
          <span>${fmtNum(item.max)} pts</span>
          ${need.status !== 'unknown' ? `<span class="grade-need grade-need--${need.status}" style="margin:0">${esc(needText(need, item))}</span>` : ''}
        </div>
        <div class="chip-row" role="group" aria-label="How to schedule it">
          <button class="chip selected" type="button" data-mode="spread" aria-pressed="true">
            <i class="bi bi-distribute-horizontal" aria-hidden="true"></i> Spread it out
          </button>
          <button class="chip" type="button" data-mode="day" aria-pressed="false">
            <i class="bi bi-calendar-day" aria-hidden="true"></i> One day
          </button>
        </div>
        <div class="field-grid">
          <div class="field">
            <label class="field-label" for="plEst">Time it needs (min)</label>
            <input id="plEst" class="text-input" type="number" min="5" step="15" value="${esc(est)}" />
          </div>
          <div class="field" id="plDayField" hidden>
            <label class="field-label" for="plDay">Work on</label>
            <input id="plDay" class="text-input" type="date" value="${esc(oneDayDefault)}" />
          </div>
          <div class="field">
            <label class="field-label" for="plPriority">Priority</label>
            <select id="plPriority" class="select-input">
              <option value="low">Low</option>
              <option value="normal">Normal</option>
              <option value="high">High</option>
            </select>
          </div>
        </div>
        <p class="small-text muted-text" id="plPreview"></p>
      </div>
      <div class="modal-actions">
        <button class="btn btn--ghost" type="button" data-act="cancel">Cancel</button>
        <button class="btn btn--primary" type="button" data-act="save">${existing ? 'Replan' : 'Put it on my board'}</button>
      </div>`,
  });
  const $ = (q) => box.querySelector(q);
  $('#plPriority').value = existing?.priority || (highStakes ? 'high' : 'normal');

  const sessionsFor = () => {
    const minutes = Math.max(5, Number($('#plEst').value) || est);
    const base = { title: item.title, course: section.course, due, estMin: minutes, priority: $('#plPriority').value };
    if (mode === 'spread') return planSessions(base, store.getSettings());
    const day = $('#plDay').value || oneDayDefault;
    return [{ date: day, minutes, title: item.title, course: section.course, priority: base.priority }];
  };

  // The plan stated back before it is made, the same way the recurring editor
  // states a rule back: "3 sessions, Thu Oct 9 – Sat Oct 11" is checkable, a
  // form is not.
  const preview = () => {
    const plan = sessionsFor();
    const span = plan.length === 1
      ? longLabel(plan[0].date)
      : `${monthDayLabel(plan[0].date)} – ${monthDayLabel(plan[plan.length - 1].date)}`;
    const late = due && plan.some(p => p.date > due);
    $('#plPreview').textContent =
      `${plan.length} ${plan.length === 1 ? 'session' : 'sessions'} of about ${formatMinutes(plan[0].minutes)}, ${span}.`
      + (late ? ' That is after it is due.' : '');
  };

  box.querySelectorAll('[data-mode]').forEach(chip => chip.addEventListener('click', () => {
    mode = chip.dataset.mode;
    box.querySelectorAll('[data-mode]').forEach(c => {
      c.classList.toggle('selected', c === chip);
      c.setAttribute('aria-pressed', String(c === chip));
    });
    $('#plDayField').hidden = mode !== 'day';
    preview();
  }));
  ['#plEst', '#plDay', '#plPriority'].forEach(q => $(q).addEventListener('input', preview));

  $('[data-act=save]').addEventListener('click', () => {
    const plan = sessionsFor();
    const minutes = plan.reduce((t, p) => t + p.minutes, 0);
    const fields = { estMin: minutes, priority: $('#plPriority').value, due: due || null };

    let a = existing;
    const before = existing ? {
      fields: { estMin: existing.estMin, priority: existing.priority, due: existing.due },
      sessions: store.sessionsFor(existing.id).map(t => ({ title: t.title, date: t.date, minutes: t.minutes, course: t.course, priority: t.priority })),
    } : null;
    if (a) store.updateAssignment(a.id, fields);
    else a = store.addAssignment({ title: item.title, course: section.course, ...fields, schoologyId: item.id });
    store.replaceSessions(a.id, plan);

    const id = a.id;
    const span = plan.length === 1 ? relativeLabel(plan[0].date).toLowerCase()
      : `${monthDayLabel(plan[0].date)} – ${monthDayLabel(plan[plan.length - 1].date)}`;
    closeModal();
    toast(`Planned ${plan.length} ${plan.length === 1 ? 'session' : 'sessions'} (${span})`, 'success', () => {
      if (before) { store.updateAssignment(id, before.fields); store.replaceSessions(id, before.sessions); }
      else store.deleteAssignment(id);
    });
  });
  $('[data-act=cancel]').addEventListener('click', () => closeModal());
  document.activeElement?.blur();
  preview();
}

// ── Class detail ─────────────────────────────────────────────────────────────

function openClass(sectionId, periodId) {
  const data = sgy.getData();
  const section = data?.sections.find(s => s.id === sectionId);
  if (!section) return;
  const period = periodId ?? periodFor(section, data);
  const base = summarise(section, period);
  if (!whatIfs.has(section.id)) whatIfs.set(section.id, { extra: [] });
  const wi = whatIfs.get(section.id);
  const today = todayKey();

  const graded = section.items
    .filter(i => i.graded && i.periodId === period)
    .sort((a, b) => (b.due || '').localeCompare(a.due || '') || (b.ts || 0) - (a.ts || 0));
  const coming = upcoming(section, period);
  const catTitle = (id) => section.categories.find(c => c.id === id)?.title || '';

  const exceptionBadge = (i) =>
    i.exception === calc.EXCUSED ? '<span class="badge badge--neutral">Excused</span>'
    : i.exception === calc.MISSING ? '<span class="badge badge--danger">Missing · counts 0</span>'
    : i.exception === calc.INCOMPLETE ? '<span class="badge badge--warning">Incomplete · counts 0</span>' : '';

  const itemTitle = (i) => i.url
    ? `<a href="${esc(i.url)}" target="_blank" rel="noopener">${esc(i.title || 'Graded item')}</a>`
    : esc(i.title || 'Graded item');

  const scoreInput = (i, placeholder) => `
    <input class="text-input text-input--sm grade-wi" type="number" step="0.5" min="0"
           inputmode="decimal" data-wi="${esc(i.id)}" value="${esc(wi[i.id] ?? '')}"
           placeholder="${esc(placeholder)}" aria-label="What-if score for ${esc(i.title || 'item')}" />`;

  const box = showModal({
    title: section.course,
    sub: [section.section, periodTitle(data, period)].filter(Boolean).join(' · '),
    fullscreen: true,
    onClose: () => {
      document.querySelectorAll('.gc-host').forEach(h => h._chartObserver?.disconnect());
      render();
    },
    body: `
      <div class="modal-body">
        <div class="grade-summary" id="gdSummary"></div>
        ${base.official != null && base.model != null && Math.abs(base.official - base.model) > 0.05 ? `
          <p class="small-text muted-text">
            Schoology reports ${fmtPct(base.official, 2)}; OpenPlan's model of this gradebook gives ${fmtPct(base.model, 2)}.
            ${base.offset ? 'What-ifs are shifted by the difference so they start from Schoology’s number.'
              : 'The gap is too big to correct for, so treat what-ifs here as rough.'}
          </p>` : ''}

        <div class="grade-charts">
          <div>
            <div class="section-label">Your grade over time</div>
            <div class="gc-host" id="gdTrend"></div>
          </div>
          <div>
            <div class="section-label">Every graded item</div>
            <div class="gc-host" id="gdItems"></div>
          </div>
        </div>

        <div>
          <div class="section-label">Categories</div>
          <div class="grade-cats" id="gdCats"></div>
        </div>

        <div>
          <div class="section-label">Coming up <span class="count-badge">${coming.length}</span></div>
          ${coming.length ? `<div class="grade-rows">${coming.map(i => `
            <div class="grade-row">
              <div class="grade-row-main">
                <div class="grade-row-title">${itemTitle(i)}</div>
                <div class="hw-meta">
                  ${i.due ? `<span class="badge ${i.due < today ? 'badge--warning' : 'badge--neutral'}">${esc(relativeLabel(i.due, today))}</span>` : ''}
                  <span>${esc(catTitle(i.categoryId))}</span>
                  <span>${fmtNum(i.max)} pts</span>
                  ${plannedBadge(i.id)}
                </div>
                <div class="grade-need" data-need="${esc(i.id)}"></div>
              </div>
              <div class="grade-row-side">
                ${scoreInput(i, `/${fmtNum(i.max)}`)}
                <button class="btn btn--xs" type="button" data-plan-item="${esc(i.id)}">
                  <i class="bi bi-calendar2-plus" aria-hidden="true"></i> ${linkedAssignment(i.id) ? 'Replan' : 'Plan'}
                </button>
              </div>
            </div>`).join('')}</div>`
          : '<p class="small-text muted-text">Nothing posted that has not been graded.</p>'}
        </div>

        <div>
          <div class="section-label">Graded <span class="count-badge">${graded.length}</span></div>
          ${graded.length ? `<div class="grade-rows">${graded.map(i => `
            <div class="grade-row">
              <div class="grade-row-main">
                <div class="grade-row-title">${itemTitle(i)}</div>
                <div class="hw-meta">
                  <span>${esc(catTitle(i.categoryId))}</span>
                  ${i.due ? `<span>${esc(monthDayLabel(i.due))}</span>` : ''}
                  ${exceptionBadge(i)}
                </div>
                ${i.comment ? `<div class="hw-notes">${esc(i.comment)}</div>` : ''}
              </div>
              <div class="grade-row-side">
                <span class="grade-score">${i.score == null ? '—' : fmtNum(i.score)}/${fmtNum(i.max)}${i.score != null && i.max > 0 ? ` <span class="muted-text">${Math.round(100 * i.score / i.max)}%</span>` : ''}</span>
                ${scoreInput(i, 'what if')}
              </div>
            </div>`).join('')}</div>`
          : '<p class="small-text muted-text">Nothing graded in this period yet.</p>'}
        </div>

        <div>
          <div class="section-label">Something not posted yet</div>
          <div id="gdExtras"></div>
          <div class="grade-extra-form">
            <select class="select-input text-input--sm" id="gdExtraCat" aria-label="Category">
              ${section.categories.map(c => `<option value="${esc(c.id)}">${esc(c.title)}</option>`).join('')}
            </select>
            <input class="text-input text-input--sm" id="gdExtraScore" type="number" min="0" step="0.5" placeholder="Score" aria-label="Score" />
            <span class="muted-text">/</span>
            <input class="text-input text-input--sm" id="gdExtraMax" type="number" min="1" step="1" placeholder="Out of" aria-label="Out of" />
            <button class="btn btn--sm" type="button" id="gdExtraAdd"><i class="bi bi-plus-lg" aria-hidden="true"></i> Add</button>
          </div>
        </div>

        <label class="settings-row" style="cursor:pointer">
          <span>
            <span class="settings-label">Count toward GPA</span>
            <span class="settings-hint">Turn off for homeroom, clubs, or anything without credit.</span>
          </span>
          <span class="toggle">
            <input type="checkbox" id="gdCount" ${base.excluded ? '' : 'checked'} />
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
          </span>
        </label>
      </div>
      <div class="modal-actions">
        <button class="btn btn--ghost" type="button" id="gdHide"><i class="bi bi-eye-slash" aria-hidden="true"></i> Hide class</button>
        <button class="btn btn--ghost" type="button" id="gdReset">Clear what-ifs</button>
        <button class="btn btn--primary" type="button" data-act="close">Done</button>
      </div>`,
  });

  const $ = (q) => box.querySelector(q);

  /** Repaints the numbers only. Inputs are left alone so typing a what-if
   *  never loses focus or the cursor position. */
  const paint = () => {
    const prefs = sgy.getPrefs();
    const b = calc.breakdown(section, period, wi);
    const projected = b.percent == null ? null : b.percent + base.offset;
    const changed = Object.keys(wi).some(k => k !== 'extra' && wi[k] !== '' && wi[k] != null) || wi.extra.length;
    const letter = calc.letterFor(projected, prefs.scale, prefs.round);
    const cushion = calc.cushion(projected, prefs.scale, prefs.round);

    $('#gdSummary').innerHTML = `
      <div class="grade-summary-figure">
        <span class="grade-letter grade-letter--lg">${esc(letter || '—')}</span>
        <span class="grade-pct grade-pct--lg">${esc(fmtPct(projected, 2))}</span>
      </div>
      <div class="hw-meta">
        ${cushionBadge(cushion)}
        ${changed ? `<span class="badge badge--info">What-if · actual ${esc(fmtPct(base.percent, 2))}</span>` : ''}
        <span>${b.weighted ? 'Weighted categories' : 'Total points'}</span>
      </div>`;

    // Each category as a bar against the same A line as the class, so the
    // category dragging the grade down is the one that visibly falls short.
    const aLine = prefs.round ? prefs.scale.A - 0.5 : prefs.scale.A;
    $('#gdCats').innerHTML = b.rows.length ? b.rows.map(r => {
      const pct = r.fraction == null ? null : 100 * r.fraction;
      return `
      <div class="grade-cat">
        <span class="grade-cat-title">${esc(r.cat.title)}</span>
        <span class="muted-text">${b.weighted ? `${fmtNum(r.cat.weight)}%` : ''}${r.cat.drop ? ` · drops ${r.cat.drop}` : ''}</span>
        <span class="grade-cat-bar" aria-hidden="true">
          ${pct == null ? '' : `<span class="grade-cat-fill${pct < aLine ? ' grade-cat-fill--below' : ''}" style="width:${Math.min(100, pct)}%"></span>`}
          <span class="grade-cat-cut" style="left:${aLine}%"></span>
        </span>
        <span class="grade-cat-pct">${pct == null ? '—' : fmtPct(pct)}</span>
      </div>`;
    }).join('') : '<p class="small-text muted-text">No categories reported.</p>';

    const target = modelTarget(base);
    box.querySelectorAll('[data-need]').forEach(node => {
      const item = section.items.find(i => i.id === node.dataset.need);
      // The item's own what-if is what is being solved for, so leave it out.
      const { [item.id]: _own, ...others } = wi;
      const need = calc.neededScore(section, period, item.id, target, others);
      node.textContent = needText(need, item);
      node.className = `grade-need grade-need--${need.status}`;
    });

    $('#gdExtras').innerHTML = wi.extra.map((x, n) => `
      <div class="grade-extra">
        <span>${esc(catTitle(x.categoryId) || 'Category')}: ${fmtNum(x.score)}/${fmtNum(x.max)}</span>
        <button class="icon-btn icon-btn--bare" type="button" data-extra-del="${n}" aria-label="Remove"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
      </div>`).join('');
    $('#gdExtras').querySelectorAll('[data-extra-del]').forEach(btn =>
      btn.addEventListener('click', () => { wi.extra.splice(Number(btn.dataset.extraDel), 1); paint(); }));
  };

  box.querySelectorAll('[data-wi]').forEach(input =>
    input.addEventListener('input', () => {
      if (input.value === '') delete wi[input.dataset.wi];
      else wi[input.dataset.wi] = input.value;
      paint();
    }));

  $('#gdExtraAdd').addEventListener('click', () => {
    const score = Number($('#gdExtraScore').value);
    const max = Number($('#gdExtraMax').value);
    if (!(max > 0) || $('#gdExtraScore').value === '' || !(score >= 0)) { $('#gdExtraScore').focus(); return; }
    wi.extra.push({ categoryId: $('#gdExtraCat').value, score, max });
    $('#gdExtraScore').value = '';
    $('#gdExtraMax').value = '';
    paint();
  });

  $('#gdReset').addEventListener('click', () => {
    whatIfs.set(section.id, { extra: [] });
    closeModal();
    openClass(section.id, period);
  });

  $('#gdHide').addEventListener('click', () => {
    closeModal();
    hideWithUndo(section);
  });

  $('#gdCount').addEventListener('change', (e) => {
    const excluded = new Set(sgy.getPrefs().excluded);
    if (e.target.checked) excluded.delete(section.id); else excluded.add(section.id);
    sgy.setPrefs({ excluded: [...excluded] });
  });

  box.querySelectorAll('[data-plan-item]').forEach(btn =>
    btn.addEventListener('click', () => {
      const item = section.items.find(i => i.id === btn.dataset.planItem);
      if (item) openPlanner(section, item, () => openClass(section.id, period));
    }));

  $('[data-act=close]').addEventListener('click', () => closeModal());

  // The fullscreen modal focuses its first field, which here is a what-if box;
  // landing the cursor in a score nobody asked to change is not helpful.
  document.activeElement?.blur();
  paint();
  drawClassCharts(section, period, base, catTitle);
}

/** The two charts at the top of a class: the running grade after each graded
 *  item in date order, and every item's own score. Both show what actually
 *  happened — what-ifs move the numbers above, never the history. */
function drawClassCharts(section, period, base, catTitle) {
  const prefs = sgy.getPrefs();
  const aLine = prefs.round ? prefs.scale.A - 0.5 : prefs.scale.A;
  const when = (i) => i.due || (i.ts ? toKey(new Date(i.ts * 1000)) : '');
  const graded = section.items
    .filter(i => i.graded && i.periodId === period)
    .sort((a, b) => when(a).localeCompare(when(b)) || (a.ts || 0) - (b.ts || 0));

  // The running grade: the class recomputed with only the first k items, so
  // it shows the grade as it stood after each one — weights and all.
  const trend = [];
  graded.forEach((item, k) => {
    const pct = calc.sectionPercent({ ...section, items: graded.slice(0, k + 1) }, period);
    if (pct == null) return;
    const value = pct + base.offset;
    trend.push({
      value,
      label: when(item) ? monthDayLabel(when(item)) : '',
      detail: `<strong>${esc(fmtPct(value))}</strong> after<br>${esc(item.title || 'Graded item')}${when(item) ? `<br>${esc(monthDayLabel(when(item)))}` : ''}`,
    });
  });

  const scores = graded
    .filter(i => i.max > 0 && i.exception !== calc.EXCUSED && (i.score != null || i.exception))
    .map(i => {
      const score = i.score ?? 0;
      const value = (100 * score) / i.max;
      return {
        value,
        label: when(i) ? monthDayLabel(when(i)) : '',
        detail: `<strong>${esc(i.title || 'Graded item')}</strong><br>${esc([catTitle(i.categoryId), when(i) && monthDayLabel(when(i))].filter(Boolean).join(' · '))}<br>${fmtNum(score)}/${fmtNum(i.max)} · ${Math.round(value)}%${i.exception === calc.MISSING ? ' (missing)' : ''}`,
      };
    });

  drawChart(el('gdTrend'), {
    points: trend, kind: 'line', target: aLine, targetLabel: `A · ${fmtNum(prefs.scale.A)}%`,
    ariaLabel: `${section.course}: grade over time, now ${trend.length ? fmtPct(trend[trend.length - 1].value) : 'no grade'}`,
  });
  drawChart(el('gdItems'), {
    points: scores, kind: 'dots', target: aLine, targetLabel: `A · ${fmtNum(prefs.scale.A)}%`,
    ariaLabel: `${section.course}: ${scores.length} graded items, as percentages`,
  });
}

// ── Scale editor ─────────────────────────────────────────────────────────────

function openScaleEditor() {
  const prefs = sgy.getPrefs();
  const box = showModal({
    title: 'Grading scale',
    sub: 'Where each letter starts at your school. A 4.0 means every class at or above the A line.',
    body: `
      <div class="modal-body">
        <div class="field-grid">
          ${['A', 'B', 'C', 'D'].map(l => `
            <div class="field">
              <label class="field-label" for="gsc${l}">${l} starts at (%)</label>
              <input id="gsc${l}" class="text-input" type="number" min="0" max="100" step="0.5" value="${esc(prefs.scale[l])}" />
            </div>`).join('')}
        </div>
        <label class="settings-row" style="border:none;padding:0;cursor:pointer">
          <span>
            <span class="settings-label">Round to the nearest percent</span>
            <span class="settings-hint">On if 89.5% counts as an A. Leave off if unsure — it is the safer reading.</span>
          </span>
          <span class="toggle">
            <input type="checkbox" id="gscRound" ${prefs.round ? 'checked' : ''} />
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
          </span>
        </label>
      </div>
      <div class="modal-actions">
        <button class="btn btn--ghost" type="button" data-act="reset">Reset to 90/80/70/60</button>
        <button class="btn btn--primary" type="button" data-act="save">Save</button>
      </div>`,
  });
  const $ = (q) => box.querySelector(q);

  $('[data-act=save]').addEventListener('click', () => {
    const scale = {};
    for (const l of ['A', 'B', 'C', 'D']) scale[l] = Number($(`#gsc${l}`).value);
    const ordered = scale.A > scale.B && scale.B > scale.C && scale.C > scale.D && scale.D >= 0 && scale.A <= 100;
    if (!ordered) { toast('Each letter has to start below the one above it.', 'danger'); return; }
    sgy.setPrefs({ scale, round: $('#gscRound').checked });
    closeModal();
  });
  $('[data-act=reset]').addEventListener('click', () => {
    sgy.setPrefs({ scale: { ...calc.DEFAULT_SCALE }, round: false });
    closeModal();
  });
}

// ── Settings section ─────────────────────────────────────────────────────────

/** The Schoology block on the Settings page. It lives here rather than in
 *  settings.js for the same reason theme.js wires its own controls: the code
 *  that owns the data owns the form. */
export function renderGradesSettings() {
  const keyInput = el('setSgyKey');
  if (!keyInput) return;
  const saved = sgy.credentialStatus() === 'saved';
  if (document.activeElement !== keyInput) keyInput.value = sgy.getSavedKey();
  // The secret is never shown back, only whether one is saved.
  el('setSgySecret').placeholder = saved ? 'Saved — type a new one to replace it' : 'Consumer secret';
  el('sgyDisconnectBtn').hidden = !saved;
  el('sgyDiagBtn').hidden = !sgy.getData();

  const data = sgy.getData();
  const status = el('sgyStatus');
  if (sgy.credentialStatus() === 'unknown') status.textContent = 'Checking…';
  else if (!saved) status.textContent = 'Not connected.';
  else if (sgy.isLoading()) status.textContent = 'Checking…';
  else if (sgy.getError()) status.textContent = sgy.getError();
  else if (data) status.textContent = `Connected${data.user?.name ? ` as ${data.user.name}` : ''} · ${data.sections.length} sections · updated ${agoLabel(data.fetchedAt)}.`;
  else status.textContent = 'Saved — not loaded yet.';
}

/** The shape of the loaded grades, for a bug report: which classes, which
 *  periods, and how many items each. Course names are kept so the report can
 *  be read; scores, assignment titles and comments are not. */
function diagnostics(data) {
  return {
    fetchedAt: new Date(data.fetchedAt).toISOString(),
    meta: data.meta || null,
    picked: pickedPeriod(data),
    periods: data.periods,
    sections: data.sections.map(s => {
      const byPeriod = {};
      for (const i of s.items) {
        const k = i.periodId || '(none)';
        byPeriod[k] ||= { graded: 0, ungraded: 0, noTimestamp: 0, exceptions: 0, noCategory: 0 };
        const b = byPeriod[k];
        if (i.graded) b.graded++; else b.ungraded++;
        if (i.graded && !i.ts) b.noTimestamp++;
        if (i.exception) b.exceptions++;
        if (!i.categoryId || !s.categories.some(c => c.id === i.categoryId)) b.noCategory++;
      }
      return {
        course: s.course,
        source: s.source || null,
        ...(s.archived ? { archived: true } : {}),
        ...(sgy.isHidden(s) ? { hidden: true } : {}),
        ...(s.error ? { error: s.error } : {}),
        shownPeriod: periodFor(s, data),
        categories: s.categories.map(c => ({ weight: c.weight, calc: c.calc, drop: c.drop })),
        finalIn: Object.keys(s.final || {}).filter(k => s.final[k] != null),
        items: byPeriod,
      };
    }),
  };
}

export function initGradesPage() {
  el('gradesRefreshBtn').addEventListener('click', () => sgy.refresh());
  el('gradesScaleBtn').addEventListener('click', openScaleEditor);
  el('gradesClassesBtn').addEventListener('click', openClassManager);
  el('gradesView').querySelectorAll('[data-view]').forEach(c =>
    c.addEventListener('click', () => sgy.setPrefs({ view: c.dataset.view })));

  el('sgyConnectBtn').addEventListener('click', async () => {
    const key = el('setSgyKey').value.trim();
    const secret = el('setSgySecret').value.trim();
    if (!key) { el('setSgyKey').focus(); return; }
    if (!secret) { toast('Enter the secret too — it is not shown once saved.', 'danger'); el('setSgySecret').focus(); return; }

    const btn = el('sgyConnectBtn');
    btn.disabled = true;
    try {
      const ok = await sgy.saveCredentials(key, secret);
      el('setSgySecret').value = '';
      if (ok) toast('Schoology connected', 'success');
      else toast(sgy.getError() || 'Saved, but grades did not load', 'danger');
    } catch (err) {
      toast(`Could not save: ${err.code || err.message}`, 'danger');
    } finally {
      btn.disabled = false;
    }
  });

  el('sgyDiagBtn').addEventListener('click', async () => {
    const data = sgy.getData();
    if (!data) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(diagnostics(data), null, 1));
      toast('Diagnostics copied — no scores included', 'success');
    } catch {
      toast('Could not reach the clipboard', 'danger');
    }
  });

  el('sgyDisconnectBtn').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Disconnect Schoology?',
      message: 'Deletes the saved API key and secret from your account, and the grades cached on this device.',
      confirmLabel: 'Disconnect',
    });
    if (!ok) return;
    try {
      await sgy.disconnect();
      toast('Schoology disconnected', 'info');
    } catch (err) {
      toast(`Could not disconnect: ${err.code || err.message}`, 'danger');
    }
  });

  // The page itself is repainted by app.js, which also listens to grades so
  // the nav badge follows them; the Settings block is this module's to keep.
  sgy.subscribe(renderGradesSettings);
}
