// firebase.js — the one place the Firebase SDK is initialised.
//
// The config below is not a secret. A Firebase web config identifies the
// project to Google's servers and is visible in any client build; what actually
// guards data is the authorized-domain list and the security rules, not hiding
// these strings.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {
  getAuth,
  setPersistence,
  browserLocalPersistence,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut as fbSignOut,
  onAuthStateChanged,
  connectAuthEmulator,
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
  connectFirestoreEmulator,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

const config = {
  apiKey: 'AIzaSyAtRLYEN30W1eL4EwiRGN4x_oOzI-HlJZQ',
  authDomain: 'personal-suite-ca587.firebaseapp.com',
  projectId: 'personal-suite-ca587',
  storageBucket: 'personal-suite-ca587.firebasestorage.app',
  messagingSenderId: '894530323591',
  appId: '1:894530323591:web:679d34b1fba501b7fc6422',
};

// Local testing against the Firebase emulators, opted into per page load with
// `?emulators` on a localhost URL — never by accident, and never in production.
// Serving the same build from both localhost and 127.0.0.1 gives two origins,
// and so two independent "devices", on one machine.
const useEmulators = ['localhost', '127.0.0.1'].includes(location.hostname)
  && new URLSearchParams(location.search).has('emulators');

export const app = initializeApp(useEmulators ? { ...config, projectId: 'demo-openplan' } : config);
export const auth = getAuth(app);
if (useEmulators) connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });

/** Firestore with its own IndexedDB cache, which is what makes the planner work
 *  on a train: reads are served locally and writes queue until the network
 *  returns, so nothing above this layer has to know it went offline.
 *
 *  Multi-tab is not optional here — the app is a browser tab people leave open.
 *  With the single-tab manager, a second tab fails to acquire the persistence
 *  lease and silently falls back to memory, so the older tab keeps serving
 *  stale data with no indication anything is wrong. */
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});
if (useEmulators) connectFirestoreEmulator(db, '127.0.0.1', 8080);

const provider = new GoogleAuthProvider();
// Always ask which account, rather than silently reusing whichever Google
// session the browser happens to hold — people share machines, and a planner
// that opens someone else's week is worse than one extra click.
provider.setCustomParameters({ prompt: 'select_account' });

/** "Persistent auth": the session is written to IndexedDB/localStorage and
 *  survives a reload, a closed tab and a restarted browser, until the user
 *  signs out. This is the SDK's web default, set explicitly so that it cannot
 *  be changed by accident — and awaited, because a sign-in that starts before
 *  persistence is configured can be stored with the previous setting. */
export const persistenceReady = setPersistence(auth, browserLocalPersistence)
  .catch(err => {
    // Private windows and locked-down storage settings can refuse this. Sign-in
    // still works; it just will not outlive the tab, which is worth saying.
    console.warn('[auth] could not enable persistent sessions', err);
  });

export async function signIn() {
  await persistenceReady;
  try {
    return await signInWithPopup(auth, provider);
  } catch (err) {
    // A blocked popup is a browser setting, not a failure of the sign-in, so
    // fall through to the redirect flow instead of surfacing an error.
    if (err?.code === 'auth/popup-blocked' || err?.code === 'auth/operation-not-supported-in-this-environment') {
      return signInWithRedirect(auth, provider);
    }
    throw err;
  }
}

export function signOut() { return fbSignOut(auth); }

/** Resolves once Firebase has restored any stored session, so the UI can wait
 *  rather than flashing the sign-in screen at someone who is already signed in.
 *  getRedirectResult must be awaited first or a redirect sign-in looks like a
 *  page load with no user. */
export function whenAuthReady() {
  return getRedirectResult(auth)
    .catch(() => null)
    .then(() => new Promise(resolve => {
      const stop = onAuthStateChanged(auth, user => { stop(); resolve(user); });
    }));
}

export { onAuthStateChanged };
