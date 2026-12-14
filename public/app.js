const $ = (id) => document.getElementById(id);
const NAMES = 260; // width of the names column, same as --names in app.css
const MAX_ZOOM = 240; // pixels per second, zoomed all the way in
const SNAP = 7; // pixels
const GRIP = 6; // pixels at each end of a bar that trim instead of move

let app = { open: false };
let film = null; // { duration, width, height, fps, clips }
let notes = [];
let selected = new Set();
let time = 0;
let playing = false;
let zoom = 0; // 0: the whole film fits, 1: MAX_ZOOM
let sceneLength = {}; // composition id -> length of its animation, read from the preview

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const toFrame = (t) => Math.round(t * film.fps) / film.fps;
const endOf = (c) => c.start + c.duration;
const pad = (n, size = 2) => String(n).padStart(size, "0");

function timecode(t) {
  const total = Math.round(t * film.fps);
  const s = Math.floor(total / film.fps);
  return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(total % film.fps)}`;
}

function say(message, bad = false) {
  $("status").textContent = message;
  $("status").classList.toggle("bad", bad);
}

// ---- server ----

async function ask(path, body) {
  const res = await fetch(path, body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

// One request at a time, in the order of the gestures.
let queue = Promise.resolve();
function inOrder(work) {
  queue = queue.then(work).catch((error) => {
    say(error.message, true);
    drawTimeline();
  });
  return queue;
}

const edit = (op) =>
  inOrder(async () => {
    const next = await ask("/api/edit", op);
    if (next.created.length) selected = new Set(next.created);
    take(next);
    say(next.warnings.length ? `Attention : ${next.warnings.join(", ")}` : "", next.warnings.length > 0);
  });

const travel = (way) =>
  inOrder(async () => {
    take(await ask(`/api/${way}`, {}));
    say(way === "undo" ? "Annulé" : "Rétabli");
  });

/** Takes a new state from the server and brings the preview along. */
function take(next, { reload = false } = {}) {
  const before = film;
  const sameFilm = app.dir === next.dir;
  app = next;
  if (!next.open) return drawAll();
  film = next.film;
  notes = next.notes;
  if (!sameFilm) {
    time = 0;
    zoom = 0;
    $("zoom").value = 0;
    sceneLength = {};
    selected.clear();
    dropPlayers();
  }
  const keys = new Set(film.clips.map((c) => c.key));
  selected = new Set([...selected].filter((k) => keys.has(k)));
  time = clamp(time, 0, film.duration);
  drawAll();
  if (!next.previewReady) {
    message(next.previewError ? `Preview impossible : ${next.previewError}` : "Démarrage de la preview…");
  } else if (reload || !sameFilm || !player || !patchPreview(before, film)) loadPreview();
}

// ---- preview ----

let player = null; // the one on screen
let coming = null; // the one loading underneath
let revision = 0;
let clock = { time: 0, at: 0 };

const message = (text) => ($("stage-message").textContent = text);

function dropPlayers() {
  $("frame").replaceChildren();
  player = coming = null;
  setPlaying(false);
}

let playerScript = null;
const loadPlayerScript = () =>
  (playerScript ??= new Promise((done, fail) => {
    const script = document.createElement("script");
    script.src = "/player.js";
    script.onload = done;
    script.onerror = () => {
      playerScript = null;
      fail(new Error("Le lecteur HyperFrames ne s'est pas chargé."));
    };
    document.head.append(script);
  }));

/** Loads the film under the current picture and swaps when it is ready, so the screen never goes black. */
async function loadPreview() {
  const mine = ++revision;
  message(player ? "Mise à jour…" : "Chargement du film…");
  try {
    await loadPlayerScript();
  } catch (error) {
    return message(error.message);
  }
  if (mine !== revision) return;
  coming?.remove();
  const next = document.createElement("hyperframes-player");
  coming = next;
  next.setAttribute("disable-click-to-play", "");
  next.addEventListener("ready", () => {
    if (coming !== next) return;
    const old = player;
    old?.pause();
    setPlaying(false);
    next.seek(time);
    // Some scenes measure their text on the first visible frame and draw it on the next one.
    setTimeout(() => {
      if (coming !== next) return;
      next.seek(time);
      coming = null;
      player = next;
      old?.remove();
      message("");
      readSceneLengths();
      drawTimeline();
    }, 150);
  });
  next.addEventListener("error", (e) => coming === next && message(`Preview : ${e.detail?.message ?? "erreur"}`));
  next.addEventListener("play", () => player === next && setPlaying(true));
  next.addEventListener("pause", () => player === next && setPlaying(false));
  next.addEventListener("ended", () => player === next && setPlaying(false));
  next.addEventListener("timeupdate", (e) => {
    if (player === next && playing) clock = { time: e.detail.currentTime, at: performance.now() };
  });
  next.setAttribute("src", `/composition/index.html?rev=${mine}`);
  $("frame").prepend(next);
}

const inside = () => player?.iframeElement?.contentWindow ?? null;

function readSceneLengths() {
  const timelines = inside()?.__timelines ?? {};
  for (const clip of film.clips) {
    if (clip.kind !== "scene" || !clip.compId) continue;
    const length = timelines[clip.compId]?.duration?.();
    if (length > 0 && length < 36000) sceneLength[clip.compId] = length;
  }
}

/** Retimes clips inside the running preview. False when the change needs a full load. */
function patchPreview(before, after) {
  const win = inside();
  if (coming || !before || !win?.__hfForceTimelineRebind || !win.__player?.seek) return false;
  if (before.clips.length !== after.clips.length) return false;
  const doc = win.document;
  const changes = [];
  for (const [i, next] of after.clips.entries()) {
    const old = before.clips[i];
    if (old.key !== next.key || old.hidden !== next.hidden || old.automation !== next.automation) return false;
    const attrs = Object.entries(next.attrs).filter(([name, value]) => old.attrs[name] !== value);
    if (!attrs.length) continue;
    const el = next.sel && doc.querySelector(next.sel);
    if (!el) return false;
    changes.push([el, attrs]);
  }
  // A new film length alone: the player only reads it when it loads.
  if (!changes.length && before.duration !== after.duration) return false;
  for (const [el, attrs] of changes) {
    for (const [name, value] of attrs) value === null ? el.removeAttribute(name) : el.setAttribute(name, value);
    el.removeAttribute("data-hf-autostamped");
  }
  if (before.duration !== after.duration)
    doc.querySelector("[data-composition-id]")?.setAttribute("data-duration", String(after.duration));
  if (changes.length || before.duration !== after.duration) {
    const resume = playing;
    win.__player.seek(time);
    win.__hfForceTimelineRebind();
    player.seek(time);
    if (resume) player.play();
  }
  return true;
}

function setPlaying(on) {
  if (on && !playing) clock = { time, at: performance.now() };
  playing = on;
  $("play").textContent = on ? "❚❚" : "▶";
}

function togglePlay() {
  if (!player) return;
  if (playing) {
    player.pause();
    setPlaying(false);
    return;
  }
  if (time >= film.duration - 1 / film.fps) seek(0);
  player.play();
}

let seekAsked = false;
function seek(t) {
  if (!film) return;
  time = clamp(toFrame(t), 0, film.duration);
  clock = { time, at: performance.now() };
  drawTime();
  if (seekAsked || !player) return;
  seekAsked = true;
  requestAnimationFrame(() => {
    seekAsked = false;
    const resume = playing;
    player?.seek(time);
    if (resume) player?.play();
  });
}

// The player reports its time about 10 times a second; the playhead fills in between.
function tick() {
  if (playing) {
    time = clamp(clock.time + Math.min((performance.now() - clock.at) / 1000, 0.3), 0, film.duration);
    drawTime();
    const x = NAMES + time * scale();
    const view = $("scroll");
    if (x > view.scrollLeft + view.clientWidth - 20) view.scrollLeft = x - NAMES - 40;
  }
  requestAnimationFrame(tick);
}

function fitStage() {
  if (!film) return;
  const { clientWidth: w, clientHeight: h } = $("stage");
  const k = Math.min((w - 32) / film.width, (h - 32) / film.height);
  Object.assign($("frame").style, {
    width: `${film.width * k}px`,
    height: `${film.height * k}px`,
    left: `${(w - film.width * k) / 2}px`,
    top: `${(h - film.height * k) / 2}px`,
  });
}

// ---- timeline ----

function scale() {
  const fit = Math.max(($("scroll").clientWidth - NAMES - 24) / Math.max(film.duration, 1), 0.5);
  return fit * Math.pow(Math.max(MAX_ZOOM / fit, 1), zoom);
}

const EYE =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M1 8s2.6-4.5 7-4.5S15 8 15 8s-2.6 4.5-7 4.5S1 8 1 8Z"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>';

/** Picture: one row per clip, the last one on top, as in After Effects. Sound: one row per track. */
function rowsOf() {
  const picture = film.clips.filter((c) => c.kind !== "audio").reverse();
  const tracks = new Map();
  for (const c of film.clips.filter((c) => c.kind === "audio")) {
    if (!tracks.has(c.track)) tracks.set(c.track, []);
    tracks.get(c.track).push(c);
  }
  const sound = [...tracks.entries()].sort((a, b) => a[0] - b[0]).map(([track, clips]) => {
    const folder = clips[0].src?.split("/").at(-2) ?? "audio";
    return { name: `${folder} · piste ${track}`, clips, kind: "audio" };
  });
  return [
    ...picture.map((c, i) => ({ name: c.id.toUpperCase(), number: i + 1, clips: [c], kind: c.kind })),
    ...sound.map((row, i) => ({ ...row, first: i === 0 })),
  ];
}

/** What exists around a clip: its whole source, shown behind the bar. */
function sourceRange(c) {
  const length = c.sourceLength ?? (c.kind === "scene" ? sceneLength[c.compId] : null);
  if (!length) return null;
  return { start: c.start - c.offset / c.rate, end: c.start + (length - c.offset) / c.rate };
}

const make = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

function drawTimeline() {
  if (!film) return;
  const k = scale();
  $("sheet").style.width = `${NAMES + film.duration * k + 24}px`;
  $("rows").classList.toggle("short", film.clips.some((c) => endOf(c) > film.duration + 0.02));
  drawRuler(k);
  const body = document.createDocumentFragment();
  for (const row of rowsOf()) {
    const line = make("div", "row");
    line.classList.toggle("first-audio", !!row.first);
    line.classList.toggle("on", row.kind !== "audio" && selected.has(row.clips[0].key));

    const name = make("div", "name");
    const hidden = row.clips.every((c) => c.hidden);
    const eye = make("button", `eye${hidden ? " off" : ""}`);
    eye.innerHTML = EYE;
    eye.title = row.kind === "audio" ? "Couper ou remettre le son de la piste" : "Masquer ou afficher le plan";
    eye.onclick = () => edit({ type: "hide", keys: row.clips.map((c) => c.key), hidden: !hidden });
    name.append(eye, make("small", "", row.number ?? ""), make("i", row.kind), make("span", "label-text", row.name));
    if (row.kind !== "audio") name.onpointerdown = (e) => e.target.closest(".eye") || pick(row.clips[0].key, e);

    const lane = make("div", "lane");
    if (row.kind === "audio") lane.dataset.track = row.clips[0].track;
    lane.onpointerdown = (e) => {
      if (e.target !== lane) return;
      selected.clear();
      drawTimeline();
    };
    for (const clip of row.clips) {
      const source = row.kind === "audio" ? null : sourceRange(clip);
      if (source) {
        const ghost = make("div", "ghost");
        const from = Math.max(source.start, 0);
        ghost.style.left = `${from * k}px`;
        ghost.style.width = `${Math.max(0, source.end - from) * k}px`;
        lane.append(ghost);
      }
      const bar = make("div", `bar ${clip.kind}`);
      bar.classList.toggle("on", selected.has(clip.key));
      bar.classList.toggle("off", clip.hidden);
      bar.classList.toggle("locked", clip.locked);
      bar.dataset.key = clip.key;
      bar.title = `${clip.id}\n${clip.src ?? ""}`;
      place(bar, clip, k);
      bar.onpointerdown = (e) => grab(e, clip.key);
      bar.onpointermove = (e) => !drag && (bar.style.cursor = !clip.locked && gripOf(e, bar) ? "ew-resize" : "default");
      lane.append(bar);
    }
    line.append(name, lane);
    body.append(line);
  }
  $("rows").replaceChildren(body);
  drawTime();
}

function place(bar, clip, k) {
  bar.style.left = `${clip.start * k}px`;
  bar.style.width = `${clip.duration * k}px`;
}

function drawRuler(k) {
  const step = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find((s) => s * k >= 58) ?? 600;
  const out = document.createDocumentFragment();
  for (let i = 0; i * step <= film.duration; i++) {
    const t = i * step;
    const s = Math.floor(t + 1e-6);
    const rest = step < 1 ? `.${Math.round((t - s) * 10)}` : "";
    const tick = make("div", "tick", `${s >= 60 ? `${pad(Math.floor(s / 60))}:` : ""}${pad(s % 60)}${rest}s`);
    tick.style.left = `${t * k}px`;
    out.append(tick);
  }
  for (const note of notes) {
    const flag = make("div", "flag");
    flag.style.left = `${note.time * k}px`;
    flag.title = note.text;
    out.append(flag);
  }
  const mark = make("div", "head-mark");
  mark.id = "head-mark";
  out.append(mark);
  $("ruler").replaceChildren(out);
}

function drawTime() {
  if (!film) return;
  const x = time * scale();
  $("playhead").style.left = `${NAMES + x}px`;
  if ($("head-mark")) $("head-mark").style.left = `${x}px`;
  $("timecode").textContent = timecode(time);
  $("frames").textContent = `${pad(Math.round(time * film.fps), 5)} (${film.fps} fps)`;
  const clip = clipAt(time);
  $("clip-name").textContent = clip ? `Composition · ${clip.id.toUpperCase()}` : "Composition";
}

/** The picture on screen at `t`: the last one wins, as it is drawn on top. */
const clipAt = (t) =>
  film.clips.filter((c) => c.kind !== "audio" && !c.hidden && t >= c.start - 1e-4 && t < endOf(c) - 1e-4).at(-1);

// ---- selecting, moving, trimming ----

let drag = null;

function pick(key, e) {
  if (e.shiftKey || e.metaKey) selected.has(key) ? selected.delete(key) : selected.add(key);
  else if (!selected.has(key)) selected = new Set([key]);
  drawTimeline();
}

function gripOf(e, bar) {
  const box = bar.getBoundingClientRect();
  if (box.width < GRIP * 2.5) return null;
  if (e.clientX - box.left <= GRIP) return "start";
  if (box.right - e.clientX <= GRIP) return "end";
  return null;
}

function grab(e, key) {
  if (e.button !== 0) return;
  e.preventDefault();
  const clip = film.clips.find((c) => c.key === key);
  const grip = gripOf(e, e.currentTarget);
  const wasSelected = selected.has(key);
  const adding = e.shiftKey || e.metaKey;
  pick(key, e);
  if (clip.locked) return say(`${clip.id} a un timing calculé : il ne se modifie pas ici.`, true);
  if (adding && !selected.has(key)) return;
  const moving = grip ? [clip] : film.clips.filter((c) => selected.has(c.key));
  const still = film.clips.filter((c) => !moving.includes(c));
  drag = {
    clip,
    grip,
    moving,
    x: e.clientX,
    scroll: $("scroll").scrollLeft,
    points: [0, time, ...still.flatMap((c) => [c.start, endOf(c)])],
    started: false,
    alone: wasSelected && !adding,
    result: null,
  };
}

function snap(t, points, k) {
  let best = null;
  for (const p of points) if (Math.abs(p - t) * k <= SNAP && (best === null || Math.abs(p - t) < Math.abs(best - t))) best = p;
  return best;
}

function dragTo(e) {
  const k = scale();
  const dx = e.clientX - drag.x + $("scroll").scrollLeft - drag.scroll;
  if (!drag.started && Math.abs(dx) < 3) return;
  drag.started = true;
  const { clip, grip, moving, points } = drag;
  const moved = dx / k;
  if (grip) {
    const from = grip === "start" ? clip.start : endOf(clip);
    let to = snap(from + moved, points, k) ?? toFrame(from + moved);
    const frame = 1 / film.fps;
    if (grip === "start") to = clamp(to, Math.max(0, clip.start - clip.offset / clip.rate), endOf(clip) - frame);
    else {
      const last = clip.sourceLength === null ? Infinity : clip.start + (clip.sourceLength - clip.offset) / clip.rate;
      to = clamp(to, clip.start + frame, Math.max(last, clip.start + frame));
    }
    drag.result = { type: "trim", key: clip.key, edge: grip, to };
    const shown = grip === "start" ? { start: to, duration: endOf(clip) - to } : { start: clip.start, duration: to - clip.start };
    preview([[clip, shown]], k);
    say(`${clip.id} · ${shown.duration.toFixed(2)} s`);
  } else {
    const head = snap(clip.start + moved, points, k);
    const tail = snap(endOf(clip) + moved, points, k);
    let delta = toFrame(clip.start + moved) - clip.start;
    if (head !== null) delta = head - clip.start;
    else if (tail !== null) delta = tail - endOf(clip);
    delta = Math.max(delta, -Math.min(...moving.map((c) => c.start)));
    drag.result = { type: "move", keys: moving.map((c) => c.key), delta };
    preview(moving.map((c) => [c, { start: c.start + delta, duration: c.duration }]), k);
    say(`${clip.id} · ${delta >= 0 ? "+" : "−"}${Math.abs(delta).toFixed(2)} s`);
  }
}

function preview(list, k) {
  for (const [clip, shown] of list) {
    const bar = document.querySelector(`.bar[data-key="${CSS.escape(clip.key)}"]`);
    if (bar) place(bar, shown, k);
  }
}

function drop() {
  const { result, started, alone, clip } = drag;
  drag = null;
  if (started && result) edit(result);
  else if (alone && selected.size > 1) {
    selected = new Set([clip.key]);
    drawTimeline();
  }
}

function cancelDrag() {
  drag = null;
  say("");
  drawTimeline();
}

function cut() {
  const keys = selected.size ? [...selected] : [clipAt(time)?.key].filter(Boolean);
  if (keys.length) edit({ type: "split", keys, at: time });
}

// ---- adding files from the Finder ----

/** Where a file would land: the time under the pointer, and the sound track when it is over one. */
function landing(e) {
  if (!film || !e.target.closest?.("#scroll")) return null;
  const k = scale();
  const t = clamp((e.clientX - $("ruler").getBoundingClientRect().left) / k, 0, film.duration);
  const points = [0, time, film.duration, ...film.clips.flatMap((c) => [c.start, endOf(c)])];
  return { at: snap(t, points, k) ?? toFrame(t), track: e.target.closest(".lane")?.dataset.track ?? null };
}

const hasFiles = (e) => e.dataTransfer?.types.includes("Files");
const showLanding = (at) => {
  $("drop-line").hidden = at === null;
  if (at !== null) $("drop-line").style.left = `${NAMES + at * scale()}px`;
};

// Caught everywhere: a file dropped beside the timeline would otherwise replace the editor.
addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  const spot = landing(e);
  e.dataTransfer.dropEffect = spot ? "copy" : "none";
  showLanding(spot?.at ?? null);
  say(spot ? `Ajouter à ${timecode(spot.at)}` : "Dépose le fichier sur la timeline.");
});
addEventListener("dragleave", (e) => {
  if (e.relatedTarget) return;
  showLanding(null);
  say("");
});
addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  showLanding(null);
  const spot = landing(e);
  if (spot) addFiles([...e.dataTransfer.files], spot);
});

/** Several files land one after the other. */
const addFiles = (files, { at, track }) =>
  inOrder(async () => {
    const added = [];
    for (const file of files) {
      say(`Ajout de ${file.name}…`);
      const where = new URLSearchParams({ name: file.name, at, ...(track !== null && { track }) });
      const res = await fetch(`/api/add?${where}`, { method: "POST", body: file });
      const next = await res.json();
      if (!res.ok) throw new Error(next.error);
      added.push(...next.created);
      selected = new Set(added);
      take(next);
      at = endOf(film.clips.find((c) => c.key === next.created[0]));
    }
    say("");
  });

// ---- scrubbing, zoom, layout ----

let scrubbing = false;
const scrub = (e) => seek((e.clientX - $("ruler").getBoundingClientRect().left) / scale());

$("ruler").onpointerdown = (e) => {
  if (!film || e.button !== 0) return;
  scrubbing = true;
  scrub(e);
};

let resizing = null;
$("splitter").onpointerdown = (e) => (resizing = { y: e.clientY, height: $("timeline").offsetHeight });

addEventListener("pointermove", (e) => {
  if (scrubbing) scrub(e);
  else if (drag) dragTo(e);
  else if (resizing) {
    $("timeline").style.height = `${clamp(resizing.height + resizing.y - e.clientY, 160, innerHeight - 180)}px`;
    fitStage();
  }
});
addEventListener("pointerup", () => {
  if (drag) drop();
  scrubbing = false;
  resizing = null;
});

function zoomTo(value, anchorX) {
  if (!film) return;
  const view = $("scroll");
  const before = scale();
  const x = anchorX ?? clamp(NAMES + time * before - view.scrollLeft, NAMES, view.clientWidth);
  const t = (view.scrollLeft + x - NAMES) / before;
  zoom = clamp(value, 0, 1);
  $("zoom").value = zoom;
  drawTimeline();
  view.scrollLeft = NAMES + t * scale() - x;
}
$("zoom").oninput = (e) => zoomTo(Number(e.target.value));
$("scroll").addEventListener(
  "wheel",
  (e) => {
    if (!e.metaKey && !e.ctrlKey) return; // ctrl is what a trackpad pinch sends
    e.preventDefault();
    zoomTo(zoom - e.deltaY * 0.004, Math.max(NAMES, e.clientX - $("scroll").getBoundingClientRect().left));
  },
  { passive: false },
);

new ResizeObserver(() => {
  fitStage();
  if (!drag) drawTimeline();
}).observe(document.body);

// ---- notes ----

let noteTime = null;

function startNote() {
  if (!film) return;
  if (playing) togglePlay();
  noteTime = time;
  $("note-time").textContent = timecode(time);
  $("note-text").focus();
}

function closeNote() {
  noteTime = null;
  $("note-time").textContent = "";
  $("note-text").value = "";
  $("note-text").blur();
}

$("note-text").onfocus = () => noteTime === null && startNote();
$("note-text").onkeydown = (e) => {
  e.stopPropagation();
  if (e.key === "Escape") closeNote();
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  const note = { time: noteTime, key: clipAt(noteTime)?.key ?? null, text: $("note-text").value };
  inOrder(async () => {
    notes = (await ask("/api/note", note)).notes;
    closeNote();
    drawNotes();
    drawTimeline();
  });
};

function drawNotes() {
  $("notes").replaceChildren(
    ...notes.map((note, index) => {
      const li = make("li");
      const remove = make("button", "", "✕");
      remove.title = "Supprimer ce retour";
      remove.onclick = (e) => {
        e.stopPropagation();
        inOrder(async () => {
          notes = (await ask("/api/note-delete", { index })).notes;
          drawNotes();
          drawTimeline();
        });
      };
      li.append(make("span", "at", `${timecode(note.time)} · ${note.where.split(" ")[0]}`), remove, make("p", "", note.text));
      li.onclick = () => seek(note.time);
      return li;
    }),
  );
}

// ---- film length ----

/** "90", "90,5", "1:30" or a full timecode "0:01:30:00", in seconds. Null when it is none of these. */
function readDuration(text) {
  const parts = text.trim().replace(",", ".").split(":");
  if (![1, 2, 4].includes(parts.length) || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  const n = parts.map(Number);
  if (n.length === 1) return n[0];
  if (n.length === 2) return n[0] * 60 + n[1];
  return n[0] * 3600 + n[1] * 60 + n[2] + n[3] / film.fps;
}

$("total").onfocus = () => $("total").select();
$("total").onkeydown = (e) => {
  if (e.key === "Escape") $("total").value = timecode(film.duration);
  if (e.key === "Enter" || e.key === "Escape") $("total").blur();
};
$("total").onblur = () => {
  const text = $("total").value;
  const shown = timecode(film.duration);
  $("total").value = shown;
  if (text.trim() === shown) return;
  const to = readDuration(text);
  if (!to) return say("Durée non comprise. Écris 90, 1:30 ou 0:01:30:00.", true);
  edit({ type: "duration", to: toFrame(to) });
};

// ---- keys and buttons ----

addEventListener("keydown", (e) => {
  if (!film || e.target.matches("textarea, #total")) return;
  const key = e.key.toLowerCase();
  const step = e.shiftKey ? 1 : 1 / film.fps;
  const run = (work) => {
    e.preventDefault();
    work();
  };
  if (e.metaKey) {
    if (key === "z") run(() => travel(e.shiftKey ? "redo" : "undo"));
    return;
  }
  if (e.ctrlKey || e.altKey) return;
  if (key === " ") run(togglePlay);
  else if (key === "arrowleft") run(() => seek(time - step));
  else if (key === "arrowright") run(() => seek(time + step));
  else if (key === "home") run(() => seek(0));
  else if (key === "end") run(() => seek(film.duration));
  else if (key === "c" && !e.repeat) run(cut);
  else if (key === "n") run(startNote);
  else if (key === "escape" && drag) run(cancelDrag);
  else if ((key === "backspace" || key === "delete") && selected.size) run(() => edit({ type: "delete", keys: [...selected] }));
});

// Space must always mean play, never "press the last button clicked".
addEventListener("click", (e) => e.target.closest("button")?.blur());

$("play").onclick = togglePlay;
$("open").onclick = () =>
  inOrder(async () => {
    const next = await ask("/api/open", {});
    if (!next.cancelled) take(next);
  });
$("export").onclick = () =>
  inOrder(async () => {
    await ask("/api/export", {});
    app.exporting = true;
    drawExport();
    say("Export en cours…");
  });

function drawExport(percent) {
  $("export").disabled = !app.open || !!app.exporting;
  $("export").textContent = app.exporting ? `Export ${percent === undefined ? "…" : `${percent} %`}` : "Exporter";
}

function drawAll() {
  $("film-name").textContent = app.open ? app.name : "Aucun projet";
  $("film-name").title = app.dir ?? "";
  drawExport();
  if (!app.open) return message("Ouvre un projet HyperFrames avec « Ouvrir… ».");
  $("total").disabled = false;
  if (document.activeElement !== $("total")) $("total").value = timecode(film.duration);
  fitStage();
  drawNotes();
  drawTimeline();
}

// ---- news from the server ----

const refresh = (options) => inOrder(async () => take(await ask("/api/state"), options));

const events = new EventSource("/events");
events.onopen = () => refresh();
events.onerror = () => say("Le serveur ne répond plus.", true);
events.onmessage = ({ data }) => {
  const news = JSON.parse(data);
  if (news.type === "preview-ready") refresh({ reload: true });
  else if (news.type === "preview-failed") message(`Preview impossible : ${news.message}`);
  else if (news.type === "film-changed") {
    say("Film modifié, mise à jour…");
    refresh({ reload: true }).then(() => say(""));
  } else if (news.type === "notes-changed")
    inOrder(async () => {
      notes = (await ask("/api/state")).notes;
      drawNotes();
      drawTimeline();
    });
  else if (news.type === "export-progress") drawExport(news.percent);
  else if (news.type === "export-done") {
    app.exporting = false;
    drawExport();
    say(news.message, !news.ok);
  }
};

tick();
