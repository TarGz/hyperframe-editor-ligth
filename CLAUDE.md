


## Development Guidelines

- Only commit when I ask
- When USER report a but using the BUG: bug description , append it with a short rewriting to the BUGS.md file in the current repo
- When USER ask for a feature  FEATURE: feature request description , append it with a short rewriting to the FEATURES-REQUEST.md file in the current repo
- USER is the one who tests — anything VISUAL is his to judge; Claude says what to test and what to check, nerver use playwright
- Never mention Claude Code in commits
- Never add Co-Authored-By lines to commits
- Never use git worktrees — always work in the main checkout (`~/Documents/GIT/<project>`)
- Never start or kill the dev server — I run it myself

## Generative work — controls and handover

These are about a generative tool being *usable*, not just correct. A knob I can't find is a
knob that doesn't exist, and a change I don't know how to test is a change I can't judge.

- **Tell me about every control you add or move.** Name it and say where it lives —
  panel → folder → row. If you moved something, say where it went. Not "added a clearance
  parameter" but "Ribbons → Weave → Clearance (mm)".
- **Don't add controls I didn't ask for.** Fewer knobs, better defaults. If a value has a
  sane default and I never asked to tune it, hard-code it or bury it in Advanced. Every
  slider is something I have to understand, judge and remember. Ask before adding a
  parameter that isn't strictly needed for what I asked for.
- **When you finish coding, tell me what to test.** I run the app, you don't — so end with a
  short, ordered, concrete list: what to press, what to look at, and what a correct result
  looks like versus a broken one. Include the check that would prove it wrong, and say which
  numbers or log lines to read back to you.

## Versioning

- Only commit the current agent/chat work; multiple agents are working on that repository
- Every commit must include a version bump in `version.js`
- Follow semver: Major (breaking changes), Minor (new features), Fix/Patch (bug fixes)
- Always update the CHANGELOG array in `version.js` with the current date and list of changes


## Design system

Skew lives at `~/Documents/GIT/targz-design-system/index.html` 
is the parts and the rules. Copy from `physical-ui.css` and `physical-ui-kit.js`.
Never invent a value. If a component is not in a real app, it does not belong in Skew.

## Targz Launchpad compatibility

Every project must be launchable by Targz Launchpad (`~/Documents/GIT/_targz-launchpad`,
reference: `NEW_PROJECT_GUIDE.md`) on any of my machines.

- Project lives at `~/Documents/GIT/<project>`, or one level nested at `~/Documents/GIT/<group>/<project>`
- **Declare the port explicitly** in the `dev` (or `start`) script: `"dev": "exec node server.js --port 5173"`.
  The launcher finds the port by regex-matching `--port <n>` in that script; with no flag it can only
  auto-assign from 2850, so the port is never predictable and it cannot track a running instance.
- **Never start the script with a bare `node`** — write `exec node …`, or point it at a shebang'd
  executable. The launcher is a `pkg`-built binary and pkg replaces a spawned `node` with its own
  executable path, unquoted. That path is `/Applications/Targz Launchpad.app/Contents/MacOS/server`,
  so the space splits it and the launch dies with `sh: /Applications/Targz: No such file or directory`
  — while the launcher still reports success and opens a dead page. Any other leading token is safe
  (`vite`, `live-server`, `npx …` were never affected).
- **Accept both spellings** — `--port 5173` and `--port=5173` — because the launcher rewrites the flag
  to `--port=<assigned>` on launch. It also sets `PORT` in the env. Precedence: flag, then `PORT`, then default.
- Serve something on `/`: the launcher health-checks `http://localhost:<port>` and any HTTP response
  counts as ready. For a single-page app, serve `index.html` for extensionless paths that are not real assets.
- Add a `description` to `package.json` — it shows on the dashboard card
- Jekyll: set `port:` in `_config.yml`, or `--port` in `startlocaldev.sh`. No `package.json` → treated as
  static and run with `npx live-server`.

When a launch "says started but the page is dead": `startProject` always returns `{ok: true}` — it
discards the health-check result and short-circuits on a stale in-memory `running` entry without
checking the process is alive (quitting and relaunching the app clears that map). The launcher spawns
with `stdio: 'ignore'`, so to see the real error, temporarily append `> /tmp/dev.log 2>&1` to the dev script.

## BUG.md file template
# Bugs

This file tracks known bugs in the repo. Keep it up to date so any agent working on the code (Claude Code, etc.) knows the current state before making changes.

## How to use this file

- Add a new entry under **Open** when you find a bug.
- Keep descriptions short but precise and short, very close from the USER prompt, One title on short descritpion 100 char MAX
- Remove the entry once implemented — it's recorded in `version.js` and the commit, not here.

---

## Open

### Short title of the bug
100 char MAX



# FEATURES-REQUEST.md template

This file tracks feature requests in the repo. Keep it up to date so any agent working on the code (Claude Code, etc.) knows what's planned before making changes.

## How to use this file

- Add a new entry under **Open** when you think of a feature.
- Remove the entry once implemented — it's recorded in `version.js` and the commit, not here.
- Keep descriptions short but precise and short, very close from the USER prompt, One title on short descritpion 100 char MAX

---

## Open

<!-- Duplicate the block above for each new request -->
### Short title of the bug
100 char MAX



## Notes for the agent

- Check this file before starting any task involving the affected areas.
- Do not remove an entry without confirming the implementation.
- Once implemented, remove the entry here and record it in `version.js` and the commit.
- If you think of a useful feature while working, add it here instead of just building it silently.



## Notes for the agent

- Check this file before starting any task involving the affected areas.
- Do not close/remove an entry without confirming the fix.
- If you find a new bug while working, add it here instead of just fixing it silently.



## Instructions Sync

At the start of each conversation, compare this global CLAUDE.md with the project-local CLAUDE.md (in the project root). Then:
1. Copy any rules from this global file that are missing in the local file
2. If a rule exists in both but differs, ask the user which version to keep
3. If the local file has rules not present here, leave them (they are project-specific)



## How to behave — read this first

**Always give full file paths.** When you name a file, give its complete absolute path,
never a bare name or a relative path. For an HTML page to look at, give a clickable file://
markdown link (spaces as %20). Never localhost, never a server to run: pages must open from disk.

**Do what is asked, and only that.** No extra scripts, no extra scope, no
fixing things I did not mention, no "while I'm here". If you think of something
else, say it in ONE line and wait. Do not act on it.

**Capability is not permission.** It's not because you can, and you have some
idea, that you should do it. A good idea is not an instruction. Having thought
of something is not a reason to build it.

**I do the checking, not you.** Do not run commands to verify your own work, do
not re-read a file after editing it, do not spot-check output, do not measure
something to make an answer more accurate. Answer from what you already know.
If something truly cannot be known without checking, say so in one line and let
me decide. Checking is slow, and slow things freak me out.

**STOP means stop everything.** Any spelling, any amount of caps. Not pause,
not finish the command you were composing, not re-propose the same work in
another shape. Halt the whole task, reply with one short line, and wait for me
to say what happens next. Do not guess, do not suggest.

**Be short and fast.** One sentence when I'm annoyed. No recaps, no menus of
options, no "want me to…". Speed matters more to me than a self-confirmed
answer.

## Tasks — OpenTodo

When I say "todo", "task", "tâche", "my list" or "what's on my plate", I mean **OpenTodo**:
use the OpenTodo MCP tools (`mcp__plugin_opentodo_opentodo__*`) and follow the
`opentodo:opentodo-mcp` skill. Project news goes through `/bob`. Never use TickTick — it is retired.

## This project

- Light editor for HyperFrames films. Plain HTML/CSS/JS and Node, no dependencies, no build.
- The look follows the user's reference: a near-black video editor, rounded grey buttons, slate picture
  clips, teal sound, blue selection with yellow grips, white playhead. It is a reference for the style
  only: do not add the functions it shows. **No Skew here**: the user asked for it explicitly,
  except the grid around the picture (`--desk-grid`), which they asked for.
- The project list (`#home`) holds every project opened here, kept in `.local.json`.
- `lib/film.js` reads and edits `index.html` in place, changing only timing attributes. The
  `hyperframes timeline` command is not used: it refuses overlaps, cannot trim a clip's head while
  keeping its content in place, and does not shift volume envelopes when it splits.
- The preview is `hyperframes play`, at the version pinned by the opened project, passed through
  `server.js` so the page shares its origin and can retime clips live.
- No timed notes in the editor (removed at the user's request): the Agent does that job. Claude still reads a film's
  `RETOURS.md` when asked ("mes retours").
- `lib/claude.js` runs the person's own `claude` command on the film's folder, one process per message,
  resumed by session id. Each request is a task with its own session, shown as a card in the left panel
  (Needs you, Running, Done). Kept in `<film>/.hyperframes/editor-light/chat.json`.
- Up to 3 Claudes run at once (`film.turns`, `nextTask` in `server.js`). Each task holds a lock (`lockOf`): the file of its shot when the
  message comes from inside a shot or with one shot selected, else `index.html`, which runs alone. A shot's Claude that needs a timing change ends
  its reply with "TIMING: …": the editor puts the same task back in line with the `index.html` lock.
- An edit stops only the Claude that holds what it touches (`takeIndex`, `takeFiles`); an export and "Take control" stop them all. One undo step covers
  the text files a turn changed, without what others wrote meanwhile; files added to `assets/` stay.
- A double-click on a clip opens it for trim and slip (`editing` in `public/app.js`): its ears trim it, its middle slides its
  content, its whole material shows dashed; a press elsewhere ends it. Without it, a drag moves the clip.
- Opening a shot (right-click → Open shot) keeps the whole film loaded and limits playback, scrubbing and the
  timeline to that shot (`range()` in `public/app.js`). Claude then targets that shot.
- Each opened shot has a tab above the timeline, next to "Film", as in After Effects.
- The interface is in English (the user asked for it). The "Settings" panel (right of the picture, on an opened shot) shows the variables the shot's file declares in
  `data-composition-variables` on its `<html>` tag (`lib/settings.js`). Moving a control changes nothing
  until "Apply", which writes every `default` in the file at once, as one undo step, and reloads the film. Claude creates the settings (RULES in `lib/claude.js`).
- Export (top right) opens a docked panel, after the HyperFrames app's: start, end, size, and under "Advanced" format
  (MP4, WebM, MOV), frame rate and Compression (Best, High, Light: a CRF per format, `COMPRESSION` in `public/app.js`), then the folder. The choices are kept in the browser. The part to export is set by two cursors under the
  ruler (`work` in `public/app.js`), as After Effects' work area, kept per film in the browser. Sizes: 720p, 1080p or 4K. HyperFrames has no 720p,
  so `startExport` renders at the film's size and reduces it with ffmpeg. Files go to `renders/`.
  The panel stays open during the export. Several browsers draw frames at once, so `countShots` reads the frames on the disk
  to tell how far each shot is.
- An image or a video of the timeline is moved and resized in the picture (`placing` in `public/app.js`, edit `place` in
  `lib/film.js`). It is written in px in the clip's own style. What is inside a scene file is not movable this way.
- A drag from an empty spot of the timeline selects the clips its rectangle touches (`lasso` in `public/app.js`); a click there still makes a new shot.
- Sound clips show their waveform: `/api/peaks` reads the file with ffmpeg (`peaksOf` in `server.js`), `waveOf` in `public/app.js`
  draws the part that plays. While a file is dragged, `landingRow` shows its track: sounds with sounds, pictures with pictures.
- With nothing selected, a message is about the whole video (`wide` in `public/app.js`): the default, and what a click on any empty
  part gives back (`letGo`). Moving the playhead or pausing points at that moment instead.
- The message box and each task card's reply field take files (paste, drop, paper clip): `chatFiles` and `replyFiles` in `public/app.js`, copied to `assets/ajouts/` on send and named to Claude
  as `media`. Claude is told that a screenshot is only a reference.
- Clicking in the picture aims at one element of the preview (`aim` in `public/app.js`). Its path, text and
  tag go to Claude with the message.
- "New video" (projects page and project menu) opens a pop-in over the current screen; closing it changes nothing. It makes an empty HyperFrames project in a folder chosen in the Finder (`newVideo` in `server.js`),
  copies the dropped folder or files into its `assets/` keeping their sub-folders, then gives the prompt to Claude as a NEW FILM.
  Its `package.json` pins `NEW_HYPERFRAMES`. Media are always copied, never linked, so the folder stays portable.
- GSAP is shipped in `vendor/gsap.min.js` (3.15.0) and copied into each new video as `assets/gsap.min.js`; Claude loads it from
  there, never from a CDN (RULES in `lib/claude.js`).
- "Media" (icon bar, left) raises a drawer from the bottom over the picture, leaving the
  timeline visible. It lists every file of `assets/` (`/api/media`, served by `/media/…`) as large thumbnails by folder, with tabs
  by kind (All, Video, Images, Sound, Other), greys the unused ones, and a picture, video or sound is dragged from it onto the
  timeline (`/api/place`). Files dropped on it go to `assets/ajouts/`. Esc closes it.
- Navigation: the header holds the project menu (film name ▾: New video, Open a folder, Show in Finder, 5 recent projects,
  All projects) and "Export". Export opens a panel docked on the right of the picture, above the timeline (a column
  of `#top`), which pushes the picture aside; the folder button beside "Folder" opens the chosen export folder, and the panel ends with the
  3 last exports from renders/ and that folder (`/api/exports`).
  The project menu uses `openMenu` in `public/app.js` (`#nav-menu`).
- A bar of icons left of the panel (`#rail`): Agent (the panel beside it) and Media (the drawer). Agent's badge counts the
  tasks that need the person, in yellow. Media has no badge: its count is in the drawer's tabs.
- Sounds (audio, and videos with `data-has-audio`) show a thin volume line: HyperFrames' `data-automation` volume lane times
  `data-volume`, fades folded in (`gainOf` in `public/app.js`). A double-click opens a Volume lane under the clip (`gainRow`):
  its bar has ‹ ◆ › (previous keyframe, add or remove one at the playhead, next) and the volume at the playhead in % (Enter sets
  a keyframe there); in the graph a click adds a keyframe, a drag on the line moves the segment, ⌥-click or ⌫ removes one.
  Edit `gain` in `lib/film.js` writes the whole gain as points (0 to 1): data-volume back to 1, fades removed, other lanes kept.
- Right-click a sound → "Speed…": a slider from −100 (0.5×) to +100 (5×), 0 normal, double-click back to 0 (`showSpeed` in
  `public/app.js`, edit `speed` in `lib/film.js`: `data-playback-rate`; the clip keeps its length unless the file ends sooner).
- Versions: the button next to the film's name (`#version-btn`, `drawVersion`/`openVersions` in `public/app.js`) shows "v3", "v3 · Edited"
  or "Not saved as a version"; its menu saves a named version (⌘S) and restores one. A version copies only index.html and
  `compositions/` (`photograph`), never `assets/`, to `<film>/.hyperframes/editor-light/versions/` (`saveVersion`, `restoreVersion` in `server.js`).
  An export's file name carries the version: `<film>_v3_…` or `<film>_v3-edited_…`.
  A restore is one undo step and first keeps unsaved changes as a "Before restoring" version. Files are always written to disk at once: no "unsaved" state.
- Elements of `index.html` without `data-start` are clips like the others (`clipsIn` in `lib/film.js`). `fixed`: as long as the film,
  until a move, a trim, a cut or a copy writes its timing (`timing`). `group`: an element that holds timed pictures. HyperFrames
  refuses a timing on it (`video_nested_in_timed_element`), so moving it moves the clips inside, and it cannot be trimmed, cut or copied.
  Layers follow the z-index of the style, then of the film's CSS; inside a group, a clip only changes layer among its neighbours.
- Updates: colleagues run a clone of `main`. Every hour the server fetches origin/main and reads its `version.js`
  (`checkUpdate` in `server.js`); a higher VERSION shows "Update · vX" in the header, whose menu lists the CHANGELOG lines and
  installs it (`git pull --ff-only`, then `restart`). Nothing is offered on another branch. Publishing = pushing to `main`
  with a version bump; work in progress goes on branches.
- Dev port is **2871**. Test on `~/Documents/HyperFrames-test/Nissan-FY26-copie`, never on the OneDrive original.
