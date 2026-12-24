// HyperFrames Editor Light: local server.
// It edits the film's index.html, and lets HyperFrames' own `play` command serve the preview.

import { execFile, execFileSync, spawn } from "node:child_process";
import {
  copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, watch,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import http from "node:http";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { runTurn } from "./lib/claude.js";
import { editFilm, publicFilm, readFilm } from "./lib/film.js";
import { readSettings, writeSetting } from "./lib/settings.js";
import { VERSION } from "./version.js";
import { DEFAULTS as TR_DEFAULTS, KINDS as TR_KINDS, transitionFile, writeParams } from "./lib/transitions.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, "public");
const CONFIG = join(HERE, ".local.json");
const DEFAULT_HYPERFRAMES = "0.10.15";
const NEW_HYPERFRAMES = "0.10.46"; // pinned in each new video's package.json
const GSAP = join(HERE, "vendor", "gsap.min.js"); // copied into each new video, so it plays offline

const flag = process.argv.slice(2).join(" ").match(/--port[= ](\d+)/);
const PORT = Number(flag?.[1] ?? process.env.PORT ?? 2871);

// An app launched from the Finder or Launchpad does not inherit the terminal's PATH.
const ENV = {
  ...process.env,
  PATH: [dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", process.env.PATH].join(":"),
};

// ---- the open film ----

let film = null; // { dir, version, undo, redo, backedUp, openedAt, watcher, play, playPort, playError }
let exporting = null; // the program that is exporting
let cancelled = false; // the person stopped the export
let progress = null; // what the page shows while it works
let exported = null; // the last result: { ok, message, path, size, frames, seconds }
const listeners = new Set();
const tell = (type, data = {}) => {
  for (const res of listeners) res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
};

// The editor's own code (server or page) changed on disk since this server started: the page says so and offers a restart.
const codeStamp = () =>
  Math.max(
    ...[
      join(HERE, "server.js"),
      ...readdirSync(join(HERE, "lib")).filter((f) => f.endsWith(".js")).map((f) => join(HERE, "lib", f)),
      ...readdirSync(join(HERE, "public")).filter((f) => /\.(js|css|html)$/.test(f)).map((f) => join(HERE, "public", f)), // the page too
    ].map(
      (f) => statSync(f).mtimeMs,
    ),
  );
const bootStamp = codeStamp();
let stale = false;
setInterval(() => {
  if (!stale && codeStamp() > bootStamp) (stale = true), tell("stale");
}, 2000).unref();

/** Starts the same server again, with the new code, then leaves. The page reloads when it is back. */
function restart() {
  if (film?.turns.size) throw new Error("Claude is working: wait, or stop it first.");
  if (exporting) throw new Error("An export is running: wait for it to finish.");
  setTimeout(() => {
    closeFilm();
    server.closeAllConnections();
    server.close();
    spawn(process.execPath, process.argv.slice(1), { cwd: process.cwd(), env: { ...process.env, EDITOR_RESTART: "1" }, detached: true, stdio: "ignore" }).unref();
    process.exit(0);
  }, 150);
  return { ok: true };
}

// ---- updates ----
// The editor updates from the main branch on GitHub: when origin/main's version.js has a higher VERSION, the page
// offers the update. It is a git pull, then a restart. On another branch (someone works on the code) nothing is offered.

const git = (args) =>
  new Promise((done, failed) =>
    execFile("git", args, { cwd: HERE, env: { ...ENV, GIT_TERMINAL_PROMPT: "0" }, timeout: 60000 }, (error, out, err) =>
      error ? failed(new Error(String(err || error.message).trim().split("\n").at(-1))) : done(out),
    ),
  );
const higher = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

let update = null; // { version, changes: [{ version, date, changes }] }
/** Looks at main on GitHub. Gives null when it could look, else why it could not. */
async function checkUpdate() {
  try {
    const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (branch !== "main") return `This editor is on the branch “${branch}”: updates come only on main.`;
    await git(["fetch", "--quiet", "origin", "main"]);
    const text = await git(["show", "origin/main:version.js"]);
    const next = await import(`data:text/javascript,${encodeURIComponent(text)}`);
    if (!higher(next.VERSION, VERSION) || update?.version === next.VERSION) return null;
    update = { version: next.VERSION, changes: (next.CHANGELOG ?? []).filter((c) => higher(c.version, VERSION)) };
    tell("update", { update });
    return null;
  } catch (error) {
    // No network, no access to GitHub: no update offered, the editor works as it is.
    return `GitHub could not be reached: ${error.message}`;
  }
}
setTimeout(checkUpdate, 3000);
setInterval(checkUpdate, 60 * 60 * 1000).unref();

async function applyUpdate() {
  if (!update) throw new Error("No update to install.");
  if (film?.turns.size) throw new Error("Claude is working: wait, or stop it first.");
  if (exporting) throw new Error("An export is running: wait for it to finish.");
  if ((await git(["status", "--porcelain", "--untracked-files=no"])).trim())
    throw new Error("The editor's code was changed on this Mac, so the update cannot run. Ask Julien.");
  await git(["pull", "--ff-only", "--quiet", "origin", "main"]);
  return restart();
}

const indexOf = (dir) => join(dir, "index.html");
const readIndex = () => readFileSync(indexOf(film.dir), "utf8");

const lengths = new Map();
function sourceDuration(src) {
  const path = resolve(film.dir, src.split(/[?#]/)[0]);
  if (!path.startsWith(film.dir + sep) || !existsSync(path)) return null;
  const key = `${path}|${statSync(path).mtimeMs}`;
  if (!lengths.has(key)) {
    let seconds = null;
    try {
      const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], {
        env: ENV,
        encoding: "utf8",
      });
      seconds = Number.parseFloat(out) || null;
    } catch {
      // No ffprobe, or an unreadable file: the clip just has no known end.
    }
    lengths.set(key, seconds);
  }
  return lengths.get(key);
}

const PEAKS_PER_SECOND = 50;
const peakFiles = new Map(); // path and date -> the promise of its peaks

/** The loudest point of each 1/50 s of a sound, from 0 to 255, for the waveform of its clip. */
function peaksOf(src) {
  const path = resolve(film.dir, String(src).split(/[?#]/)[0]);
  if (!path.startsWith(film.dir + sep) || !existsSync(path)) throw new Error("This sound is not in the film's folder.");
  const key = `${path}|${statSync(path).mtimeMs}`;
  if (!peakFiles.has(key)) {
    const work = new Promise((done, fail) => {
      const rate = 8000;
      const step = rate / PEAKS_PER_SECOND;
      const ffmpeg = spawn("ffmpeg", ["-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "-"], { env: ENV, stdio: ["ignore", "pipe", "ignore"] });
      const peaks = [];
      let top = 0;
      let count = 0;
      let rest = Buffer.alloc(0); // half a sample, when a piece ends in the middle of one
      ffmpeg.stdout.on("data", (piece) => {
        const data = rest.length ? Buffer.concat([rest, piece]) : piece;
        const end = data.length - (data.length % 2);
        for (let i = 0; i < end; i += 2) {
          top = Math.max(top, Math.abs(data.readInt16LE(i)));
          if (++count === step) peaks.push(top), (top = count = 0);
        }
        rest = data.subarray(end);
      });
      ffmpeg.on("error", () => fail(new Error("ffmpeg not found: install it to see the waveforms.")));
      ffmpeg.on("close", (code) => {
        if (code) return fail(new Error("This sound cannot be read."));
        if (count) peaks.push(top);
        const loudest = peaks.reduce((a, b) => Math.max(a, b), 1);
        done(peaks.map((p) => Math.round((p / loudest) * 255))); // a quiet voice still fills its clip
      });
    });
    work.catch(() => peakFiles.delete(key));
    peakFiles.set(key, work);
  }
  return peakFiles.get(key);
}

function hyperframesVersion(dir) {
  try {
    return /hyperframes@(\d+\.\d+\.\d+)/.exec(readFileSync(join(dir, "package.json"), "utf8"))?.[1] ?? DEFAULT_HYPERFRAMES;
  } catch {
    return DEFAULT_HYPERFRAMES;
  }
}

const hyperframes = (target, args) =>
  spawn("npx", ["--yes", `hyperframes@${target.version}`, ...args], {
    cwd: target.dir,
    env: ENV,
    detached: true, // its own group, so stopping it also stops what npx started
    stdio: ["ignore", "pipe", "pipe"],
  });

const stop = (child) => {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid);
  } catch {
    // Already gone.
  }
};

function startPreview(target) {
  const child = hyperframes(target, ["play", "--no-open", "--port", "3110"]);
  target.play = child;
  let log = "";
  const read = (chunk) => {
    if (target.playPort) return;
    log = (log + chunk).slice(-4000);
    const port = /http:\/\/localhost:(\d+)/.exec(log)?.[1];
    if (!port) return;
    target.playPort = Number(port);
    if (film === target) tell("preview-ready");
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  const failed = (why) => {
    target.playPort = null;
    target.playError = why;
    if (film === target) tell("preview-failed", { message: why });
  };
  child.on("error", (e) => failed(e.message));
  child.on("exit", () => film === target && failed(log.trim().split("\n").at(-1) || "HyperFrames stopped."));
}

function watchFilm(target) {
  const seen = new Map();
  let timer = null;
  let picture = false;
  return watch(target.dir, { recursive: true }, (_event, name) => {
    if (!name) return;
    if (name !== "index.html" && !/^(compositions|assets)\//.test(name)) return;
    if (name === ADDED || target.added.has(name)) return; // put there by the editor itself
    // Cloud folders raise events on files nobody changed.
    let modified = 0;
    try {
      modified = statSync(join(target.dir, name)).mtimeMs;
    } catch {
      modified = Date.now();
    }
    if (modified <= (seen.get(name) ?? target.openedAt)) return;
    seen.set(name, modified);
    // While Claude works on this file, one reload at the end is enough.
    const claudes = [...target.turns.values()].some((t) => t.lock === INDEX || t.lock === name || name.startsWith("assets/"));
    if (claudes) target.missed = true;
    else if (name !== "index.html") picture = true;
    else {
      try {
        if (readFileSync(indexOf(target.dir), "utf8") !== target.written) picture = true;
      } catch {
        return; // Being replaced by another program: its next event brings the new file.
      }
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (film !== target) return;
      if (picture) tell("film-changed");
      picture = false;
    }, 250);
  });
}

function openFilm(dir) {
  if (!existsSync(indexOf(dir))) throw new Error("This folder has no index.html: it is not a HyperFrames project.");
  readFilmIn(dir);
  closeFilm();
  film = { dir, turns: new Map(), chat: readChat(dir), version: hyperframesVersion(dir), undo: [], redo: [], added: new Set(), backedUp: false, openedAt: Date.now() };
  film.versions = readVersions(dir);
  film.base = film.versions.current ? versionFiles(dir, film.versions.current) : null;
  film.watcher = watchFilm(film);
  startPreview(film);
  const projects = [{ dir, at: Date.now() }, ...recentProjects().filter((p) => p.dir !== dir)];
  writeFileSync(CONFIG, JSON.stringify({ lastFilm: dir, projects }, null, 2));
}

/** Every project opened here, the latest first. */
function recentProjects() {
  try {
    const { lastFilm, projects } = JSON.parse(readFileSync(CONFIG, "utf8"));
    return projects ?? (lastFilm ? [{ dir: lastFilm, at: null }] : []);
  } catch {
    return [];
  }
}

const readFilmIn = (dir) => readFilm(readFileSync(indexOf(dir), "utf8"));

function closeFilm() {
  const old = film;
  film = null;
  old?.watcher?.close();
  stop(old?.play);
  for (const t of old?.turns.values() ?? []) t.run.stop();
}

// ---- edits ----

function backUp() {
  if (film.backedUp) return;
  const folder = ownFolder(film.dir);
  mkdirSync(folder, { recursive: true });
  copyFileSync(indexOf(film.dir), join(folder, `index.${new Date().toISOString().replace(/[:.]/g, "-")}.html`));
  film.backedUp = true;
}

function write(html) {
  backUp();
  film.written = html;
  writeFileSync(indexOf(film.dir), html);
}

/** The settings of every shot that has some, by file. */
function settingsOf(clips) {
  const files = new Set(clips.filter((c) => c.kind === "scene" && c.src).map((c) => c.src));
  return Object.fromEntries([...files].map((src) => [src, readSettings(readText(film.dir, src) ?? "")]).filter(([, list]) => list.length));
}

function state() {
  const read = readFilm(readIndex(), sourceDuration);
  return {
    open: true,
    name: basename(film.dir),
    dir: film.dir,
    film: publicFilm(read),
    settings: settingsOf(read.clips),
    previewReady: !!film.playPort,
    previewError: film.playError ?? null,
    exporting: progress,
    exported,
    chat: publicChat(film.chat),
    versions: publicVersions(),
  };
}

/** Writes the settings in the shot's file, as one undo step. The watcher then asks the page to load the film again. */
function changeSettings({ key, values }) {
  const clip = readFilm(readIndex(), sourceDuration).clips.find((c) => c.key === key);
  const before = clip?.kind === "scene" ? readText(film.dir, clip.src) : null;
  if (before === null) throw new Error("This shot no longer exists.");
  const after = Object.entries(values).reduce((html, [id, value]) => writeSetting(html, id, value), before);
  if (after !== before) {
    writeFileSync(join(film.dir, clip.src), after);
    byHand(clip.src);
    film.undo.push([{ name: clip.src, before, after }]);
    film.redo = [];
    note(film, `settings ${Object.keys(values).join(", ")} of ${clip.src}`);
  }
  return state();
}

function edit(op) {
  const before = readIndex();
  const { html, created, warnings } = editFilm(before, op, sourceDuration);
  if (html !== before) {
    write(html);
    film.undo.push([{ name: "index.html", before, after: html }]);
    film.redo = [];
    note(film, `${op.type} ${(op.keys ?? [op.key ?? op.src ?? ""]).join(" ")}`.trim());
  }
  return { ...state(), created, warnings };
}

/** Lays one of the editor's transitions over the cut between two shots, or changes the one there.
 *  Its scene file and index.html change together, as one undo step. No Claude. */
function setTransition({ a, b, kind, params = {}, id = null }) {
  needFilm();
  if (!TR_KINDS.includes(kind)) throw new Error(`Unknown transition: ${kind}`);
  let html = readIndex();
  let read = readFilm(html, sourceDuration);
  const first = read.clips.find((c) => c.key === a);
  const second = read.clips.find((c) => c.key === b);
  if (!first || !second) throw new Error("One of the two shots no longer exists.");
  const p = { ...TR_DEFAULTS, ...params };
  const duration = Math.max(0.1, Number(p.duration) || 0.5);
  const old = id ? read.clips.find((c) => c.transition && c.id === id) : null;
  if (old) html = editFilm(html, { type: "delete", keys: [old.key] }, sourceDuration).html;
  read = readFilm(html, sourceDuration);
  if (!id) {
    const base = `tr-${first.id}-${second.id}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    id = base;
    for (let n = 2; html.includes(`id="${id}"`) || existsSync(join(film.dir, "compositions", `${id}.html`)); n++) id = `${base}-${n}`;
  }
  const src = `compositions/${id}.html`;
  const fileBefore = readText(film.dir, src);
  const fileAfter = transitionFile({ id, kind, params: p, width: read.width, height: read.height });
  const indexBefore = readIndex();
  html = editFilm(
    html,
    { type: "transition", id, src, start: second.start - duration / 2, duration, kind, between: `${first.id} ${second.id}`, params: writeParams(p) },
    sourceDuration,
  ).html;
  mkdirSync(join(film.dir, "compositions"), { recursive: true });
  writeFileSync(join(film.dir, src), fileAfter);
  byHand(src);
  write(html);
  film.undo.push([
    { name: src, before: fileBefore, after: fileAfter },
    { name: "index.html", before: indexBefore, after: html },
  ]);
  film.redo = [];
  note(film, `transition ${kind} between ${first.id} and ${second.id}`);
  return state();
}

/** Takes a transition off its cut: its host and its file, as one undo step. */
function removeTransition({ id }) {
  needFilm();
  const before = readIndex();
  const clip = readFilm(before, sourceDuration).clips.find((c) => c.transition && c.id === id);
  if (!clip) throw new Error("This transition no longer exists.");
  const html = editFilm(before, { type: "delete", keys: [clip.key] }, sourceDuration).html;
  const fileBefore = readText(film.dir, clip.src);
  write(html);
  rmSync(join(film.dir, clip.src), { force: true });
  byHand(clip.src);
  film.undo.push([
    { name: "index.html", before, after: html },
    { name: clip.src, before: fileBefore, after: null },
  ]);
  film.redo = [];
  note(film, `transition removed between ${clip.between}`);
  return state();
}

function travel(from, to, side) {
  const step = from.at(-1);
  if (!step) throw new Error(side === "undo" ? "Nothing to undo." : "Nothing to redo.");
  const [left, right] = side === "undo" ? ["after", "before"] : ["before", "after"];
  const files = step.filter((f) => {
    if (readText(film.dir, f.name) === f[left]) return true;
    throw new Error(`${f.name} was changed elsewhere since: cannot undo.`);
  });
  for (const f of files) {
    byHand(f.name);
    if (f.name === "index.html") write(f[right]);
    else if (f[right] === null) rmSync(join(film.dir, f.name), { force: true });
    else writeFileSync(join(film.dir, f.name), f[right]);
  }
  to.push(from.pop());
  note(film, side);
  return state();
}

// ---- versions ----

// A version is a copy of the film's text files (index.html and compositions/), never of assets/: they stay where they are.
// Each one is one JSON file in <film>/.hyperframes/editor-light/versions/, listed in index.json.
const versionsFolder = (dir) => join(ownFolder(dir), "versions");

function readVersions(dir) {
  try {
    return JSON.parse(readFileSync(join(versionsFolder(dir), "index.json"), "utf8"));
  } catch {
    return { current: null, list: [] };
  }
}

function versionFiles(dir, n) {
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(join(versionsFolder(dir), `v${n}.json`), "utf8")).files));
  } catch {
    return null;
  }
}

/** The film's text files as they are now, without the ones that do not exist. */
function textsNow() {
  const files = photograph(film.dir);
  for (const [name, text] of files) if (text === null) files.delete(name);
  return files;
}

/** True when the files differ from the version they come from, or when no version was ever saved. */
const edited = (now = textsNow()) => !film.base || differences(film.base, now).length > 0;

function saveVersion(name) {
  const files = textsNow();
  const { list } = film.versions;
  const n = (list.at(-1)?.n ?? 0) + 1;
  const at = Date.now();
  const clean = String(name ?? "").trim().slice(0, 80) || `Version ${n}`;
  const changed = film.base ? differences(film.base, files).length : files.size;
  mkdirSync(versionsFolder(film.dir), { recursive: true });
  writeFileSync(join(versionsFolder(film.dir), `v${n}.json`), JSON.stringify({ n, name: clean, at, files: Object.fromEntries(files) }));
  list.push({ n, name: clean, at, changed });
  film.versions.current = n;
  film.base = files;
  writeFileSync(join(versionsFolder(film.dir), "index.json"), JSON.stringify(film.versions, null, 2));
}

/** Puts a version's files back, as one undo step. Unsaved changes are first kept as a version of their own. */
function restoreVersion(n) {
  const target = versionFiles(film.dir, n);
  if (!target) throw new Error(`Version ${n} cannot be read.`);
  const now = textsNow();
  if (edited(now)) saveVersion(`Before restoring v${n}`);
  const step = differences(now, target);
  for (const f of step) {
    byHand(f.name);
    if (f.name === "index.html") write(f.after);
    else if (f.after === null) rmSync(join(film.dir, f.name), { force: true });
    else {
      mkdirSync(dirname(join(film.dir, f.name)), { recursive: true });
      writeFileSync(join(film.dir, f.name), f.after);
    }
  }
  if (step.length) {
    film.undo.push(step);
    film.redo = [];
    note(film, `version v${n} restored: ${step.map((f) => f.name).join(", ")}`);
  }
  film.versions.current = n;
  film.base = target;
  writeFileSync(join(versionsFolder(film.dir), "index.json"), JSON.stringify(film.versions, null, 2));
  return state();
}

const publicVersions = () => ({ current: film.versions.current, edited: edited(), list: [...film.versions.list].reverse() });

// ---- Claude ----

// Claudes at work on the film are in film.turns, by task: up to three at once. Each one holds a lock: the file
// of its shot, or index.html, which nobody else can share.
const INDEX = "index.html";

/** What changed in the film, for a task that goes on later: what its Claude read before is out of date. */
function note(target, text) {
  target.chat.changes = [...target.chat.changes, { at: Date.now(), text }].slice(-50);
}
/** The editor itself wrote this file: no running Claude takes it in its undo step. */
const byHand = (name) => film.turns.size && film.known.add(name);

const ownFolder = (dir) => join(dir, ".hyperframes", "editor-light");
const chatFile = (dir) => join(ownFolder(dir), "chat.json");
const emptyChat = () => ({ paused: false, tasks: [], transitions: [], changes: [] });
// A transition asked for on a cut: { id, a, b (clip keys), at, kind, task }, drawn on the timeline until removed.
// A task is one request and what followed it: its own Claude conversation, tied to a clip or a new shot.
// status: queued, running, needs (Claude ended on a question), done, failed, stopped (the person took over)
const ENDED = new Set(["needs", "done", "failed", "stopped"]);
let taskCount = 0;
const newTask = (about, key, request) => ({
  id: `t${Date.now().toString(36)}${(taskCount++).toString(36)}`,
  about,
  key,
  status: "queued",
  session: null,
  messages: [{ role: "user", text: request }],
  at: Date.now(),
  ended: null,
});

function readChat(dir) {
  try {
    const saved = JSON.parse(readFileSync(chatFile(dir), "utf8"));
    const chat = { ...emptyChat(), ...saved };
    if (!saved.tasks && saved.messages?.length) {
      // the single conversation of the earlier versions becomes one finished task
      const old = newTask("Earlier conversation", null, "");
      chat.tasks = [{ ...old, status: "done", session: saved.session ?? null, messages: saved.messages, ended: Date.now() }];
    }
    delete chat.messages;
    delete chat.session;
    delete chat.request;
    delete chat.status;
    delete chat.since;
    chat.paused = false;
    chat.changes = chat.changes.filter((c) => c.at);
    for (const t of chat.tasks) if (["running", "held", "queued"].includes(t.status)) t.status = "stopped"; // the editor was closed on it
    return chat;
  } catch {
    return emptyChat();
  }
}

function saveChat(target) {
  mkdirSync(ownFolder(target.dir), { recursive: true });
  writeFileSync(chatFile(target.dir), JSON.stringify(target.chat, null, 2));
}

/** status: working, held (all of them paused), paused (the person took over), idle. */
const statusOf = ({ tasks, paused }) =>
  tasks.some((t) => t.status === "running") ? "working" : tasks.some((t) => t.status === "held") ? "held" : paused ? "paused" : "idle";
const publicChat = (chat) => ({
  status: statusOf(chat),
  tasks: chat.tasks.map(({ prompt, where, request, ...t }) => t),
  transitions: chat.transitions ?? [],
});
const tellChat = (target) => film === target && tell("chat", { chat: publicChat(target.chat) });
const taskOf = (id) => film.chat.tasks.find((t) => t.id === id) ?? (() => { throw new Error("This task no longer exists."); })();

const readText = (dir, name) => {
  try {
    return readFileSync(join(dir, name), "utf8");
  } catch {
    return null;
  }
};

/** Everything a turn can rewrite, so that one undo brings it all back. */
function photograph(dir) {
  const folder = join(dir, "compositions");
  const scenes = existsSync(folder) ? readdirSync(folder, { recursive: true }).map(String) : [];
  const names = ["index.html", ...scenes.filter((f) => /\.(html|css|js|json)$/i.test(f)).map((f) => `compositions/${f}`)];
  return new Map(names.map((name) => [name, readText(dir, name)]));
}

function differences(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])]
    .map((name) => ({ name, before: before.get(name) ?? null, after: after.get(name) ?? null }))
    .filter((f) => f.before !== f.after);
}

/** Where the playhead points: the clip, its file, and the time inside that file. */
function placeOf(clip, time) {
  if (!clip) return "index.html";
  const local = clip.offset + (time - clip.start) * clip.rate;
  return `${clip.id} (${clip.src ?? "index.html"} @ ${local.toFixed(2)} s)`;
}

function contextOf({ time = 0, key = null, selected = [], newShot = null, newLength = null, media = [], links = [], opened = null, target = null, newFilm = false, whole = false }, since = null) {
  const { clips } = readFilm(readIndex(), sourceDuration);
  const global = whole && !opened; // nothing is selected: the playhead is only where it happens to be
  const lines = [
    global
      ? "The request is about the WHOLE VIDEO: nothing is selected, and no moment is pointed at."
      : `Playhead: ${time.toFixed(2)} s, on ${placeOf(clips.find((c) => c.key === key), time)}`,
  ];
  if (newFilm) lines.push("NEW FILM: the person just made this film with the editor's \"New video\" button. index.html is empty: build the whole film from the request.");
  const inside = clips.find((c) => c.key === opened);
  if (inside && newShot === null)
    lines.push(`The person opened the shot #${inside.id} (${inside.src ?? "index.html"}) on its own: the request is about this shot only.`);
  if (target) {
    lines.push(
      `The person clicked one element in the picture: the request is about it, inside the shot above.`,
      `  as rendered: ${target.html}`,
      `  path in the preview: ${target.selector}`,
      ...(target.text ? [`  text: ${JSON.stringify(target.text)}`] : []),
      ...(target.src ? [`  source: ${target.src}`] : []),
      `  The page adds attributes and inline styles while it runs: find the matching element, or the script that makes it, in the shot's file.`,
    );
  }
  const chosen = clips.filter((c) => selected.includes(c.key));
  if (chosen.length)
    lines.push(`Selected: ${chosen.map((c) => `#${c.id} (${c.src ?? "index.html"}, ${c.start} s to ${(c.start + c.duration).toFixed(2)} s${c.fixed ? ", no timing of its own" : c.group ? ", a group without timing that holds other clips: never give it a data-start" : ""})`).join(", ")}`);
  if (newShot !== null)
    lines.push(`The person asked for a NEW shot: create it and mount it at ${newShot.toFixed(3)} s${newLength ? `, lasting ${newLength.toFixed(3)} s` : ""}.`);
  if (media.length) {
    const shown = media.slice(0, 150).join(", ") + (media.length > 150 ? `, and ${media.length - 150} more in assets/` : "");
    lines.push(`Media the person gave for it, already in the film: ${shown}. Look at each one before you start. A screenshot only shows what the person means: put it in the film only if they ask. Use the others as the request says.`);
  }
  if (links.length) lines.push(`Links the person gave for it: ${links.join(" ")}. Read them; download what the shot needs into assets/.`);
  const changes = since ? film.chat.changes.filter((c) => c.at > since).map((c) => c.text) : [];
  if (changes.length) lines.push(`The film changed since your last turn (${changes.slice(-20).join("; ")}). Read the files again before you change them.`);
  return lines.join("\n");
}

/** What a task may write: the file of one shot, or index.html, which goes with every shot. */
function lockOf({ opened = null, selected = [], key = null, target = null, newShot = null, newFilm = false, timing = false, transition = null }) {
  if (newShot !== null || newFilm || timing || transition) return INDEX;
  const one = opened ?? (target ? key : selected.length === 1 ? selected[0] : null);
  const clip = one && readFilm(readIndex(), sourceDuration).clips.find((c) => c.key === one);
  const own = clip && clip.kind === "scene" && !clip.transition && /^compositions\/[^?#]+$/.test(clip.src ?? "");
  return own ? clip.src : INDEX;
}

const TIMING = /^\W*TIMING\s*:/;
const TIMING_REQUEST =
  "index.html is yours now: no other Claude is working. Apply the timing change you described in the TIMING line of your last reply, and nothing else. Read index.html again first.";

/** The message for Claude, written when the task starts: the film may have changed while it waited. */
function promptOf(task) {
  const lines = [contextOf(task.where ?? {}, task.since ?? null)];
  if (task.lock === INDEX) lines.push("index.html and every shot are yours during this turn: no other Claude is working on the film.");
  else
    lines.push(
      `YOUR FILE is ${task.lock}, and only that one: other Claudes may be working on other shots right now.`,
      "Never write index.html or another file of compositions/. You can add media to assets/ under new names. Ignore what \"npm run check\" says about the other files.",
      "If the request needs a change in index.html (the shot's start, length, order or place), first do everything else. Then end your reply with one last line that starts with \"TIMING:\" and says the exact change: the editor gives you index.html as soon as it is free.",
    );
  const back = task.back
    ? "The person took over the editor while you were working and now hands it back. Keep their changes, check what you had already done, and finish this request:\n\n"
    : "";
  const request = task.timing ? TIMING_REQUEST : task.request ?? String(task.prompt ?? "").replace(/^[\s\S]*?\[Request\]\n/, "");
  return `[Editor context]\n${lines.join("\n")}\n\n[Request]\n${back}${request}`;
}

function startTurn(task) {
  const target = film;
  const { chat, turns } = target;
  const prompt = promptOf(task);
  backUp();
  const before = photograph(target.dir);
  if (!turns.size) {
    // The film before this group of Claudes, and the files that have an owner in it.
    target.written = before.get(INDEX);
    target.base = before;
    target.known = new Set();
    target.group = 0;
  }
  target.known.add(task.lock);
  target.group++;
  task.status = "running";
  task.started = Date.now();
  task.breach = false;
  task.back = false;
  let failed = false;

  const on = (news) => {
    if (news.type === "session") task.session = news.id;
    else if (news.type === "text") {
      if (task.messages.at(-1)?.role !== "claude") task.messages.push({ role: "claude", text: "" });
      task.messages.at(-1).text += news.text;
      if (film === target) tell("chat-text", { id: task.id, text: news.text });
      return;
    } else if (news.type === "block") task.messages.push({ role: "claude", text: "" });
    else {
      if (news.type === "error") failed = true;
      task.messages.push({ role: news.type, text: news.text });
    }
    tellChat(target);
  };
  const launch = (sessionId) => runTurn({ dir: target.dir, env: ENV, prompt, sessionId, on });

  const mine = { task, lock: task.lock, run: launch(task.session), taken: null, held: 0 };
  turns.set(task.id, mine);
  saveChat(target);
  tellChat(target);

  /** What this turn changed, and the files nobody had the right to write. Those are looked for once the last
   *  Claude of the group ends: before that, one of the others may still be writing them. */
  const changed = () => {
    const now = photograph(target.dir);
    const files = differences(before, now);
    if (mine.lock === INDEX) return { own: files, stray: [] };
    const own = files.filter((f) => f.name === mine.lock);
    if (turns.size > 1) return { own, stray: [] };
    const stray = differences(target.base, now).filter((f) => f.name !== INDEX && !target.known.has(f.name));
    if (now.get(INDEX) !== target.written) stray.push({ name: INDEX, before: target.written, after: now.get(INDEX) });
    if (stray.some((f) => f.before !== null)) task.breach = target.group > 1 ? "several" : "alone";
    return target.group > 1 ? { own, stray } : { own: [...own, ...stray], stray: [] };
  };

  mine.over = (async () => {
    const { lost } = await mine.run.over;
    if (lost && !mine.taken && film === target) {
      // Claude no longer has this conversation: start a new one with the same message.
      task.session = null;
      mine.run = launch(null);
      await mine.run.over;
    }
    const { own, stray } = changed();
    const files = [...own, ...stray];
    turns.delete(task.id);
    task.messages = task.messages.filter((m) => m.text).slice(-200);
    const last = (task.messages.filter((m) => m.role === "claude").at(-1)?.text.trim() ?? "").split("\n").at(-1);
    if (files.length) note(target, `another Claude changed ${files.map((f) => f.name).join(", ")}`);
    task.ended = task.since = Date.now();
    if (mine.taken) {
      task.status = "stopped";
      task.taken = mine.taken === "hand"; // "Hand back to Claude" starts it again
    } else if (!failed && mine.lock !== INDEX && TIMING.test(last)) {
      // Its shot is ready, and it needs index.html: it goes back in line for it, in the same conversation.
      task.timing = true;
      task.shot = mine.lock;
      task.lock = INDEX;
      task.status = "queued";
    } else {
      task.status = failed ? "failed" : /\?\s*$/.test(last) ? "needs" : "done";
      if (task.shot) task.lock = task.shot; // the next message is about the shot again
      task.shot = null;
      task.timing = false;
    }
    if (film === target && files.length) {
      for (const step of [own, stray]) if (step.length) target.undo.push(step);
      target.redo = [];
    }
    saveChat(target);
    if (film !== target) return;
    if (!turns.size) target.written = readText(target.dir, INDEX);
    tellChat(target);
    if (files.length || target.missed) tell("film-changed"); // missed: a picture or sound replaced in assets/
    target.missed = false;
    nextTask();
  })().catch((error) => {
    turns.delete(task.id);
    task.status = "failed";
    task.ended = Date.now();
    task.messages.push({ role: "error", text: error.message });
    tellChat(target);
    nextTask();
  });
}

const MOST_TURNS = 3;
const clash = (a, b) => a === b || a === INDEX || b === INDEX;

/** Starts every request that can start, the oldest first. One that must wait keeps its files for itself,
 *  so what came after it cannot pass before it. */
function nextTask() {
  if (!film || film.chat.paused) return;
  const { turns, chat } = film;
  const kept = [...turns.values()].map((t) => t.lock);
  for (const task of chat.tasks.filter((t) => t.status === "queued").sort((a, b) => a.at - b.at)) {
    if (turns.size >= MOST_TURNS) return;
    task.lock ??= INDEX;
    if (!kept.some((lock) => clash(lock, task.lock))) {
      try {
        startTurn(task);
      } catch (error) {
        task.status = "failed";
        task.ended = Date.now();
        task.messages.push({ role: "error", text: error.message });
        tellChat(film);
        continue;
      }
    }
    kept.push(task.lock);
  }
}

/** The person touches the film: the Claudes that hold those files stop first, and can be given the hand back. */
async function takeHand(holds = () => true) {
  if (!film) return;
  const mine = [...film.turns.values()].filter((t) => holds(t.lock));
  if (!mine.length) return;
  film.chat.paused = true; // nothing else starts while the person is at it
  for (const t of mine) {
    t.taken = "hand";
    t.run.stop();
  }
  await Promise.all(mine.map((t) => t.over));
}
const takeIndex = () => takeHand((lock) => lock === INDEX);
const takeFiles = (names) => takeHand((lock) => lock === INDEX || names.includes(lock));

function endPause() {
  film.chat.paused = false;
  for (const t of film.chat.tasks) t.taken = false;
}

/** Stops one Claude, from its card. The others go on, and so does the line. */
async function stopTask(id) {
  const mine = film.turns.get(id);
  if (!mine) return;
  mine.taken = "card";
  mine.run.stop();
  await mine.over;
}

/** A new request (a new task), or one more message in a task. It waits in line while its files are taken. */
function chatWith({ text, task: id = null, about = "Film", ...where }) {
  const { transition = null } = where;
  const clean = String(text ?? "").trim();
  if (!clean) throw new Error("Write a message first.");
  let task;
  if (id) {
    task = taskOf(id);
    if (["running", "held", "queued"].includes(task.status)) throw new Error("This task is still running.");
    task.messages.push({ role: "user", text: clean });
    task.status = "queued";
    task.lock ??= INDEX;
    if (task.shot) (task.lock = task.shot), (task.shot = null);
    task.timing = false;
    // a shot's task stays about its shot, wherever the person is now
    task.where = task.lock === INDEX ? where : { ...where, opened: null, target: null, key: task.key, selected: [task.key] };
  } else {
    const lock = lockOf(where);
    const key = lock === INDEX ? (where.whole && !where.opened ? null : where.key ?? null) : where.opened ?? (where.target ? where.key : where.selected[0]);
    task = newTask(String(about).slice(0, 80), key, clean);
    task.lock = lock;
    task.where = where;
    film.chat.tasks.push(task);
  }
  task.request = clean;
  task.at = Date.now();
  if (transition && !id) {
    film.chat.transitions ??= [];
    film.chat.transitions.push({ id: `x${task.id}`, a: transition.a, b: transition.b, at: transition.at, kind: transition.kind, params: transition.params ?? null, task: task.id });
  } else if (transition) {
    const known = film.chat.transitions?.find((x) => x.task === id);
    if (known) Object.assign(known, { kind: transition.kind, params: transition.params ?? null });
  }
  endPause(); // a new request ends the pause
  nextTask();
  saveChat(film);
  tellChat(film);
  return { chat: publicChat(film.chat), task: task.id };
}

/** Stopped tasks go on: the one named, or all those the person took the hand from. */
function handBack({ task: id = null, ...where }) {
  const stopped = film.chat.tasks.filter((t) => t.status === "stopped");
  const back = id ? stopped.filter((t) => t.id === id) : stopped.filter((t) => t.taken);
  for (const task of back) {
    task.messages.push({ role: "step", text: "You handed back to Claude" });
    task.where ??= where;
    task.lock ??= INDEX;
    task.back = true;
    task.status = "queued";
    task.at = Date.now();
  }
  endPause();
  nextTask();
  saveChat(film);
  tellChat(film);
  return { chat: publicChat(film.chat) };
}

/** Freezes a running task where it is, or lets it go on; every one without an id. It keeps its files meanwhile. */
function holdTask(hold, { id = null } = {}) {
  needFilm();
  for (const mine of film.turns.values()) {
    if ((id && mine.task.id !== id) || !!mine.held === hold || mine.taken) continue;
    if (hold) {
      mine.run.pause();
      mine.held = Date.now();
      mine.task.status = "held";
    } else {
      mine.run.resume();
      mine.task.started += Date.now() - mine.held; // the time on hold does not count
      mine.held = 0;
      mine.task.status = "running";
    }
  }
  saveChat(film);
  tellChat(film);
  return { chat: publicChat(film.chat) };
}

async function deleteTask({ id }) {
  const task = taskOf(id);
  await stopTask(id);
  film.chat.tasks = film.chat.tasks.filter((t) => t !== task);
  nextTask();
  saveChat(film);
  return { chat: publicChat(film.chat) };
}

// ---- adding media ----

const ADDED = "assets/ajouts";
const MEDIA = {
  video: ["mp4", "mov", "m4v", "webm"],
  image: ["png", "jpg", "jpeg", "webp", "gif", "svg", "avif"],
  audio: ["mp3", "wav", "m4a", "aac", "flac", "ogg"],
};
const IMAGE_SECONDS = 3;

const probe = (path) =>
  new Promise((done, fail) => {
    const args = ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name", "-of", "json", path];
    execFile("ffprobe", args, { env: ENV }, (error, out) => {
      if (error?.code === "ENOENT") return fail(new Error("ffprobe not found: install ffmpeg to add media."));
      if (error) return fail(new Error("This file cannot be read."));
      const { format, streams = [] } = JSON.parse(out);
      done({ duration: Number.parseFloat(format?.duration) || null, streams });
    });
  });

/** Copies a file dropped on the timeline into the film, then puts it on the timeline. */
async function addMedia(req, params) {
  needFilm();
  const target = film;
  const original = basename(params.get("name") ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const ext = extname(original).slice(1).toLowerCase();
  const keep = params.get("keep") === "1"; // only copied into the film, for Claude to use in a new shot
  const kind = Object.keys(MEDIA).find((k) => MEDIA[k].includes(ext)) ?? (keep && ext ? "file" : null);
  if (!kind) throw new Error(`Format not supported: ${original}. Use mp4, mov, png, jpg, mp3 or wav.`);
  const name = original.slice(0, -ext.length - 1).replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || kind;
  const at = Math.min(Math.max(Number(params.get("at")) || 0, 0), readFilmIn(target.dir).duration);

  // Received outside the watched folders, so the preview does not reload during the copy.
  const inbox = ownFolder(target.dir);
  mkdirSync(inbox, { recursive: true });
  const temp = join(inbox, `ajout-${process.pid}-${Date.now()}.${ext}`);
  try {
    await pipeline(req, createWriteStream(temp));
    let duration = IMAGE_SECONDS;
    let sound = false;
    if (!keep && kind !== "image") {
      const media = await probe(temp);
      if (!media.duration) throw new Error(`Duration not found: ${original}.`);
      if (media.streams.some((s) => /^(prores|dnxhd)$/.test(s.codec_name)))
        throw new Error(`${original} is ProRes or DNxHD: export it as H.264 mp4 to see it here.`);
      duration = media.duration;
      sound = media.streams.some((s) => s.codec_type === "audio");
    }
    if (film !== target) throw new Error("The project changed while adding.");

    let file = `${name}.${ext}`;
    const path = () => join(target.dir, ADDED, file);
    mkdirSync(dirname(path()), { recursive: true });
    const same = () => statSync(path()).size === statSync(temp).size && readFileSync(path()).equals(readFileSync(temp));
    for (let n = 2; existsSync(path()) && !same(); n++) file = `${name}-${n}.${ext}`;
    if (!existsSync(path())) {
      target.added.add(`${ADDED}/${file}`);
      renameSync(temp, path());
    }
    if (keep) return { src: `${ADDED}/${file}` };
    await takeIndex();
    const track = params.has("track") ? Number(params.get("track")) : null;
    return edit({ type: "add", src: `${ADDED}/${file}`, kind, name, at, duration, sound, track });
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Every file in the film's assets/, with what kind it is and whether a shot uses it. */
function listAssets(dir) {
  const root = join(dir, "assets");
  if (!existsSync(root)) return [];
  const files = readdirSync(root, { recursive: true }).map(String)
    .filter((f) => !f.split(sep).some((part) => part.startsWith(".")) && statSync(join(root, f)).isFile());
  const scenes = existsSync(join(dir, "compositions")) ? readdirSync(join(dir, "compositions"), { recursive: true }).map(String) : [];
  const code = [readText(dir, "index.html") ?? "", ...scenes.filter((f) => /\.(html|css|js)$/i.test(f)).map((f) => readText(dir, `compositions/${f}`) ?? "")].join("\n");
  return files.sort((a, b) => a.localeCompare(b)).map((f) => {
    const src = `assets/${f.split(sep).join("/")}`;
    const ext = extname(f).slice(1).toLowerCase();
    const kind = Object.keys(MEDIA).find((k) => MEDIA[k].includes(ext)) ?? "file";
    return { src, kind, size: statSync(join(root, f)).size, used: code.includes(src) || code.includes(encodeURI(src)) };
  });
}

/** A path inside the film's assets/, or an error. */
function inAssets(dir, src) {
  const path = resolve(dir, String(src ?? ""));
  if (!path.startsWith(join(dir, "assets") + sep)) throw new Error("This file is not in the film's assets folder.");
  return path;
}

/** Puts a file already in assets/ on the timeline, from the Media panel. */
async function placeAsset({ src, at = 0, track = null }) {
  needFilm();
  const path = inAssets(film.dir, src);
  if (!existsSync(path)) throw new Error("This file is no longer there.");
  const ext = extname(path).slice(1).toLowerCase();
  const kind = Object.keys(MEDIA).find((k) => MEDIA[k].includes(ext));
  if (!kind) throw new Error(`Only pictures, videos and sounds go on the timeline.`);
  let duration = IMAGE_SECONDS;
  let sound = false;
  if (kind !== "image") {
    const media = await probe(path);
    if (!media.duration) throw new Error(`Duration not found: ${basename(path)}.`);
    if (media.streams.some((s) => /^(prores|dnxhd)$/.test(s.codec_name)))
      throw new Error(`${basename(path)} is ProRes or DNxHD: export it as H.264 mp4 to see it here.`);
    duration = media.duration;
    sound = media.streams.some((s) => s.codec_type === "audio");
  }
  const name = basename(path, extname(path)).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || kind;
  await takeIndex();
  return edit({ type: "add", src: String(src), kind, name, at: Math.min(Math.max(Number(at) || 0, 0), readFilmIn(film.dir).duration), duration, sound, track });
}

const TYPES_MEDIA = {
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", avif: "image/avif",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg",
};

/** Sends a file of the film to the Media panel, in parts when the browser asks (videos). */
function sendAsset(req, res, src) {
  const path = inAssets(film.dir, src);
  const size = statSync(path).size;
  const type = TYPES_MEDIA[extname(path).slice(1).toLowerCase()] ?? "application/octet-stream";
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (!range || size === 0) {
    res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes", "Cache-Control": "no-cache" });
    return createReadStream(path).pipe(res);
  }
  let start = range[1] ? Number(range[1]) : Math.max(size - Number(range[2]), 0);
  let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start > end) (start = 0), (end = size - 1);
  res.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" });
  createReadStream(path, { start, end }).pipe(res);
}

// ---- new video ----

let creating = null; // { dir, name }: the video being made from the projects page

const cleanPart = (text) =>
  String(text).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9._ -]+/g, "-").replace(/\s+/g, " ").replace(/^[-. ]+|[-. ]+$/g, "");

const MOST_FILES = 5000; // a folder with more is a wrong pick, such as the home folder
const pickedFolders = new Map(); // dir -> its files: only a folder chosen in the Finder can be copied

/** Every visible file under a folder, by its path from there. */
function filesUnder(dir) {
  const files = [];
  const walk = (base) => {
    for (const entry of readdirSync(join(dir, base), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const path = join(base, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
      if (files.length > MOST_FILES) throw new Error(`“${basename(dir)}” holds more than ${MOST_FILES} files. Choose a smaller folder.`);
    }
  };
  walk("");
  return files;
}

/** The media folder of a new video, chosen in the Finder: the browser's own folder picker blocks the page in some browsers. */
async function pickMediaFolder() {
  const dir = await chooseFolder("Choose the folder with your media");
  if (!dir) return { cancelled: true };
  const files = filesUnder(dir);
  if (!files.length) throw new Error(`“${basename(dir)}” is empty.`);
  pickedFolders.set(dir, files);
  return { dir, name: basename(dir), count: files.length, size: files.reduce((sum, f) => sum + statSync(join(dir, f)).size, 0) };
}

/** Copies a chosen folder into the new video's assets/, its sub-folders kept. */
async function newVideoFolder({ dir }) {
  if (!creating) throw new Error("No video is being created.");
  const files = pickedFolders.get(dir);
  if (!files) throw new Error("Choose the media folder again.");
  const root = join(creating.dir, "assets", cleanPart(basename(dir)) || "media");
  for (const f of files) {
    const to = join(root, ...f.split(sep).map((part) => cleanPart(part) || "file"));
    mkdirSync(dirname(to), { recursive: true });
    await copyFile(join(dir, f), to);
  }
  return { copied: files.length };
}

/** Makes an empty HyperFrames project in a folder the person chooses. Its media come next, then Claude. */
async function newVideo({ name }) {
  const title = cleanPart(name ?? "") || "New video";
  const parent = await chooseFolder("Choose where to create the video");
  if (!parent) return { cancelled: true };
  const dir = join(parent, title);
  if (existsSync(dir)) throw new Error(`A folder named “${title}” is already there. Choose another name or place.`);
  mkdirSync(join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, "compositions"), { recursive: true });
  copyFileSync(GSAP, join(dir, "assets", "gsap.min.js"));
  const run = (command) => `npx --yes hyperframes@${NEW_HYPERFRAMES} ${command}`;
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "video", private: true, type: "module", scripts: { dev: run("preview"), check: run("check"), render: run("render") } }, null, 2)}\n`);
  writeFileSync(join(dir, "hyperframes.json"), `${JSON.stringify({ $schema: "https://hyperframes.heygen.com/schema/hyperframes.json", paths: { blocks: "compositions", components: "compositions/components", assets: "assets" }, authoringSkill: "hyperframes" }, null, 2)}\n`);
  writeFileSync(join(dir, "meta.json"), `${JSON.stringify({ id: basename(dir), name: title, createdAt: new Date().toISOString() }, null, 2)}\n`);
  writeFileSync(indexOf(dir), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=1920, height=1080" />
    <script src="assets/gsap.min.js"></script>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: 1920px; height: 1080px; overflow: hidden; background: #000; }
      #root { position: relative; width: 100%; height: 100%; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="10" data-width="1920" data-height="1080"></div>
    <script>
      const tl = gsap.timeline({ paused: true });
      window.__timelines["main"] = tl;
    </script>
  </body>
</html>
`);
  creating = { dir, name: title };
  return { dir };
}

/** One file of the new video's media, kept at its place in the folder that was dropped, under assets/. */
async function newVideoFile(req, params) {
  if (!creating) throw new Error("No video is being created.");
  const parts = String(params.get("path") ?? "").split(/[\\/]/).map(cleanPart).filter((p) => p && p !== "." && p !== "..");
  if (!parts.length) throw new Error("This file has no name.");
  const path = join(creating.dir, "assets", ...parts);
  mkdirSync(dirname(path), { recursive: true });
  await pipeline(req, createWriteStream(path));
  return { src: `assets/${parts.join("/")}` };
}

/** Opens the new video, then gives Claude the person's request with every media file. */
function newVideoStart({ prompt = "" }) {
  if (!creating) throw new Error("No video is being created.");
  const { dir, name } = creating;
  creating = null;
  openFilm(dir);
  const media = listAssets(dir).filter((m) => m.src !== "assets/gsap.min.js").map((m) => m.src);
  if (String(prompt).trim()) chatWith({ text: prompt, about: name, time: 0, media, newFilm: true });
  return state();
}

// ---- export ----

const SIZES = { 720: "720p", 1080: "1080p", 2160: "4K" }; // by the picture's short side

// How each format is reduced to 720p by ffmpeg, keeping what HyperFrames chose: transparency for WebM and MOV.
const FORMATS = {
  mp4: (crf) => ["-c:v", "libx264", "-preset", "slow", "-crf", String(crf ?? 16), "-pix_fmt", "yuv420p", "-movflags", "+faststart"],
  webm: (crf) => ["-c:v", "libvpx-vp9", "-crf", String(crf ?? 18), "-b:v", "0", "-pix_fmt", "yuva420p"],
  mov: () => ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le"],
};
const RATES = { "24000/1001": 24000 / 1001, 24: 24, 25: 25, "30000/1001": 30000 / 1001, 30: 30, 50: 50, 60: 60 };
const HOME = process.env.HOME;

const STAGES = {
  compile: "Preparing",
  extract_video: "Reading videos",
  process_audio: "Preparing audio",
  start_browsers: "Starting",
  capture: "Rendering frames",
  encode: "Encoding",
  assemble: "Assembling",
  reduce: "Scaling to 720p",
};

/** Exports the film, or the part between `from` and `to`, into renders/. */
function startExport({ from = 0, to = null, size = 1080, label = "film", format = "mp4", rate = null, crf = null, folder = "renders" }) {
  if (exporting) throw new Error("An export is already running.");
  const target = film;
  const { duration, width, height, fps, clips } = publicFilm(readFilmIn(target.dir));
  const end = Math.min(to ?? duration, duration);
  if (!SIZES[size]) throw new Error("Unknown resolution.");
  if (!FORMATS[format]) throw new Error("Unknown format.");
  if (rate !== null && !RATES[rate]) throw new Error("Unknown frame rate.");
  if (crf !== null && !(Number.isInteger(crf) && crf >= 0 && crf <= 51)) throw new Error("CRF goes from 0 to 51.");
  if (crf !== null && format === "mov") throw new Error("MOV has no CRF: leave the field blank.");
  const outFps = rate ? RATES[rate] : fps;
  if (!(from >= 0 && end - from >= 1 / fps - 1e-6)) throw new Error("The end must come after the start.");

  const place = exportFolder(target.dir, folder);
  if (folder !== "renders" && !(existsSync(place) && statSync(place).isDirectory())) throw new Error(`Folder not found: ${place}`);
  mkdirSync(place, { recursive: true });
  const part = String(label).replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "extrait";
  const now = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}`;
  // the version the film comes from, "-edited" when it changed since; nothing before the first version
  const v = target.versions?.current;
  const version = v ? `_v${v}${target === film && edited() ? "-edited" : ""}` : "";
  const output = join(place, `${basename(target.dir)}${version}_${part}_${SIZES[size]}_${stamp}.${format}`);

  // HyperFrames has no 720p: the film is exported at its own size, then reduced.
  const short = Math.min(width, height);
  const reduce = size === 720 && short > 720;
  if (size === 720 && short < 720) throw new Error("This film is smaller than 720p.");

  // Everything is made in a folder of its own, then the finished file goes to renders/.
  mkdirSync(ownFolder(target.dir), { recursive: true });
  for (const name of readdirSync(ownFolder(target.dir)))
    if (/^export-\d/.test(name)) rmSync(join(ownFolder(target.dir), name), { recursive: true, force: true }); // left by a stop
  const work = join(ownFolder(target.dir), `export-${Date.now()}`);
  mkdirSync(work);
  const rendered = join(work, `film.${format}`);
  const reduced = join(work, `reduced.${format}`);

  const args = ["render", "-o", rendered, "--format", format];
  if (rate) args.push("--fps", rate);
  if (crf !== null) args.push("--crf", String(crf));
  if (from > 0 || end < duration - 1e-6) args.push("--start", from.toFixed(6), "--end", end.toFixed(6));
  if (!reduce && short !== size) {
    const shape = width === height ? "square" : width > height ? "landscape" : "portrait";
    args.push("--resolution", size === 2160 ? `${shape}-4k` : shape);
  }

  // A frame belongs to a shot when it starts inside it.
  const first = Math.round(from * outFps);
  const frames = Math.round((end - from) * outFps);
  const frameAt = (t) => Math.min(Math.max(Math.ceil(t * outFps - 1e-4) - first, 0), frames);
  const shots = clips
    .filter((c) => c.kind !== "audio" && !c.hidden)
    .map((c) => ({ id: c.id, from: frameAt(c.start), to: frameAt(c.start + c.duration), done: 0 }))
    .filter((c) => c.to > c.from)
    .sort((a, b) => a.from - b.from);

  const startedAt = Date.now();
  exported = null;
  cancelled = false;
  const title = `${SIZES[size]} ${format.toUpperCase()}`;
  progress = { title, stage: "Starting", percent: 0, done: 0, frames, left: null, startedAt, shots, perShot: false };
  let counting = null; // the stage whose speed is being measured: { code, at, done }
  let toldAt = 0;
  const report = (force) => {
    if (!force && Date.now() - toldAt < 300) return;
    toldAt = Date.now();
    tell("export-progress", { progress });
  };

  /** One step of the work. `done` out of `total` gives the time left, from the speed of this step. */
  const advance = (code, percent, done, total) => {
    const changed = code !== counting?.code;
    if (changed) counting = { code, at: Date.now(), done: done ?? 0 };
    progress.stage = STAGES[code] ?? progress.stage;
    progress.percent = Math.max(progress.percent, Math.round(reduce && code !== "reduce" ? percent * 0.9 : percent));
    const spent = (Date.now() - counting.at) / 1000;
    if (total && done > counting.done && spent > 2) {
      const after = code === "capture" ? (reduce ? 2 : 1) : code === "encode" && reduce ? 1 : 0; // steps still to come
      progress.left = Math.round((spent / (done - counting.done)) * (total - done) + after * frames * 0.01);
    }
    if (code === "capture") {
      progress.done = done;
      countShots();
    } else if (["encode", "assemble", "reduce"].includes(code)) {
      progress.done = frames;
      for (const shot of shots) shot.done = shot.to - shot.from;
    }
    report(changed);
  };

  // Several browsers draw different parts of the film at once: the frames on the disk tell which are done.
  let countedAt = 0;
  const countShots = () => {
    if (Date.now() - countedAt < 1000) return;
    countedAt = Date.now();
    let names = [];
    try {
      names = readdirSync(work, { recursive: true });
    } catch {} // a folder was removed while it was being read
    const drawn = new Set();
    for (const name of names) {
      const number = /(?:^|\/)frame_(\d{6})\.\w+$/.exec(name)?.[1];
      if (number) drawn.add(Number(number));
    }
    progress.perShot = true;
    if (!drawn.size) {
      // Recent HyperFrames send the frames straight to the encoder, in order, without files: the count says how far it is.
      for (const shot of shots) shot.done = Math.max(shot.done, Math.min(Math.max(progress.done - shot.from, 0), shot.to - shot.from));
      return;
    }
    for (const shot of shots) {
      let done = 0;
      for (let n = shot.from; n < shot.to; n++) if (drawn.has(n)) done++;
      shot.done = Math.max(shot.done, done);
    }
  };

  let log = "";
  const finish = (ok, message) => {
    if (!exporting) return;
    exporting = null;
    progress = null;
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {} // a program still closing: the next export removes it
    exported = cancelled ? null : { ok, message, title, path: ok ? output : null, bytes: ok ? statSync(output).size : 0, size, frames, seconds: (Date.now() - startedAt) / 1000 };
    tell("export-done", { exported });
  };
  const run = (child, readLine, next) => {
    exporting = child;
    const read = () => {
      let rest = "";
      return (chunk) => {
        const lines = (rest + chunk).split(/[\r\n]+/);
        rest = lines.pop();
        for (const line of lines) if (line.trim() && !readLine(line)) log = `${log}\n${line}`.slice(-4000);
      };
    };
    child.stdout.on("data", read());
    child.stderr.on("data", read());
    child.on("error", (e) => finish(false, e.message));
    child.on("exit", (code) => {
      if (cancelled) return finish(false, "");
      if (code === 0) {
        try {
          return next();
        } catch (e) {
          return finish(false, e.message);
        }
      }
      finish(false, log.trim().split("\n").at(-1)?.replace(/\x1b\[[\d;]*m/g, "").trim() || "Export stopped.");
    });
  };
  const deliver = (file) => {
    renameSync(file, output);
    finish(true, "Export done");
  };

  const readRender = (line) => {
    if (/Waiting for another render/.test(line)) {
      progress.stage = "Waiting for another export to finish";
      report(true);
    }
    const news = /^@hf-progress (\{.*\})/.exec(line)?.[1];
    if (news) {
      try {
        const { code, pct, done, total } = JSON.parse(news);
        advance(code, pct ?? 0, done, total);
      } catch {}
    }
    return line.startsWith("@hf-") || line.includes("░") || line.includes("█");
  };
  const readReduce = (line) => {
    const done = Number(/^frame=\s*(\d+)/.exec(line)?.[1] ?? 0);
    if (done) advance("reduce", 90 + (10 * done) / frames, done, frames);
    return /^\w+=/.test(line);
  };

  run(hyperframes(target, args), readRender, () => {
    if (!reduce) return deliver(rendered);
    advance("reduce", 90, 0, frames);
    const even = (n) => 2 * Math.round((n * 720) / short / 2);
    const scale = `scale=${even(width)}:${even(height)}:flags=lanczos`;
    const ffmpeg = ["-v", "error", "-nostats", "-progress", "pipe:1", "-y", "-i", rendered, "-vf", scale, ...FORMATS[format](crf), "-c:a", "copy", reduced];
    run(spawn("ffmpeg", ffmpeg, { env: ENV, detached: true, stdio: ["ignore", "pipe", "pipe"] }), readReduce, () => deliver(reduced));
  });
}

/** Stops the export. What it had made is removed; renders/ is left as it was. */
function cancelExport() {
  if (!exporting) return { ok: true };
  cancelled = true;
  progress.stage = "Cancelling…";
  tell("export-progress", { progress });
  stop(exporting);
  return { ok: true };
}

/** Shows the film's folder or the last exported file in the Finder. */
/** The folder an export goes to: the film's renders/, Downloads, or a folder the person chose. */
const exportFolder = (dir, folder = "renders") =>
  folder === "renders" ? join(dir, "renders") : folder === "downloads" ? join(HOME, "Downloads") : resolve(String(folder));

function reveal(what, wanted = null, folder = "renders") {
  if (what === "folder") {
    const place = exportFolder(film.dir, folder);
    if (folder === "renders") mkdirSync(place, { recursive: true });
    if (!existsSync(place) || !statSync(place).isDirectory()) throw new Error(`Folder not found: ${place}`);
    execFile("open", [place], () => {});
    return { ok: true };
  }
  // A recent export, named by the page: only one of those listed by recentExports.
  const known = wanted && recentExports(folder).find((f) => f.path === wanted)?.path;
  const path = known ?? (what === "project" ? film.dir : exported?.path);
  if (!path || !existsSync(path)) throw new Error("This file is no longer there.");
  execFile("open", what === "file" ? [path] : ["-R", path], () => {});
  return { ok: true };
}

/** The last videos exported from this film: in renders/, in the chosen export folder, and the last export wherever it went.
 *  Outside renders/, only files named after the film count: the editor names every export that way. */
function recentExports(chosen = "renders") {
  const own = `${basename(film.dir)}_`;
  const files = [];
  for (const folder of new Set([join(film.dir, "renders"), exportFolder(film.dir, chosen)])) {
    if (!existsSync(folder) || !statSync(folder).isDirectory()) continue;
    const mine = folder === join(film.dir, "renders");
    for (const f of readdirSync(folder))
      if (/\.(mp4|webm|mov)$/i.test(f) && (mine || f.startsWith(own))) files.push(join(folder, f));
  }
  if (exported?.ok && exported.path && existsSync(exported.path) && !files.includes(exported.path)) files.push(exported.path);
  return files
    .map((path) => ({ path, name: basename(path), at: statSync(path).mtimeMs, size: statSync(path).size }))
    .sort((a, b) => b.at - a.at)
    .slice(0, 3);
}

// ---- http ----

const chooseFolder = (prompt = "Choose a HyperFrames project") =>
  new Promise((done) => {
    const script = `POSIX path of (choose folder with prompt "${prompt}")`;
    execFile("osascript", ["-e", "activate", "-e", script], (error, out) => done(error ? null : resolve(out.trim())));
  });

const needFilm = () => {
  if (!film) throw new Error("No project open.");
};

const API = {
  "GET /api/state": () => (film ? state() : { open: false }),
  "GET /api/projects": () => ({
    projects: recentProjects().map((p) => ({ ...p, name: basename(p.dir), missing: !existsSync(indexOf(p.dir)) })),
  }),
  "POST /api/open": async ({ dir: known }) => {
    const dir = known ? recentProjects().find((p) => p.dir === known)?.dir : await chooseFolder();
    if (!dir) return { cancelled: true };
    if (film?.dir !== dir) openFilm(dir);
    return state();
  },
  "POST /api/new-video": (body) => newVideo(body),
  "POST /api/pick-media-folder": () => pickMediaFolder(),
  "POST /api/new-video-folder": (body) => newVideoFolder(body),
  "POST /api/new-video-start": (body) => newVideoStart(body),
  "GET /api/media": () => (needFilm(), { media: listAssets(film.dir).filter((m) => m.src !== "assets/gsap.min.js") }),
  "POST /api/place": (body) => placeAsset(body),
  "POST /api/peaks": async ({ src }) => (needFilm(), { perSecond: PEAKS_PER_SECOND, peaks: await peaksOf(src) }),
  "POST /api/edit": async (op) => (needFilm(), await takeIndex(), edit(op)),
  "POST /api/settings": async (change) => {
    needFilm();
    await takeFiles([readFilmIn(film.dir).clips.find((c) => c.key === change.key)?.src]);
    return changeSettings(change);
  },
  "POST /api/version-save": ({ name }) => (needFilm(), saveVersion(name), state()),
  "POST /api/version-restore": async ({ n }) => (needFilm(), await takeHand(), restoreVersion(n)),
  "POST /api/undo": async () => (needFilm(), await takeFiles((film.undo.at(-1) ?? []).map((f) => f.name)), travel(film.undo, film.redo, "undo")),
  "POST /api/redo": async () => (needFilm(), await takeFiles((film.redo.at(-1) ?? []).map((f) => f.name)), travel(film.redo, film.undo, "redo")),
  "POST /api/export": async (wanted) => (needFilm(), await takeHand(), startExport(wanted), { exporting: progress }),
  "POST /api/export-stop": () => cancelExport(),
  "POST /api/choose-folder": async () => ({ dir: await chooseFolder("Choose the export folder") }),
  "POST /api/reveal": ({ what, path = null, folder = "renders" }) => (needFilm(), reveal(what, path, folder)),
  "POST /api/exports": ({ folder = "renders" }) => (needFilm(), { files: recentExports(folder) }),
  "POST /api/chat": (message) => (needFilm(), chatWith(message)),
  "POST /api/chat-stop": async ({ id = null }) => (needFilm(), await (id ? stopTask(id) : takeHand()), { chat: publicChat(film.chat) }),
  "POST /api/chat-resume": (where) => (needFilm(), handBack(where)),
  "POST /api/chat-leave": () => {
    needFilm();
    endPause();
    nextTask();
    saveChat(film);
    return { chat: publicChat(film.chat) };
  },
  "POST /api/task-delete": (body) => (needFilm(), deleteTask(body)),
  "POST /api/restart": () => restart(),
  "GET /api/update": () => ({ version: VERSION, update }),
  "POST /api/update": () => applyUpdate(),
  "POST /api/update-check": async () => {
    const problem = await checkUpdate();
    return { version: VERSION, update, problem };
  },
  "POST /api/task-pause": (body) => holdTask(true, body),
  "POST /api/transition": async (op) => (await takeIndex(), setTransition(op)),
  "POST /api/transition-remove": async (op) => (await takeIndex(), removeTransition(op)),
  "POST /api/transition-forget": ({ id }) => {
    needFilm();
    film.chat.transitions = (film.chat.transitions ?? []).filter((x) => x.id !== id);
    saveChat(film);
    return { chat: publicChat(film.chat) };
  },
  "POST /api/task-resume": (body) => holdTask(false, body),
};

const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};

const readBody = async (req) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
};

/** The preview comes from HyperFrames, passed through here so the page can reach inside it. */
function passToPreview(req, res, url) {
  if (!film?.playPort) return json(res, 503, { error: "The preview is not ready." });
  // HyperFrames seals the preview unless the browser's own Sec-Fetch-Site says the page is ours,
  // so that header goes through untouched. Only our address is swapped for the one it knows.
  const headers = Object.fromEntries(
    Object.entries(req.headers).filter(([k]) => !/^(origin|referer|host|connection)$/.test(k)),
  );
  const ours = `http://${req.headers.host}/`;
  if (req.headers.referer?.startsWith(ours))
    headers.referer = `http://localhost:${film.playPort}/${req.headers.referer.slice(ours.length)}`;
  else if (req.headers.referer) headers.referer = req.headers.referer;
  if (url.searchParams.has("rev")) url.searchParams.delete("rev");
  const upstream = http.request(
    {
      host: "localhost",
      port: film.playPort,
      path: url.pathname + url.search,
      method: req.method,
      headers: { ...headers, host: `localhost:${film.playPort}` },
    },
    (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    },
  );
  upstream.on("error", () => (res.headersSent ? res.destroy() : json(res, 502, { error: "The preview is not answering." })));
  res.on("close", () => upstream.destroy());
  upstream.end();
}

const isLocal = (host) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host ?? "");

const server = http.createServer(async (req, res) => {
  // Other websites must not be able to drive this server.
  const origin = req.headers.origin;
  if (!isLocal(req.headers.host) || (origin && origin !== `http://${req.headers.host}`))
    return json(res, 403, { error: "Refused." });

  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write(": ok\n\n");
    if (stale) res.write(`data: ${JSON.stringify({ type: "stale" })}\n\n`);
    listeners.add(res);
    req.on("close", () => listeners.delete(res));
    return;
  }
  if (url.pathname.startsWith("/composition/") || url.pathname === "/player.js" || url.pathname === "/runtime.js")
    return passToPreview(req, res, url);

  if (url.pathname.startsWith("/media/")) {
    try {
      needFilm();
      return sendAsset(req, res, decodeURIComponent(url.pathname.slice("/media/".length)));
    } catch (error) {
      return json(res, 404, { error: error.message });
    }
  }
  if (req.method === "POST" && url.pathname === "/api/new-video-file") {
    try {
      return json(res, 200, await newVideoFile(req, url.searchParams));
    } catch (error) {
      req.resume();
      return json(res, 400, { error: error.message });
    }
  }
  if (req.method === "POST" && url.pathname === "/api/add") {
    try {
      return json(res, 200, await addMedia(req, url.searchParams));
    } catch (error) {
      req.resume(); // a refused file is still read to its end, or the browser never sees the answer
      return json(res, 400, { error: error.message });
    }
  }

  const route = API[`${req.method} ${url.pathname}`];
  if (route) {
    try {
      return json(res, 200, await route(req.method === "POST" ? await readBody(req) : {}));
    } catch (error) {
      return json(res, 400, { error: error.message });
    }
  }

  const path = resolve(PUBLIC, `.${url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname)}`);
  const file = path.startsWith(PUBLIC + sep) && existsSync(path) && statSync(path).isFile() ? path : null;
  if (!file) {
    res.writeHead(404);
    return res.end("Not found");
  }
  res.writeHead(200, { "Content-Type": `${TYPES[extname(file)] ?? "application/octet-stream"}; charset=utf-8`, "Cache-Control": "no-cache" });
  res.end(readFileSync(file));
});

const quit = () => {
  closeFilm();
  stop(exporting);
  process.exit(0);
};
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
process.on("SIGHUP", quit);

// After a restart the old server may still hold the port for a moment.
let tries = 0;
server.on("error", (error) => {
  if (error.code === "EADDRINUSE" && process.env.EDITOR_RESTART && tries++ < 40) return void setTimeout(() => server.listen(PORT, "localhost"), 250);
  throw error;
});
server.listen(PORT, "localhost");
server.once("listening", () => {
  console.log(`HyperFrames Editor Light : http://localhost:${PORT}`);
  try {
    const { lastFilm } = JSON.parse(readFileSync(CONFIG, "utf8"));
    if (lastFilm) openFilm(lastFilm);
  } catch (error) {
    if (existsSync(CONFIG)) console.error(`Last project not opened: ${error.message}`);
  }
});
