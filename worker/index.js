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
import { verifyFirebaseToken } from './firebase-auth.js';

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

      // These ids go into Schoology URL paths, so they must be plain numbers.
      const userId = String(body.userId ?? '');
      const sectionId = String(body.sectionId ?? '');
      const gradeSectionId = body.gradeSectionId == null ? null : String(body.gradeSectionId);
      if (!/^\d+$/.test(userId) || !/^\d+$/.test(sectionId) || (gradeSectionId && !/^\d+$/.test(gradeSectionId))) {
        return json({ error: 'userId, sectionId and gradeSectionId must be numeric.' }, 400, cors);
      }
      return json(await readSection({ key, secret }, { userId, sectionId, gradeSectionId }), 200, cors);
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
