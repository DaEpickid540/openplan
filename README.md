# OpenPlan

A week-at-a-glance planner. The home screen is the seven days of the week: type
into a day to add a task, drag tasks between days, set up things that repeat, and
break homework into work sessions that land on the days you actually have left.

It is a static site — no build step, no server, no account. Everything is stored
in your browser.

## Running it

```bash
python -m http.server 5173 --directory public
```

Then open <http://localhost:5173>. Any static server works; it must be served
over `http://` rather than opened as a file, because the app is built from ES
modules.

## What is in it

**This Week** — seven day columns. The quick-add box at the foot of each day
understands a little shorthand, so a task with a class, an estimate and a
priority is still one line of typing:

| You type | You get |
| --- | --- |
| `#Chem` | tags the task with a class or project |
| `~45m`, `~1h`, `~1.5h` | how long it needs |
| `!` | high priority (a red rail down the left of the row) |
| `?` | low priority |

Tasks drag between days and into the **Unscheduled** tray at the bottom, which is
where things go when you know you have to do them but not when. Unfinished work
from earlier days is flagged in a banner with one button to pull it into today —
it is never moved for you, because a task that quietly changes date is a task you
have lost track of.

**Month** — the whole month at a glance, which is the one thing a seven-day board
structurally cannot show you: where the due dates land. Cells list what is on each
day with homework deadlines flagged, and picking a day opens a sheet with its full
list — tick things off, add something, or jump straight to that week on the board.
Below 780px the cells swap their text rows for a dot strip, since seven columns is
the one thing a calendar cannot give up.

**Homework** — assignments with a class, a due date and a rough estimate. *Plan
sessions* splits the estimate into chunks (30 minutes by default, set in
Settings) and spreads them evenly across the days between today and the due date.
The sessions are ordinary tasks on the board, so they tick off and drag like
anything else, and the assignment card shows how many are done.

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

**Settings** — week start day, session length, and the appearance controls
(brightness, accent, presets, button size). Also export/import, since the data
lives only in this browser.

## Keyboard

`1`–`5` switch pages · `←` `→` step a week or month · `T` back to today · `N` new
item on the current page · `Space` / `Enter` tick or open a focused task · `?`
shows the full list.

## Sidebar

Three states, remembered between visits: open, collapsed to an icon rail (the
sidebar-icon button), and closed outright (the ✕). Closed is reopened from the
menu button that appears in the topbar — never from the sidebar itself, since a
control that hides its own way back is a one-way door. Below 860px the bottom nav
takes over and none of it applies.

## Where things live

```
public/
  index.html          app shell — sidebar, topbar, the four pages
  css/app.css         design system: tokens, shell, buttons, modals, toasts
  css/planner.css     the week board, task rows, homework and rule cards
  js/store.js         all data + persistence; the only file that writes storage
  js/dates.js         'YYYY-MM-DD' date helpers (local time, never UTC)
  js/recurring.js     rules → the occurrences a day shows
  js/week.js          the board
  js/month.js         the month calendar and its day sheet
  js/homework.js      assignments and the session planner
  js/rules.js         the Recurring page and its editor
  js/settings.js      preferences, export/import
  js/theme-preload.js brightness → colour maths, applied before first paint
  js/theme.js         theme controls
  js/app.js           navigation, render loop, shortcuts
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

## Data

Everything is one JSON document in `localStorage` under `openplan-data`. Nothing
leaves the browser. Clearing site data clears the planner, so use **Settings →
Export** for a copy or to move it to another device.
