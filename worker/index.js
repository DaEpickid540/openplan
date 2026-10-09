// index.js — the Cloudflare Worker behind the Grades page.
//
// It exists because api.schoology.com sends no CORS headers, so the page
// cannot call Schoology itself. The page POSTs the account's Schoology key and
// secret (saved in Settings, on the account's private Firestore doc) along
// with a Firebase ID token; this signs the Schoology calls and returns the
// class list (/grades/sections) or one class's grades (/grades/section).
// It stores nothing.
//
// The ID token check is what stops this being an open Schoology relay for
// anyone who finds the URL: only accounts signed into this Firebase project
// get an answer, and each one can only use credentials it already holds.
//
// Configuration lives in wrangler.toml: FIREBASE_PROJECT and ALLOWED_ORIGINS.
// There are no secrets to set.

import { listSections, readSection } from './schoology.js';

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export default {
  async fetch(req, env) {
    const cors = corsHeaders(req.headers.get('Origin'), env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(req.url);
    const route = { '/grades/sections': 'sections', '/grades/section': 'section' }[url.pathname];
    if (!route) return json({ error: 'Not found' }, 404, cors);
    if (req.method !== 'POST') return json({ error: 'Use POST.' }, 405, cors);

    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    try {
      await verifyFirebaseToken(token, env.FIREBASE_PROJECT);
    } catch (err) {
      return json({ error: `Not signed in (${err.message}). Reload and sign in again.` }, 401, cors);
    }

    const body = await req.json().catch(() => ({}));
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    const secret = typeof body.secret === 'string' ? body.secret.trim() : '';
    if (!key || !secret) {
      return json({ error: 'Add your Schoology API key and secret in Settings → Schoology first.' }, 400, cors);
    }

    try {
      if (route === 'sections') return json(await listSections({ key, secret }), 200, cors);

      // Both ids go into Schoology URL paths, so they must be plain numbers.
      const userId = String(body.userId ?? '');
      const sectionId = String(body.sectionId ?? '');
      if (!/^\d+$/.test(userId) || !/^\d+$/.test(sectionId)) {
        return json({ error: 'userId and sectionId must be numeric.' }, 400, cors);
      }
      return json(await readSection({ key, secret }, { userId, sectionId }), 200, cors);
    } catch (err) {
      return json({ error: err.message || 'Schoology request failed.' }, 502, cors);
    }
  },
};

// ── Helpers ──────────────────────────────────────────────────────────────────

function list(s) { return String(s || '').split(',').map(x => x.trim()).filter(Boolean); }

function corsHeaders(origin, env) {
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && list(env.ALLOWED_ORIGINS).includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    // Grades are private and change; nothing between here and the page should keep a copy.
    headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function b64urlDecode(s) {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  return Uint8Array.from(atob(pad), c => c.charCodeAt(0));
}

// ── Firebase ID token verification ───────────────────────────────────────────

let jwksCache = { keys: null, until: 0 };

async function signingKeys() {
  if (jwksCache.keys && Date.now() < jwksCache.until) return jwksCache.keys;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new Error('could not fetch Google signing keys');
  const { keys } = await res.json();
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('Cache-Control') || '')?.[1]) || 3600;
  jwksCache = { keys, until: Date.now() + maxAge * 1000 };
  return keys;
}

/** Verifies a Firebase Auth ID token the way the Admin SDK does: RS256 against
 *  Google's published keys, then audience, issuer, expiry and subject. */
async function verifyFirebaseToken(token, projectId) {
  if (!projectId) throw new Error('FIREBASE_PROJECT is not set');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('missing token');

  const decoder = new TextDecoder();
  const header = JSON.parse(decoder.decode(b64urlDecode(parts[0])));
  const payload = JSON.parse(decoder.decode(b64urlDecode(parts[1])));
  if (header.alg !== 'RS256') throw new Error('bad algorithm');

  const jwk = (await signingKeys()).find(k => k.kid === header.kid);
  if (!jwk) throw new Error('unknown signing key');
  const key = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64urlDecode(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Error('bad signature');

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new Error('wrong audience');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('wrong issuer');
  if (!(payload.exp > now)) throw new Error('expired');
  if (!(payload.iat <= now + 60)) throw new Error('issued in the future');
  if (!payload.sub) throw new Error('no subject');
  return payload;
}
