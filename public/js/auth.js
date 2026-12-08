// auth.js — the sign-in gate and the signed-in chrome.
//
// The gate is markup that already exists in the page rather than something
// built here, so it can be painted before any module loads. Everything below
// only decides which of the two screens is showing and who is in the topbar.

import { auth, signIn, signOut, onAuthStateChanged } from './firebase.js';
import { el, toast } from './ui.js';

let currentUser = null;

export function getUser() { return currentUser; }

/** Initials for the avatar, from a display name or failing that an email. */
function initials(user) {
  const source = (user.displayName || user.email || '?').trim();
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || '?';
}

function paintUser(user) {
  const avatar = el('userAvatar');
  const name = el('userName');
  if (!avatar || !name) return;

  name.textContent = user.displayName || user.email || 'Signed in';

  // A Google avatar can fail to load (rate limits, blocked third-party images),
  // and an empty circle reads as a broken app; initials are the fallback that
  // is always available.
  if (user.photoURL) {
    // Built as a node, not a string, so a quote in the URL can't break out of src.
    const img = document.createElement('img');
    img.src = user.photoURL;
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    avatar.replaceChildren(img);
    img.addEventListener('error', () => { avatar.textContent = initials(user); });
  } else {
    avatar.textContent = initials(user);
  }

  const settingsName = el('accountName');
  const settingsMail = el('accountEmail');
  if (settingsName) settingsName.textContent = user.displayName || '—';
  if (settingsMail) settingsMail.textContent = user.email || '—';
}

function showGate(show) {
  el('authGate').hidden = !show;
  document.body.classList.toggle('signed-out', show);
}

/** Wires the gate and reports every change of user to `onUser`.
 *
 *  onUser is called with the user on sign-in and with null on sign-out, and the
 *  app rebinds its data to that identity each time — which is what keeps two
 *  Google accounts on one browser from seeing each other's week. */
export function initAuth(onUser) {
  const button = el('signInBtn');
  const error = el('authError');

  button.addEventListener('click', async () => {
    button.disabled = true;
    error.hidden = true;
    try {
      await signIn();
    } catch (err) {
      // auth/popup-closed-by-user is someone changing their mind, not a fault.
      if (err?.code !== 'auth/popup-closed-by-user' && err?.code !== 'auth/cancelled-popup-request') {
        error.textContent = describeAuthError(err);
        error.hidden = false;
      }
    } finally {
      button.disabled = false;
    }
  });

  el('signOutBtn')?.addEventListener('click', async () => {
    await signOut();
    toast('Signed out', 'info');
  });

  onAuthStateChanged(auth, (user) => {
    currentUser = user;
    // Cleared either way: the spinner it controls must never outlive the answer.
    document.documentElement.removeAttribute('data-returning');

    // A throw here (storage blocked) would skip onUser and leave the app dead.
    if (user) {
      try { localStorage.setItem('openplan-session', '1'); } catch {}
      paintUser(user);
      showGate(false);
    } else {
      try { localStorage.removeItem('openplan-session'); } catch {}
      showGate(true);
    }
    onUser(user);
  });
}

/** Firebase error codes are not user-facing text. The two that actually happen
 *  in practice get a real explanation; everything else falls back to the code
 *  so a bug report has something to go on. */
function describeAuthError(err) {
  switch (err?.code) {
    case 'auth/unauthorized-domain':
      return 'This domain is not authorised for sign-in yet. Add it under Authentication → Settings → Authorized domains in the Firebase console.';
    case 'auth/operation-not-allowed':
      return 'Google sign-in is not enabled for this Firebase project yet. Turn it on under Authentication → Sign-in method.';
    case 'auth/network-request-failed':
      return 'Could not reach Google. Check your connection and try again.';
    default:
      return `Sign-in failed${err?.code ? ` (${err.code})` : ''}. Please try again.`;
  }
}
