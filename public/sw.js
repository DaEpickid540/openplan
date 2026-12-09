// sw.js — offline support for the app shell.
//
// Network-first for everything we serve ourselves: the planner is a static
// bundle, so a stale cached module is the failure mode that matters, not a slow
// first paint. The cache exists to keep the app usable on a train, and is only
// read when the network says no. Bump CACHE to evict old entries outright.
//
// Same lesson BookWare learned the hard way: with cache-first assets, releases
// ship while browsers keep running the previous build's JavaScript, and every
// deployed fix appears to do nothing at all.

const CACHE = 'openplan-v25';
const SHELL = [
  './',
  './index.html',
  './manifest.json',
  './favicon.svg',
  './css/app.css',
  './css/planner.css',
  './js/app.js',
  './js/store.js',
  './js/firebase.js',
  './js/auth.js',
  './js/sync.js',
  './js/link.js',
  './js/dates.js',
  './js/ui.js',
  './js/week.js',
  './js/month.js',
  './js/day-sheet.js',
  './js/homework.js',
  './js/sessions.js',
  './js/grades.js',
  './js/gradecalc.js',
  './js/grade-charts.js',
  './js/grade-model.js',
  './js/schoology.js',
  './js/rules.js',
  './js/recurring.js',
  './js/settings.js',
  './js/swipe.js',
  './js/drag.js',
  './js/groups.js',
  './js/load.js',
  './js/task-editor.js',
  './js/quickadd.js',
  './js/holidays.js',
  './js/theme.js',
  './js/theme-preload.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      // One missing entry must not fail the whole install, or a rename in the
      // list above silently leaves the app with no service worker at all.
      .then(c => Promise.allSettled(SHELL.map(u => c.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Fonts and the icon CDN are cross-origin; let the browser's own HTTP cache
  // deal with them rather than duplicating them here.
  if (url.origin !== self.location.origin) return;

  e.respondWith(
    fetch(req)
      .then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(req).then(hit => hit || caches.match('./index.html')))
  );
});
