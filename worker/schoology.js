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
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(href, {
      headers: { Authorization: await oauthHeader('GET', href, cred), Accept: 'application/json' },
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('Location')) {
      href = new URL(res.headers.get('Location'), href).href;
      cred.budget--;
      continue;
    }
    if (res.status === 401) throw new Error('Schoology rejected the API key (401). Check the key and secret in Settings → Schoology.');
    if (res.status === 403) throw new Error(`Schoology refused ${new URL(href).pathname} (403).`);
    // Schoology allows 50 requests per 5 seconds. A whole schedule read at
    // once brushes against that, so a 429 waits out the window and goes again.
    if (res.status === 429 && hop < 3) {
      await new Promise(r => setTimeout(r, 2000 * (hop + 1)));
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
  const listedIds = new Set(listed.map(s => String(s.id)));
  const gradedIds = new Set(graded.map(g => String(g.section_id)));
  const unlisted = [...gradedIds].filter(id => !listedIds.has(id));
  const recovered = await pool(unlisted, 4, (id) =>
    sgy(cred, `/sections/${id}`).then(s => ({ ...s, id }), () => ({ id })));

  const sections = [
    ...listed.map(s => ({ s, archived: false })),
    ...recovered.map(s => ({ s, archived: true })),
  ].map(({ s, archived }) => ({
    id: String(s.id),
    course: s.course_title || 'Course',
    section: s.section_title || '',
    archived,
  }));

  return {
    user: { id: String(userId), name: me.name_display || [me.name_first, me.name_last].filter(Boolean).join(' ') },
    sections,
    meta: { listedSections: listed.length, gradeSections: gradedIds.size, recovered: unlisted.length },
  };
}

/** One class, normalised: categories, Schoology's own final grades, and every
 *  item — graded ones from the gradebook, ungraded ones from the assignment
 *  list, which are the ones a 4.0 is actually decided on.
 *
 *  Grades are asked for per class (?section_id=) rather than taken from the
 *  bulk call, which was seen returning one class out of seven. If that comes
 *  back empty too, the section gradebook is tried. `source` says which
 *  answered, for diagnostics. */
export async function readSection({ key, secret }, { userId, sectionId }) {
  const cred = { key, secret, budget: BUDGET };
  const id = String(sectionId);

  const [userGrades, catsRes, assignments] = await Promise.all([
    sgy(cred, `/users/${userId}/grades?section_id=${id}`).catch(() => ({})),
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
  const g = arr(userGrades.section).find(s => String(s.section_id) === id);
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
  } else {
    // The section gradebook. Its grades carry no period, so each takes its
    // assignment's period below; its final grades are per enrollment, and a
    // student's view holds only their own.
    const sg = await sgy(cred, `/sections/${id}/grades`).catch(() => null);
    const grades = arr(sg?.grades?.grade);
    if (grades.length || arr(sg?.final_grade).length) {
      source = 'section';
      for (const p of arr(sg.period)) notePeriod(periodKey(p.period_id), p.period_title);
      for (const a of grades) items.set(String(a.assignment_id), gradedItem(a, null));
      for (const p of arr(arr(sg.final_grade)[0]?.period)) {
        const pid = periodKey(p.period_id);
        if (pid) { final[pid] = num(p.grade); notePeriod(pid, p.period_title); }
      }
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
