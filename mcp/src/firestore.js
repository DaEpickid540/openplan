// firestore.js — the MCP server's way into the planner: a Firebase session
// for the connected account, and Firestore's REST API used AS that account.
//
// No Admin SDK and no service account. personal-suite-ca587 is shared with
// other apps, and an admin credential would walk past every app's security
// rules; this signs in as you instead, so the same openplan rules that guard
// the browser guard Claude.
//
// Writes go in exactly the shape sync.js writes them: one field per item
// (`planner.tasks.<id>`), each a canonical JSON string, under an update mask
// naming only those fields. To the open tabs a write from here looks like a
// write from another device — their listener rebases on top of it, and
// nothing they are holding is overwritten.

export class ToolError extends Error {}

const SECTIONS = ['tasks', 'assignments', 'rules', 'settings', 'ruleState'];
const ITEM_LISTS = ['tasks', 'assignments', 'rules'];

// ── Session ──────────────────────────────────────────────────────────────────

// uid → { token, exp }. Per isolate; a cold start just exchanges again.
const idTokens = new Map();

/** A Firebase ID token for the connected account, from the refresh token the
 *  connect page handed over when the connector was authorised. */
export async function idTokenFor(env, props) {
  const hit = idTokens.get(props.uid);
  if (hit && hit.exp - Date.now() > 60_000) return hit.token;

  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${env.FIREBASE_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: props.refreshToken }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id_token) {
    throw new ToolError('Your OpenPlan sign-in has expired or been revoked. Disconnect and reconnect the OpenPlan connector in Claude.');
  }
  if (body.user_id !== props.uid) throw new ToolError('The OpenPlan sign-in does not match this connection. Reconnect the connector.');
  idTokens.set(props.uid, { token: body.id_token, exp: Date.now() + Number(body.expires_in || 3600) * 1000 });
  return body.id_token;
}

/** Exchanges a refresh token once, for the connect step: proves it is live
 *  and names the account it belongs to. */
export async function refreshTokenOwner(env, refreshToken) {
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${env.FIREBASE_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  });
  const body = await res.json().catch(() => ({}));
  return res.ok ? body.user_id : null;
}

// ── Documents ────────────────────────────────────────────────────────────────

const docsRoot = (env) => `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents`;
const docName = (env, path) => `projects/${env.FIREBASE_PROJECT}/databases/(default)/documents/${path}`;

async function firestore(env, token, url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  if (res.status === 404) return null;
  const body = await res.json().catch(() => ({}));
  if (res.status === 403) throw new ToolError('Firestore refused this (permission denied). The planner may have been unshared from this account.');
  if (!res.ok) throw new ToolError(`Firestore answered ${res.status}: ${body.error?.message || 'unknown error'}`);
  return body;
}

export function getDocument(env, token, path) {
  return firestore(env, token, `${docsRoot(env)}/${path}`);
}

/** Every value under a map field, as { key: string }. */
function stringMap(mapValue) {
  const out = {};
  for (const [k, v] of Object.entries(mapValue?.fields || {})) {
    if (typeof v.stringValue === 'string') out[k] = v.stringValue;
  }
  return out;
}

/** The decoded planner the account opens — its own, or the one it joined —
 *  plus the account's private user doc (which also holds the Schoology key). */
export async function loadPlanner(env, token, uid) {
  const userDoc = await getDocument(env, token, `openplan-users/${uid}`);
  const plannerId = userDoc?.fields?.plannerId?.stringValue || uid;
  const doc = await getDocument(env, token, `openplan/${plannerId}`);
  if (!doc) throw new ToolError('There is no planner in the cloud yet. Open OpenPlan once while signed in.');

  const planner = doc.fields?.planner?.mapValue;
  if (!planner) throw new ToolError('This planner is still in the old storage format. Open OpenPlan once to upgrade it, then try again.');

  const enc = {};
  for (const s of SECTIONS) enc[s] = stringMap(planner.fields?.[s]?.mapValue);
  return { plannerId, state: decode(enc), userDoc };
}

/** sync.js's decode: lists in creation order, keyed sections as objects. */
function decode(enc) {
  const parse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
  const out = {};
  for (const s of ITEM_LISTS) {
    out[s] = Object.values(enc[s] || {})
      .map(parse)
      .filter(item => item && typeof item === 'object' && item.id)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)));
  }
  for (const s of ['settings', 'ruleState']) {
    out[s] = {};
    for (const [k, v] of Object.entries(enc[s] || {})) {
      const value = parse(v);
      if (value !== undefined) out[s][k] = value;
    }
  }
  return out;
}

/** sync.js's canonical form: keys sorted, undefined dropped — so a string
 *  written here compares equal to the same item written by a browser. */
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, k) => {
      if (value[k] !== undefined) out[k] = canonical(value[k]);
      return out;
    }, {});
  }
  return value;
}

/** A field-path segment, backtick-quoted: ruleState keys hold `|` and `-`. */
function quote(key) {
  return '`' + String(key).replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`';
}

/** Writes item-level changes — [{ section, key, value }] — in one commit.
 *  A null value removes that one field: a deleted item, or a cleared tick.
 *  `currentDocument.exists` keeps a write from ever creating a planner. */
export async function writeItems(env, token, plannerId, changes) {
  if (!changes.length) return;
  const sections = {};
  const fieldPaths = [];
  for (const { section, key, value } of changes) {
    fieldPaths.push(`planner.${section}.${quote(key)}`);
    if (value === null) continue;
    sections[section] ||= { mapValue: { fields: {} } };
    sections[section].mapValue.fields[key] = { stringValue: JSON.stringify(canonical(value)) };
  }
  await firestore(env, token, `${docsRoot(env)}:commit`, {
    method: 'POST',
    body: JSON.stringify({
      writes: [{
        update: { name: docName(env, `openplan/${plannerId}`), fields: { planner: { mapValue: { fields: sections } } } },
        updateMask: { fieldPaths },
        updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
        currentDocument: { exists: true },
      }],
    }),
  });
}
