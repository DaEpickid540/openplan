// connect.js — the authorisation step of the OAuth flow: how a Claude
// connector gets permission to act as you in OpenPlan.
//
//   Claude ──/authorize──▶ here ──302──▶ openplan.web.app/connect#h=…
//                                         (you are signed in there already;
//                                          you see who is asking, and Allow)
//   connect page ──POST /connect/complete { h, idToken, refreshToken }──▶ here
//   here ──completeAuthorization──▶ { redirectTo: Claude's callback + code }
//
// The connect page lives on openplan.web.app because that is where Firebase
// sign-in is already set up and where your session already is; signing in
// on this Worker's own domain would need it added to the project's
// authorised domains, and would be a second sign-in for no reason.
//
// The refresh token the page sends is stored inside the OAuth grant, which
// workers-oauth-provider encrypts with a key derived from the issued token:
// it never sits in KV readable on its own.
//
// Only Claude and ChatGPT may connect. The redirect target must be on
// ALLOWED_REDIRECT_HOSTS (claude.ai, claude.com, chatgpt.com),
// so a link made to look like "connect OpenPlan" cannot send your planner's
// keys anywhere else.

import { verifyFirebaseToken } from '../../worker/firebase-auth.js';
import { refreshTokenOwner } from './firestore.js';

const HANDLE_TTL = 600; // seconds a consent page has to be answered

function list(s) { return String(s || '').split(',').map(x => x.trim()).filter(Boolean); }

function cors(request, env) {
  const origin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
  if (origin && list(env.CONNECT_ORIGINS).includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function page(title, message, status = 400) {
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:12vh auto;padding:0 16px;line-height:1.5;color:#222">
<h1 style="font-size:1.3rem">${esc(title)}</h1><p>${esc(message)}</p></body>`, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' },
  });
}

const handleKey = (h) => `openplan-connect:${h}`;

function newHandle() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function takeHandle(env, h) {
  if (!/^[0-9a-f]{48}$/.test(String(h || ''))) return null;
  const raw = await env.OAUTH_KV.get(handleKey(h));
  if (!raw) return null;
  // Spent on use. KV deletes take up to a minute to reach every edge, so this
  // is not a hard guarantee — and does not need to be: a replayed handle can
  // only mint another code for the same request, which goes to the same
  // Claude callback and is useless without Claude's PKCE verifier.
  await env.OAUTH_KV.delete(handleKey(h));
  try { return JSON.parse(raw); } catch { return null; }
}

export async function handleConnect(request, env) {
  const url = new URL(request.url);

  if (url.pathname === '/authorize' && request.method === 'GET') {
    let authReq, consent;
    try {
      authReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      consent = await env.OAUTH_PROVIDER.describeConsent(authReq);
    } catch (err) {
      return page('Cannot connect', `This connection request is not valid: ${err.message || err}`);
    }
    if (!list(env.ALLOWED_REDIRECT_HOSTS).includes(consent.redirectHost)) {
      return page('Cannot connect', `OpenPlan only connects to Claude or ChatGPT. This request would send access to ${consent.redirectHost}.`, 403);
    }
    const h = newHandle();
    await env.OAUTH_KV.put(handleKey(h), JSON.stringify({
      authReq,
      clientName: consent.clientName,
      clientDomain: consent.clientDomain || null,
      redirectHost: consent.redirectHost,
    }), { expirationTtl: HANDLE_TTL });
    // In the fragment, so it never reaches a server log or a Referer header.
    return Response.redirect(`${env.CONNECT_URL}#h=${h}`, 302);
  }

  if (url.pathname.startsWith('/connect/')) {
    const headers = cors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });

    if (url.pathname === '/connect/info' && request.method === 'GET') {
      const h = url.searchParams.get('h');
      if (!/^[0-9a-f]{48}$/.test(String(h || ''))) return json({ error: 'Bad link.' }, 400, headers);
      const raw = await env.OAUTH_KV.get(handleKey(h));
      if (!raw) return json({ error: 'This connection request has expired. Start again from the app you were connecting.' }, 410, headers);
      let rec;
      try { rec = JSON.parse(raw); } catch { rec = null; }
      if (!rec) return json({ error: 'This connection request has expired. Start again from the app you were connecting.' }, 410, headers);
      return json({ clientName: rec.clientName, clientDomain: rec.clientDomain, redirectHost: rec.redirectHost }, 200, headers);
    }

    if (url.pathname === '/connect/complete' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      let claims;
      try {
        claims = await verifyFirebaseToken(String(body.idToken || ''), env.FIREBASE_PROJECT);
      } catch (err) {
        // verifyFirebaseToken's own reasons are worth showing; anything else
        // is a token too mangled to parse, and its parser's words are noise.
        const known = /^(missing token|bad |unknown signing key|wrong |expired|issued in the future|no subject)/.test(err.message);
        return json({ error: `Not signed in (${known ? err.message : 'malformed token'}). Reload and try again.` }, 401, headers);
      }
      // The refresh token must be live and belong to the same account as the
      // ID token; otherwise the grant would act as someone other than who
      // pressed Allow.
      const owner = await refreshTokenOwner(env, String(body.refreshToken || ''));
      if (owner !== claims.sub) return json({ error: 'Sign-in tokens did not match. Reload and try again.' }, 401, headers);

      const rec = await takeHandle(env, body.h);
      if (!rec) return json({ error: 'This connection request has expired. Start again from the app you were connecting.' }, 410, headers);

      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: rec.authReq,
        userId: claims.sub,
        metadata: { label: claims.email || claims.sub, connectedAt: Date.now() },
        scope: rec.authReq.scope?.length ? rec.authReq.scope : ['planner'],
        props: { uid: claims.sub, email: claims.email || null, refreshToken: String(body.refreshToken) },
      });
      return json({ redirectTo }, 200, headers);
    }

    if (url.pathname === '/connect/deny' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const rec = await takeHandle(env, body.h);
      if (!rec) return json({ redirectTo: null }, 200, headers);
      const back = new URL(rec.authReq.redirectUri);
      back.searchParams.set('error', 'access_denied');
      if (rec.authReq.state) back.searchParams.set('state', rec.authReq.state);
      if (rec.authReq.issuer) back.searchParams.set('iss', rec.authReq.issuer);
      return json({ redirectTo: back.href }, 200, headers);
    }

    return json({ error: 'Not found' }, 404, headers);
  }

  if (url.pathname === '/' && request.method === 'GET') {
    return page('OpenPlan MCP', 'This is the OpenPlan connector for Claude and ChatGPT. Add this server\'s /mcp URL as a custom connector to use it.', 200);
  }
  return new Response('Not found', { status: 404 });
}
