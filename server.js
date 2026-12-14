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
import { editFilm, publicFilm, readFilm } from "./lib/film.js";
import { NOTES_FILE, placeNote, readNotes, writeNotes } from "./lib/notes.js";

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
let exporting = null;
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
      if (picture) tell("film-changed");
      else if (notes) tell("notes-changed");
      notes = picture = false;
    }, 250);
  });
}

function openFilm(dir) {
  if (!existsSync(indexOf(dir))) throw new Error("Ce dossier n'a pas d'index.html : ce n'est pas un projet HyperFrames.");
  readFilmIn(dir);
  closeFilm();
  film = { dir, version: hyperframesVersion(dir), undo: [], redo: [], added: new Set(), backedUp: false, openedAt: Date.now() };
  film.watcher = watchFilm(film);
  startPreview(film);
  writeFileSync(CONFIG, JSON.stringify({ lastFilm: dir }, null, 2));
}

const readFilmIn = (dir) => readFilm(readFileSync(indexOf(dir), "utf8"));

function closeFilm() {
  const old = film;
  film = null;
  old?.watcher?.close();
  stop(old?.play);
}

// ---- edits ----

function write(html) {
  if (!film.backedUp) {
    const folder = join(film.dir, ".hyperframes", "editor-light");
    mkdirSync(folder, { recursive: true });
    copyFileSync(indexOf(film.dir), join(folder, `index.${new Date().toISOString().replace(/[:.]/g, "-")}.html`));
    film.backedUp = true;
  }
  film.written = html;
  writeFileSync(indexOf(film.dir), html);
}

const state = () => ({
  open: true,
  name: basename(film.dir),
  dir: film.dir,
  film: publicFilm(readFilm(readIndex(), sourceDuration)),
  notes: readNotes(film.dir),
  previewReady: !!film.playPort,
  previewError: film.playError ?? null,
  exporting: !!exporting,
});

function edit(op) {
  const before = readIndex();
  const { html, created, warnings } = editFilm(before, op, sourceDuration);
  if (html !== before) {
    write(html);
    film.undo.push({ before, after: html });
    film.redo = [];
  }
  return { ...state(), created, warnings };
}

function travel(from, to, side) {
  const step = from.at(-1);
  if (!step) throw new Error(side === "undo" ? "Rien à annuler." : "Rien à rétablir.");
  const [expected, target] = side === "undo" ? [step.after, step.before] : [step.before, step.after];
  if (readIndex() !== expected) throw new Error("index.html a été modifié ailleurs depuis : annulation impossible.");
  write(target);
  to.push(from.pop());
  return state();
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
  const inbox = join(target.dir, ".hyperframes", "editor-light");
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
    const track = params.has("track") ? Number(params.get("track")) : null;
    return edit({ type: "add", src: `${ADDED}/${file}`, kind, name, at, duration, sound, track });
  } finally {
    rmSync(temp, { force: true });
  }
}

// ---- export ----

function startExport() {
  if (exporting) throw new Error("Un export est déjà en cours.");
  const target = film;
  const began = Date.now();
  const child = hyperframes(target, ["render"]);
  exporting = child;
  let log = "";
  const read = (chunk) => {
    log = (log + chunk).slice(-4000);
    const percent = [...String(chunk).matchAll(/(\d{1,3})\s?%/g)].at(-1)?.[1];
    if (percent) tell("export-progress", { percent: Number(percent) });
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  const finish = (ok, message) => {
    if (exporting !== child) return;
    exporting = null;
    tell("export-done", { ok, message });
  };
  child.on("error", (e) => finish(false, e.message));
  child.on("exit", (code) => {
    if (code !== 0) return finish(false, log.trim().split("\n").at(-1) ?? "Export interrompu.");
    const folder = join(target.dir, "renders");
    const newest = (existsSync(folder) ? readdirSync(folder) : [])
      .filter((f) => /\.(mp4|webm|mov)$/i.test(f))
      .map((f) => ({ path: join(folder, f), at: statSync(join(folder, f)).mtimeMs }))
      .filter((f) => f.at >= began)
      .sort((a, b) => b.at - a.at)[0];
    if (newest) execFile("open", ["-R", newest.path], () => {});
    finish(true, newest ? `Export terminé : ${basename(newest.path)}` : "Export terminé.");
  });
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
  "POST /api/open": async () => {
    const dir = await chooseFolder();
    if (!dir) return { cancelled: true };
    openFilm(dir);
    return state();
  },
  "POST /api/edit": (op) => (needFilm(), edit(op)),
  "POST /api/undo": () => (needFilm(), travel(film.undo, film.redo, "undo")),
  "POST /api/redo": () => (needFilm(), travel(film.redo, film.undo, "redo")),
  "POST /api/export": () => (needFilm(), startExport(), { ok: true }),
  "POST /api/note": ({ time, key, text }) => {
    needFilm();
    const clip = readFilm(readIndex(), sourceDuration).clips.find((c) => c.key === key);
    const clean = String(text).replace(/\s+/g, " ").trim();
    if (clean) writeNotes(film.dir, [...readNotes(film.dir), { time, where: placeNote(clip, time), text: clean }]);
    return { notes: readNotes(film.dir) };
  },
  "POST /api/note-delete": ({ index }) => {
    needFilm();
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
