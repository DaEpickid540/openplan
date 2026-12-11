# Napkin Runbook

## Curation Rules
- Re-prioritize on every read.
- Keep recurring, high-value notes only.
- Max 10 items per category.
- Each item includes date + "Do instead".

## Execution & Validation (Highest Priority)
1. **[2026-12-08] UI checks sit behind the Google sign-in gate**
   Do instead: `preview_start` name `openplan` (:5173), then in the console remove `signed-out`, add `signed-in` on `<body>`, set `#authGate.hidden = true`, and `(await import('/js/week.js')).render()`. Repeat after every reload.
2. **[2026-12-08] Seeding test data in the preview overwrites the signed-out doc (`openplan-data`)**
   Do instead: seed through `store.js`, and when finished run `store.clearAll()` plus `localStorage.removeItem('openplan-data')`. Tell the user it was wiped.
3. **[2026-12-07] The mobile preset still sends mouse events, so touch paths go untested**
   Do instead: dispatch `PointerEvent`s with `pointerType:'touch'` from `javascript_tool`, and tell the user that real-device touch is untested.
4. **[2026-12-08] The preview serves stale JS/CSS (python http.server lets the browser cache heuristically; even a plain reload keeps old modules, e.g. "does not provide an export named …")**
   Do instead: `fetch('/js/<file>.js', { cache: 'reload' })` for each changed file (plus `/` and the CSS), then `location.reload()` and re-bypass the gate. Before screenshotting, confirm with a computed style or a new export.
5. **[2026-12-07] The board scrolls inside `.content-area`, not the window**
   Do instead: run `document.getElementById('weekPage').scrollIntoView()` before taking a screenshot.
6. **[2026-12-07] Connector (`mcp/`) has its own tests**
   Do instead: after touching `mcp/src/*`, run `npm test` in `mcp/`. Changes go live only after the worker is redeployed, so offer that and don't do it unasked.

## Shell & Command Reliability
1. **[2026-12-07] Mixed line endings per file**
   Do instead: edit with the Edit tool, never sed. CRLF: app.css, settings.js, theme.js, week.js, task-editor.js, day-sheet.js, swipe.js, month.js. LF: index.html, store.js, app.js, planner.css, mcp/src/*.
2. **[2026-12-08] Splitting the user's uncommitted hunks from mine in a shared file**
   Do instead: run `git diff -U0 -- file > p`, keep only their `@@` hunks (pick.py in the scratchpad), then `git apply --cached --unidiff-zero p`. Check that `git diff --cached --stat` matches their original stat.
3. **[2026-12-08] The preview tool allows 5 servers per session**
   Do instead: `preview_stop` old servers before starting another.

## Domain Behavior Guardrails
1. **[2026-12-07] New JS modules break offline/PWA unless precached**
   Do instead: add every new module to `SHELL` in `public/sw.js` and bump `CACHE`.
2. **[2026-12-07] Board and week styles live in `css/planner.css`, not `app.css`**
   Do instead: put board, task, group and drag CSS in `planner.css`. `app.css` holds the shell, modals and settings.
3. **[2026-12-07] Multi-day tasks store `span` (days ≥1), never an end date**
   Do instead: use `store.spanOf` / `store.taskEnd` / `store.tasksOn`. Overdue means `taskEnd < today`. Dedupe by id when counting. `mcp/src/planner.js` mirrors these helpers.
4. **[2026-12-07] New top-level state keys need sync and connector work**
   Do instead: put small new data in `settings.*` (as with `taskGroups`), which syncs per key with no changes to `sync.js` or `mcp/src/firestore.js`.
5. **[2026-12-07] Drag is pointer-based (`js/drag.js`), not HTML5 DnD**
   Do instead: drop targets are `[data-zone]` with `data-day`/`data-group`. Never set `draggable="true"` on rows. `swipe.js` must keep checking `dragState.active`.
6. **[2026-12-08] One modal system: `showModal()` in js/ui.js**
   Do instead: a new modal replaces the open one, so reopen the previous one in `onDone`. `fullscreen: true` means a large dialog on desktop and full screen under 640px.
7. **[2026-12-08] Settings has 4 tabs, and Appearance is generated**
   Do instead: give new settings sections `data-tab`. Change Appearance through `THEME_PRESETS` / `renderAppearanceSettings()` in theme.js, not `index.html`.

## User Directives
1. **[2026-12-08] Dislikes blocking full-screen popups and over-built settings menus**
   Do instead: manage features inline (small dialogs, form fields, header clicks). Add no new Settings sections unless asked.
2. **[2026-12-08] Commit their pre-existing edits separately from new work**
   Do instead: ask first. Make one commit for their earlier edits and one for the session's work. Never bundle them, and add no attribution lines.
3. **[2026-12-08] Cleanup is a full pass on every repo, one repo at a time**
   Do instead: finish and report one repo before starting the next.
