// HyperFrames Editor Light: local server.
// It edits the film's index.html, and lets HyperFrames' own `play` command serve the preview.

import { execFile, execFileSync, spawn } from "node:child_process";
import {
  copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, watch,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { runTurn } from "./lib/claude.js";
import { editFilm, publicFilm, readFilm } from "./lib/film.js";
import { NOTES_FILE, placeNote, readNotes, writeNotes } from "./lib/notes.js";
import { readSettings, writeSetting } from "./lib/settings.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, "public");
const CONFIG = join(HERE, ".local.json");
const DEFAULT_HYPERFRAMES = "0.10.15";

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
  child.on("exit", () => film === target && failed(log.trim().split("\n").at(-1) || "HyperFrames s'est arrêté."));
}

function watchFilm(target) {
  const seen = new Map();
  let timer = null;
  let notes = false;
  let picture = false;
  return watch(target.dir, { recursive: true }, (_event, name) => {
    if (!name) return;
    const isNotes = name === NOTES_FILE;
    if (!isNotes && name !== "index.html" && !/^(compositions|assets)\//.test(name)) return;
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
    if (isNotes) notes = true;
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
      if (picture && turn) target.missed = true; // while Claude works, one reload at the end is enough
      else if (picture) tell("film-changed");
      if (notes && (turn || !picture)) tell("notes-changed");
      notes = picture = false;
    }, 250);
  });
}

function openFilm(dir) {
  if (!existsSync(indexOf(dir))) throw new Error("Ce dossier n'a pas d'index.html : ce n'est pas un projet HyperFrames.");
  readFilmIn(dir);
  closeFilm();
  film = { dir, chat: readChat(dir), version: hyperframesVersion(dir), undo: [], redo: [], added: new Set(), backedUp: false, openedAt: Date.now() };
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
  turn?.run.stop();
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
    notes: readNotes(film.dir),
    previewReady: !!film.playPort,
    previewError: film.playError ?? null,
    exporting: progress,
    exported,
    chat: publicChat(film.chat),
  };
}

/** Writes the settings in the shot's file, as one undo step. The watcher then asks the page to load the film again. */
function changeSettings({ key, values }) {
  const clip = readFilm(readIndex(), sourceDuration).clips.find((c) => c.key === key);
  const before = clip?.kind === "scene" ? readText(film.dir, clip.src) : null;
  if (before === null) throw new Error("Ce plan n'existe plus.");
  const after = Object.entries(values).reduce((html, [id, value]) => writeSetting(html, id, value), before);
  if (after !== before) {
    writeFileSync(join(film.dir, clip.src), after);
    film.undo.push([{ name: clip.src, before, after }]);
    film.redo = [];
    film.chat.changes.push(`settings ${Object.keys(values).join(", ")} of ${clip.src}`);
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
    film.chat.changes.push(`${op.type} ${(op.keys ?? [op.key ?? op.src ?? ""]).join(" ")}`.trim());
  }
  return { ...state(), created, warnings };
}

function travel(from, to, side) {
  const step = from.at(-1);
  if (!step) throw new Error(side === "undo" ? "Rien à annuler." : "Rien à rétablir.");
  const [left, right] = side === "undo" ? ["after", "before"] : ["before", "after"];
  const files = step.filter((f) => {
    if (readText(film.dir, f.name) === f[left]) return true;
    if (f.name === NOTES_FILE) return false; // notes written since then are worth more than the undo
    throw new Error(`${f.name} a été modifié ailleurs depuis : annulation impossible.`);
  });
  for (const f of files) {
    if (f.name === "index.html") write(f[right]);
    else if (f[right] === null) rmSync(join(film.dir, f.name), { force: true });
    else writeFileSync(join(film.dir, f.name), f[right]);
  }
  to.push(from.pop());
  film.chat.changes.push(side);
  return state();
}

// ---- Claude ----

let turn = null; // { run, over, taken, noted }: Claude at work on the film

const ownFolder = (dir) => join(dir, ".hyperframes", "editor-light");
const chatFile = (dir) => join(ownFolder(dir), "chat.json");
const emptyChat = () => ({ session: null, status: "idle", messages: [], changes: [], request: "" });

function readChat(dir) {
  try {
    const chat = { ...emptyChat(), ...JSON.parse(readFileSync(chatFile(dir), "utf8")) };
    if (chat.status === "working") chat.status = "paused"; // the editor was closed on it
    return chat;
  } catch {
    return emptyChat();
  }
}

function saveChat(target) {
  mkdirSync(ownFolder(target.dir), { recursive: true });
  writeFileSync(chatFile(target.dir), JSON.stringify(target.chat, null, 2));
}

const publicChat = ({ status, messages, since }) => ({ status, messages, since });
const tellChat = (target) => film === target && tell("chat", { chat: publicChat(target.chat) });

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
  const names = ["index.html", NOTES_FILE, ...scenes.filter((f) => /\.(html|css|js|json)$/i.test(f)).map((f) => `compositions/${f}`)];
  return new Map(names.map((name) => [name, readText(dir, name)]));
}

function differences(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])]
    .map((name) => ({ name, before: before.get(name) ?? null, after: after.get(name) ?? null }))
    .filter((f) => f.before !== f.after);
}

function contextOf({ time = 0, key = null, selected = [], newShot = null, opened = null, target = null }) {
  const { clips } = readFilm(readIndex(), sourceDuration);
  const lines = [`Playhead: ${time.toFixed(2)} s, on ${placeNote(clips.find((c) => c.key === key), time)}`];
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
    lines.push(`Selected: ${chosen.map((c) => `#${c.id} (${c.src ?? "index.html"}, ${c.start} s to ${(c.start + c.duration).toFixed(2)} s)`).join(", ")}`);
  if (newShot !== null) lines.push(`The person clicked "+": create a NEW shot and mount it at ${newShot.toFixed(3)} s.`);
  if (film.chat.changes.length)
    lines.push(`The person edited the film since your last turn (${film.chat.changes.slice(-20).join("; ")}). Read index.html again before you change it.`);
  return lines.join("\n");
}

function startTurn(prompt) {
  const target = film;
  const { chat } = target;
  backUp();
  const before = photograph(target.dir);
  chat.status = "working";
  chat.since = Date.now();
  chat.changes = [];
  saveChat(target);

  const on = (news) => {
    if (news.type === "session") chat.session = news.id;
    else if (news.type === "text") {
      if (chat.messages.at(-1)?.role !== "claude") chat.messages.push({ role: "claude", text: "" });
      chat.messages.at(-1).text += news.text;
      if (film === target) tell("chat-text", { text: news.text });
      return;
    } else if (news.type === "block") chat.messages.push({ role: "claude", text: "" });
    else chat.messages.push({ role: news.type, text: news.text });
    tellChat(target);
  };
  const launch = (sessionId) => runTurn({ dir: target.dir, env: ENV, prompt, sessionId, on });

  const mine = { run: launch(chat.session), taken: false, noted: false };
  turn = mine;
  mine.over = (async () => {
    const { lost } = await mine.run.over;
    if (lost && !mine.taken && film === target) {
      // Claude no longer has this conversation: start a new one with the same message.
      chat.session = null;
      mine.run = launch(null);
      await mine.run.over;
    }
    const files = differences(before, photograph(target.dir)).filter((f) => f.name !== NOTES_FILE || !mine.noted);
    turn = null;
    chat.messages = chat.messages.filter((m) => m.text).slice(-200);
    chat.status = mine.taken || film !== target ? "paused" : "idle";
    saveChat(target);
    if (film !== target) return;
    if (files.length) {
      target.undo.push(files);
      target.redo = [];
    }
    target.written = readText(target.dir, "index.html");
    tellChat(target);
    if (files.length || target.missed) tell("film-changed"); // missed: a picture or sound replaced in assets/
    target.missed = false;
  })().catch((error) => {
    turn = null;
    chat.status = "paused";
    chat.messages.push({ role: "error", text: error.message });
    tellChat(target);
  });
}

/** The person touches the film: Claude stops first, and can be given the hand back afterwards. */
async function takeHand() {
  if (!turn) return;
  turn.taken = true;
  turn.run.stop();
  await turn.over;
}

function chatWith({ text, ...where }) {
  if (turn) throw new Error("Claude travaille déjà. Reprends la main pour lui écrire.");
  const clean = String(text ?? "").trim();
  if (!clean) throw new Error("Écris d'abord un message.");
  const prompt = `[Editor context]\n${contextOf(where)}\n\n[Request]\n${clean}`;
  film.chat.messages.push({ role: "user", text: clean });
  film.chat.request = prompt;
  startTurn(prompt);
  return { chat: publicChat(film.chat) };
}

function handBack(where) {
  if (turn || film.chat.status !== "paused") return { chat: publicChat(film.chat) };
  film.chat.messages.push({ role: "step", text: "Tu as rendu la main à Claude" });
  startTurn(
    `[Editor context]\n${contextOf(where)}\n\nThe person took over the editor while you were working and now hands it back. ` +
      `Keep their changes, check what you had already done, and finish this request:\n\n${film.chat.request}`,
  );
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
      if (error?.code === "ENOENT") return fail(new Error("ffprobe est introuvable : installe ffmpeg pour ajouter des médias."));
      if (error) return fail(new Error("Ce fichier est illisible."));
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
  const kind = Object.keys(MEDIA).find((k) => MEDIA[k].includes(ext));
  if (!kind) throw new Error(`Format non pris en charge : ${original}. Utilise mp4, mov, png, jpg, mp3 ou wav.`);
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
    if (kind !== "image") {
      const media = await probe(temp);
      if (!media.duration) throw new Error(`Durée introuvable : ${original}.`);
      if (media.streams.some((s) => /^(prores|dnxhd)$/.test(s.codec_name)))
        throw new Error(`${original} est en ProRes ou DNxHD : exporte-le en mp4 H.264 pour le voir ici.`);
      duration = media.duration;
      sound = media.streams.some((s) => s.codec_type === "audio");
    }
    if (film !== target) throw new Error("Le projet a changé pendant l'ajout.");

    let file = `${name}.${ext}`;
    const path = () => join(target.dir, ADDED, file);
    mkdirSync(dirname(path()), { recursive: true });
    const same = () => statSync(path()).size === statSync(temp).size && readFileSync(path()).equals(readFileSync(temp));
    for (let n = 2; existsSync(path()) && !same(); n++) file = `${name}-${n}.${ext}`;
    if (!existsSync(path())) {
      target.added.add(`${ADDED}/${file}`);
      renameSync(temp, path());
    }
    await takeHand();
    const track = params.has("track") ? Number(params.get("track")) : null;
    return edit({ type: "add", src: `${ADDED}/${file}`, kind, name, at, duration, sound, track });
  } finally {
    rmSync(temp, { force: true });
  }
}

// ---- export ----

const SIZES = { 720: "720p", 1080: "1080p", 2160: "4K" }; // by the picture's short side

const STAGES = {
  compile: "Préparation",
  extract_video: "Lecture des vidéos",
  process_audio: "Préparation du son",
  start_browsers: "Démarrage",
  capture: "Création des images",
  encode: "Encodage",
  assemble: "Assemblage",
  reduce: "Passage en 720p",
};

/** Exports the film, or the part between `from` and `to`, into renders/. */
function startExport({ from = 0, to = null, size = 1080, label = "film" }) {
  if (exporting) throw new Error("Un export est déjà en cours.");
  const target = film;
  const { duration, width, height, fps, clips } = publicFilm(readFilmIn(target.dir));
  const end = Math.min(to ?? duration, duration);
  if (!SIZES[size]) throw new Error("Résolution inconnue.");
  if (!(from >= 0 && end - from >= 1 / fps - 1e-6)) throw new Error("La fin doit être après le début.");

  const folder = join(target.dir, "renders");
  mkdirSync(folder, { recursive: true });
  const part = String(label).replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "extrait";
  const now = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}`;
  const output = join(folder, `${basename(target.dir)}_${part}_${SIZES[size]}_${stamp}.mp4`);

  // HyperFrames has no 720p: the film is exported at its own size, then reduced.
  const short = Math.min(width, height);
  const reduce = size === 720 && short > 720;
  if (size === 720 && short < 720) throw new Error("Ce film est plus petit que 720p.");

  // Everything is made in a folder of its own, then the finished file goes to renders/.
  mkdirSync(ownFolder(target.dir), { recursive: true });
  for (const name of readdirSync(ownFolder(target.dir)))
    if (/^export-\d/.test(name)) rmSync(join(ownFolder(target.dir), name), { recursive: true, force: true }); // left by a stop
  const work = join(ownFolder(target.dir), `export-${Date.now()}`);
  mkdirSync(work);
  const rendered = join(work, "film.mp4");
  const reduced = join(work, "reduced.mp4");

  const args = ["render", "-o", rendered];
  if (from > 0 || end < duration - 1e-6) args.push("--start", from.toFixed(6), "--end", end.toFixed(6));
  if (!reduce && short !== size) {
    const shape = width === height ? "square" : width > height ? "landscape" : "portrait";
    args.push("--resolution", size === 2160 ? `${shape}-4k` : shape);
  }

  // A frame belongs to a shot when it starts inside it.
  const first = Math.round(from * fps);
  const frames = Math.round((end - from) * fps);
  const frameAt = (t) => Math.min(Math.max(Math.ceil(t * fps - 1e-4) - first, 0), frames);
  const shots = clips
    .filter((c) => c.kind !== "audio" && !c.hidden)
    .map((c) => ({ id: c.id, from: frameAt(c.start), to: frameAt(c.start + c.duration), done: 0 }))
    .filter((c) => c.to > c.from)
    .sort((a, b) => a.from - b.from);

  const startedAt = Date.now();
  exported = null;
  cancelled = false;
  progress = { stage: "Démarrage", percent: 0, done: 0, frames, left: null, startedAt, shots, perShot: false };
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
    if (!drawn.size) return;
    progress.perShot = true;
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
    exported = cancelled ? null : { ok, message, path: ok ? output : null, size, frames, seconds: (Date.now() - startedAt) / 1000 };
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
      finish(false, log.trim().split("\n").at(-1)?.replace(/\x1b\[[\d;]*m/g, "").trim() || "Export interrompu.");
    });
  };
  const deliver = (file) => {
    renameSync(file, output);
    finish(true, "Export terminé");
  };

  const readRender = (line) => {
    if (/Waiting for another render/.test(line)) {
      progress.stage = "Attend la fin d'un autre export";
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
    const ffmpeg = ["-v", "error", "-nostats", "-progress", "pipe:1", "-y", "-i", rendered, "-vf", scale];
    ffmpeg.push("-c:v", "libx264", "-preset", "slow", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", reduced);
    run(spawn("ffmpeg", ffmpeg, { env: ENV, detached: true, stdio: ["ignore", "pipe", "pipe"] }), readReduce, () => deliver(reduced));
  });
}

/** Stops the export. What it had made is removed; renders/ is left as it was. */
function cancelExport() {
  if (!exporting) return { ok: true };
  cancelled = true;
  progress.stage = "Annulation…";
  tell("export-progress", { progress });
  stop(exporting);
  return { ok: true };
}

/** Shows the film's folder or the last exported file in the Finder. */
function reveal(what) {
  const path = what === "export" ? exported?.path : film.dir;
  if (!path || !existsSync(path)) throw new Error("Ce fichier n'existe plus à cet endroit.");
  execFile("open", ["-R", path], () => {});
  return { ok: true };
}

// ---- http ----

const chooseFolder = () =>
  new Promise((done) => {
    const script = 'POSIX path of (choose folder with prompt "Choisis un projet HyperFrames")';
    execFile("osascript", ["-e", "activate", "-e", script], (error, out) => done(error ? null : resolve(out.trim())));
  });

const needFilm = () => {
  if (!film) throw new Error("Aucun projet ouvert.");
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
  "POST /api/edit": async (op) => (needFilm(), await takeHand(), edit(op)),
  "POST /api/settings": async (change) => (needFilm(), await takeHand(), changeSettings(change)),
  "POST /api/undo": async () => (needFilm(), await takeHand(), travel(film.undo, film.redo, "undo")),
  "POST /api/redo": async () => (needFilm(), await takeHand(), travel(film.redo, film.undo, "redo")),
  "POST /api/export": async (wanted) => (needFilm(), await takeHand(), startExport(wanted), { exporting: progress }),
  "POST /api/export-stop": () => cancelExport(),
  "POST /api/reveal": ({ what }) => (needFilm(), reveal(what)),
  "POST /api/chat": (message) => (needFilm(), chatWith(message)),
  "POST /api/chat-stop": async () => (needFilm(), await takeHand(), { chat: publicChat(film.chat) }),
  "POST /api/chat-resume": (where) => (needFilm(), handBack(where)),
  "POST /api/chat-leave": () => {
    needFilm();
    if (!turn) film.chat.status = "idle";
    saveChat(film);
    return { chat: publicChat(film.chat) };
  },
  "POST /api/chat-new": async () => {
    needFilm();
    await takeHand();
    film.chat = emptyChat();
    saveChat(film);
    return { chat: publicChat(film.chat) };
  },
  "POST /api/note": ({ time, key, text }) => {
    needFilm();
    const clip = readFilm(readIndex(), sourceDuration).clips.find((c) => c.key === key);
    const clean = String(text).replace(/\s+/g, " ").trim();
    if (turn) turn.noted = true;
    if (clean) writeNotes(film.dir, [...readNotes(film.dir), { time, where: placeNote(clip, time), text: clean }]);
    return { notes: readNotes(film.dir) };
  },
  "POST /api/note-delete": ({ index }) => {
    needFilm();
    if (turn) turn.noted = true;
    writeNotes(film.dir, readNotes(film.dir).filter((_, i) => i !== index));
    return { notes: readNotes(film.dir) };
  },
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
  if (!film?.playPort) return json(res, 503, { error: "La preview n'est pas prête." });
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
  upstream.on("error", () => (res.headersSent ? res.destroy() : json(res, 502, { error: "La preview ne répond pas." })));
  res.on("close", () => upstream.destroy());
  upstream.end();
}

const isLocal = (host) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host ?? "");

const server = http.createServer(async (req, res) => {
  // Other websites must not be able to drive this server.
  const origin = req.headers.origin;
  if (!isLocal(req.headers.host) || (origin && origin !== `http://${req.headers.host}`))
    return json(res, 403, { error: "Refusé." });

  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write(": ok\n\n");
    listeners.add(res);
    req.on("close", () => listeners.delete(res));
    return;
  }
  if (url.pathname.startsWith("/composition/") || url.pathname === "/player.js" || url.pathname === "/runtime.js")
    return passToPreview(req, res, url);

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
    return res.end("Introuvable");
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

server.listen(PORT, "localhost", () => {
  console.log(`HyperFrames Editor Light : http://localhost:${PORT}`);
  try {
    const { lastFilm } = JSON.parse(readFileSync(CONFIG, "utf8"));
    if (lastFilm) openFilm(lastFilm);
  } catch (error) {
    if (existsSync(CONFIG)) console.error(`Dernier projet non ouvert : ${error.message}`);
  }
});
