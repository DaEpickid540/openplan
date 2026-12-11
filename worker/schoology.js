// schoology.js — signed, read-only calls to the Schoology API, and the one
// normalised document the Grades page reads.
//
// Schoology authenticates with two-legged OAuth 1.0a: every request is signed
// with the account's consumer key and secret. That cannot happen in the
// browser — api.schoology.com sends no CORS headers, so a page cannot read a
// single response from it however the request is signed — which is why this
// runs in the Worker.

const API = 'https://api.schoology.com/v1';

/** RFC 3986 encoding, which is stricter than encodeURIComponent about !'()*. */
function enc(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function oauthHeader(method, href, cred) {
  const url = new URL(href);
  const oauth = {
    oauth_consumer_key: cred.key,
    oauth_nonce: crypto.randomUUID().replace(/-/g, ''),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: '',
    oauth_version: '1.0',
  };

  // The signature covers the query string too, so it has to be folded in here.
  const params = [...Object.entries(oauth), ...url.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)])
    .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : 1) : (ak < bk ? -1 : 1)))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const base = [method, enc(`${url.origin}${url.pathname}`), enc(params)].join('&');

  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(`${enc(cred.secret)}&`),
    { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(base)));
  oauth.oauth_signature = btoa(String.fromCharCode(...sig));

  return 'OAuth realm="Schoology API", ' +
    Object.entries(oauth).map(([k, v]) => `${k}="${enc(v)}"`).join(', ');
}

/** GET a Schoology path as JSON.
 *
 *  Redirects are followed by hand: /users/me answers with a 303 to
 *  /users/{id}, and the signature is bound to the URL, so letting fetch follow
 *  it would replay a signature for the wrong address and get a 401. */
async function sgy(cred, pathOrUrl) {
  if (--cred.budget < 0) throw new Error('Too many Schoology requests for one call.');
  let href = pathOrUrl.startsWith('http') ? pathOrUrl : `${API}${pathOrUrl}`;
  let retries = 0;
  for (let hop = 0; hop < 8; hop++) {
    const res = await fetch(href, {
      headers: { Authorization: await oauthHeader('GET', href, cred), Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('Location')) {
      const next = new URL(res.headers.get('Location'), href);
      // The next hop is signed with the user's key; never send that off Schoology.
      if (next.protocol !== 'https:' || !/(^|\.)schoology\.com$/i.test(next.hostname)) {
        throw new Error('Schoology redirected somewhere unexpected.');
      }
      href = next.href;
      cred.budget--;
      continue;
    }
    // Visible in `wrangler tail`. Path and status only: the query holds ids,
    // never credentials (those are in the Authorization header).
    if (!res.ok) console.warn(`[schoology] ${res.status} ${new URL(href).pathname}${new URL(href).search}`);
    if (res.status === 401) throw new Error('Schoology rejected the API key (401). Check the key and secret in Settings → Schoology.');
    if (res.status === 403) throw new Error(`Schoology refused ${new URL(href).pathname} (403).`);
    // Schoology allows 50 requests per 5 seconds. A whole schedule read at
    // once brushes against that, so a 429 waits — as long as Schoology asks,
    // or a growing backoff — and goes again.
    if (res.status === 429 && retries < 3) {
      const asked = Number(res.headers.get('Retry-After'));
      const wait = Number.isFinite(asked) && asked > 0 ? asked * 1000 : 1500 * 2 ** retries;
      await new Promise(r => setTimeout(r, Math.min(wait, 10000)));
      retries++;
      continue;
    }
    if (res.status === 429) throw new Error('Schoology is rate limiting. Try again in a minute.');
    if (!res.ok) throw new Error(`Schoology ${new URL(href).pathname} returned ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }
  throw new Error('Schoology redirected too many times');
}

/** Schoology returns a single object where you would expect a one-item array
 *  often enough that every list read goes through this. */
function arr(x) { return Array.isArray(x) ? x : x == null ? [] : [x]; }

function num(x) {
  if (x === null || x === undefined || x === '') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

/** Runs async jobs a few at a time, so one call never bursts past
 *  Schoology's rate limit. */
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

// ── Reading grades ───────────────────────────────────────────────────────────
//
// Two calls rather than one, because one cannot do it all: a free Worker may
// make 50 subrequests per call, and reading a class properly costs three or
// four. The page calls listSections once, then readSection for each class, a
// few at a time — each its own Worker call with its own allowance.

const BUDGET = 40;

/** Schoology names the same grading period "p1163711" in the grades API and
 *  "1163711" on assignments, so nothing matched across the two and every
 *  ungraded assignment fell outside every period. Everything is keyed by the
 *  bare form; "final" (the course total) stays as it is. */
function periodKey(x) {
  if (x == null || x === '' || x === 0 || x === '0') return null;
  return String(x).replace(/^p(?=\d+$)/, '');
}

function periodTitle(id, title) {
  return title || (id === 'final' ? 'Overall' : '');
}

/** Every page of the bulk grades call — it pages like the other list
 *  endpoints. Used to find classes, not to read them. */
async function bulkGrades(cred, userId) {
  const out = [];
  let next = `/users/${userId}/grades?limit=200`;
  for (let page = 0; next && page < 5; page++) {
    const res = await sgy(cred, next);
    out.push(...arr(res.section));
    next = res.links?.next || null;
  }
  return out;
}

/** Who the key belongs to, and every class: the enrolled list, plus any class
 *  that has grades but is missing from it. Those are flagged `archived` — the
 *  grade history reaches back years (first grade, in one case), so they are
 *  almost always past classes, and the page hides them unless asked. */
export async function listSections({ key, secret }) {
  const cred = { key, secret, budget: BUDGET };
  const me = await sgy(cred, '/users/me');
  const userId = me.uid ?? me.id;
  if (!userId) throw new Error('Schoology did not say who this key belongs to');

  const [sectionsRes, graded] = await Promise.all([
    // List endpoints page at 20 by default, which a full schedule plus a few
    // clubs can pass.
    sgy(cred, `/users/${userId}/sections?limit=100`),
    bulkGrades(cred, userId).catch(() => []),
  ]);

  const listed = arr(sectionsRes.section);

  // Which classes are running today. A student's list holds the whole year —
  // next semester's sections sit there all autumn with categories set up and
  // nothing in them — and reading those costs requests against Schoology's
  // rate limit for nothing. Each section names its grading periods; each
  // period has dates. Done before anything else spends the budget, and a
  // section whose periods cannot be read counts as current: better one empty
  // card than a missing class.
  const termIds = [...new Set(listed.flatMap(s => arr(s.grading_periods).map(String)))].slice(0, 8);
  const terms = new Map((await pool(termIds, 4, (id) =>
    sgy(cred, `/gradingperiods/${id}`).then(p => [id, p], () => [id, null]))).filter(([, p]) => p));
  const today = new Date().toISOString().slice(0, 10);
  const isCurrent = (s) => {
    const dated = arr(s.grading_periods).map(id => terms.get(String(id)))
      .filter(p => typeof p?.start === 'string' && typeof p?.end === 'string');
    return !dated.length || dated.some(p => p.start.slice(0, 10) <= today && today <= p.end.slice(0, 10));
  };
  console.log(`[terms] ${[...terms].map(([id, p]) => `${id} ${String(p.start).slice(0, 10)}..${String(p.end).slice(0, 10)}`).join(' | ') || 'none readable'}`);

  const listedIds = new Set(listed.map(s => String(s.id)));
  const gradedIds = new Set(graded.map(g => String(g.section_id)));
  const unlisted = [...gradedIds].filter(id => !listedIds.has(id));
  const recovered = await pool(unlisted, 4, (id) =>
    sgy(cred, `/sections/${id}`).then(s => ({ ...s, id }), () => ({ id })));

  // Linked sections. A teacher who links their class periods keeps ONE
  // gradebook, under one of those sections — often not yours. You are listed
  // in Chemistry A Bell 5; your Chemistry grades sit under Chemistry A Bell 1,
  // a section you are not listed in. Same course, so that is the match: an
  // active section in the grades response whose course is one of yours is
  // that class's gradebook. (Matching on section id alone is how six of seven
  // classes once read as having no grades.) What is left over and inactive is
  // a genuinely past class — from elementary school, on a real account.
  const mineByCourse = new Map();
  for (const s of listed) {
    const k = String(s.course_id);
    // Two sections of one course (rare): prefer the one running now.
    if (!mineByCourse.has(k) || (isCurrent(s) && !isCurrent(mineByCourse.get(k)))) mineByCourse.set(k, s);
  }
  const gradeHome = new Map();   // your section id → the section its grades are kept under
  const past = [];
  for (const r of recovered) {
    const mine = r.course_id != null ? mineByCourse.get(String(r.course_id)) : null;
    if (mine && Number(r.active) !== 0 && !gradeHome.has(String(mine.id))) gradeHome.set(String(mine.id), String(r.id));
    else past.push(r);
  }

  const sections = [
    ...listed.map(s => ({ s, archived: false })),
    ...past.map(s => ({ s, archived: true })),
  ].map(({ s, archived }) => ({
    id: String(s.id),
    course: s.course_title || 'Course',
    section: s.section_title || '',
    archived,
    // Recovered (past) classes are not current by definition.
    current: !archived && isCurrent(s),
    ...(gradeHome.has(String(s.id)) ? { gradeSectionId: gradeHome.get(String(s.id)) } : {}),
  }));

  return {
    user: { id: String(userId), name: me.name_display || [me.name_first, me.name_last].filter(Boolean).join(' ') },
    sections,
    meta: { listedSections: listed.length, gradeSections: gradedIds.size, linked: gradeHome.size, past: past.length, terms: terms.size },
  };
}

/** One class, normalised: categories, Schoology's own final grades, and every
 *  item — graded ones from the gradebook, ungraded ones from the assignment
 *  list, which are the ones a 4.0 is actually decided on.
 *
 *  Grades are read from `gradeSectionId`, the linked section the teacher's
 *  gradebook lives in, when listSections found one; otherwise from the class's
 *  own section. `source` is 'user' when Schoology returned grades and 'none'
 *  when it answered without any (a club, or a class with nothing graded yet).
 *  The section gradebook endpoint (/sections/{id}/grades) is no use here: it
 *  is for teachers and answers 403 to a student's key. */
export async function readSection({ key, secret }, { userId, sectionId, gradeSectionId }) {
  const cred = { key, secret, budget: BUDGET };
  const id = String(sectionId);
  // The linked gradebook section when there is one (see listSections): grades
  // and their categories live there, assignments are listed on your own.
  const home = String(gradeSectionId || sectionId);

  const [userGrades, catsRes, assignments] = await Promise.all([
    // Not caught: a request that failed (a 429 that outlasted its retries, a
    // 5xx) must fail this class visibly, never pass for "no grades".
    sgy(cred, `/users/${userId}/grades?section_id=${home}`),
    // Your own section's categories: a linked class shares its category ids
    // with the gradebook section, and that section answers 403 to a student.
    sgy(cred, `/sections/${id}/grading_categories`).catch(() => ({})),
    fetchAssignments(cred, id),
  ]);

  const items = new Map();
  const periods = new Map();
  const final = {};
  const notePeriod = (pid, title) => {
    if (pid && (!periods.has(pid) || (!periods.get(pid) && title))) periods.set(pid, periodTitle(pid, title));
  };
  const gradedItem = (a, periodId) => ({
    id: String(a.assignment_id),
    title: null,
    due: null,
    max: num(a.max_points),
    score: num(a.grade),
    exception: num(a.exception) || 0,
    categoryId: a.category_id != null ? String(a.category_id) : null,
    periodId,
    graded: true,
    ts: num(a.timestamp),
    comment: a.comment || '',
    url: a.web_url || null,
  });

  let source = 'none';
  // The filtered call answers with the gradebook's own section id, which for a
  // linked class is not the one asked about; a single answer is this class's.
  const answered = arr(userGrades.section);
  const g = answered.find(s => [id, home].includes(String(s.section_id))) ?? (answered.length === 1 ? answered[0] : undefined);
  if (g && (arr(g.period).length || arr(g.final_grade).length)) {
    source = 'user';
    for (const p of arr(g.period)) {
      const pid = periodKey(p.period_id);
      notePeriod(pid, p.period_title);
      for (const a of arr(p.assignment)) items.set(String(a.assignment_id), gradedItem(a, pid));
    }
    for (const f of arr(g.final_grade)) {
      const pid = periodKey(f.period_id);
      if (!pid) continue;
      final[pid] = num(f.grade);
      notePeriod(pid, f.period_title);
    }
  }

  const rawCats = arr(catsRes.grading_category).length ? arr(catsRes.grading_category) : arr(g?.grading_category);
  const categories = rawCats.map(c => ({
    id: String(c.id),
    title: c.title || 'Category',
    weight: num(c.weight) || 0,
    // Schoology: 1 = Percent (every item counts equally), 2 = Total points.
    calc: Number(c.calculation_type) === 1 ? 'percent' : 'points',
    drop: num(c.drop_lowest) || 0,
  }));

  for (const a of assignments) {
    const aid = String(a.id);
    const due = typeof a.due === 'string' && /^\d{4}-\d{2}-\d{2}/.test(a.due) ? a.due.slice(0, 10) : null;
    const pid = periodKey(a.grading_period);
    notePeriod(pid, '');
    const known = items.get(aid);
    if (known) {
      known.title = a.title || known.title;
      known.due = due;
      if (known.max == null) known.max = num(a.max_points);
      if (!known.periodId) known.periodId = pid;
      if (!known.url) known.url = a.web_url || null;
    } else if (num(a.max_points) > 0 && a.grading_category && Number(a.grading_category) !== 0) {
      items.set(aid, {
        id: aid,
        title: a.title || 'Assignment',
        due,
        max: num(a.max_points),
        score: null,
        exception: 0,
        categoryId: String(a.grading_category),
        periodId: pid,
        graded: false,
        ts: null,
        comment: '',
        url: a.web_url || null,
      });
    }
  }

  // Titles for graded work the assignment list did not cover. On a linked
  // class that list is often empty or partial — and tests (assessments) and
  // external tools are never in it — yet each item answers when asked for by
  // id on your own section. Asked a few at a time and capped, because each is
  // a request against Schoology's rate limit; one that fails keeps no title.
  const untitled = [...items.values()].filter(i => !i.title).slice(0, 24);
  await pool(untitled, 3, async (item) => {
    const a = await sgy(cred, `/sections/${id}/assignments/${item.id}`).catch(() => null);
    if (!a?.title) return;
    item.title = a.title;
    if (!item.due && typeof a.due === 'string' && /^\d{4}-\d{2}-\d{2}/.test(a.due)) item.due = a.due.slice(0, 10);
    if (!item.url) item.url = a.web_url || null;
  });

  return {
    id,
    categories,
    final,
    items: [...items.values()],
    periods: [...periods].map(([pid, title]) => ({ id: pid, title })),
    source,
  };
}

async function fetchAssignments(cred, sectionId) {
  const out = [];
  let next = `/sections/${sectionId}/assignments?start=0&limit=200`;
  // Three pages is 600 assignments; a section with more is not a high school class.
  for (let page = 0; next && page < 3; page++) {
    const res = await sgy(cred, next).catch(() => ({}));
    out.push(...arr(res.assignment));
    next = res.links?.next || null;
  }
  return out;
}
