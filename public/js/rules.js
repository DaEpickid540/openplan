// rules.js — the Recurring page: repeat rules, and the editor behind them.
//
// A rule is a description of when something happens, not a pile of tasks. The
// board asks the rule what falls on a given day (see recurring.js), so editing
// "Practice piano" here changes every future day at once and leaves the days
// you already ticked off alone.

import * as store from './store.js';
import { describeRule, nextOccurrences } from './recurring.js';
import { esc, el, toast, showModal, closeModal, confirmDialog } from './ui.js';
import { todayKey, monthDayLabel, relativeLabel, formatMinutes, DAY_SHORT } from './dates.js';

export function render() {
  const root = el('recurringPage');
  if (!root || !root.classList.contains('active')) return;

  const rules = store.getRules();
  const list = el('ruleList');

  if (!rules.length) {
    list.innerHTML = `
      <div class="empty-block">
        <i class="bi bi-arrow-repeat" aria-hidden="true"></i>
        <div class="empty-block-title">No repeating tasks yet</div>
        <div class="empty-block-sub">Anything you do on a schedule — practice, chores, a standing study block — belongs here. It appears on every matching day without you adding it again.</div>
        <button class="btn btn--primary" type="button" id="ruleEmptyAdd"><i class="bi bi-plus-lg" aria-hidden="true"></i> New repeating task</button>
      </div>`;
    el('ruleEmptyAdd').addEventListener('click', () => openRuleEditor());
    return;
  }

  const today = todayKey();
  list.innerHTML = rules
    .slice()
    .sort((a, b) => Number(b.active !== false) - Number(a.active !== false) || a.title.localeCompare(b.title))
    .map(r => ruleCard(r, today))
    .join('');

  wire();
}

function ruleCard(rule, today) {
  const active = rule.active !== false;
  const next = active ? nextOccurrences(rule, today, 3) : [];
  const meta = [describeRule(rule)];
  if (rule.minutes) meta.push(formatMinutes(rule.minutes));
  if (rule.start) meta.push(`from ${monthDayLabel(rule.start)}`);
  if (rule.end)   meta.push(`until ${monthDayLabel(rule.end)}`);

  return `
    <article class="rule-card${active ? '' : ' rule-card--off'}" data-rule="${esc(rule.id)}">
      <div class="rule-main">
        <div class="row-wrap">
          <span class="rule-title">${esc(rule.title)}</span>
          ${rule.course ? `<span class="badge badge--info">${esc(rule.course)}</span>` : ''}
          ${rule.priority === 'high' ? '<span class="badge badge--danger">High</span>' : ''}
          ${active ? '' : '<span class="badge badge--neutral">Paused</span>'}
        </div>
        <div class="rule-desc">${esc(meta.join(' · '))}</div>
        ${next.length ? `<div class="rule-next">${next
          .map(d => `<span class="rule-next-pill">${esc(relativeLabel(d, today))}</span>`)
          .join('')}</div>`
        : (active ? '<div class="rule-desc">No upcoming days match this rule.</div>' : '')}
      </div>
      <div class="rule-actions">
        <label class="toggle" title="${active ? 'Pause' : 'Resume'}">
          <input type="checkbox" data-rule-active="${esc(rule.id)}" ${active ? 'checked' : ''} />
          <span class="toggle-track"><span class="toggle-thumb"></span></span>
        </label>
        <button class="btn btn--xs" type="button" data-rule-edit="${esc(rule.id)}">
          <i class="bi bi-pencil" aria-hidden="true"></i> Edit
        </button>
        <button class="btn btn--xs" type="button" data-rule-del="${esc(rule.id)}" aria-label="Delete rule">
          <i class="bi bi-trash3" aria-hidden="true"></i>
        </button>
      </div>
    </article>`;
}

function wire() {
  const root = el('recurringPage');
  const find = (id) => store.getRules().find(r => r.id === id);

  root.querySelectorAll('[data-rule-active]').forEach(input =>
    input.addEventListener('change', () =>
      store.updateRule(input.dataset.ruleActive, { active: input.checked })));

  root.querySelectorAll('[data-rule-edit]').forEach(b =>
    b.addEventListener('click', () => openRuleEditor(find(b.dataset.ruleEdit))));

  root.querySelectorAll('[data-rule-del]').forEach(b =>
    b.addEventListener('click', async () => {
      const rule = find(b.dataset.ruleDel);
      if (!rule) return;
      const ok = await confirmDialog({
        title: 'Delete this repeating task?',
        message: `“${rule.title}” will stop appearing on future days. Days you already ticked off keep their history.`,
      });
      if (!ok) return;
      store.deleteRule(rule.id);
      toast('Repeating task deleted', 'danger');
    }));
}

export function openRuleEditor(rule = null) {
  const isNew = !rule;
  const r = rule || {
    title: '', freq: 'weekly', days: [], interval: 2, dayOfMonth: new Date().getDate(),
    start: todayKey(), end: '', priority: 'normal', course: '', minutes: '', notes: '', active: true,
  };
  const courseList = store.courses();

  const box = showModal({
    title: isNew ? 'New repeating task' : 'Edit repeating task',
    sub: isNew ? 'It will show up on every matching day, ready to tick off.' : '',
    wide: true,
    body: `
      <div class="modal-body">
        <div class="field">
          <label class="field-label" for="reTitle">Task</label>
          <input id="reTitle" class="text-input" value="${esc(r.title)}" placeholder="Practice piano" autocomplete="off" />
        </div>

        <div class="field">
          <label class="field-label" for="reFreq">Repeats</label>
          <select id="reFreq" class="select-input">
            <option value="daily">Every day</option>
            <option value="weekly">Certain weekdays</option>
            <option value="interval">Every N days</option>
            <option value="monthly">Monthly, on a date</option>
          </select>
        </div>

        <div class="field" data-when="weekly">
          <span class="field-label">Days</span>
          <div class="dow-row" id="reDays">
            ${DAY_SHORT.map((d, i) => `
              <button class="dow-btn${(r.days || []).includes(i) ? ' selected' : ''}" type="button"
                      data-dow="${i}" aria-pressed="${(r.days || []).includes(i)}">${d}</button>`).join('')}
          </div>
        </div>

        <div class="field" data-when="interval">
          <label class="field-label" for="reInterval">Every how many days</label>
          <input id="reInterval" class="text-input" type="number" min="1" max="365" value="${r.interval || 2}" />
        </div>

        <div class="field" data-when="monthly">
          <label class="field-label" for="reDayOfMonth">Day of the month</label>
          <input id="reDayOfMonth" class="text-input" type="number" min="1" max="31" value="${r.dayOfMonth || 1}" />
        </div>

        <div class="field-grid">
          <div class="field">
            <label class="field-label" for="reStart">Starts</label>
            <input id="reStart" class="text-input" type="date" value="${esc(r.start || '')}" />
          </div>
          <div class="field">
            <label class="field-label" for="reEnd">Ends (optional)</label>
            <input id="reEnd" class="text-input" type="date" value="${esc(r.end || '')}" />
          </div>
        </div>

        <div class="field-grid">
          <div class="field">
            <label class="field-label" for="reCourse">Class / project</label>
            <input id="reCourse" class="text-input" list="ruleCourseOptions" value="${esc(r.course || '')}" placeholder="Optional" autocomplete="off" />
            <datalist id="ruleCourseOptions">${courseList.map(c => `<option value="${esc(c)}"></option>`).join('')}</datalist>
          </div>
          <div class="field">
            <label class="field-label" for="reMinutes">Time needed (min)</label>
            <input id="reMinutes" class="text-input" type="number" min="0" step="5" value="${r.minutes || ''}" placeholder="Optional" />
          </div>
        </div>

        <div class="field">
          <label class="field-label" for="rePriority">Priority</label>
          <select id="rePriority" class="select-input">
            <option value="low">Low</option>
            <option value="normal">Normal</option>
            <option value="high">High</option>
          </select>
        </div>

        <div class="field">
          <span class="field-label">Next few days</span>
          <div class="rule-next" id="rePreview"></div>
        </div>
      </div>
      <div class="modal-actions">
        <button class="btn btn--ghost" type="button" data-act="cancel">Cancel</button>
        <button class="btn btn--primary" type="button" data-act="save">${isNew ? 'Create' : 'Save'}</button>
      </div>`,
  });

  const $ = (s) => box.querySelector(s);
  $('#reFreq').value = r.freq || 'weekly';
  $('#rePriority').value = r.priority || 'normal';

  const selectedDays = () =>
    [...box.querySelectorAll('.dow-btn.selected')].map(b => Number(b.dataset.dow));

  const collect = () => ({
    title: $('#reTitle').value.trim() || 'Untitled',
    freq: $('#reFreq').value,
    days: selectedDays(),
    interval: Number($('#reInterval').value) || 2,
    dayOfMonth: Number($('#reDayOfMonth').value) || 1,
    start: $('#reStart').value || null,
    end: $('#reEnd').value || null,
    course: $('#reCourse').value.trim(),
    minutes: Number($('#reMinutes').value) || 0,
    priority: $('#rePriority').value,
    notes: r.notes || '',
    active: r.active !== false,
  });

  /** Only the fields the chosen frequency actually uses stay on screen — a
   *  "day of the month" box under "every weekday" is just something to get
   *  wrong. */
  const syncVisibility = () => {
    const freq = $('#reFreq').value;
    box.querySelectorAll('[data-when]').forEach(node => {
      node.hidden = node.dataset.when !== freq;
    });
    preview();
  };

  const preview = () => {
    const draft = collect();
    const days = nextOccurrences(draft, todayKey(), 4);
    $('#rePreview').innerHTML = days.length
      ? days.map(d => `<span class="rule-next-pill">${esc(relativeLabel(d))}</span>`).join('')
      : '<span class="rule-next-pill">Nothing matches — pick at least one day</span>';
  };

  box.querySelectorAll('.dow-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const on = btn.classList.toggle('selected');
      btn.setAttribute('aria-pressed', String(on));
      preview();
    });
  });

  ['#reFreq'].forEach(s => $(s).addEventListener('change', syncVisibility));
  ['#reInterval', '#reDayOfMonth', '#reStart', '#reEnd'].forEach(s =>
    $(s).addEventListener('input', preview));

  syncVisibility();

  const save = () => {
    const fields = collect();
    if (!$('#reTitle').value.trim()) { $('#reTitle').focus(); return; }
    if (isNew) { store.addRule(fields); toast('Repeating task created', 'success'); }
    else       { store.updateRule(rule.id, fields); toast('Repeating task updated', 'success'); }
    closeModal();
  };

  $('[data-act=save]').addEventListener('click', save);
  $('[data-act=cancel]').addEventListener('click', () => closeModal());
  $('#reTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
}

export function initRecurringPage() {
  el('ruleAddBtn').addEventListener('click', () => openRuleEditor());
}
