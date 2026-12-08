// link.js — sharing one planner between two Google accounts.
//
// ─── WHY IT WORKS THIS WAY ──────────────────────────────────────────────────
// Firebase Auth allows one identity per provider, so two Google accounts can
// never be two logins for one user — linkWithPopup would just say
// provider-already-linked. The accounts therefore stay separate, and what is
// shared is the planner document, via a members list on it.
//
// A joiner cannot be added by the owner, because the owner has no way to learn
// the joiner's uid before they arrive. So the joiner adds themselves, and the
// security rule constrains that write to exactly one thing: appending your own
// uid to `members`, on a planner whose invite window is currently open. The
// code is the capability; the expiry is enforced in the rule against
// request.time rather than trusted to a browser that may simply be closed.

import { db } from './firebase.js';
import {
  COLLECTION, USERS, CODES,
  currentPlannerId, isGuest, openPlanner, leaveSharedPlanner,
} from './sync.js';
import * as store from './store.js';
import { el, esc, toast, confirmDialog } from './ui.js';
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, deleteField, arrayUnion, arrayRemove,
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

// No 0/O/1/I/L — this gets read off one screen and typed into another, often a
// school laptop, and those are the characters that turn that into a support call.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LEN = 8;
const TTL_MS = 10 * 60 * 1000;

let members = { members: [], memberInfo: {}, joinable: false, inviteExpires: 0, owner: null };
let countdown = null;

// Who is signed in, pushed in by refreshLinking rather than read back out of
// auth.js. The auth layer already knows this and already tells us; reaching
// into it for the same fact would be a second source of truth for one value.
let user = null;

/** Exported for testing: the code is a contract between two machines, and the
 *  alphabet and round-trip are the part that has to be right. */
export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LEN));
  return [...bytes].map(b => ALPHABET[b % ALPHABET.length]).join('');
}

export const pretty = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;
export const bare = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// ── Owner side: open a window and hand out a code ────────────────────────────

async function createInvite() {
  const plannerId = currentPlannerId();
  if (!user || !plannerId) return;

  if (isGuest()) {
    toast('Only the account that owns a planner can invite to it', 'danger');
    return;
  }

  const code = newCode();
  const expires = Date.now() + TTL_MS;

  // Order matters: the planner has to be accepting joins before a code pointing
  // at it exists, or a fast joiner gets a valid code and a closed door.
  await updateDoc(doc(db, COLLECTION, plannerId), { joinable: true, inviteExpires: expires });
  await setDoc(doc(db, CODES, code), { plannerId, owner: user.uid, expiresAt: expires });

  try { localStorage.setItem('openplan-invite', JSON.stringify({ code, expires })); } catch {}
  render();
}

async function closeInvite() {
  const plannerId = currentPlannerId();
  const saved = readInvite();
  if (plannerId && !isGuest()) {
    await updateDoc(doc(db, COLLECTION, plannerId), { joinable: false, inviteExpires: 0 });
  }
  if (saved?.code) {
    // Best effort: the rule lets only the owner delete it, and it is dead
    // anyway once inviteExpires is in the past.
    await deleteDoc(doc(db, CODES, saved.code)).catch(() => {});
  }
  try { localStorage.removeItem('openplan-invite'); } catch {}
  render();
}

function readInvite() {
  try {
    const saved = JSON.parse(localStorage.getItem('openplan-invite') || 'null');
    if (!saved || saved.expires < Date.now()) return null;
    return saved;
  } catch { return null; }
}

// ── Joiner side: redeem a code ───────────────────────────────────────────────

async function joinWithCode(raw) {
  const code = bare(raw);
  if (!user) return;
  if (code.length !== CODE_LEN) { toast('That code should be 8 characters', 'danger'); return; }

  let target;
  try {
    const snap = await getDoc(doc(db, CODES, code));
    if (!snap.exists()) { toast('That code is not valid', 'danger'); return; }
    target = snap.data();
  } catch (err) {
    toast(describeLinkError(err), 'danger');
    return;
  }

  if (Number(target.expiresAt) < Date.now()) { toast('That code has expired', 'danger'); return; }
  if (target.plannerId === user.uid) { toast('That is already this account’s planner', 'info'); return; }

  if (!store.isEmpty()) {
    const ok = await confirmDialog({
      title: 'Replace this device’s planner?',
      message: 'This account has a planner of its own. Joining the shared one replaces what is here — export first from Settings if you want to keep it.',
      confirmLabel: 'Join shared planner',
    });
    if (!ok) return;
  }

  try {
    // Deliberately a blind arrayUnion with no read first: a non-member cannot
    // read the planner, and the rule compares the resulting array against the
    // old one plus this uid, which is exactly what arrayUnion produces.
    await updateDoc(doc(db, COLLECTION, target.plannerId), { members: arrayUnion(user.uid) });
    await setDoc(doc(db, USERS, user.uid), { plannerId: target.plannerId }, { merge: true });
    // Now a member: identify yourself for the owner's list.
    await updateDoc(doc(db, COLLECTION, target.plannerId), {
      [`memberInfo.${user.uid}`]: { email: user.email || '', name: user.displayName || '' },
    }).catch(() => {});
  } catch (err) {
    toast(describeLinkError(err), 'danger');
    return;
  }

  // A guest's first attach always takes the planner as it is — joining is an
  // explicit "use that one", never a merge of this device's tasks into it.
  openPlanner(target.plannerId);
  toast('Linked — this device now shows the shared planner', 'success');
  render();
}

// ── Membership management ────────────────────────────────────────────────────

async function removeMember(memberUid) {
  const plannerId = currentPlannerId();
  const ok = await confirmDialog({
    title: 'Remove this account?',
    message: 'That device goes back to its own planner the next time it syncs. The shared planner is not affected.',
    confirmLabel: 'Remove',
  });
  if (!ok) return;
  try {
    await updateDoc(doc(db, COLLECTION, plannerId), {
      members: arrayRemove(memberUid),
      [`memberInfo.${memberUid}`]: deleteField(),
    });
    toast('Account removed', 'info');
  } catch (err) {
    toast(describeLinkError(err), 'danger');
  }
}

async function unlinkSelf() {
  const plannerId = currentPlannerId();
  if (!user) return;
  const ok = await confirmDialog({
    title: 'Unlink this account?',
    message: 'It goes back to its own planner. The shared planner and its other members are untouched.',
    confirmLabel: 'Unlink',
  });
  if (!ok) return;
  await updateDoc(doc(db, COLLECTION, plannerId), {
    members: arrayRemove(user.uid),
    [`memberInfo.${user.uid}`]: deleteField(),
  }).catch(() => {});
  await leaveSharedPlanner();
  toast('Unlinked — back to this account’s own planner', 'info');
  render();
}

// ── Render ───────────────────────────────────────────────────────────────────

function render() {
  const wrap = el('linkBody');
  if (!wrap) return;
  if (!user) { wrap.innerHTML = ''; return; }

  const guest = isGuest();
  const invite = readInvite();
  const others = (members.members || []).filter(m => m !== members.owner);

  wrap.innerHTML = guest ? guestView() : ownerView(invite, others);
  wire();
  startCountdown(invite);
}

export function guestView() {
  return `
    <div class="settings-row">
      <div>
        <div class="settings-label">Using a shared planner</div>
        <div class="settings-hint">
          This account is signed in to another account&rsquo;s planner. Everything you change here
          shows up on their devices too.
        </div>
      </div>
      <button class="btn btn--sm btn--ghost" type="button" data-link="unlink">Unlink</button>
    </div>`;
}

export function ownerView(invite, others) {
  const memberRows = others.length
    ? others.map(m => `
        <div class="link-member">
          <span class="link-member-who">
            <span class="link-member-name">${esc(members.memberInfo?.[m]?.email || members.memberInfo?.[m]?.name || 'Linked account')}</span>
            <span class="link-member-role">linked</span>
          </span>
          <button class="btn btn--xs" type="button" data-link="remove" data-uid="${esc(m)}">Remove</button>
        </div>`).join('')
    : '<p class="empty-state">No other accounts linked yet.</p>';

  const inviteBlock = invite
    ? `<div class="link-code-box">
         <div class="link-code" id="linkCode">${esc(pretty(invite.code))}</div>
         <div class="link-code-meta">
           <span id="linkCountdown">Expires in 10:00</span>
           <button class="btn btn--xs" type="button" data-link="copy">Copy</button>
           <button class="btn btn--xs" type="button" data-link="close">Stop</button>
         </div>
       </div>
       <p class="settings-hint">
         On the other machine: sign in with that Google account, then
         <strong>Settings &rarr; Enter a code</strong>. Joining closes on its own when the timer runs out.
       </p>`
    : `<button class="btn btn--sm" type="button" data-link="create">
         <i class="bi bi-link-45deg" aria-hidden="true"></i> Create an invite code
       </button>`;

  return `
    <div class="settings-row settings-row--col">
      <div>
        <div class="settings-label">Link another account</div>
        <div class="settings-hint">
          Share this planner with a second Google account you own &mdash; a school one, say &mdash;
          so both machines open the same week. You stay signed in as
          ${esc(user.email || 'this account')} here.
        </div>
      </div>
      ${inviteBlock}
    </div>

    <div class="settings-row settings-row--col">
      <div class="settings-label">Linked accounts</div>
      <div class="link-members">${memberRows}</div>
    </div>

    <div class="settings-row settings-row--col">
      <div>
        <div class="settings-label">Have a code?</div>
        <div class="settings-hint">Enter one to point this account at someone else&rsquo;s planner.</div>
      </div>
      <div class="input-row">
        <input class="text-input" id="linkCodeInput" type="text" inputmode="latin"
               autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX" maxlength="9" />
        <button class="btn btn--sm btn--primary" type="button" data-link="join">Join</button>
      </div>
    </div>`;
}

function wire() {
  const wrap = el('linkBody');
  const on = (action, fn) => wrap.querySelectorAll(`[data-link="${action}"]`).forEach(b => b.addEventListener('click', fn));

  on('create', () => createInvite().catch(err => toast(describeLinkError(err), 'danger')));
  on('close', () => closeInvite().catch(() => {}));
  on('unlink', () => unlinkSelf());
  on('remove', (e) => removeMember(e.currentTarget.dataset.uid));
  on('join', () => joinWithCode(el('linkCodeInput')?.value));
  on('copy', async () => {
    const invite = readInvite();
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(pretty(invite.code));
      toast('Code copied', 'success');
    } catch {
      // Clipboard access is refused often enough (permissions, insecure
      // context) that failing silently would look like a dead button.
      toast('Could not copy — select the code and copy it by hand', 'info');
    }
  });

  const input = el('linkCodeInput');
  input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinWithCode(input.value); });
  input?.addEventListener('input', () => {
    const raw = bare(input.value).slice(0, CODE_LEN);
    input.value = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
  });
}

function startCountdown(invite) {
  clearInterval(countdown);
  const node = el('linkCountdown');
  if (!invite || !node) return;
  const tick = () => {
    const left = invite.expires - Date.now();
    if (left <= 0) { clearInterval(countdown); closeInvite(); return; }
    const m = Math.floor(left / 60000);
    const s = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
    node.textContent = `Expires in ${m}:${s}`;
  };
  tick();
  countdown = setInterval(tick, 1000);
}

function describeLinkError(err) {
  if (err?.code === 'permission-denied') {
    return 'Firestore rejected that. The openplan rules need the sharing blocks from firestore.rules.';
  }
  if (err?.code === 'not-found') return 'That planner no longer exists.';
  return err?.message || 'Something went wrong.';
}

/** Repaints for a new signed-in user. Called on every auth change, because the
 *  first membership snapshot can be seconds away and an empty panel in the
 *  meantime reads as a missing feature. */
export function refreshLinking(nextUser) {
  user = nextUser || null;
  if (!user) members = { members: [], memberInfo: {}, joinable: false, inviteExpires: 0, owner: null };
  render();
}

export function initLinking() {
  window.addEventListener('openplan:members', (e) => { members = e.detail; render(); });
  window.addEventListener('openplan:unlinked', (e) => { toast(e.detail, 'info'); render(); });
  render();
}
