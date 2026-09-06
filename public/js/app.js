// app.js — the shell: navigation, the render loop, and keyboard shortcuts.
//
// Every page exposes render(); the store notifies this file on any change and
// it re-renders whichever page is showing. Pages never re-render each other,
// which is why a task ticked on the board updates the homework session dots
// without either module knowing the other exists.

import * as store from './store.js';
import { initTheme } from './theme.js';
import { el, toast, isModalOpen, closeModal } from './ui.js';
import { todayKey, longLabel, daysBetween } from './dates.js';

import * as week from './week.js';
import * as homework from './homework.js';
import * as rules from './rules.js';
import * as settings from './settings.js';

const PAGES = {
  week:      { title: 'This Week',  render: week.render },
  homework:  { title: 'Homework',   render: homework.render },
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

/** The two numbers worth carrying in the chrome: what is left today, and how
 *  much homework is due soon. Anything more turns the sidebar into a dashboard
 *  nobody reads. */
function renderNavCounts() {
  const today = todayKey();
  const openToday = store.tasksOn(today).filter(t => !t.done).length;
  const dueSoon = store.getAssignments()
    .filter(a => !a.done && a.due && daysBetween(today, a.due) <= 2)
    .length;

  el('weekCount').textContent = openToday ? String(openToday) : '';
  el('hwCount').textContent = dueSoon ? String(dueSoon) : '';
  el('todayLabel').textContent = longLabel(today);
}

function initShell() {
  document.querySelectorAll('[data-page]').forEach(btn =>
    btn.addEventListener('click', () => show(btn.dataset.page)));

  const sidebar = el('sidebar');
  const toggle = el('sidebarToggle');
  if (localStorage.getItem('openplan-sidebar') === 'collapsed') {
    sidebar.classList.add('collapsed');
    toggle.setAttribute('aria-expanded', 'false');
  }
  toggle.addEventListener('click', () => {
    const collapsed = sidebar.classList.toggle('collapsed');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    localStorage.setItem('openplan-sidebar', collapsed ? 'collapsed' : 'open');
  });

  window.addEventListener('hashchange', () => {
    const page = location.hash.replace('#', '');
    if (PAGES[page] && page !== current) show(page);
  });

  // A failed write is the one thing the store cannot recover from on its own.
  window.addEventListener('openplan:error', (e) => toast(e.detail, 'danger'));
}

/** Shortcuts. Every one of them is skipped while a field has focus, so typing
 *  "new week plan" into a day column does not fire N, W and P. */
function initShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
      || document.activeElement?.isContentEditable;
    if (typing) return;

    if (e.key === 'Escape' && isModalOpen()) { closeModal(); return; }
    if (isModalOpen()) return;

    switch (e.key) {
      case '1': show('week'); break;
      case '2': show('homework'); break;
      case '3': show('recurring'); break;
      case '4': show('settings'); break;
      case 't': if (current === 'week') week.goToday(); break;
      case 'n': {
        e.preventDefault();
        if (current === 'homework') { homework.openAssignmentEditor(); break; }
        if (current === 'recurring') { rules.openRuleEditor(); break; }
        // On the board, "new" means the quick-add box for today — or the first
        // day on screen when today is not in the week being viewed.
        const box = document.querySelector(`[data-add="${todayKey()}"]`)
                 || document.querySelector('[data-add]');
        box?.focus();
        break;
      }
      case 'ArrowLeft':  if (current === 'week') week.stepWeek(-1); break;
      case 'ArrowRight': if (current === 'week') week.stepWeek(1); break;
      case '?': el('shortcutsBtn').click(); break;
      default: break;
    }
  });

  el('shortcutsBtn').addEventListener('click', () => {
    import('./ui.js').then(({ showModal }) => showModal({
      title: 'Keyboard shortcuts',
      body: `
        <div class="modal-body">
          <div class="settings-row"><span class="settings-label">Jump to a page</span><span><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> <kbd>4</kbd></span></div>
          <div class="settings-row"><span class="settings-label">Previous / next week</span><span><kbd>←</kbd> <kbd>→</kbd></span></div>
          <div class="settings-row"><span class="settings-label">Back to this week</span><span><kbd>T</kbd></span></div>
          <div class="settings-row"><span class="settings-label">New item on this page</span><span><kbd>N</kbd></span></div>
          <div class="settings-row"><span class="settings-label">Tick / open a focused task</span><span><kbd>Space</kbd> <kbd>Enter</kbd></span></div>
          <div class="settings-row settings-row--col">
            <span class="settings-label">Quick-add shorthand</span>
            <span class="settings-hint">
              <kbd>#Chem</kbd> sets the class · <kbd>~45m</kbd> or <kbd>~1h</kbd> sets the time ·
              <kbd>!</kbd> high priority · <kbd>?</kbd> low priority
            </span>
          </div>
        </div>`,
    }));
  });
}

function boot() {
  store.init();
  initShell();
  initTheme();
  week.initWeekPage();
  homework.initHomeworkPage();
  rules.initRecurringPage();
  settings.initSettingsPage();
  initShortcuts();

  store.subscribe(renderCurrent);

  const startPage = location.hash.replace('#', '');
  show(PAGES[startPage] ? startPage : 'week');
}

boot();
