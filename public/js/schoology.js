// schoology.js — the grades data: the API credentials, fetching, caching,
// and the Grades page's preferences.
//
// Deliberately kept OUT of the planner store. The planner document syncs to
// Firestore and can be shared with a second account; grades are one person's,
// and a shared planner must not become a way of reading someone's report card.
// So the cached grades and the prefs live in this browser only, keyed by
// account like the planner is.
//
// The Schoology key and secret are saved on the account's own
// openplan-users/<uid> doc, which only that account can read — never the
// planner doc, which a linked account can. Saved there, they are entered once
// and work on every device signed into the account.
//
// The browser never talks to Schoology itself: api.schoology.com sends no CORS
// headers. It POSTs the credentials and a Firebase ID token to the Worker in
// worker/, which signs the Schoology calls and keeps nothing.

import { auth, db } from './firebase.js';
import { doc, getDoc, setDoc, updateDoc, deleteField } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { DEFAULT_SCALE } from './gradecalc.js';

const USERS = 'openplan-users';

// The Worker in worker/. Its ALLOWED_ORIGINS must list every origin this page
// is served from, or the browser hides its answers from the page.
const ENDPOINT = 'https://openplan-schoology.openplan.workers.dev/grades';

// Classes read at once. Each is a separate Worker call making three or four
// Schoology requests, and Schoology allows 50 per 5 seconds; three at a time
// was seen drawing 429s.
const CONCURRENCY = 2;

const DEFAULT_PREFS = {
  scale: { ...DEFAULT_SCALE },
  round: false,        // does the school round 89.5 up to an A?
  excluded: [],        // section ids left out of the GPA (homeroom, clubs)
  hidden: [],          // section ids hidden from the page entirely
  shown: [],           // past (archived) section ids the user chose to show
  view: 'classes',     // the Grades page view: 'classes' or 'upcoming'
  period: null,        // the grading period last picked, if any
  linkHost: '',        // the "app" in app.schoology.com links, if the district uses its own
};

// A refresh that failed is not retried by the automatic path for this long,
// so a failing service does not get hammered every time the page repaints.
const RETRY_AFTER_MS = 5 * 60 * 1000;
export const STALE_AFTER_MS = 30 * 60 * 1000;

let uid = null;
let prefs = { ...DEFAULT_PREFS };
// 'unknown' until the user doc has been read; then 'none' or 'saved'.
let credStatus = 'unknown';
let cred = null;   // { key, secret } once read; the secret is never put on screen
let data = null;
let loading = false;
let progress = null;   // { done, total } while classes are being read
let error = null;
let lastAttempt = 0;
const listeners = new Set();

const prefsKey = () => `openplan-grades-prefs:${uid}`;
const dataKey = () => `openplan-grades:${uid}`;

function read(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}

function write(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn('[grades] could not save', err);
  }
}

function notify() { listeners.forEach(fn => fn()); }

export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

/** Rebinds to whoever is signed in. Like the planner store, this runs on
 *  sign-out too, so one account's grades are never left on screen for the next. */
export function useGradesUser(id) {
  uid = id || null;
  error = null;
  loading = false;
  lastAttempt = 0;
  credStatus = 'unknown';
  cred = null;
  if (!uid) {
    prefs = { ...DEFAULT_PREFS };
    data = null;
  } else {
    const saved = read(prefsKey()) || {};
    prefs = { ...DEFAULT_PREFS, ...saved, scale: { ...DEFAULT_SCALE, ...(saved.scale || {}) } };
    data = read(dataKey());
    loadCredentialStatus(uid);
  }
  notify();
}

/** Whether this account has a key saved, and which one — the secret is never
 *  shown back. Read once per sign-in; a save on this device updates it directly. */
async function loadCredentialStatus(forUid) {
  try {
    const snap = await getDoc(doc(db, USERS, forUid));
    if (uid !== forUid) return;
    const saved = snap.get('schoology');
    credStatus = saved?.key && saved?.secret ? 'saved' : 'none';
    cred = credStatus === 'saved' ? { key: saved.key, secret: saved.secret } : null;
  } catch (err) {
    // Offline with nothing cached. Cached grades still show; the status stays
    // 'unknown' rather than claiming nothing is saved.
    console.warn('[grades] could not read saved Schoology credentials', err);
  }
  notify();
}

export function credentialStatus() { return credStatus; }
export function getSavedKey() { return cred?.key || ''; }

/** Saves the key and secret to this account's private user doc, then loads
 *  grades with them. Resolves true if Schoology accepted them. */
export async function saveCredentials(key, secret) {
  if (!uid) return false;
  await setDoc(doc(db, USERS, uid), { schoology: { key, secret } }, { merge: true });
  credStatus = 'saved';
  cred = { key, secret };
  lastAttempt = 0;
  notify();
  return refresh();
}

export function getPrefs() { return prefs; }

export function setPrefs(patch) {
  prefs = { ...prefs, ...patch };
  if (uid) write(prefsKey(), prefs);
  notify();
}

/** A Schoology link as the user should open it. Schoology hands back
 *  app.schoology.com links whatever the district, and a district site
 *  (yourdistrict.schoology.com) is where the user is actually signed in. */
export function linkFor(url) {
  if (!url || !prefs.linkHost) return url;
  try {
    const u = new URL(url);
    if (u.hostname !== 'app.schoology.com') return url;
    u.hostname = `${prefs.linkHost}.schoology.com`;
    return u.href;
  } catch {
    return url;
  }
}

export function getData() { return data; }

/** Classes that start hidden: past ones (recovered from grade history) and
 *  ones whose term is not running today (next semester's sections). A term
 *  class shows itself once its term starts — `current` is worked out from
 *  Schoology's grading period dates on every refresh. */
export function hiddenByDefault(section) {
  return !!section.archived || section.current === false;
}

/** Hidden classes are off the page, out of the GPA, and not even fetched. */
export function isHidden(section) {
  if (prefs.hidden.includes(section.id)) return true;
  return hiddenByDefault(section) && !prefs.shown.includes(section.id);
}

/** Hides or shows a class. Showing one that was never fetched needs a
 *  refresh to have anything in it, which the caller decides when to run. */
export function setHidden(section, hide) {
  const hidden = new Set(prefs.hidden);
  const shown = new Set(prefs.shown);
  if (hide) { hidden.add(section.id); shown.delete(section.id); }
  else { hidden.delete(section.id); if (hiddenByDefault(section)) shown.add(section.id); }
  setPrefs({ hidden: [...hidden], shown: [...shown] });
}
export function isLoading() { return loading; }
export function getProgress() { return progress; }
export function getError() { return error; }
// Cached grades count: they are worth showing before the credential check has
// come back, or while offline.
export function isConfigured() { return credStatus === 'saved' || (credStatus === 'unknown' && !!data); }

/** Fetches fresh grades. Resolves to true on success; on failure the reason is
 *  in getError() and any older copy is kept, since stale grades with a warning
 *  beat a blank page. */
export async function refresh() {
  if (!uid || loading) return false;
  if (!cred) {
    error = credStatus === 'unknown' ? 'Still checking for your Schoology key — try again in a moment.'
      : 'Add your Schoology API key and secret in Settings first.';
    notify();
    return false;
  }

  loading = true;
  lastAttempt = Date.now();
  error = null;
  notify();

  try {
    const user = auth.currentUser;
    if (!user) throw new Error('Sign in again to load grades.');
    const token = await user.getIdToken();
    const call = (path, extra = {}) => post(path, token, { ...cred, ...extra });

    const index = await call('/sections');
    if (!Array.isArray(index.sections)) throw new Error('The grades service sent something that is not a class list.');

    // Hidden classes are listed (so they can be shown again) but not read.
    const toRead = index.sections.filter(s => !isHidden(s));
    progress = { done: 0, total: toRead.length };
    notify();

    // One class failing (a 403 on a club, a timeout) must not cost the rest,
    // so each keeps its own error and the page shows what did load.
    const read = await pool(toRead, CONCURRENCY, async (s) => {
      try {
        const r = await call('/section', { userId: index.user.id, sectionId: s.id, gradeSectionId: s.gradeSectionId });
        return { ...s, ...r };
      } catch (err) {
        return { ...s, categories: [], final: {}, items: [], periods: [], source: 'error', error: err.message };
      } finally {
        progress.done++;
        notify();
      }
    });
    const byId = new Map(read.map(s => [s.id, s]));
    const sections = index.sections.map(s => byId.get(s.id)
      || { ...s, categories: [], final: {}, items: [], periods: [], source: 'skipped' });

    const failed = read.filter(x => x.source === 'error');
    // Every class failing the same way is one problem (a revoked key, rate
    // limiting) and is reported as that, not as fifteen empty classes.
    if (read.length && failed.length === read.length) throw new Error(failed[0].error);

    data = {
      fetchedAt: Date.now(),
      user: index.user,
      periods: mergePeriods(sections),
      sections: sections.map(({ periods: _p, ...rest }) => rest),
      meta: { ...index.meta, failed: failed.length },
    };
    write(dataKey(), data);
    if (failed.length) error = `${failed.length} ${failed.length === 1 ? 'class' : 'classes'} could not be read: ${failed[0].error}`;
    return true;
  } catch (err) {
    error = err.message || String(err);
    return false;
  } finally {
    loading = false;
    progress = null;
    notify();
  }
}

async function post(path, token, body) {
  let res;
  try {
    res = await fetch(`${ENDPOINT}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(navigator.onLine
      ? 'Could not reach the grades service. Try again in a moment.'
      : 'Offline — showing the last grades loaded.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `The grades service answered ${res.status}.`);
  return json;
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

/** Every grading period any class uses, titled by whichever class knew its
 *  name (the gradebook does; the assignment list only has the id), with the
 *  course total last. */
function mergePeriods(sections) {
  const titles = new Map();
  for (const s of sections) {
    for (const p of s.periods || []) {
      if (!titles.has(p.id) || (!titles.get(p.id) && p.title)) titles.set(p.id, p.title);
    }
  }
  return [...titles]
    .sort(([a], [b]) => Number(a === 'final') - Number(b === 'final'))
    .map(([id, title]) => ({ id, title: title || 'Grading period' }));
}

/** Refreshes in the background when the copy on hand is old, at most once per
 *  retry window. Called whenever the Grades page paints. */
export function refreshIfStale() {
  if (!uid || credStatus !== 'saved' || loading) return;
  if (Date.now() - lastAttempt < RETRY_AFTER_MS) return;
  if (data && Date.now() - (data.fetchedAt || 0) < STALE_AFTER_MS) return;
  refresh();
}

/** Deletes the saved key and secret from the account, and the cached grades
 *  from this device. */
export async function disconnect() {
  if (!uid) return;
  await updateDoc(doc(db, USERS, uid), { schoology: deleteField() });
  credStatus = 'none';
  cred = null;
  data = null;
  error = null;
  write(dataKey(), null);
  setPrefs({ period: null });
}
