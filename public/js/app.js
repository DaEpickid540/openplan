// app.js — the shell: navigation, the render loop, and keyboard shortcuts.
//
// Every page exposes render(); the store notifies this file on any change and
// it re-renders whichever page is showing. Pages never re-render each other,
// which is why a task ticked on the board updates the homework session dots
// without either module knowing the other exists.

import * as store from './store.js';
import { initAuth } from './auth.js';
import { startSync, stopSync } from './sync.js';
import { initLinking, refreshLinking } from './link.js';
import { initTheme } from './theme.js';
import { el, toast, isModalOpen, closeModal } from './ui.js';
import { todayKey, longLabel, daysBetween } from './dates.js';

import * as week from './week.js';
import * as month from './month.js';
import { openDaySheet } from './day-sheet.js';
import { openNewTask } from './task-editor.js';
import * as homework from './homework.js';
import * as rules from './rules.js';
import * as settings from './settings.js';
import * as grades from './grades.js';
import * as sgy from './schoology.js';

const PAGES = {
  week:      { title: 'This Week',  render: week.render },
  month:     { title: 'Month',      render: month.render },
  homework:  { title: 'Homework',   render: homework.render },
  grades:    { title: 'Grades',     render: grades.render },
  recurring: { title: 'Recurring',  render: rules.render },
  settings:  { title: 'Settings',   render: settings.render },
};

let current = 'week';

function show(page) {
  if (!PAGES[page]) page = 'week';
  current = page;

  document.querySelectorAll('.page').forEach(p =>
    p.classList.toggle('active', p.id === `${page}Page`));

  document.querySelectorAll('[data-page]').forEach(btn => {
    const active = btn.dataset.page === page;
    btn.classList.toggle('active', active);
    if (btn.classList.contains('nav-item')) {
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
  });

  el('pageTitle').textContent = PAGES[page].title;
  location.hash = page;
  renderCurrent();
}

function renderCurrent() {
  PAGES[current].render();
  renderNavCounts();
}

/** The numbers worth carrying in the chrome: what is left today, how much
 *  homework is due soon, and how many classes are under the A line. Anything
 *  more turns the sidebar into a dashboard nobody reads. */
function renderNavCounts() {
  const today = todayKey();
  const openToday = store.tasksOn(today).filter(t => !t.done).length;
  const dueSoon = store.getAssignments()
    .filter(a => !a.done && a.due && daysBetween(today, a.due) <= 2)
    .length;

  const belowA = grades.belowACount();

  el('weekCount').textContent = openToday ? String(openToday) : '';
  el('hwCount').textContent = dueSoon ? String(dueSoon) : '';
  el('gradeCount').textContent = belowA ? String(belowA) : '';
  el('todayLabel').textContent = longLabel(today);
}

/** The sidebar has three states — open, collapsed to an icon rail, and closed
 *  outright — and the state is remembered.
 *
 *  Closed is reopened from the topbar, never from the sidebar itself: a control
 *  that hides its own only means of coming back is a one-way door. On phones the
 *  bottom nav takes over entirely and the whole thing is moot, which is why the
 *  menu button is hidden below the breakpoint. */
const SIDEBAR_KEY = 'openplan-sidebar';

function applySidebar(state) {
  const sidebar = el('sidebar');
  const collapseBtn = el('sidebarCollapseBtn');

  sidebar.classList.toggle('collapsed', state === 'collapsed');
  sidebar.classList.toggle('closed', state === 'closed');
  document.body.classList.toggle('sidebar-closed', state === 'closed');

  collapseBtn.setAttribute('aria-expanded', String(state === 'open'));
  collapseBtn.setAttribute('aria-label', state === 'collapsed' ? 'Expand sidebar' : 'Collapse sidebar to icons');

  try { localStorage.setItem(SIDEBAR_KEY, state); } catch { /* storage blocked: just don't remember it */ }
}

function sidebarState() {
  let saved = null;
  try { saved = localStorage.getItem(SIDEBAR_KEY); } catch { /* storage blocked */ }
  return ['open', 'collapsed', 'closed'].includes(saved) ? saved : 'open';
}

function initSidebar() {
  applySidebar(sidebarState());

  el('sidebarCollapseBtn').addEventListener('click', () =>
    applySidebar(sidebarState() === 'collapsed' ? 'open' : 'collapsed'));

  el('sidebarCloseBtn').addEventListener('click', () => applySidebar('closed'));

  el('sidebarOpenBtn').addEventListener('click', () => {
    applySidebar('open');
    // Focus follows the sidebar back in, so keyboard users are not left on a
    // button that just disappeared.
    el('sidebarCollapseBtn').focus();
  });
}

function initShell() {
  document.querySelectorAll('[data-page]').forEach(btn =>
    btn.addEventListener('click', () => show(btn.dataset.page)));

  initSidebar();

  window.addEventListener('hashchange', () => {
    const page = location.hash.replace('#', '');
    if (PAGES[page] && page !== current) show(page);
  });

  // A failed write is the one thing the store cannot recover from on its own.
  window.addEventListener('openplan:error', (e) => toast(e.detail, 'danger'));
}

/** Rebinds the store to whoever is signed in, then repaints.
 *
 *  Runs on sign-in AND sign-out, so the previous account's week is never left
 *  sitting in memory behind the gate. On sign-out the store falls back to the
 *  unscoped document, which is empty for anyone who has only ever signed in. */
function onUser(user) {
  store.useUser(user?.uid || null);
  // Grades are kept apart from the planner (they never sync or share), but
  // they follow the same account switch.
  sgy.useGradesUser(user?.uid || null);
  // Order matters: the store must be pointing at this account before the
  // listener can hand it a document, or the first snapshot lands in the
  // previous user's state.
  if (user) startSync(user.uid); else stopSync();
  refreshLinking(user);
  renderCurrent();
}

/** Sync state, shown as a dot in the topbar and a sentence in Settings. */
function initSyncStatus() {
  const dot = el('syncDot');
  const text = el('syncStatusText');

  const LABELS = {
    idle:    { cls: '', title: 'Not signed in', text: '—' },
    syncing: { cls: 'sync-dot--busy', title: 'Saving…', text: 'Saving…' },
    synced:  { cls: 'sync-dot--ok', title: 'Everything is saved', text: 'Everything is saved to your account.' },
    offline: { cls: 'sync-dot--offline', title: 'Offline — changes are queued', text: 'Offline. Changes are queued and will sync when you reconnect.' },
    error:   { cls: 'sync-dot--error', title: 'Sync problem', text: 'Sync problem.' },
  };

  window.addEventListener('openplan:sync', (e) => {
    const { status, detail } = e.detail;
    const label = LABELS[status] || LABELS.idle;
    if (dot) {
      dot.className = `sync-dot ${label.cls}`;
      dot.title = label.title;
      dot.setAttribute('aria-label', label.title);
    }
    if (text) text.textContent = status === 'error' && detail ? detail : label.text;
  });
}

/** Repaints when the date changes under an open tab.
 *
 *  Every page reads today when it renders, but nothing used to render at
 *  midnight, so a tab left open overnight kept yesterday highlighted until you
 *  happened to edit something. Checked on a timer and whenever the tab comes
 *  back (a phone resuming it, a laptop waking up), rather than with one
 *  setTimeout aimed at midnight: timers drift or stall across sleep. */
function initDayRollover() {
  let shown = todayKey();
  const check = () => {
    const now = todayKey();
    if (now === shown) return;
    const prev = shown;
    shown = now;
    week.onDayChange(prev, now);
    month.onDayChange(prev, now);
    renderCurrent();
  };
  setInterval(check, 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  window.addEventListener('focus', check);
  window.addEventListener('pageshow', check);
}

/** Shortcuts. Every one of them is skipped while a field has focus, so typing
 *  "new week plan" into a day column does not fire N, W and P. */
function initShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Nothing behind the gate is reachable, so nothing behind it is shortcuttable.
    if (!el('authGate').hidden) return;
    const tag = document.activeElement?.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      || document.activeElement?.isContentEditable;
    if (typing) return;

    if (e.key === 'Escape' && isModalOpen()) { closeModal(); return; }
    if (isModalOpen()) return;

    switch (e.key) {
      case '1': show('week'); break;
      case '2': show('month'); break;
      case '3': show('homework'); break;
      case '4': show('grades'); break;
      case '5': show('recurring'); break;
      case '6': show('settings'); break;
      case 't':
        if (current === 'week') week.goToday();
        else if (current === 'month') month.goThisMonth();
        break;
      case 'n': {
        e.preventDefault();
        if (current === 'homework') { homework.openAssignmentEditor(); break; }
        if (current === 'recurring') { rules.openRuleEditor(); break; }
        if (current === 'month') { openDaySheet(todayKey()); break; }
        // On the board, "new" means a task on today — or on the first day shown
        // when today is not in the week being viewed.
        const day = document.querySelector(`[data-add="${todayKey()}"]`)
                 || document.querySelector('[data-add]');
        openNewTask(day?.dataset.add || todayKey(), () => week.render());
        break;
      }
      case 'ArrowLeft':
        if (current === 'week') week.stepWeek(-1);
        else if (current === 'month') month.stepMonth(-1);
        break;
      case 'ArrowRight':
        if (current === 'week') week.stepWeek(1);
        else if (current === 'month') month.stepMonth(1);
        break;
      case '?': el('shortcutsBtn').click(); break;
      default: break;
    }
  });

  el('shortcutsBtn').addEventListener('click', () => {
    import('./ui.js').then(({ showModal }) => showModal({
      title: 'Keyboard shortcuts',
      body: `
        <div class="modal-body">
          <div class="settings-row"><span class="settings-label">Jump to a page</span><span><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> <kbd>4</kbd> <kbd>5</kbd> <kbd>6</kbd></span></div>
          <div class="settings-row"><span class="settings-label">Previous / next week or month</span><span><kbd>←</kbd> <kbd>→</kbd></span></div>
          <div class="settings-row"><span class="settings-label">Back to today</span><span><kbd>T</kbd></span></div>
          <div class="settings-row"><span class="settings-label">New item on this page</span><span><kbd>N</kbd></span></div>
          <div class="settings-row"><span class="settings-label">Tick / open a focused task</span><span><kbd>Space</kbd> <kbd>Enter</kbd></span></div>
          <div class="settings-row"><span class="settings-label">Save the open form</span><span><kbd>Enter</kbd> in the title</span></div>
          <div class="settings-row"><span class="settings-label">Close a form or sheet</span><span><kbd>Esc</kbd></span></div>
        </div>`,
    }));
  });
}

function boot() {
  store.init();
  initShell();
  initTheme();
  initSyncStatus();
  initLinking();
  initAuth(onUser);
  week.initWeekPage();
  month.initMonthPage();
  homework.initHomeworkPage();
  grades.initGradesPage();
  rules.initRecurringPage();
  settings.initSettingsPage();
  initShortcuts();
  initDayRollover();

  store.subscribe(renderCurrent);
  sgy.subscribe(renderCurrent);

  const startPage = location.hash.replace('#', '');
  show(PAGES[startPage] ? startPage : 'week');
}

boot();
