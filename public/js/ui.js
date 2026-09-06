// ui.js — the small shared UI primitives: escaping, toasts, and modals.

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function el(id) { return document.getElementById(id); }

const SLIDE_CLASSES = ['slide-next', 'slide-prev', 'label-next', 'label-prev'];

/** Replays a one-shot animation class on an element.
 *
 *  Removing and re-adding the class in the same frame does nothing at all: the
 *  browser only starts an animation when the class was absent at a style
 *  recalculation, so stepping twice quickly would animate once. Reading
 *  offsetWidth in between forces that recalculation. */
export function playAnim(node, className) {
  if (!node || !className) return;
  node.classList.remove(...SLIDE_CLASSES);
  void node.offsetWidth;
  node.classList.add(className);
}

// ── Toasts ───────────────────────────────────────────────────────────────────

/** Shows a toast. Pass `undo` to add an Undo affordance — every destructive
 *  action in the app offers one, which is why nothing here asks "are you sure?"
 *  for a single row. */
export function toast(msg, type = 'info', undo = null) {
  const c = el('toastContainer');
  if (!c) return;
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.innerHTML = `<span>${esc(msg)}</span>`;

  let timer;
  const dismiss = () => {
    clearTimeout(timer);
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 300);
  };

  if (undo) {
    const btn = document.createElement('button');
    btn.className = 'toast-undo';
    btn.type = 'button';
    btn.textContent = 'Undo';
    btn.addEventListener('click', () => { undo(); dismiss(); });
    node.appendChild(btn);
  }

  c.appendChild(node);
  timer = setTimeout(dismiss, undo ? 7000 : 4200);
}

// ── Modals ───────────────────────────────────────────────────────────────────

let openModal = null;

/** Opens a modal built from an HTML body string.
 *
 *  Returns the box element so the caller can wire its own fields. Closing is
 *  handled here in all three ways a modal is expected to close — the X, the
 *  backdrop, and Escape — because a dialog you can only leave one way is the
 *  kind of thing that gets noticed on a phone.
 */
export function showModal({ title, sub = '', body, wide = false, fullscreen = false, onClose = null }) {
  closeModal();

  const overlay = document.createElement('div');
  overlay.className = `modal${fullscreen ? ' modal--full' : ''}`;
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');

  // Fullscreen gets a bar across the top instead of a floating close button,
  // and wraps the caller's markup in a scroller so the bar stays put. The body
  // contract is the same either way — .modal-body then .modal-actions — so no
  // caller has to know which shape it is being rendered into.
  overlay.innerHTML = fullscreen
    ? `<div class="modal-box modal-box--full">
         <header class="modal-full-head">
           <div class="modal-full-bar">
             <div class="modal-full-heading">
               <h2 class="modal-title">${esc(title)}</h2>
               ${sub ? `<p class="modal-sub">${esc(sub)}</p>` : ''}
             </div>
             <button class="modal-close" type="button" aria-label="Close">
               <i class="bi bi-x-lg" aria-hidden="true"></i>
             </button>
           </div>
         </header>
         <div class="modal-full-scroll">
           <div class="modal-full-inner">${body}</div>
         </div>
       </div>`
    : `<div class="modal-box${wide ? ' modal-box--wide' : ''}">
         <button class="modal-close" type="button" aria-label="Close">
           <i class="bi bi-x-lg" aria-hidden="true"></i>
         </button>
         <h2 class="modal-title">${esc(title)}</h2>
         ${sub ? `<p class="modal-sub">${esc(sub)}</p>` : ''}
         ${body}
       </div>`;

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    if (openModal === overlay) openModal = null;
    onClose?.();
  };
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }

  overlay.querySelector('.modal-close').addEventListener('click', close);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', onKey);

  document.body.appendChild(overlay);
  openModal = overlay;
  overlay._close = close;

  // Focus the first real field so the keyboard is usable straight away.
  const first = overlay.querySelector('input:not([type=hidden]), textarea, select');
  first?.focus();
  if (first?.select) first.select();

  return overlay.querySelector('.modal-box');
}

export function closeModal() {
  openModal?._close?.();
}

export function isModalOpen() { return !!openModal; }

/** A confirm dialog for the irreversible things — clearing all data, deleting a
 *  rule with history behind it. Resolves true/false. */
export function confirmDialog({ title, message, confirmLabel = 'Delete', danger = true }) {
  return new Promise(resolve => {
    let answered = false;
    const box = showModal({
      title,
      body: `
        <div class="modal-body"><p class="small-text muted-text">${esc(message)}</p></div>
        <div class="modal-actions">
          <button class="btn btn--ghost" type="button" data-act="cancel">Cancel</button>
          <button class="btn ${danger ? 'btn--danger' : 'btn--primary'}" type="button" data-act="ok">${esc(confirmLabel)}</button>
        </div>`,
      onClose: () => { if (!answered) resolve(false); },
    });
    box.querySelector('[data-act=cancel]').addEventListener('click', () => { answered = true; closeModal(); resolve(false); });
    box.querySelector('[data-act=ok]').addEventListener('click', () => { answered = true; closeModal(); resolve(true); });
  });
}
