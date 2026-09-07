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
  doc, onSnapshot, setDoc, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

const COLLECTION = 'openplan';
const PUSH_DELAY = 700;   // ms of quiet before a write; typing is bursty

let unsubscribe = null;
let pushTimer = null;
let ref = null;
let uid = null;

/** Marks that this browser has already reconciled with this account, so the
 *  one-time union merge above happens once and never again. */
const syncedFlag = (id) => `openplan-synced:${id}`;

function setStatus(status, detail = '') {
  window.dispatchEvent(new CustomEvent('openplan:sync', { detail: { status, detail } }));
}

/** Starts mirroring `userId`'s planner. Safe to call repeatedly; each call
 *  tears down the previous subscription first. */
export function startSync(userId) {
  stopSync();
  if (!userId) return;

  uid = userId;
  ref = doc(db, COLLECTION, uid);
  setStatus('syncing');

  unsubscribe = onSnapshot(ref, (snap) => {
    // Our own un-acknowledged write, echoed back by the local cache. Applying
    // it would be harmless but pointless; skipping keeps the render quiet.
    if (snap.metadata.hasPendingWrites) return;

    if (!snap.exists()) {
      // Nothing in the cloud yet: this account's first device. Whatever is here
      // becomes the starting document, even if that is nothing.
      markSynced();
      push(true);
      return;
    }

    const remote = snap.data()?.doc;
    if (!remote || typeof remote !== 'object') { markSynced(); push(true); return; }

    const firstTime = !localStorage.getItem(syncedFlag(uid));
    if (firstTime && !store.isEmpty()) {
      // The one moment two independent copies can exist — see the header.
      store.replaceAll(mergeDocuments(remote, store.snapshot()));
      markSynced();
      push(true);
      return;
    }

    markSynced();
    // Identical documents are common (our own write coming back from the
    // server) and repainting on them just makes the board flicker.
    if (JSON.stringify(remote) !== JSON.stringify(store.snapshot())) {
      store.replaceAll(remote);
      // A document the store had to migrate on the way in now differs from what
      // the cloud holds. Normalise it there, or every future snapshot repaints
      // for the same reason and the next device inherits the stale copy.
      if (JSON.stringify(store.snapshot()) !== JSON.stringify(remote)) push(true);
    }
    setStatus(snap.metadata.fromCache ? 'offline' : 'synced');
  }, (err) => {
    console.error('[sync] listener failed', err);
    setStatus('error', describeSyncError(err));
  });

  store.setLocalChangeHandler(schedulePush);
}

export function stopSync() {
  store.setLocalChangeHandler(null);
  clearTimeout(pushTimer);
  pushTimer = null;
  unsubscribe?.();
  unsubscribe = null;
  ref = null;
  uid = null;
  setStatus('idle');
}

function markSynced() {
  if (uid) localStorage.setItem(syncedFlag(uid), '1');
}

function schedulePush() {
  if (!ref) return;
  setStatus('syncing');
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => push(), PUSH_DELAY);
}

async function push(immediate = false) {
  if (!ref) return;
  if (!immediate) clearTimeout(pushTimer);
  try {
    await setDoc(ref, { doc: store.snapshot(), updatedAt: serverTimestamp() });
    // Offline, setDoc resolves against the local cache and the write sits in
    // the queue — which is a success, not an error, and says so.
    setStatus(navigator.onLine ? 'synced' : 'offline');
  } catch (err) {
    console.error('[sync] write failed', err);
    setStatus('error', describeSyncError(err));
  }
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
