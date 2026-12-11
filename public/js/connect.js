// connect.js — the consent page for the OpenPlan MCP connector (connect.html).
//
// The MCP server sent the browser here with a one-time handle in the URL
// fragment. This page asks the server who is asking (and where access would
// go), shows that, and on Allow posts this account's Firebase ID token and
// refresh token back to the server, which finishes the OAuth flow and hands
// back Claude's callback URL to go to.
//
// The tokens only ever go to the one hardcoded server below, never to a URL
// taken from the request, and only after an explicit click.

import { auth, signIn, signOut, whenAuthReady, onAuthStateChanged } from './firebase.js';

const SERVER = 'https://openplan-mcp.openplan.workers.dev';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// theme-preload.js marks returning users so the app can show a spinner while
// their session restores, and hides the card until auth.js clears the mark.
// This page has no spinner and no auth.js, so for anyone who has signed in
// before the card would simply never appear: clear it here, straight away.
document.documentElement.removeAttribute('data-returning');

const handle = new URLSearchParams(location.hash.slice(1)).get('h');
let request = null;

function fail(message) {
  $('sub').textContent = '';
  $('body').innerHTML = '';
  $('error').textContent = message;
  $('error').hidden = false;
}

async function post(path, body) {
  const res = await fetch(`${SERVER}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `The connector answered ${res.status}.`);
  return json;
}

function renderSignIn() {
  $('sub').textContent = 'Sign in with the Google account your planner belongs to.';
  $('body').innerHTML = `
    <button class="auth-google" id="signin" type="button">
      <i class="bi bi-google" aria-hidden="true"></i> Continue with Google
    </button>`;
  $('signin').addEventListener('click', async () => {
    $('signin').disabled = true;
    try { await signIn(); } catch (err) {
      if (err?.code !== 'auth/popup-closed-by-user') fail(`Sign-in failed${err?.code ? ` (${err.code})` : ''}.`);
    } finally { $('signin') && ($('signin').disabled = false); }
  });
}

// Which assistant the request came from, by where access is being sent.
function appName(host) {
  if (/(^|\.)chatgpt\.com$/.test(host || '')) return 'ChatGPT';
  if (/(^|\.)claude\.(ai|com)$/.test(host || '')) return 'Claude';
  return host || 'the app';
}

function renderConsent(user) {
  $('title').textContent = `Connect to ${appName(request.redirectHost)}`;
  const who = request.clientDomain || request.clientName;
  $('sub').innerHTML = `<span class="connect-who">${esc(who)}</span> wants to use your OpenPlan.
    Access goes to <strong>${esc(request.redirectHost)}</strong>.`;
  $('body').innerHTML = `
    <ul class="connect-list">
      <li><i class="bi bi-eye" aria-hidden="true"></i><span>See your week, homework, routines and Schoology grades</span></li>
      <li><i class="bi bi-pencil" aria-hidden="true"></i><span>Add and edit tasks, homework and repeating tasks, tick things off, change settings, and plan Schoology work onto your board</span></li>
      <li><i class="bi bi-trash" aria-hidden="true"></i><span>Delete tasks, homework and repeating tasks, after asking you first</span></li>
      <li class="no"><i class="bi bi-shield-check" aria-hidden="true"></i><span>It cannot import over or erase your whole planner</span></li>
    </ul>
    <div class="connect-actions">
      <button class="btn btn--ghost" id="deny" type="button">Cancel</button>
      <button class="btn btn--primary" id="allow" type="button"><i class="bi bi-check-lg" aria-hidden="true"></i> Allow</button>
    </div>
    <p class="connect-account">Signed in as ${esc(user.email || user.displayName || 'you')} ·
      <a href="#" id="switch">use another account</a></p>`;

  $('allow').addEventListener('click', async () => {
    $('allow').disabled = true;
    $('deny').disabled = true;
    try {
      const idToken = await user.getIdToken(true);
      const { redirectTo } = await post('/connect/complete', { h: handle, idToken, refreshToken: user.refreshToken });
      $('sub').textContent = `Connected. Taking you back to ${appName(request.redirectHost)}…`;
      $('body').innerHTML = '';
      location.assign(redirectTo);
    } catch (err) {
      fail(err.message);
    }
  });
  $('deny').addEventListener('click', async () => {
    try {
      const { redirectTo } = await post('/connect/deny', { h: handle });
      if (redirectTo) { location.assign(redirectTo); return; }
    } catch { /* fall through */ }
    fail('Cancelled. You can close this tab.');
  });
  $('switch').addEventListener('click', async (e) => {
    e.preventDefault();
    await signOut();
  });
}

async function start() {
  if (!/^[0-9a-f]{48}$/.test(handle || '')) {
    fail('This page opens when you connect OpenPlan from Claude (Settings → Connectors) or ChatGPT (Settings → Apps & Connectors).');
    return;
  }
  try {
    const res = await fetch(`${SERVER}/connect/info?h=${handle}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'This connection request is not valid.');
    request = body;
  } catch (err) {
    fail(err.message);
    return;
  }

  await whenAuthReady();
  onAuthStateChanged(auth, (user) => {
    $('error').hidden = true;
    if (user) renderConsent(user); else renderSignIn();
  });
}

start();
