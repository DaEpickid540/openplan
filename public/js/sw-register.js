// sw-register.js — registers the service worker, and only where it can work.
// file:// has no service worker support, so opening index.html straight off
// disk would otherwise log a security error on every load.
(function () {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return;

  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js').catch(function (err) {
      console.warn('[sw] registration failed', err);
    });
  });
})();
