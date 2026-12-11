// sync.js — mirrors the planner into Firestore, one document per planner.
//
// ─── THE MERGE POLICY, WHICH IS THE WHOLE DESIGN ────────────────────────────
// The cloud copy is stored per ITEM, not as one blob: `planner.tasks.<id>`,
// `planner.ruleState.<key>`, `planner.settings.<key>`, each holding that one
// item as a JSON string. A write only ever touches the items that changed, so
// two devices — or two accounts sharing a planner — editing different tasks at
// the same time both keep their edit. The previous design wrote the whole
// document on every keystroke, which meant whichever device wrote last silently
// erased everything the other had done since it last heard from the cloud.
//
// Every device keeps `base`: the cloud copy as it last saw it, plus its own
// writes. What this device changed is exactly diff(base, local), and a snapshot
// from the cloud is applied by REBASING — take the remote copy and replay those
// local changes on top. Deleting is a deleteField on that item's key, so a
// delete made on one device cannot be undone by another device's unrelated edit.
// Two edits to the SAME item still resolve last-writer-wins, which is the only
// sane answer for a to-do list.
//
// `base` is persisted next to the planner, so an edit made offline and a reload
// later is still recognised as this device's edit and still gets sent.
//
// Each item is a string rather than a nested map for two reasons: Firestore
// indexes every nested field and caps a document at 40,000 index entries, which
// a year of tasks with a dozen fields each would reach; and a string compares
// exactly, where maps come back with their keys re-sorted.
//
// There is still exactly one moment that merges by union: the first time a
// browser holding a planner that has never been in the cloud signs into an
// account. Those items cannot be something deleted elsewhere, so a union there
// loses nothing. Any other first attach — a new device, a joined planner — takes
// the cloud copy as it is.

import { db } from './firebase.js';
import * as store from './store.js';
import {
  doc, onSnapshot, setDoc, updateDoc, deleteField, FieldPath, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

export const COLLECTION = 'openplan';
export const USERS = 'openplan-users';
export const CODES = 'openplan-codes';
const FIELD = 'planner';  // per-item copy; `doc` is the legacy whole-document one
const PUSH_DELAY = 700;   // ms of quiet before a write; typing is bursty

const ITEM_LISTS = ['tasks', 'assignments', 'rules'];
const KEYED = ['settings', 'ruleState'];
const SECTIONS = [...ITEM_LISTS, ...KEYED];

let unsubscribe = null;        // the planner listener
let unsubscribePointer = null; // which planner this account opens
let pushTimer = null;
let ref = null;
let uid = null;
let plannerId = null;          // the document actually open — yours, or one you joined
let base = null;               // encoded cloud copy as last seen, plus our own writes
let attached = false;          // the first snapshot of this planner has been handled
let attachSeq = 0;             // discards callbacks from a listener already torn down
let inflight = new Map();      // [section, key] → writes sent and not yet acknowledged
let rewriting = false;         // a whole-planner write is on its way

export function currentPlannerId() { return plannerId; }
export function isGuest() { return !!plannerId && plannerId !== uid; }

const pointerKey = (id) => `openplan-planner:${id}`;
const baseKey = (id) => `openplan-base:${id}`;
// Written by the previous sync design; still read, so a device that synced
// under it is not mistaken for one holding never-synced data.
const legacySyncedFlag = (id) => `openplan-synced:${id}`;

function setStatus(status, detail = '') {
  window.dispatchEvent(new CustomEvent('openplan:sync', { detail: { status, detail } }));
}

// ── Encoding ─────────────────────────────────────────────────────────────────

/** The planner as { section: { key: json } } — the shape stored in Firestore
 *  and the shape every comparison below works on. */
export function encode(d) {
  const out = {};
  ITEM_LISTS.forEach(s => {
    out[s] = {};
    (Array.isArray(d?.[s]) ? d[s] : []).forEach(item => {
      if (item?.id) out[s][item.id] = JSON.stringify(canonical(item));
    });
  });
  KEYED.forEach(s => {
    out[s] = {};
    Object.entries(d?.[s] || {}).forEach(([k, v]) => {
      if (v !== undefined) out[s][k] = JSON.stringify(canonical(v));
    });
  });
  return out;
}

/** Back to the store's shape. Lists come back in creation order, which is the
 *  order they were appended in; the board sorts by `order` itself. */
export function decode(enc) {
  const parse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
  const out = { version: 1 };
  ITEM_LISTS.forEach(s => {
    out[s] = Object.values(enc?.[s] || {})
      .map(parse)
      .filter(item => item && typeof item === 'object' && item.id)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)));
  });
  KEYED.forEach(s => {
    out[s] = {};
    Object.entries(enc?.[s] || {}).forEach(([k, v]) => {
      const value = parse(v);
      if (value !== undefined) out[s][k] = value;
    });
  });
  return out;
}

/** Whatever Firestore handed back, reduced to sections of strings, so a
 *  malformed field can never reach the store. */
function clean(remote) {
  const out = {};
  SECTIONS.forEach(s => {
    out[s] = {};
    Object.entries(remote?.[s] || {}).forEach(([k, v]) => {
      if (typeof v === 'string') out[s][k] = v;
    });
  });
  return out;
}

const empty = () => clean(null);

/** The changes that turn `from` into `to`, as [section, key, json | null]. */
export function diff(from, to) {
  const ops = [];
  SECTIONS.forEach(s => {
    const a = from?.[s] || {};
    const b = to?.[s] || {};
    Object.keys(b).forEach(k => { if (a[k] !== b[k]) ops.push([s, k, b[k]]); });
    Object.keys(a).forEach(k => { if (!Object.hasOwn(b, k)) ops.push([s, k, null]); });
  });
  return ops;
}

export function apply(enc, ops) {
  const out = {};
  SECTIONS.forEach(s => { out[s] = { ...(enc?.[s] || {}) }; });
  ops.forEach(([s, k, v]) => {
    if (v === null) delete out[s][k];
    else out[s][k] = v;
  });
  return out;
}

/** Key-order-blind form, so the same item always encodes to the same string. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, k) => {
      // A key holding undefined is absent once stored.
      if (value[k] !== undefined) out[k] = canonical(value[k]);
      return out;
    }, {});
  }
  return value;
}

// ── Persisted base ───────────────────────────────────────────────────────────

function saveBase() {
  // Until a whole-planner rewrite lands, the previous persisted base is the
  // only one known to be true.
  if (!uid || !plannerId || !base || rewriting) return;
  // `base` includes writes the SDK has applied locally but not yet delivered,
  // and those are not durable: a reload can lose them. What is persisted keeps
  // the previous value for anything still in flight, so after a reload the
  // edit still shows up as this device's own change and is sent again.
  let durable = base;
  if (inflight.size) {
    const prev = loadBase(plannerId) || empty();
    durable = apply(base, []);
    inflight.forEach((_, id) => {
      const [s, k] = JSON.parse(id);
      if (Object.hasOwn(prev[s], k)) durable[s][k] = prev[s][k];
      else delete durable[s][k];
    });
  }
  try {
    localStorage.setItem(baseKey(uid), JSON.stringify({ plannerId, enc: durable }));
  } catch (err) {
    console.warn('[sync] could not persist sync base', err);
  }
}

function loadBase(forPlanner) {
  try {
    const saved = JSON.parse(localStorage.getItem(baseKey(uid)) || 'null');
    return saved?.plannerId === forPlanner ? clean(saved.enc) : null;
  } catch { return null; }
}

// ── Attaching ────────────────────────────────────────────────────────────────

/** Starts mirroring `userId`'s planner. Safe to call repeatedly; each call
 *  tears down the previous subscription first.
 *
 *  Which planner that is comes from a pointer the account can change from any
 *  device (joining or leaving a shared planner), so it is listened to rather
 *  than read once — otherwise a phone left open keeps writing to the old
 *  planner until someone thinks to reload it. */
export async function startSync(userId) {
  stopSync();
  if (!userId) return;

  uid = userId;
  setStatus('syncing');
  store.setLocalChangeHandler(schedulePush);

  // The last planner this browser opened for this account. Attaching to it
  // straight away means a guest who starts offline still sees the shared
  // planner, rather than silently falling back to — and writing into — their own.
  let remembered = null;
  try { remembered = localStorage.getItem(pointerKey(userId)); } catch { /* storage blocked */ }
  if (remembered) attach(remembered);

  unsubscribePointer = onSnapshot(doc(db, USERS, userId), (snap) => {
    if (uid !== userId) return;
    // A cold cache cannot answer "no pointer", only the server can.
    if (!snap.exists() && snap.metadata.fromCache && !remembered) return;
    attach(snap.data()?.plannerId || userId);
  }, (err) => {
    // Being unable to read the pointer must not lock anyone out of the planner
    // they definitely own.
    console.warn('[sync] could not read planner pointer', err);
    if (uid === userId && !plannerId) attach(userId);
  });
}

function attach(id) {
  if (!uid || (id === plannerId && unsubscribe)) return;

  // An edit still waiting in the debounce belongs to the planner it was made in.
  flushPush();
  unsubscribe?.();

  plannerId = id;
  // Storage full or blocked must not stop the listener below from starting.
  try { localStorage.setItem(pointerKey(uid), id); } catch {}
  ref = doc(db, COLLECTION, id);
  base = null;
  attached = false;
  inflight = new Map();
  rewriting = false;

  const seq = ++attachSeq;
  // Metadata changes are included so the status dot can go green when a write
  // is acknowledged; the handler is idempotent, so the extra calls are free.
  unsubscribe = onSnapshot(ref, { includeMetadataChanges: true },
    (snap) => { if (seq === attachSeq) onPlannerSnapshot(snap); },
    (err) => { if (seq === attachSeq) onPlannerError(err); });
}

function onPlannerSnapshot(snap) {
  if (!snap.exists()) {
    // A cold cache says "missing" about documents that exist. Creating one on
    // its word would overwrite the real planner — members list and all — the
    // moment the device came back online.
    if (snap.metadata.fromCache) { setStatus(navigator.onLine ? 'syncing' : 'offline'); return; }
    // A guest never creates the planner it joined. If it is gone, the owner
    // deleted it; go home rather than inventing a replacement.
    if (isGuest()) { leaveSharedPlanner('That shared planner no longer exists.'); return; }
    create();
    return;
  }

  const data = snap.data() || {};

  // Membership is carried alongside the planner, so the linking UI can render
  // without a second listener.
  window.dispatchEvent(new CustomEvent('openplan:members', {
    detail: {
      plannerId,
      owner: plannerId,
      members: data.members || [],
      memberInfo: data.memberInfo || {},
      joinable: !!data.joinable,
      inviteExpires: Number(data.inviteExpires) || 0,
    },
  }));

  let remote = null;
  let rewrite = false;  // the cloud has no per-item copy yet; write one whole
  if (data[FIELD] && typeof data[FIELD] === 'object') {
    remote = clean(data[FIELD]);
  } else if (data.doc && typeof data.doc === 'object') {
    remote = encode(data.doc);  // written by the previous design
    rewrite = true;
  } else {
    rewrite = true;
  }

  // On a reload the persisted cache can be older than the base this device
  // last saw, and adopting it would briefly roll the board back. The server's
  // answer is moments away; the local copy is the better thing to show until
  // then. Offline, the cache is all there is.
  if (!attached && snap.metadata.fromCache && navigator.onLine && loadBase(plannerId)) {
    setStatus('syncing');
    return;
  }

  const local = encode(store.snapshot());
  let pending;
  if (attached) {
    pending = diff(base, local);
  } else {
    const saved = loadBase(plannerId);
    if (saved) pending = diff(saved, local);                // same device, same planner
    else if (!remote) pending = diff(empty(), local);       // nothing in the cloud to lose
    else if (mayUnion()) pending = diff(remote, encode(mergeDocuments(decode(remote), store.snapshot())));
    else pending = [];                                      // take the cloud copy
    attached = true;
  }

  const next = apply(remote || empty(), pending);

  if (rewrite) {
    base = next;
    rewriting = true;
    const target = ref;
    write({ [FIELD]: next, updatedAt: serverTimestamp() }).finally(() => {
      if (target !== ref) return;
      rewriting = false;
      saveBase();
    });
  } else {
    base = remote;
    saveBase();
  }

  if (diff(local, next).length) store.replaceAll(decode(next));

  // Local edits still to send — carried over from before a reload, or the store
  // normalising a document it had to migrate on the way in.
  if (diff(base, encode(store.snapshot())).length && !pushTimer) schedulePush();

  if (pushTimer || snap.metadata.hasPendingWrites) setStatus('syncing');
  else if (snap.metadata.fromCache) setStatus(navigator.onLine ? 'syncing' : 'offline');
  else setStatus('synced');
}

async function onPlannerError(err) {
  console.error('[sync] listener failed', err);
  // Losing access to a planner you were a guest on means the owner removed
  // you. Fall back to your own rather than sitting on a dead listener — the
  // alternative is an app that looks broken for a reason it cannot explain.
  if (err?.code === 'permission-denied' && isGuest()) {
    leaveSharedPlanner('You were removed from that shared planner.');
    return;
  }
  setStatus('error', describeSyncError(err));
}

/** Only a browser holding a planner that has never been in the cloud may fold
 *  it into the account's. Anything else — a guest, a device that has synced
 *  before, data that came from a different planner — takes the cloud copy. */
function mayUnion() {
  if (isGuest() || store.isEmpty()) return false;
  // Can't tell whether this browser synced before: take the cloud copy (the
  // safe answer) instead of throwing.
  try { localStorage.length; } catch { return false; }
  if (localStorage.getItem(baseKey(uid))) return false;
  if (localStorage.getItem(legacySyncedFlag(plannerId))) return false;
  for (let i = 0; i < localStorage.length; i++) {
    if (localStorage.key(i)?.startsWith('openplan-synced:')) return false;
  }
  return true;
}

function create() {
  base = encode(store.snapshot());
  attached = true;
  saveBase();
  write({ [FIELD]: base, members: [uid], joinable: false, inviteExpires: 0, updatedAt: serverTimestamp() }, true);
}

// ── Leaving and stopping ─────────────────────────────────────────────────────

/** Points this account back at its own planner and reattaches. */
export async function leaveSharedPlanner(message = '') {
  const me = uid;
  if (!me) return;
  // Not awaited: the write resolves only once the server has it, and going
  // home must not wait on a connection.
  setDoc(doc(db, USERS, me), { plannerId: me }, { merge: true })
    .catch(err => console.warn('[sync] could not reset planner pointer', err));
  if (message) window.dispatchEvent(new CustomEvent('openplan:unlinked', { detail: message }));
  attach(me);
}

/** Switches to a planner this account has just been pointed at, without
 *  waiting for the pointer listener to notice its own write. */
export function openPlanner(id) { attach(id); }

export function stopSync() {
  flushPush();
  store.setLocalChangeHandler(null);
  clearTimeout(pushTimer);
  pushTimer = null;
  unsubscribe?.();
  unsubscribePointer?.();
  unsubscribe = null;
  unsubscribePointer = null;
  attachSeq++;
  ref = null;
  uid = null;
  plannerId = null;
  base = null;
  attached = false;
  setStatus('idle');
}

// ── Pushing ──────────────────────────────────────────────────────────────────

function schedulePush() {
  if (!ref) return;
  setStatus('syncing');
  clearTimeout(pushTimer);
  pushTimer = setTimeout(push, PUSH_DELAY);
}

/** Sends only what changed since the cloud copy this device last saw. */
function push() {
  clearTimeout(pushTimer);
  pushTimer = null;
  // Before the first snapshot there is no base to diff against; that snapshot
  // replays these edits itself.
  if (!ref || !attached) return;

  const ops = diff(base, encode(store.snapshot()));
  // Undone within the debounce: nothing to send, and no snapshot coming to
  // clear the "saving" state either.
  if (!ops.length) { setStatus(navigator.onLine ? 'synced' : 'offline'); return; }

  const args = [];
  ops.forEach(([section, key, value]) => {
    args.push(new FieldPath(FIELD, section, key), value === null ? deleteField() : value);
  });
  args.push('updatedAt', serverTimestamp());

  // `base` is deliberately NOT advanced here. The SDK fires a snapshot that
  // already contains this write, and that snapshot moves the base. Advancing it
  // now would record the edit as delivered before the SDK has even queued it —
  // and a reload in that gap would then drop the edit instead of resending it.
  // Sending the same change twice meanwhile is harmless: it is idempotent.
  const keys = ops.map(([section, key]) => JSON.stringify([section, key]));
  const tracking = inflight;
  keys.forEach(k => tracking.set(k, (tracking.get(k) || 0) + 1));
  write(args).finally(() => {
    keys.forEach(k => {
      const left = (tracking.get(k) || 1) - 1;
      if (left) tracking.set(k, left); else tracking.delete(k);
    });
    // The acknowledgement arrives as a metadata-only snapshot, which may land
    // before this; persist again so the delivered edit is recorded either way.
    if (tracking === inflight) saveBase();
  });
}

/** One write, offline-safe. The promise settles only when the server has it,
 *  so nothing waits on it; the snapshot listener reports progress. */
function write(payload, isCreate = false) {
  const target = ref;
  const owner = plannerId === uid;
  const sent = isCreate
    ? setDoc(target, payload)
    : Array.isArray(payload) ? updateDoc(target, ...payload) : updateDoc(target, payload);
  return sent.catch(err => {
    if (target !== ref) return;
    // The owner's planner vanished under us (deleted from the console, say).
    if (err?.code === 'not-found' && !isCreate && owner) { create(); return; }
    console.error('[sync] write failed', err);
    setStatus('error', describeSyncError(err));
  });
}

/** Sends a pending edit now rather than after the debounce. A phone switches
 *  apps and a laptop lid closes well inside PUSH_DELAY, and a write that was
 *  never issued is one the offline queue cannot save either. */
export function flushPush() {
  if (pushTimer) push();
}

// Leaving the page is the last chance to send an edit still in its debounce.
window.addEventListener('pagehide', () => flushPush());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPush();
});

/** Union of two planner documents by item id, with `primary` winning any
 *  collision. Used at most once per browser per account — see the header.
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
