# OpenPlan

A week-at-a-glance planner. The home screen is the seven days of the week: add a
task to any day, drag tasks between days, set up things that repeat, and break
homework into work sessions that land on the days you actually have left.

It is a static site — no build step, no bundler. Sign in with Google and the
planner syncs to your account; a second account can be invited to share it.

Live at **<https://openplan.web.app>**.

## Running it

```bash
python -m http.server 5173 --directory public
```

Then open <http://localhost:5173>. Any static server works; it must be served
over `http://` rather than opened as a file, because the app is built from ES
modules.

## Deploying

Firebase Hosting, in the `personal-suite-ca587` project on the `openplan` site:

```bash
firebase deploy --only hosting
```

The Grades page also needs the Cloudflare Worker in `worker/`. See
[Deploying the Worker](#deploying-the-worker).

`firebase.json` serves `public/` as-is. `sw.js`, `index.html` and the JS/CSS are
sent `no-cache` — the filenames carry no content hash, so a cached module would
pin the app to an old build; images and fonts get a week.

## What is in it

**This Week** — seven day columns. **Add task** at the foot of a day opens the
task form, already dated to that day; priority shows as a coloured rail down the
left of the row.

Adding and editing use the same form on purpose. They used to differ — new tasks
came from a one-line box on the board, existing ones from a modal — which meant
the fields a task could have depended on how it happened to be born, and half of
them were only reachable by adding a task and then immediately reopening it.

The title field takes shorthand, so a task with a class, an estimate and a
priority is still one line of typing:

| You type | You get |
| --- | --- |
| `#Chem` | tags the task with a class or project |
| `~45m`, `~1h`, `~1.5h` | how long it needs |
| `!` | high priority |
| `?` | low priority |

The tokens are absorbed when the title loses focus, so they visibly move into the
fields they set rather than being swallowed on save — shorthand that edits state
you cannot see is indistinguishable from the app mangling your title. A title
that is *only* shorthand is left alone, since stripping it would clear the box
someone is still typing into.

Tasks drag between days and into the **Unscheduled** tray at the bottom, which is
where things go when you know you have to do them but not when. Unfinished work
from earlier days is flagged in a banner with one button to pull it into today —
it is never moved for you, because a task that quietly changes date is a task you
have lost track of.

**Month** — the whole month at a glance, which is the one thing a seven-day board
structurally cannot show you: where the due dates land. Cells list what is on each
day with homework deadlines flagged. Below 780px they swap their text rows for a
dot strip, since seven columns is the one thing a calendar cannot give up.

**The day sheet** — picking any day opens it full screen: the complete list for
that day, a way to add to it, and a jump through to that week on the board. It repaints
in place as you tick things off rather than closing after each one. Reachable from
a month cell and from any day heading on the week board.

Stepping between weeks or months slides the grid in from the side you are
travelling towards, so the direction of the jump is legible rather than the board
just blinking. Only navigation animates — ticking a task off re-renders through
the same path and stays still.

**Swipe** left or right on the board or the calendar to step a week or a month.
The grid follows your finger at half speed so the gesture can be abandoned by
letting go early, and only commits past 56px. It is touch-only: a mouse drag
still starts a task drag, which is why this is not built on pointer events.
Vertical wins ties on the axis lock, so scrolling the board never stutters.

**Homework** — assignments with a class, a due date and a rough estimate. *Plan
sessions* splits the estimate into chunks (30 minutes by default, set in
Settings) and spreads them evenly across the days between today and the due date.
The sessions are ordinary tasks on the board, so they tick off and drag like
anything else, and the assignment card shows how many are done.

**Grades** — every class from Schoology, measured against the A line, for
keeping a 4.0. Classes are sorted by **cushion**, meaning how far each one sits
above or below the A cutoff, smallest first. The class to worry about is the
one closest to the line, not the one with the lowest number. Each card names
the next ungraded assignment and what you need on it to keep the A: *Need
38/50*, *Safe even with a zero*, or *a full score only reaches 88.9%*.

Open a class for its categories, every graded item, and everything posted but
not graded yet. Type a score into any row to see the grade it would produce,
and add work the teacher has not posted yet as a made-up item. These what-ifs
live in memory only: a scratchpad that survives a reload is one you forget is
not real. **Homework** on an upcoming item puts it on the Homework page with its
due date, ready for *Plan sessions*.

The percentage shown is Schoology's own wherever it reports one. The local
model (`gradecalc.js`) follows the gradebook: categories by points or by
percent, drop-lowest, weights renormalised over categories with grades, and
missing or incomplete work counted as zero. That model only answers what
Schoology cannot, like needed scores and what-ifs. When the two disagree by up
to 5 points, what-ifs are shifted by the difference so they start from
Schoology's number. A bigger gap means Schoology is doing something the model
does not (period weighting, a manual override), and the page says so instead of
correcting for it.

**Show / hide** hides any class (the eye on each card does the same, with
Undo). A hidden class is off the page, out of the GPA, and not fetched at all.
Two kinds of class start hidden:

- **Past classes.** Schoology's grade history reaches back years, and any
  class from it that is not in this year's enrolment is listed as past.
  Without that, a refresh brought back classes from first grade.
- **Other terms.** The enrolment holds the whole year, and next semester's
  sections sit in it all autumn with nothing in them. Each section names its
  grading periods and each period has dates, so a section whose periods are
  not running today is listed under *Other terms*. It shows itself when its
  term starts.

Either can be switched on.

A class Schoology holds no grades for (a club, or nothing graded yet) is
labelled **No grades in Schoology**.

**Upcoming** (beside *By class*) lists everything posted and not graded yet
across every visible class, grouped by due date, each with what it needs to
keep that class's A. **Plan** puts it on the board as a homework assignment
plus work sessions. *Spread it out* uses the same session planner as the
Homework page; *One day* puts it all on the day you pick. The form states the
plan back before it is made ("4 sessions of about 30m, Oct 8 – Oct 14").
Planning an item again replaces its sessions instead of adding a second
assignment, and Undo restores the previous plan. Past-due work that is not
graded yet is listed last, because now and then it is missing rather than
waiting on the teacher.

A class's detail view opens with two charts: the grade over time (the class
recomputed after each graded item, so weights count) and every graded item's
score, both against the A line, with a readout on hover or tap. Category
standings are bars against the same line. The charts show what actually
happened, so what-ifs change the numbers above them but never the history.

**Scale** sets where each letter starts (90/80/70/60 by default) and whether
89.5 rounds up. GPA is unweighted, and a class can be left out of it (homeroom,
clubs) from its detail view.

Grades are **not** part of the planner document. They are cached in this
browser under `openplan-grades:<uid>` and never written to Firestore, because
a planner shared with a second account must not become a way to read
someone's grades. See [Schoology](#schoology) for where the API key lives.

**Recurring** — repeat rules, including the awkward cadences:

| Pattern | How |
| --- | --- |
| Every day | *Every day* |
| Mon / Wed / Fri | *Certain weekdays* |
| Biweekly, triweekly, every 4th–8th week | *Certain weekdays* + **How often** |
| Every 9 days (or any N) | *Every N days* |
| The 15th, quarterly, annually | *Monthly, on a date* + **How often** |
| 1st Monday, last Friday of the month | *Nth weekday of the month* |

Week intervals are counted from the week the rule starts in, anchored to Monday
regardless of your week-start setting — that setting is a display choice, and it
must not silently shift which week a biweekly rule fires on. Month intervals count
from the rule's start month. A row of one-click presets covers the common shapes,
and the editor states the rule back in plain English above the next four dates it
produces, because "every 3rd week on Fri" is not something anyone can verify by
reading a form.

Occurrences are computed, not stored, so editing a rule
updates every future day at once. On the board, ticking one off marks only that
day, and dragging one to another day detaches just that occurrence and leaves the
rule alone.

**Holidays** — US holidays are labelled on the board, the calendar and the day
sheet, in their own colour so they cannot be mistaken for a due date or a
priority. They are computed from rules rather than fetched, so any year works
with no data file to keep current and no network call: a planner that cannot
tell you it is Thanksgiving on a train would be a poor trade for a set of dates
that has not moved in decades. Labelling is all they do — nothing is cleared,
moved or rescheduled, because whether a holiday is a day off is a question about
your life rather than about the calendar. Adding another country is one more
table in `holidays.js`; the machinery is not US-specific. Turn the whole thing
off in Settings.

**Settings** — week start day (Sunday by default; Monday and Saturday also
available), holidays on or off, session length, and the appearance controls
(brightness, accent, presets, button size). Also export/import, since the data
lives only in this browser.

## Keyboard

`1`–`6` switch pages · `←` `→` step a week or month · `T` back to today · `N` new
item on the current page · `Space` / `Enter` tick or open a focused task ·
`Enter` in a form's title saves it · `Esc` closes a form · `?` shows the list.

## Sidebar

Three states, remembered between visits: open, collapsed to an icon rail (the
sidebar-icon button), and closed outright (the ✕). Closed is reopened from the
menu button that appears in the topbar — never from the sidebar itself, since a
control that hides its own way back is a one-way door. Below 860px the bottom nav
takes over and none of it applies.

## Where things live

```
public/
  index.html          app shell — sidebar, topbar, the five pages
  css/app.css         design system: tokens, shell, buttons, modals, toasts
  css/planner.css     the week board, task rows, homework and rule cards
  js/store.js         all data + persistence; the only file that writes storage
  js/dates.js         'YYYY-MM-DD' date helpers (local time, never UTC)
  js/recurring.js     rules → the occurrences a day shows
  js/week.js          the board
  js/task-editor.js   the one task form, for creating and editing alike
  js/quickadd.js      the shorthand the title field absorbs
  js/holidays.js      holiday rules, computed per year
  js/month.js         the month calendar
  js/day-sheet.js     the fullscreen day view, opened from month and week
  js/swipe.js         touch swipe-to-step, shared by both grids
  js/firebase.js      SDK init, Google provider, persistence, Firestore cache
  js/auth.js          the sign-in gate and the signed-in chrome
  js/sync.js          the Firestore mirror and the merge policy
  js/link.js          invite codes, joining, and membership
  js/homework.js      assignments and the Homework page
  js/sessions.js      the session planner (pure; shared with the MCP server)
  js/grades.js        the Grades page, class detail and what-ifs
  js/gradecalc.js     grade arithmetic: categories, drops, needed scores, GPA
  js/grade-model.js   a class's period, headline grade and cushion (shared with MCP)
  js/schoology.js     saved credentials, fetching, the grades cache and prefs
  js/rules.js         the Recurring page and its editor
  js/settings.js      preferences, export/import
  js/theme-preload.js brightness → colour maths, applied before first paint
  js/theme.js         theme controls
  js/app.js           navigation, render loop, shortcuts
  connect.html        consent page for the Claude/ChatGPT connector
  js/connect.js       its script
worker/
  index.js            Cloudflare Worker: token check, CORS, the /grades routes
  schoology.js        OAuth 1.0a signing and the normalised grades document
  firebase-auth.js    Firebase ID token verification (shared with mcp/)
  wrangler.toml       its config (no secrets)
mcp/
  src/index.js        the MCP Worker: OAuth server around /mcp
  src/connect.js      the authorisation step (/authorize, /connect/*)
  src/tools.js        the MCP tools
  src/planner.js      planner reads and item-level writes, deletes included
  src/grades.js       grades via the Schoology Worker, summarised like the page
  src/firestore.js    Firebase session and Firestore REST, as the user
  test/               npm test — a real MCP client against the real server
```

Pages expose `render()`; the store notifies `app.js` on any change and it
re-renders whichever page is showing. No page renders another, which is why
ticking a homework session on the board updates the assignment's progress
without either module knowing the other exists.

## Design

The look, the design tokens and the brightness/accent theming are borrowed from
[BookWare](https://github.com/DaEpickid540/BookWare) so the two read as one
family. `theme-preload.js` in particular is carried over close to intact — it
derives every text tone from a contrast ratio against the actual background
rather than from fixed hex values, which is what lets the brightness slider run
from black to white without any part of the UI going illegible in the middle.

## Sign-in

Google OAuth via Firebase Auth, with `browserLocalPersistence` — the session
survives reloads, closed tabs and browser restarts until you sign out. Popup
flow, falling back to redirect when the popup is blocked.

A returning user never sees the sign-in card: `theme-preload.js` reads a flag
written at sign-in and shows a spinner instead while Firebase restores the
session, because persistent auth that visibly asks you to sign in again on every
load is not persistent as far as anyone can tell. The flag is only a hint —
`auth.js` clears it whichever way auth resolves, so a stale one costs a spinner,
never a missing sign-in button.

### Project setup

Auth lives in the same `personal-suite-ca587` project as Hosting. Two things must
be true there, and neither is in this repo:

1. **Authentication → Sign-in method → Google** is enabled.
2. **Authentication → Settings → Authorized domains** contains every domain the
   app is served from. Firebase authorises `personal-suite-ca587.firebaseapp.com`
   and `.web.app` automatically, but an extra Hosting site is not covered —
   `openplan.web.app` has to be added by hand, or sign-in fails with
   `auth/unauthorized-domain`. The gate says exactly that when it happens.

The Firebase web config in `js/firebase.js` is not a secret; it identifies the
project and is visible in any client build. What guards data is the authorized
domain list and the security rules.

## Data and sync

The planner lives in `localStorage` under `openplan-data:<uid>` and is mirrored
to Firestore at `openplan/<plannerId>`, so it follows the account across devices.

**The cloud copy is stored per item, not as one blob.** Each task, assignment,
rule, setting and recurring tick is its own field — `planner.tasks.<id>` and so
on — holding that item as a JSON string. A write only touches the items that
changed, so two devices, or two accounts sharing a planner, can edit different
things at the same time and both keep their edit. (The first version wrote the
whole planner on every change, so whichever device wrote last silently erased
what the other had done since it last heard from the cloud.) Items are strings
rather than nested maps because Firestore indexes every nested field and caps a
document at 40,000 index entries, and because strings compare exactly.

Every device keeps a **base**: the cloud copy as it last saw it. What this device
changed is exactly the difference between the base and the local planner; a
snapshot from the cloud is applied by taking the remote copy and replaying those
local changes on top. Deletes are `deleteField` on the item's key, so they stick.
Two edits to the *same* item resolve last-writer-wins. The base is persisted,
minus any write the server has not acknowledged yet, so an edit made just before
a reload, or offline, is still recognised as this device's and sent again.

A union merge happens at exactly one moment: the first time a browser holding a
planner that has never been in the cloud signs into an account. Those items
cannot be something deleted elsewhere, so a union loses nothing. Any other first
attach — a new device, a joined planner, going back to your own — takes the
cloud copy as it is.

Planners saved by the first version (the whole thing under a `doc` field) are
converted on first open; `doc` is left in place and no longer read. A tab still
running the old build keeps writing `doc`, which nothing reads any more, so
reload every open tab after deploying.

A sync dot sits next to your avatar: green saved, amber saving, grey offline with
writes queued, red a problem (Settings spells it out). **Settings → Export** still
produces a file, which is the only way to get the planner out of the account.

### Sharing one planner between two accounts

Firebase Auth allows one identity per provider, so two Google accounts can never
be two logins for the same user — `linkWithPopup` with a second Google account
just returns `provider-already-linked`. The accounts therefore stay separate and
what is shared is the **planner document**.

The planner id is the owner's uid, which is why nothing had to be migrated when
sharing was added and why an owner needs no `members` entry to reach their own
planner. A second account joins by adding itself to `members`; a pointer at
`openplan-users/<uid>` records which planner each account opens.

The owner cannot add the joiner, because they have no way to learn the joiner's
uid before it arrives. So the joiner adds itself, and the rule constrains that
write to exactly one thing — appending your own uid to `members`, on a planner
whose invite window is open:

- `hasOnly(['members'])` is what makes it safe. Without it, holding a code would
  be a licence to rewrite the whole planner.
- The `concat` check pins the new array to the old one plus the caller, so a
  joiner cannot drop existing members or add anyone but themselves.
- Expiry is checked in the rule against `request.time`, not trusted to the
  owner's browser remembering to switch joining off before the tab closes.

Codes are 8 characters from an alphabet with no `0 O 1 I L`, because they are
read off one screen and typed into another. The join is a blind `arrayUnion`
with no prior read — a non-member cannot read the planner, and `arrayUnion`
produces exactly the array the rule expects.

Which planner an account opens is *listened to*, not read once: joining or
unlinking on one device moves that account's other devices over straight away.
The last answer is also remembered locally, so a guest who opens the app offline
still lands in the shared planner rather than quietly editing their own.

Joining **replaces** the joining device's own planner rather than merging into
the shared one; it is an explicit "use that planner", not an invitation to fold
a school laptop's scratch tasks into someone else's week. Losing access later
(the owner removes you) drops that account back to its own planner rather than
leaving a dead listener.

### Firestore rules — not deployed from this repo

`personal-suite-ca587` is a shared project: authgate, grind-app, hoco, proxvocx
and others use the same Firestore database under the same single ruleset.
Deploying `firestore.rules` from here would replace that ruleset and lock every
one of those apps out of their own data, so the file is deliberately **not**
referenced from `firebase.json` and `firebase deploy` cannot pick it up. Copy the
three match blocks out of `firestore.rules` into the project's existing ruleset
instead — `openplan/{plannerId}`, `openplan-users/{uid}` and
`openplan-codes/{code}`.

Two details in there are load-bearing rather than stylistic:

- `openplan-codes` grants `get` and **not** `read`. `read` would also grant
  `list`, and a listable collection of invite codes is a collection of keys
  anyone can walk.
- Collections are prefixed `openplan` rather than named `users` or `codes`,
  which are exactly the paths another app in a shared project has probably
  already claimed.

Until those rules exist, sync and linking fail with `permission-denied` and the
app says so in words rather than a code.

### Testing sync locally

The Firebase emulators stand in for the real project, so nothing touches live
data. With `firestore.rules` loaded by a throwaway config (see the warning above
about deploying it), run `firebase emulators:start --only auth,firestore
--project demo-openplan`, serve `public/`, and open the app with `?emulators` on
both `http://localhost:<port>/` and `http://127.0.0.1:<port>/`. Two origins mean
two separate storage areas, so they behave like two devices. `firebase.js` only
switches to the emulators on a localhost URL that carries that flag.

## Schoology

The browser cannot call Schoology directly. `api.schoology.com` sends no CORS
headers, so a page cannot read its responses however the request is signed. A
small Cloudflare Worker in `worker/` does the signing, and stores nothing. It
has two routes:

- `POST /grades/sections` returns who the key belongs to and every class.
- `POST /grades/section` returns one class: its categories, Schoology's own
  final grades, graded work, and assigned work not graded yet.

The page calls the first, then the second for each class, three at a time.
One call cannot do the lot: a free Worker may make 50 subrequests per call,
and reading a class properly costs three or four.

Schoology's API is uneven in ways this has to absorb:

- **Linked sections: grades filed under a section you are not in.** A teacher
  who links their class periods keeps one gradebook, under one of those
  sections. A student is listed in their own period (Chemistry A Bell 5) while
  the grades sit under another (Chemistry A Bell 1). Matching grades to classes
  by section id therefore found one class of seven on a real account, the one
  whose gradebook happened to be its own section. `listSections` matches by
  course instead: an active section in the grades response whose course is one
  of yours is that class's gradebook (`gradeSectionId`). Categories and titles
  still come from your own section, because the gradebook section answers 403
  to a student, and its category ids are shared.
- **Titles of graded work** are looked up one item at a time on your own
  section. The section's assignment list is empty or partial for a linked
  class, and never includes tests (assessments) or external tools. A few
  external-tool grades answer 400 and stay "Graded item"; their scores still
  count.
- **The section gradebook is not a way round it.** `/sections/{id}/grades` is a
  teacher endpoint and answers 403 to a student's key, so it is not called.
- **A failed grades request fails its class visibly.** It is never swallowed
  into "no grades". That swallowing hid the 403s and made the linked-section
  problem look like Schoology returning nothing.
- **Rate limits.** Schoology allows 50 requests per 5 seconds. Classes are read
  two at a time, and a 429 waits (as long as `Retry-After` asks, or a growing
  backoff) and retries rather than failing the class.
- **Same period, two names.** The same grading period is `p1163711` in the
  grades API and `1163711` on assignments. Everything is keyed by the bare
  number. Before that was normalised, no ungraded assignment matched any
  period, and every class without grades looked empty.

One class failing does not fail the rest. It is listed in the warning above
the classes, and **Settings → Schoology → Copy diagnostics** copies the layout
of the loaded data (classes, periods, sources, counts, no scores) for a bug
report.

The API key and secret are entered in **Settings → Schoology** and saved on the
account's own `openplan-users/<uid>` doc. That doc is private to the account
under the existing rules, and is never the planner doc, which a linked account
can read. You enter them once and every device signed into the account uses
them. The secret is never shown back. The page sends them to the Worker with
each refresh, over HTTPS.

The Worker answers only requests carrying a valid Firebase ID token for this
project. That is what keeps it from being an open Schoology relay for anyone
who finds the URL, and each caller can only use credentials it already holds.

To get a key: on your district's Schoology site, open `/api` (for example
`yourdistrict.schoology.com/api`) while signed in as yourself.

Why a Worker and not a Cloud Function: functions need the Blaze plan, and
`personal-suite-ca587` is on Spark. A free Worker covers it.

### Deploying the Worker

```bash
cd worker
npx wrangler login
npx wrangler deploy
```

There are no secrets to set. If the deployed URL changes, update `ENDPOINT` in
`public/js/schoology.js`. If the page is served from an origin not listed in
`ALLOWED_ORIGINS` in `wrangler.toml`, add it and redeploy. Otherwise the
browser hides the Worker's answers and the page can only say it could not
reach it.

## Claude connector (MCP)

`mcp/` is a remote MCP server, so Claude can work with the planner on
claude.ai, the desktop app and the phone. It is a Cloudflare Worker at
`https://openplan-mcp.openplan.workers.dev/mcp`.

**Adding it:** in Claude, open **Settings → Connectors → Add custom
connector** and paste that URL. Claude opens `openplan.web.app/connect`, which
shows who is asking and where access will go; press **Allow**. Connectors added
on the web also appear in the mobile app.

**In ChatGPT** (Plus/Pro/Business, on the web): open **Settings → Apps &
Connectors → Advanced settings** and turn on **Developer mode**. Then
**Settings → Apps & Connectors → Create**: name it OpenPlan, paste the same
`/mcp` URL, choose **OAuth** for authentication, tick the trust box and
**Create**. ChatGPT opens the same connect page; sign in with your own OpenPlan
account and **Allow**. In a chat, pick it from **+ → Developer mode**. ChatGPT
asks before running any tool that writes.

| Reads | Writes |
| --- | --- |
| `get_schedule`: days with tasks in board order, routines, holidays, overdue work and the tray | `add_task`, `update_task` (edit, move, tick off), `move_tasks` (several at once, or everything overdue), `delete_task`, `clear_completed` |
| `list_recurring`: each routine in plain English, its cadence fields and next dates | `add_recurring`, `update_recurring` (edit, pause, resume), `delete_recurring` |
| | `set_recurring_done`, `skip_routine_day`, `edit_routine_day` (one day only) |
| `list_homework` | `add_homework` (spread, one day, or no sessions), `update_homework`, `replan_homework`, `delete_homework` |
| `get_grades`: every class against the A line, closest first | |
| `get_upcoming_work`: ungraded Schoology work, what each needs, whether it is planned | `plan_schoology_assignment`: the Plan button, as a tool |
| `get_settings`, `export_planner` | `update_settings` |

**Recurring tasks** take every cadence the repeating-task editor does: daily,
chosen weekdays every N weeks, every N days, a day of the month every N months,
and the nth (or last) weekday of the month. They are stored as rules, exactly
as `store.addRule` writes them, so the board computes their days the same way.

**Deletes ask first.** `delete_task`, `delete_homework`, `delete_recurring`,
`replan_homework` and `clear_completed` are marked `destructiveHint`, and the
server's instructions tell Claude to say what will go and get a yes. Each one
removes only the items it names, plus what the app would remove with them (a
homework's sessions, a routine's ticks). Importing a file and "Delete
everything" stay in the app: one wrong call would cost the whole planner.

**How it acts as you.** There is no admin key. `personal-suite-ca587` is shared,
and an admin credential would walk past every app's rules. Instead:

1. On **Allow**, the connect page sends the server this account's Firebase
   refresh token.
2. The server checks that the refresh token is live and belongs to the account
   that signed the accompanying ID token.
3. It stores the token inside the OAuth grant, which workers-oauth-provider
   encrypts with a key derived from the issued token.

Tools then call Firestore's REST API with that account's ID token, so the same
rules that guard the browser guard Claude.

**Writes look like another device's.** Each change is one field per item
(`planner.tasks.<id>`), holding a canonical JSON string, under an update mask
naming only those fields. That is exactly how `sync.js` writes, so open tabs
rebase on top of it and lose nothing.

**Only Claude and ChatGPT can connect.** `/authorize` refuses any request whose
redirect is not on claude.ai, claude.com or chatgpt.com (`ALLOWED_REDIRECT_HOSTS`). Without that check, a link made to look like
"connect OpenPlan" could hand the planner to anyone. The one-time handle that
links the consent page to the request travels in the URL fragment, so it never
reaches a server log.

**Details:**

- **Today** is computed in `TIMEZONE` (America/New_York). Workers run in UTC,
  and a planner that thinks tomorrow starts at 8pm is worse than none.
- **Grades** are read through the Schoology Worker over a service binding, one
  call per class, and cached for ten minutes per account. They are summarised
  by the same `grade-model.js` the page uses, so Claude and the page agree.
  Past and other-term classes are skipped. Classes Schoology holds no grades
  for come back as `noGradesInSchoology`, so Claude asks instead of guessing.
- **Hidden classes and your scale** are page settings stored per browser, so
  the connector cannot see them. `get_grades` takes `a_cutoff` (default 90),
  and Claude can be told which classes to ignore.
- **Revoking access:** remove the connector in Claude or ChatGPT. Signing out of Google
  everywhere also kills the stored refresh token, and the tools then say to
  reconnect.

**Deploying:**

```bash
cd mcp
npm install
npm test
npx wrangler deploy
```

The KV namespace in `wrangler.toml` (`OAUTH_KV`) holds OAuth clients, grants
and tokens. It was made once with `wrangler kv namespace create OAUTH_KV`.
There are no secrets to set.

### Settings migrations

`settingsVersion` in the stored document marks which set of defaults a planner
was written against. When a default changes, `migrateSettings` moves only the
documents that never deviated from the old one and then stamps the new version,
so a value since chosen deliberately is never overwritten twice. It must be
handed the *raw* stored settings, never a copy already merged over
`DEFAULT_SETTINGS` — the defaults carry the current stamp, and merging first
hides the very absence the migration looks for.

v2 is the change from a Monday week to a Sunday one.
