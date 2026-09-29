// sync.js — mirrors the planner into Firestore, one document per user.
//
// ─── THE MERGE POLICY, WHICH IS THE WHOLE DESIGN ────────────────────────────
// Local storage is a cache, not a second source of truth. Once a device has
// synced with an account, every edit it makes goes through Firestore, whose own
// IndexedDB cache queues writes while offline. So there is exactly one moment
// where two genuinely independent copies can exist: the first time a given
// device signs into a given account while already holding a planner of its own.
//
// Only that moment merges, and it merges by union of ids. That is safe there
// precisely because those local items have never been in the cloud, so none of
// them can be something the user deleted on another device. Merging on every
// sync would resurrect deletions — the classic failure of union-merge without
// tombstones — which is why afterwards the remote document simply wins.
//
// The alternative, per-item tombstones, buys correctness this app does not need
// at the cost of a schema everything else would have to understand.

import { db } from './firebase.js';
import * as store from './store.js';
import {
  doc, getDoc, onSnapshot, setDoc, updateDoc, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

export const COLLECTION = 'openplan';
export const USERS = 'openplan-users';
export const CODES = 'openplan-codes';
const PUSH_DELAY = 700;   // ms of quiet before a write; typing is bursty

let unsubscribe = null;
let pushTimer = null;
let pushing = 0;          // writes sent and not yet acknowledged
let ref = null;
let uid = null;
let plannerId = null;     // the document actually open — yours, or one you joined

export function currentPlannerId() { return plannerId; }
export function isGuest() { return !!plannerId && plannerId !== uid; }

/** Which planner this account opens: its own by default, or one it has joined.
 *  A missing or unreadable pointer falls back to the account's own planner,
 *  because being unable to answer the question must not lock someone out of
 *  the planner they definitely own. */
async function resolvePlannerId(userId) {
  try {
    const snap = await getDoc(doc(db, USERS, userId));
    const id = snap.exists() ? snap.data()?.plannerId : null;
    return id || userId;
  } catch (err) {
    console.warn('[sync] could not read planner pointer, using own', err);
    return userId;
  }
}

/** Marks that this browser has already reconciled with this account, so the
 *  one-time union merge above happens once and never again. */
const syncedFlag = (id) => `openplan-synced:${id}`;

function setStatus(status, detail = '') {
  window.dispatchEvent(new CustomEvent('openplan:sync', { detail: { status, detail } }));
}

/** Starts mirroring `userId`'s planner. Safe to call repeatedly; each call
 *  tears down the previous subscription first. */
export async function startSync(userId) {
  stopSync();
  if (!userId) return;

  uid = userId;
  setStatus('syncing');
  plannerId = await resolvePlannerId(userId);

  // stopSync may have run while the pointer was being read (a fast sign-out),
  // in which case there is nothing to attach to any more.
  if (uid !== userId) return;

  ref = doc(db, COLLECTION, plannerId);

  unsubscribe = onSnapshot(ref, (snap) => {
    // Our own un-acknowledged write, echoed back by the local cache. Applying
    // it would be harmless but pointless; skipping keeps the render quiet.
    if (snap.metadata.hasPendingWrites) return;

    if (!snap.exists()) {
      // Nothing in the cloud yet: this account's first device. Whatever is here
      // becomes the starting document, even if that is nothing. A guest never
      // creates the planner it joined — if that document is gone, the owner
      // deleted it, and inventing a replacement would be worse than nothing.
      if (isGuest()) { setStatus('error', 'That shared planner no longer exists.'); return; }
      markSynced();
      push(true);
      return;
    }

    // Membership is carried alongside the planner, so the linking UI can render
    // without a second listener.
    window.dispatchEvent(new CustomEvent('openplan:members', {
      detail: {
        plannerId,
        owner: plannerId,
        members: snap.data()?.members || [],
        memberInfo: snap.data()?.memberInfo || {},
        joinable: !!snap.data()?.joinable,
        inviteExpires: Number(snap.data()?.inviteExpires) || 0,
      },
    }));

    const remote = snap.data()?.doc;
    // The document exists (it has members), so this is an update: a setDoc
    // here would reset the members list and silently unshare the planner.
    if (!remote || typeof remote !== 'object') { markSynced(); push(); return; }

    // Keyed by the planner, as markSynced and markAdopted write it. Keying the
    // read by uid instead made a guest look first-time forever.
    const firstTime = !localStorage.getItem(syncedFlag(plannerId));
    if (firstTime && !store.isEmpty()) {
      // The one moment two independent copies can exist — see the header.
      store.replaceAll(mergeDocuments(remote, store.snapshot()));
      markSynced();
      push();
      return;
    }

    markSynced();

    // An edit made here that has not reached the cloud yet. The remote copy
    // cannot contain it, so adopting it would erase the edit before the push
    // that was about to send it — and the push would then send the erased
    // version. Let the push land; its snapshot brings us back in step.
    if (pushTimer || pushing) return;

    // Identical documents are common (our own write coming back from the
    // server) and repainting on them just makes the board flicker. Compared
    // key-order-blind: Firestore hands maps back with their keys sorted, so a
    // plain JSON.stringify called every document "changed", pushed it, and
    // looped on its own echo indefinitely.
    if (!sameDocument(remote, store.snapshot())) {
      store.replaceAll(remote);
      // A document the store had to migrate on the way in now differs from what
      // the cloud holds. Normalise it there, or every future snapshot repaints
      // for the same reason and the next device inherits the stale copy.
      if (!sameDocument(store.snapshot(), remote)) push();
    }
    setStatus(snap.metadata.fromCache ? 'offline' : 'synced');
  }, async (err) => {
    console.error('[sync] listener failed', err);
    // Losing access to a planner you were a guest on means the owner removed
    // you. Fall back to your own rather than sitting on a dead listener — the
    // alternative is an app that looks broken for a reason it cannot explain.
    if (err?.code === 'permission-denied' && isGuest()) {
      await leaveSharedPlanner('You were removed from that shared planner.');
      return;
    }
    setStatus('error', describeSyncError(err));
  });

  store.setLocalChangeHandler(schedulePush);
}

// Leaving the page is the last chance to send an edit still in its debounce.
window.addEventListener('pagehide', () => flushPush());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPush();
});

/** Points this account back at its own planner and reattaches. */
export async function leaveSharedPlanner(message = '') {
  const me = uid;
  if (!me) return;
  try {
    await setDoc(doc(db, USERS, me), { plannerId: me }, { merge: true });
  } catch (err) {
    console.warn('[sync] could not reset planner pointer', err);
  }
  if (message) window.dispatchEvent(new CustomEvent('openplan:unlinked', { detail: message }));
  await startSync(me);
}

export function stopSync() {
  store.setLocalChangeHandler(null);
  clearTimeout(pushTimer);
  pushTimer = null;
  unsubscribe?.();
  unsubscribe = null;
  ref = null;
  uid = null;
  plannerId = null;
  setStatus('idle');
}

function markSynced() {
  if (plannerId) localStorage.setItem(syncedFlag(plannerId), '1');
}

/** Marks a planner as already reconciled, so the next attach skips the
 *  one-time union merge and simply adopts the remote document. Joining a shared
 *  planner is an explicit "use that one", not an invitation to fold this
 *  device's own tasks into someone else's week. */
export function markAdopted(id) {
  localStorage.setItem(syncedFlag(id), '1');
}

function schedulePush() {
  if (!ref) return;
  setStatus('syncing');
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => push(), PUSH_DELAY);
}

async function push(create = false) {
  if (!ref) return;
  clearTimeout(pushTimer);
  pushTimer = null;
  const payload = { doc: store.snapshot(), updatedAt: serverTimestamp() };
  pushing++;
  try {
    if (create) {
      // Only the initial write names the whole document. Everything after it is
      // an update, because a setDoc without merge would delete `members` and
      // silently unshare the planner on the next keystroke — and merge is not
      // the fix either: it deep-merges maps, so a deleted ruleState key or
      // setting would come straight back.
      await setDoc(ref, { ...payload, members: [uid], joinable: false, inviteExpires: 0 });
    } else {
      await updateDoc(ref, payload);
    }
    // Offline, the write resolves against the local cache and sits in the
    // queue — which is a success, not an error, and says so.
    setStatus(navigator.onLine ? 'synced' : 'offline');
  } catch (err) {
    if (err?.code === 'not-found' && !create && plannerId === uid) {
      return push(true);
    }
    console.error('[sync] write failed', err);
    setStatus('error', describeSyncError(err));
  } finally {
    pushing--;
  }
}

/** Sends a pending edit now rather than after the debounce. A phone switches
 *  apps and a laptop lid closes well inside PUSH_DELAY, and a write that was
 *  never issued is one the offline queue cannot save either. */
export function flushPush() {
  if (pushTimer) push();
}

/** Deep equality that ignores object key order — see the snapshot handler. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, k) => {
      // A key holding undefined is absent once Firestore has stored it.
      if (value[k] !== undefined) out[k] = canonical(value[k]);
      return out;
    }, {});
  }
  return value;
}

export function sameDocument(a, b) {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Union of two planner documents by item id, with `primary` winning any
 *  collision. Used exactly once per device per account — see the header.
 *  Exported because it is the policy, and a policy you cannot test in isolation
 *  is a policy nobody checks. */
export function mergeDocuments(primary, secondary) {
  const byId = (a = [], b = []) => {
    const seen = new Map();
    b.forEach(item => item?.id && seen.set(item.id, item));
    a.forEach(item => item?.id && seen.set(item.id, item));
    return [...seen.values()];
  };
  return {
    version: primary.version || secondary.version,
    // Settings are preferences, not content: the cloud copy is the one the user
    // last deliberately chose on a signed-in device.
    settings: { ...secondary.settings, ...primary.settings },
    tasks: byId(primary.tasks, secondary.tasks),
    assignments: byId(primary.assignments, secondary.assignments),
    rules: byId(primary.rules, secondary.rules),
    ruleState: { ...secondary.ruleState, ...primary.ruleState },
  };
}

function describeSyncError(err) {
  if (err?.code === 'permission-denied') {
    return 'Firestore rules are rejecting this write. The openplan collection needs a rule allowing each signed-in user to read and write their own document.';
  }
  if (err?.code === 'unavailable') return 'Offline — changes are queued and will sync when you reconnect.';
  return err?.message || 'Sync failed.';
}
