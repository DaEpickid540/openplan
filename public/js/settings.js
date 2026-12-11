// settings.js — planner preferences and the data controls.
// The look-and-feel half of this page (brightness, accent, presets, button
// size) is wired by theme.js; this file owns the rest.

import * as store from './store.js';
import { el, toast, confirmDialog } from './ui.js';

export function render() {
  const page = el('settingsPage');
  if (!page || !page.classList.contains('active')) return;

  const s = store.getSettings();
  el('setWeekStart').value = String(s.weekStart);
  el('setCarryOver').checked = !!s.carryOver;
  el('setDoneLast').checked = !!s.showDoneLast;
  el('setHolidays').checked = !!s.showHolidays;
  el('setSessionLen').value = String(s.defaultSessionMin);

  const st = store.getState();
  el('dataSummary').textContent =
    `${st.tasks.length} tasks · ${st.assignments.length} assignments · ${st.rules.length} repeating`;
}

function download(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoking immediately can cancel the download in some browsers; one tick is
  // enough for the click to have been consumed.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** One section group at a time: the page was a single long scroll of six cards. */
function initSettingsTabs() {
  const tabs = [...document.querySelectorAll('.settings-tab')];
  const show = (name) => {
    tabs.forEach(t => {
      const on = t.dataset.tab === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('.settings-section[data-tab]').forEach(sec => { sec.hidden = sec.dataset.tab !== name; });
  };
  tabs.forEach(t => t.addEventListener('click', () => show(t.dataset.tab)));
  show('general');
}

export function initSettingsPage() {
  initSettingsTabs();
  el('setWeekStart').addEventListener('change', (e) =>
    store.setSetting('weekStart', Number(e.target.value)));

  el('setCarryOver').addEventListener('change', (e) =>
    store.setSetting('carryOver', e.target.checked));

  el('setDoneLast').addEventListener('change', (e) =>
    store.setSetting('showDoneLast', e.target.checked));

  el('setHolidays').addEventListener('change', (e) =>
    store.setSetting('showHolidays', e.target.checked));

  el('setSessionLen').addEventListener('change', (e) => {
    const v = Math.max(5, Math.min(240, Number(e.target.value) || 30));
    e.target.value = String(v);
    store.setSetting('defaultSessionMin', v);
  });

  el('exportBtn').addEventListener('click', () => {
    const stamp = new Date().toISOString().slice(0, 10);
    download(`openplan-${stamp}.json`, store.exportJSON());
    toast('Exported your planner', 'success');
  });

  el('importInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const ok = await confirmDialog({
      title: 'Replace everything?',
      message: `Importing “${file.name}” replaces the tasks, assignments and repeating tasks you have now. Export first if you want a copy.`,
      confirmLabel: 'Import',
    });
    // Clearing the input matters: picking the same file twice in a row fires
    // no change event otherwise, and the second import silently does nothing.
    e.target.value = '';
    if (!ok) return;

    const text = await file.text();
    const result = store.importJSON(text);
    if (result.ok) toast('Planner imported', 'success');
    else toast(result.error, 'danger');
  });

  el('clearBtn').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Delete everything?',
      message: 'Every task, assignment and repeating task is removed from this browser. This cannot be undone.',
      confirmLabel: 'Delete it all',
    });
    if (!ok) return;
    store.clearAll();
    toast('All planner data cleared', 'danger');
  });
}
