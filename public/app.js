const $ = (id) => document.getElementById(id);
const NAMES = 44; // where the tracks start, after the column of eyes, same as --names in app.css
const MAX_ZOOM = 240; // pixels per second, zoomed all the way in
const SNAP = 7; // pixels
const GRIP = 6; // pixels at each end of a bar that trim instead of move

let app = { open: false };
let film = null; // { duration, width, height, fps, clips }
let selected = new Set();
let wide = true; // with nothing selected, a message is about the whole video, not the moment under the playhead
let time = 0;
let playing = false;
let zoom = 0; // 0: the whole film fits, 1: MAX_ZOOM
let ghost = null; // the new shot "+" placed: { at, sent }
let chat = { status: "idle", messages: [] }; // status: idle, working, or paused when the person took over
let sceneLength = {}; // composition id -> length of its animation, read from the preview

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);

let opened = null; // key of the shot opened on its own, like a precomp
let tabs = []; // keys of the shots that have a tab above the timeline
const openedClip = () => (opened && film?.clips.find((c) => c.key === opened)) || null;
/** The part of the film one can play and scrub: all of it, or the opened shot. */
function range() {
  const clip = openedClip();
  return clip ? { from: clip.start, to: Math.min(endOf(clip), film.duration) } : { from: 0, to: film.duration };
}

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
    sayHome(error.message, true);
    drawTimeline();
  });
  return queue;
}

const edit = (op) =>
  inOrder(async () => {
    if (runningTasks().some((t) => t.lock === "index.html")) say("Stopping Claude…");
    const next = await ask("/api/edit", op);
    if (next.created.length) selected = new Set(next.created);
    take(next);
    say(next.warnings.length ? `Attention : ${next.warnings.join(", ")}` : "", next.warnings.length > 0);
  });

const travel = (way) =>
  inOrder(async () => {
    take(await ask(`/api/${way}`, {}));
    say(way === "undo" ? "Undone" : "Redone");
  });

/** Takes a new state from the server and brings the preview along. */
function take(next, { reload = false } = {}) {
  const before = film;
  const sameFilm = app.dir === next.dir;
  app = next;
  if (!next.open) return drawAll();
  film = next.film;
  settings = next.settings ?? {};
  chat = next.chat;
  if (!sameFilm) {
    tabs = [];
    view = { zoom: 1, x: 0, y: 0 };
    unapplied = {};
    loadWork();
    newShot = null;
    opened = null;
    time = 0;
    zoom = 0;
    $("zoom").value = 0;
    fillRange($("zoom"));
    sceneLength = {};
    selected.clear();
    wide = true;
    sounds.clear();
    dropPlayers();
  }
  const keys = new Set(film.clips.map((c) => c.key));
  selected = new Set([...selected].filter((k) => keys.has(k)));
  tabs = tabs.filter((k) => keys.has(k));
  if (!openedClip()) opened = null;
  time = clamp(time, 0, film.duration);
  drawAll();
  if (!next.previewReady) {
    message(next.previewError ? `Preview failed: ${next.previewError}` : "Starting the preview…");
  } else if (reload || !sameFilm || !player || !patchPreview(before, film)) loadPreview();
}

// ---- preview ----

let player = null; // the one on screen
let coming = null; // the one loading underneath
let revision = 0;
let clock = { time: 0, at: 0 };

const message = (text) => ($("stage-message").textContent = text);

function dropPlayers() {
  for (const old of $("frame").querySelectorAll("hyperframes-player")) old.remove();
  aim = null;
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
      fail(new Error("The HyperFrames player did not load."));
    };
    document.head.append(script);
  }));

/** Loads the film under the current picture and swaps when it is ready, so the screen never goes black. */
async function loadPreview() {
  const mine = ++revision;
  message(player ? "Updating…" : "Loading the film…");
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
    const resume = playing;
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
      if (resume) next.play();
      readSceneLengths();
      drawTimeline();
    }, 150);
  });
  next.addEventListener("error", (e) => coming === next && message(`Preview: ${e.detail?.message ?? "error"}`));
  next.addEventListener("play", () => player === next && setPlaying(true));
  next.addEventListener("pause", () => player === next && setPlaying(false));
  next.addEventListener("ended", () => player === next && loopBack());
  next.addEventListener("timeupdate", (e) => {
    // Just after a loop, a time from before it can still arrive.
    const late = performance.now() - loopedAt < 300 && e.detail.currentTime > time + 0.5;
    if (player === next && playing && !late) clock = { time: e.detail.currentTime, at: performance.now() };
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

const PLACE = ["position", "left", "top", "width", "height", "z-index"];
const styleOf = (text) => {
  const { style } = document.createElement("i");
  style.cssText = text;
  return style;
};
/** The style without the place of the clip in the frame. */
function otherStyle(text) {
  const style = styleOf(text);
  for (const name of PLACE) style.removeProperty(name);
  return style.cssText;
}

/** Retimes and places clips inside the running preview. False when the change needs a full load. */
function patchPreview(before, after) {
  const win = inside();
  if (coming || !before || !win?.__hfForceTimelineRebind || !win.__player?.seek) return false;
  if (before.clips.length !== after.clips.length) return false;
  const doc = win.document;
  const changes = [];
  for (const [i, next] of after.clips.entries()) {
    const old = before.clips[i];
    if (old.key !== next.key || old.fixed !== next.fixed || old.parent !== next.parent || old.hidden !== next.hidden || old.automation !== next.automation || old.rate !== next.rate) return false;
    const attrs = Object.entries(next.attrs).filter(([name, value]) => old.attrs[name] !== value);
    const moved = old.style !== next.style;
    if (moved && otherStyle(old.style) !== otherStyle(next.style)) return false;
    if (!attrs.length && !moved) continue;
    const el = next.sel && doc.querySelector(next.sel);
    if (!el) return false;
    changes.push([el, attrs, moved ? styleOf(next.style) : null]);
  }
  // A new film length alone: the player only reads it when it loads.
  if (!changes.length && before.duration !== after.duration) return false;
  for (const [el, attrs, style] of changes) {
    if (style) for (const name of PLACE) el.style.setProperty(name, style.getPropertyValue(name));
    for (const [name, value] of attrs) {
      // Once loaded, a scene keeps its length in this other attribute. HyperFrames drops a new data-duration.
      const live = name === "data-duration" && el.hasAttribute("data-hf-authored-duration") ? "data-hf-authored-duration" : name;
      value === null ? el.removeAttribute(live) : el.setAttribute(live, value);
    }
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

/** During a slip, the picture shows the frame under the playhead with the content slid by `by` seconds. Null puts it back. */
let slipAsked = null;
function slipPreview(clip, by) {
  const win = inside();
  if (coming || !win?.__hfForceTimelineRebind || !win.__player?.seek) return;
  const doc = win.document;
  const clips = film.clips.filter((c) => c.kind !== "autre" && (c.key === clip.key || (clip.link && c.link === clip.link)));
  for (const c of clips) {
    const el = c.sel && doc.querySelector(c.sel);
    if (!el) continue;
    const name = c.kind === "scene" && c.attrs["data-media-start"] != null && c.attrs["data-playback-start"] == null ? "data-media-start"
      : c.kind === "scene" ? "data-playback-start" : "data-media-start";
    const old = c.attrs[name] ?? null;
    if (by === null) old === null ? el.removeAttribute(name) : el.setAttribute(name, old);
    else el.setAttribute(name, String(Math.round((c.offset - by * c.rate) * 1000) / 1000));
  }
  if (slipAsked) return; // one redraw per frame of the screen
  slipAsked = requestAnimationFrame(() => {
    slipAsked = null;
    win.__player.seek(time);
    win.__hfForceTimelineRebind();
    player.seek(time);
  });
}

// ---- pointing at something in the picture ----

let aim = null; // what the next message is about: { el, key, selector, tag, text, html, src, label }

const KINDS = { img: "Image", video: "Video", svg: "Drawing", canvas: "3D or canvas" };
const textOf = (el) => (el.innerText ?? el.textContent ?? "").replace(/\s+/g, " ").trim();

/** The element of the film under the pointer, and the clip it belongs to. */
function elementAt(e) {
  const win = inside();
  if (!win || playing) return null;
  const box = player.iframeElement.getBoundingClientRect();
  const x = ((e.clientX - box.left) * win.innerWidth) / box.width;
  const y = ((e.clientY - box.top) * win.innerHeight) / box.height;
  for (const hit of win.document.elementsFromPoint(x, y)) {
    let el = hit.closest("svg") ?? hit;
    const clip = film.clips.filter((c) => c.sel && el.closest(c.sel)).at(-1); // the innermost: a group comes before what it holds
    if (!clip || el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    const host = el.closest(clip.sel);
    const media = !!KINDS[el.tagName.toLowerCase()];
    // Titles are often split into letters: take the whole word or line.
    while (!media && el !== host && el.parentElement !== host && /^.{1,2}$/.test(textOf(el))) el = el.parentElement;
    const { width, height } = el.getBoundingClientRect();
    const whole = width >= win.innerWidth * 0.95 && height >= win.innerHeight * 0.95;
    if (!media && (whole || el === host)) continue; // a background or a container, not a thing one points at
    return { el, clip, host };
  }
  return null;
}

/** A path to the element that still works after the preview reloads. */
function pathTo(el, host, clip) {
  const steps = [];
  for (let at = el; at !== host; at = at.parentElement) {
    if (at.id) {
      steps.unshift(`#${CSS.escape(at.id)}`);
      return `${clip.sel} ${steps.join(" > ")}`;
    }
    const same = [...at.parentElement.children].filter((c) => c.tagName === at.tagName);
    steps.unshift(`${at.tagName.toLowerCase()}:nth-of-type(${same.indexOf(at) + 1})`);
  }
  return [clip.sel, ...steps].join(" > ");
}

function frameBox(id, el) {
  const win = el?.ownerDocument.defaultView;
  $(id).hidden = !win;
  if (!win) return;
  const box = el.getBoundingClientRect();
  Object.assign($(id).style, {
    left: `${(box.left / win.innerWidth) * 100}%`,
    top: `${(box.top / win.innerHeight) * 100}%`,
    width: `${(box.width / win.innerWidth) * 100}%`,
    height: `${(box.height / win.innerHeight) * 100}%`,
  });
}

/** Keeps the frame on its element while the film moves or reloads. */
function followAim() {
  if (playing) $("hover-box").hidden = true;
  const doc = aim && inside()?.document;
  if (doc && (aim.el.ownerDocument !== doc || !aim.el.isConnected)) aim.el = doc.querySelector(aim.selector) ?? aim.el;
  const clip = aim && film.clips.find((c) => c.key === aim.key);
  const shown = doc && aim.el.ownerDocument === doc && clip && time >= clip.start - 1e-4 && time < endOf(clip);
  const media = placed();
  frameBox("place-box", media?.el);
  frameBox("aim-box", shown && !media ? aim.el : null);
}

// ---- placing an image or a video in the picture ----

let placing = null; // { clip, el, corner, x, y, from, box }: a media being moved, or resized by a corner
let placedNow = false; // the press that just ended moved something: it is not a click

const isMedia = (el) => /^(IMG|VIDEO)$/.test(el?.tagName ?? "");

/** The media of the timeline that shows its frame and corners: the one pointed at, or the one selected. */
function placed() {
  const doc = !playing && film && inside()?.document;
  if (!doc) return null;
  const key = placing?.clip.key ?? aim?.key ?? (selected.size === 1 ? [...selected][0] : null);
  const clip = film.clips.find((c) => c.key === key);
  if (!clip?.sel || clip.hidden || time < clip.start - 1e-4 || time >= endOf(clip)) return null;
  const el = doc.querySelector(clip.sel);
  return isMedia(el) && (placing || !aim || aim.el === el) ? { clip, el } : null;
}

let pressedBox = false; // the last press was on the frame of the selected media

$("frame").onpointerdown = (e) => {
  placedNow = false;
  pressedBox = !!e.target.closest("#place-box");
  if (!film || playing || e.button) return;
  const corner = e.target.dataset.corner ?? null;
  const hit = corner ? null : elementAt(e);
  const onMedia = hit && hit.el === hit.host && isMedia(hit.el);
  const target = onMedia ? { clip: hit.clip, el: hit.el } : corner || e.target.id === "place-box" ? placed() : null;
  if (!target) return;
  e.preventDefault();
  const { el } = target;
  const from = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
  placing = { ...target, corner, x: e.clientX, y: e.clientY, from, box: null, style: el.style.cssText };
  $("frame").setPointerCapture(e.pointerId);
};

function placeTo(e) {
  const { el, corner, from } = placing;
  const unit = film.width / $("frame").clientWidth; // film pixels in one screen pixel
  const dx = (e.clientX - placing.x) * unit;
  const dy = (e.clientY - placing.y) * unit;
  if (!placing.box && Math.hypot(dx, dy) < 3 * unit) return;
  const near = (value, targets) => targets.find((t) => Math.abs(t - value) < SNAP * unit) ?? value;
  const { left, top, width, height } = from;
  if (!corner) {
    placing.box = {
      left: near(left + dx, [0, film.width - width, (film.width - width) / 2]),
      top: near(top + dy, [0, film.height - height, (film.height - height) / 2]),
      width,
      height,
    };
  } else {
    // The opposite corner stays where it is, and the proportions are kept.
    const west = corner.endsWith("w");
    const north = corner.startsWith("n");
    const wide = width + (west ? -dx : dx);
    const tall = height + (north ? -dy : dy);
    const k = Math.abs(wide / width - 1) > Math.abs(tall / height - 1) ? wide / width : tall / height;
    const toEdge = [(west ? left + width : film.width - left) / width, (north ? top + height : film.height - top) / height];
    const close = toEdge.find((t) => t > 0 && Math.abs(t - k) * width < SNAP * unit) ?? k;
    const scale = Math.max(close, 40 / Math.min(width, height));
    const box = { width: width * scale, height: height * scale };
    placing.box = { left: west ? left + width - box.width : left, top: north ? top + height - box.height : top, ...box };
  }
  el.style.position = "absolute";
  for (const [name, value] of Object.entries(placing.box)) el.style.setProperty(name, `${value}px`);
}

function endPlacing(keep) {
  const { clip, el, box, style } = placing;
  placing = null;
  if (!box) return;
  placedNow = true;
  if (!keep) return void (el.style.cssText = style);
  aim = null;
  selected = new Set([clip.key]);
  edit({ type: "place", key: clip.key, box });
}

$("frame").onpointerup = () => placing && endPlacing(true);
$("frame").onpointercancel = () => placing && endPlacing(false);
$("frame").onpointermove = (e) => {
  if (placing) return placeTo(e);
  if (film) frameBox("hover-box", elementAt(e)?.el);
};
$("frame").onpointerleave = () => ($("hover-box").hidden = true);
$("frame").onclick = (e) => {
  if (!film || playing || placedNow) return;
  const hit = elementAt(e);
  if (!hit && pressedBox) return; // the part of a media that passes the edge of the film
  aim = null;
  selected = new Set(hit && hit.el === hit.host ? [hit.clip.key] : []);
  if (!hit) wide = true;
  drawTimeline();
  if (hit) {
    const { el, clip, host } = hit;
    const tag = el.tagName.toLowerCase();
    const text = textOf(el).slice(0, 200);
    const short = text.length > 28 ? `${text.slice(0, 28)}…` : text;
    aim = {
      el,
      key: clip.key,
      selector: pathTo(el, host, clip),
      tag,
      text,
      html: el.cloneNode(false).outerHTML.slice(0, 400),
      src: el.currentSrc || el.getAttribute("src") || null,
      label: KINDS[tag] ?? (short ? `“${short}”` : "Block"),
    };
    newShot = null;
    $("chat-text").focus();
  }
  drawWhere();
};

function setPlaying(on) {
  if (on && !playing) clock = { time, at: performance.now() };
  playing = on;
  $("play").innerHTML = icon(on ? "pause" : "play");
}

/** What plays in a loop: the part between the two cursors, within the opened shot if there is one. */
function playRange() {
  const whole = range();
  const area = workArea();
  const from = Math.max(whole.from, area.from);
  const to = Math.min(whole.to, area.to);
  return to - from > 0.5 / film.fps ? { from, to } : whole;
}

let loopedAt = -1000;
function loopBack() {
  time = playRange().from;
  loopedAt = performance.now();
  clock = { time, at: loopedAt };
  player.seek(time);
  player.play();
  const x = NAMES + time * scale();
  if (x < $("scroll").scrollLeft + NAMES) $("scroll").scrollLeft = x - NAMES - 40;
}

function togglePlay() {
  if (!player) return;
  if (playing) {
    player.pause();
    setPlaying(false);
    return;
  }
  const { from, to } = playRange();
  if (time >= to - 1.5 / film.fps || time < from - 1e-4) {
    seek(from);
    player.seek(time);
  }
  player.play();
}

/** The person's own play and pause: a pause points at that moment. */
function playPause() {
  if (playing) wide = false;
  togglePlay();
  if (film) drawWhere();
}

let seekAsked = false;
function seek(t) {
  if (!film) return;
  const { from, to } = range();
  time = clamp(toFrame(t), from, opened ? Math.max(from, to - 1 / film.fps) : to);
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
    if (!scrubbing && time >= playRange().to - 0.5 / film.fps) loopBack();
    drawTime();
    const x = NAMES + time * scale();
    const view = $("scroll");
    if (x > view.scrollLeft + view.clientWidth - 20) view.scrollLeft = x - NAMES - 40;
  }
  followAim();
  requestAnimationFrame(tick);
}

let view = { zoom: 1, x: 0, y: 0 }; // zoom 1: the whole picture fits. x and y: how far it was pushed, in screen pixels

const fitScale = () => Math.min(($("stage").clientWidth - 32) / film.width, ($("stage").clientHeight - 32) / film.height);

function fitStage() {
  if (!film) return;
  const { clientWidth: w, clientHeight: h } = $("stage");
  const k = fitScale() * view.zoom;
  const [width, height] = [film.width * k, film.height * k];
  // A corner of the picture always stays in sight.
  view.x = clamp(view.x, 60 - (w + width) / 2, (w + width) / 2 - 60);
  view.y = clamp(view.y, 60 - (h + height) / 2, (h + height) / 2 - 60);
  Object.assign($("frame").style, {
    width: `${width}px`,
    height: `${height}px`,
    left: `${(w - width) / 2 + view.x}px`,
    top: `${(h - height) / 2 + view.y}px`,
  });
  $("view-now").textContent = `${Math.round(k * 100)} %`;
  $("view-zoom").value = "";
}

/** Zooms the picture, keeping the point under the pointer (or the middle of the stage) in place. */
function zoomView(by, e) {
  if (!film || placing) return;
  const box = $("stage").getBoundingClientRect();
  const x = e ? e.clientX - box.left - box.width / 2 : 0;
  const y = e ? e.clientY - box.top - box.height / 2 : 0;
  const fit = fitScale();
  const zoom = clamp(view.zoom * by, Math.min(1, ZOOMS[0] / fit), Math.max(1, ZOOMS.at(-1) / fit));
  const ratio = zoom / view.zoom;
  view = { zoom, x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio };
  fitStage();
}

// As in After Effects: the wheel zooms under the pointer, "." and "," step, "/" is 100 %, "?" fits.
const ZOOMS = [0.0625, 0.125, 0.25, 0.5, 1, 2, 4, 8];
const viewScale = () => fitScale() * view.zoom;

function fitView() {
  view = { zoom: 1, x: 0, y: 0 };
  fitStage();
}

function stepView(up) {
  const now = viewScale();
  const next = up ? ZOOMS.find((z) => z > now * 1.01) : ZOOMS.findLast((z) => z < now * 0.99);
  if (next) zoomView(next / now);
}

$("view-zoom").onchange = () => {
  const { value } = $("view-zoom");
  $("view-zoom").blur(); // the keys go back to the film
  if (!film) return;
  if (value === "fit") fitView();
  else zoomView(Number(value) / viewScale());
};

$("stage").addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    // A pinch on the trackpad arrives as a wheel with Ctrl held, in much smaller steps.
    zoomView(Math.exp(-clamp(e.deltaY, -100, 100) * (e.ctrlKey ? 0.01 : 0.003)), e);
  },
  { passive: false },
);

// The hand: a drag on the grey around the picture, Space held, or the middle button. Space alone, pressed and released, plays.
let space = null; // { used }: the bar is down, and whether it moved the picture
let hand = null; // where the picture was taken

$("stage").addEventListener(
  "pointerdown",
  (e) => {
    if (!film || placing || !(e.button === 1 || (e.button === 0 && (space || e.target === $("stage"))))) return;
    e.preventDefault();
    e.stopPropagation();
    if (space) space.used = true;
    placedNow = true; // the click that follows points at nothing
    hand = { x: e.clientX - view.x, y: e.clientY - view.y, from: e, click: !space && e.button === 0 };
    $("stage").classList.add("hand", "held");
    $("stage").setPointerCapture(e.pointerId);
  },
  true,
);
$("stage").addEventListener("pointermove", (e) => {
  if (!hand) return;
  if (hand.click && Math.hypot(e.clientX - hand.from.clientX, e.clientY - hand.from.clientY) < 3) return;
  hand.click = false;
  view.x = e.clientX - hand.x;
  view.y = e.clientY - hand.y;
  fitStage();
});
function dropHand() {
  hand = null;
  $("stage").classList.remove("held");
  $("stage").classList.toggle("hand", !!space);
}
$("stage").addEventListener("pointerup", () => {
  const click = hand?.click;
  dropHand();
  if (click) letGo(); // a click on the grey, with no drag
});
$("stage").addEventListener("pointercancel", dropHand);
addEventListener("keyup", (e) => {
  if (e.key !== " " || !space) return;
  e.preventDefault();
  const { used } = space;
  space = null;
  if (!hand) dropHand();
  if (!used) playPause();
});
addEventListener("blur", () => {
  space = null;
  dropHand();
});

// Safari and the apps built on it tell a pinch in their own way.
let pinch = 1;
$("stage").addEventListener("gesturestart", (e) => {
  e.preventDefault();
  pinch = 1;
});
$("stage").addEventListener("gesturechange", (e) => {
  e.preventDefault();
  zoomView(e.scale / pinch, e);
  pinch = e.scale;
});

// ---- timeline ----

function scale() {
  const { from, to } = range();
  const fit = Math.max(($("scroll").clientWidth - NAMES - 24) / Math.max(to - from, 1), 0.5);
  return fit * Math.pow(Math.max(MAX_ZOOM / fit, 1), zoom);
}

const ICONS = {
  eye: '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.6"/>',
  scene: '<path d="m12 4 9 5-9 5-9-5 9-5ZM3 14.5l9 5 9-5"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 5v14M16 5v14M3 12h18"/>',
  autre: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 17 5-5 4 4 3-3 4 4"/>',
  audio: '<path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  speaker: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.3 6.5a8 8 0 0 1 0 11"/>',
  muted: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="m16 9.5 5 5m0-5-5 5"/>',
  pause: '<path d="M7 5h3v14H7zM14 5h3v14h-3z"/>',
};
const icon = (name, className = "") => `<svg class="${className}" viewBox="0 0 24 24">${ICONS[name]}</svg>`;

/** Picture: clips side by side on one track, and a clip drawn over another on the track above. Sound: its own tracks. */
/** Picture clips from the one painted first to the one painted last, what a group holds with it (as lib/film.js). */
function paintOrder(clips) {
  const keys = new Set(clips.map((c) => c.key));
  const within = (parent) =>
    clips.filter((c) => (keys.has(c.parent) ? c.parent : null) === parent).sort((a, b) => a.z - b.z).flatMap((c) => [c, ...(c.group ? within(c.key) : [])]);
  return within(null);
}

/** The timed clips a group holds, however deep. */
const heldBy = (group) => film.clips.filter((c) => c.parent === group.key).flatMap((c) => (c.group ? [c, ...heldBy(c)] : c.fixed ? [] : [c]));

function rowsOf() {
  const levels = [];
  const placed = [];
  for (const clip of paintOrder(film.clips.filter((c) => c.kind !== "audio" && (!opened || c.key === opened)))) {
    const under = placed.filter((p) => p.clip.start < endOf(clip) - 0.001 && clip.start < endOf(p.clip) - 0.001);
    const level = under.length ? Math.max(...under.map((p) => p.level)) + 1 : 0;
    placed.push({ clip, level });
    (levels[level] ??= []).push(clip);
  }
  const tracks = new Map();
  for (const c of film.clips.filter((c) => c.kind === "audio")) {
    if (!tracks.has(c.track)) tracks.set(c.track, []);
    tracks.get(c.track).push(c);
  }
  return [
    ...levels.reverse().map((clips) => ({ clips, sound: false })),
    ...[...tracks.entries()].sort((a, b) => a[0] - b[0]).map(([track, clips]) => ({ clips, sound: true, track })),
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
    const line = make("div", `row${row.sound ? " sound" : ""}`);
    const name = make("div", "name");
    const lane = make("div", "lane");
    // Pictures: an eye hides the track. Sounds: a speaker mutes it.
    const hidden = row.clips.length > 0 && row.clips.every((c) => c.hidden);
    const eye = make("button", `eye${hidden ? " off" : ""}${row.sound ? " speaker" : ""}`);
    eye.innerHTML = row.sound ? icon(hidden ? "muted" : "speaker") : icon("eye");
    eye.title = row.sound ? (hidden ? "Unmute the track" : "Mute the track") : hidden ? "Show the track" : "Hide the track";
    eye.onclick = () => edit({ type: "hide", keys: row.clips.filter((c) => !c.locked).map((c) => c.key), hidden: !hidden });
    if (row.clips.length) name.append(eye);
    if (row.sound) lane.dataset.track = row.track;
    lane.onpointerdown = (e) => {
      if (e.target === lane) letGo();
    };
    for (const clip of row.clips) {
      const source = editing === clip.key && sourceRange(clip);
      if (source) {
        const ghost = make("div", "ghost");
        ghost.dataset.key = clip.key;
        const from = Math.max(source.start, 0);
        ghost.style.left = `${from * k}px`;
        ghost.style.width = `${Math.max(0, source.end - from) * k}px`;
        lane.append(ghost);
      }
      lane.append(drawBar(clip, k));
    }
    line.append(name, lane);
    body.append(line);
    const open = row.clips.find((c) => c.key === editing && c.sound && !c.locked);
    if (open) body.append(gainRow(open, k));
  }
  $("rows").replaceChildren(body);
  drawTransitions();
  drawTime();
}

/** A transition asked on a cut stays marked there: a badge across the cut, which opens it again. */
function drawTransitions() {
  for (const old of document.querySelectorAll(".tr-badge")) old.remove();
  if (!film) return;
  const k = scale();
  const shotById = (id) => film.clips.find((c) => c.id === id);
  const laneOf = (clip) => document.querySelector(`.bar[data-key="${CSS.escape(clip.key)}"]`)?.closest(".lane");
  const badge = (a, b, at, lane, known, busy, failed, title) => {
    const el = make("button", `tr-badge${busy ? " busy" : ""}${failed ? " failed" : ""}`);
    el.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6l8 6-8 6zM20 6l-8 6 8 6z" /></svg>';
    el.title = title;
    el.style.left = `${at * k}px`;
    el.onpointerdown = (e) => (e.stopPropagation(), e.preventDefault());
    el.onclick = (e) => {
      e.stopPropagation();
      openTransition({ a, b, at, lane }, known, el);
    };
    lane.append(el);
  };
  // The editor's own, read from index.html: centred on their cut.
  for (const t of film.transitions ?? []) {
    const [a, b] = (t.between ?? "").split(" ").map(shotById);
    const lane = b && laneOf(b);
    if (!a || !lane) continue;
    const params = Object.fromEntries((t.params ?? "").split(";").map((x) => x.split("=")).filter((x) => x.length === 2));
    badge(a, b, t.start + t.duration / 2, lane, { editor: true, id: t.id, kind: t.transition, params }, false, false, `${a.id} → ${b.id} · ${t.transition} · ${params.duration ?? ""} s`);
  }
  // The ones asked of Claude.
  for (const x of chat?.transitions ?? []) {
    const a = film.clips.find((c) => c.key === x.a);
    const b = film.clips.find((c) => c.key === x.b);
    const lane = b && laneOf(b);
    if (!a || !lane) continue;
    const task = chat.tasks?.find((t) => t.id === x.task);
    const busy = ["running", "held", "queued"].includes(task?.status);
    badge(a, b, b.start - (b.missingHead ?? 0), lane, { ...x, kind: "custom" }, busy, task?.status === "failed", `${a.id} → ${b.id} · made by Claude${busy ? " · in progress" : ""}`);
  }
}

const sounds = new Map(); // src -> { perSecond, peaks }, or null while it loads and when it cannot be read

/** The waveform of a sound clip: only the part of the file that plays. Null until its peaks are here. */
function waveOf(clip, k) {
  if (!clip.src) return null;
  if (!sounds.has(clip.src)) {
    const { src } = clip;
    const { dir } = app;
    sounds.set(src, null);
    ask("/api/peaks", { src }).then((sound) => {
      if (app.dir !== dir) return;
      sounds.set(src, sound);
      if (!drag) drawTimeline();
    }, () => {}); // no waveform: the clip stays plain
  }
  const sound = sounds.get(clip.src);
  if (!sound) return null;
  const width = clip.duration * k;
  const span = clip.duration * clip.rate * sound.perSecond; // peaks under the clip
  const first = clip.offset * sound.perSecond;
  const columns = Math.max(1, Math.round(Math.min(width / 2, span)));
  const top = [];
  const bottom = [];
  for (let i = 0; i < columns; i++) {
    const from = Math.floor(first + (i / columns) * span);
    const to = Math.max(from + 1, Math.floor(first + ((i + 1) / columns) * span));
    let peak = 0;
    for (let n = from; n < to; n++) peak = Math.max(peak, sound.peaks[n] ?? 0);
    const half = Math.max(1, (peak / 255) * 46);
    top.push(`${i} ${(50 - half).toFixed(1)}`);
    bottom.push(`${i} ${(50 + half).toFixed(1)}`);
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "wave");
  svg.setAttribute("viewBox", `0 0 ${Math.max(1, columns - 1)} 100`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.style.width = `${width}px`;
  svg.dataset.start = clip.start;
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", `M${top.join("L")}L${bottom.reverse().join("L")}Z`);
  svg.append(path);
  return svg;
}

// ---- volume line ----
// A sound's volume as keyframes (HyperFrames' volume lane). The clip shows it as a thin line. A double-click opens a
// Volume lane under the clip: a click adds a keyframe, a drag on the line moves the segment, a keyframe drags in time
// and volume, ⌥-click or ⌫ removes it. Its bar sets the volume at the playhead and adds or removes a keyframe there.

let gainDrag = null;
let gainPoint = null; // { key, i }: the point picked last, which ⌫ removes

const valueAt = (points, t) => {
  if (t <= points[0].t) return points[0].v;
  for (let i = 1; i < points.length; i++)
    if (t <= points[i].t) {
      const a = points[i - 1];
      const b = points[i];
      return b.t - a.t < 1e-6 ? b.v : a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t);
    }
  return points.at(-1).v;
};

/** What the clip plays at, from its start: the volume lane times data-volume, the fades folded in.
 *  Without keyframes, two implicit points hold the clip's volume from end to end. */
function gainOf(clip) {
  let lane = null;
  try {
    lane = JSON.parse(clip.automation ?? "null")?.lanes?.find((l) => l.target === "volume")?.points ?? null;
  } catch {
    lane = null;
  }
  const d = clip.duration;
  let points = lane?.length
    ? lane.map((p) => ({ ...p, v: p.v * clip.volume }))
    : [{ t: 0, v: clip.volume, implicit: true }, { t: d, v: clip.volume, implicit: true }];
  let fadeIn = clip.fadeIn ?? 0;
  let fadeOut = clip.fadeOut ?? 0;
  if (fadeIn + fadeOut > d && d > 0) [fadeIn, fadeOut] = [(fadeIn * d) / (fadeIn + fadeOut), (fadeOut * d) / (fadeIn + fadeOut)];
  if (fadeIn > 0 || fadeOut > 0) {
    const fade = (t) => (fadeIn > 0 ? clamp(t / fadeIn, 0, 1) : 1) * (fadeOut > 0 ? clamp((d - t) / fadeOut, 0, 1) : 1);
    const times = [...new Set([0, fadeIn, d - fadeOut, d, ...points.map((p) => p.t)])].filter((t) => t >= 0 && t <= d).sort((a, b) => a - b);
    points = times.map((t) => ({ t, v: valueAt(points, t) * fade(t) }));
  }
  return points;
}

const gainY = (v) => 6 + (1 - clamp(v, 0, 1)) * 88; // in % of the clip's height
const gainText = (v) => `${Math.round(v * 100)} % · ${v <= 0.0005 ? "−∞" : (20 * Math.log10(v)).toFixed(1)} dB`;

function drawGain(layer, clip, points, k, keys = layer.dataset.keys === "1") {
  const width = clip.duration * k;
  layer.style.width = `${width}px`;
  const svg = layer.querySelector("svg");
  svg.setAttribute("viewBox", `0 0 ${Math.max(1, width)} 100`);
  const line = [{ t: 0, v: points[0].v }, ...points, { t: clip.duration, v: points.at(-1).v }];
  svg.querySelector("polyline").setAttribute("points", line.map((p) => `${(p.t * k).toFixed(1)},${gainY(p.v).toFixed(1)}`).join(" "));
  for (const old of layer.querySelectorAll(".key")) old.remove();
  if (!keys) return;
  points.forEach((p, i) => {
    if (p.implicit) return;
    const key = make("i", `key${gainPoint?.key === clip.key && gainPoint.i === i ? " on" : ""}`);
    key.style.left = `${p.t * k}px`;
    key.style.top = `${gainY(p.v)}%`;
    layer.append(key);
  });
}

function gainLayer(clip, k, keys = false) {
  const layer = make("div", "gain");
  layer.dataset.keys = keys ? "1" : "";
  layer.innerHTML = '<svg preserveAspectRatio="none" aria-hidden="true"><polyline vector-effect="non-scaling-stroke" /></svg>';
  drawGain(layer, clip, gainOf(clip), k, keys);
  return layer;
}

/** What the pointer is on: a point, the line, or nothing. */
function gainHit(e, clip, layer) {
  const box = layer.getBoundingClientRect();
  const k = scale();
  const x = e.clientX - box.left;
  const y = e.clientY - box.top;
  const yOf = (v) => (gainY(v) / 100) * box.height;
  const points = gainOf(clip);
  const i = points.findIndex((p) => !p.implicit && Math.hypot(p.t * k - x, yOf(p.v) - y) <= 7);
  if (i >= 0) return { points, i };
  const t = clamp(x / k, 0, clip.duration);
  if (x >= 0 && x <= box.width && Math.abs(yOf(valueAt(points, t)) - y) <= 6) return { points, t };
  return null;
}

const sendGain = (clip, points) =>
  edit({ type: "gain", key: clip.key, points: points.map(({ implicit, ...p }) => p) });

function grabGain(e, clip, hit) {
  e.preventDefault();
  if (hit.i !== undefined && e.altKey) {
    gainPoint = null;
    return sendGain(clip, hit.points.filter((_, n) => n !== hit.i));
  }
  if (hit.i !== undefined) gainPoint = { key: clip.key, i: hit.i };
  const layer = hit.layer;
  gainDrag = { clip, layer, start: hit.points, points: hit.points, i: hit.i, t: hit.t, x: e.clientX, y: e.clientY, h: layer.getBoundingClientRect().height, moved: false };
  drawGain(layer, clip, hit.points, scale());
  say(`${clip.id} · ${gainText(valueAt(hit.points, hit.t ?? hit.points[hit.i].t))}`);
}

function gainTo(e) {
  const g = gainDrag;
  const dx = e.clientX - g.x;
  const dy = e.clientY - g.y;
  if (!g.moved && Math.hypot(dx, dy) < 3) return;
  g.moved = true;
  const k = scale();
  const dv = -dy / (0.88 * g.h);
  const points = g.start.map((p) => ({ ...p }));
  if (g.i !== undefined) {
    const p = points[g.i];
    const before = points[g.i - 1]?.t ?? 0;
    const after = points[g.i + 1]?.t ?? g.clip.duration;
    p.t = clamp(toFrame(g.start[g.i].t + dx / k), before, after);
    p.v = clamp(g.start[g.i].v + dv, 0, 1);
    say(`${g.clip.id} · ${gainText(p.v)} · ${timecode(g.clip.start + p.t)}`);
  } else {
    // the segment under the press moves up or down: the points on each side of it
    const a = points.findLastIndex((p) => p.t <= g.t);
    const b = points.findIndex((p) => p.t > g.t);
    for (const n of [a, b]) if (n >= 0) (points[n].v = clamp(g.start[n].v + dv, 0, 1)), delete points[n].implicit;
    say(`${g.clip.id} · ${gainText(valueAt(points, g.t))}`);
  }
  g.points = points;
  drawGain(g.layer, g.clip, points, k);
}

function gainDrop() {
  const g = gainDrag;
  gainDrag = null;
  if (g.moved) return sendGain(g.clip, g.points.map((p) => ({ ...p, implicit: undefined })));
  if (g.i !== undefined) return;
  // a click on the line: a new point there, at the volume the line has
  const t = toFrame(g.t);
  const points = [...g.start.map(({ implicit, ...p }) => p), { t, v: valueAt(g.start, t) }].sort((a, b) => a.t - b.t);
  gainPoint = { key: g.clip.key, i: points.findLastIndex((p) => p.t === t) };
  sendGain(g.clip, points);
}

/** The Volume lane under a sound opened by a double-click: a bar (volume at the playhead, keyframe there), then the graph. */
function gainRow(clip, k) {
  const line = make("div", "row gain-row");
  const lane = make("div", "lane");
  const box = make("div", "gain-box");
  box.style.left = `${clip.start * k}px`;
  box.style.width = `${clip.duration * k}px`;
  const head = make("div", "gain-head");
  const prev = make("button", "gain-step");
  prev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6" /></svg>';
  prev.title = "Previous keyframe";
  const diamond = make("button", "gain-diamond");
  diamond.id = "gain-key";
  diamond.innerHTML = '<i></i>';
  const next = make("button", "gain-step");
  next.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>';
  next.title = "Next keyframe";
  const field = make("input");
  field.id = "gain-value";
  field.type = "text";
  field.spellcheck = false;
  field.setAttribute("aria-label", "Volume at the playhead, in %");
  head.append(make("b", "", "Volume"), prev, diamond, next, field, make("span", "", "%"));
  const graph = make("div", "gain-graph");
  for (const v of [1, 0.5, 0]) {
    const rule = make("i", "gain-rule");
    rule.style.top = `${gainY(v)}%`;
    rule.dataset.label = v === 1 ? "100" : v === 0.5 ? "50" : "0";
    graph.append(rule);
  }
  const layer = gainLayer(clip, k, true);
  graph.append(layer);
  box.append(head, graph);
  lane.append(box);
  line.append(make("div", "name"), lane);

  const keys = () => gainOf(clip).filter((p) => !p.implicit);
  const here = () => time - clip.start;
  prev.onclick = () => {
    const p = keys().filter((p) => p.t < here() - 1e-4).at(-1);
    if (p) goTo(clip.start + p.t);
  };
  next.onclick = () => {
    const p = keys().find((p) => p.t > here() + 1e-4);
    if (p) goTo(clip.start + p.t);
  };
  diamond.onclick = () => {
    const t = toFrame(here());
    if (t < 0 || t > clip.duration + 1e-4) return say("Put the playhead on the clip first.", true);
    const points = gainOf(clip);
    const at = points.findIndex((p) => !p.implicit && Math.abs(p.t - t) < 0.5 / film.fps);
    gainPoint = null;
    if (at >= 0) return sendGain(clip, points.filter((_, n) => n !== at));
    setGainAt(clip, t, valueAt(points, t));
  };
  field.onkeydown = (e) => {
    if (e.key === "Escape") return (field.value = ""), field.blur();
    if (e.key !== "Enter") return;
    e.preventDefault();
    const v = Number(field.value.replace(",", ".").replace("%", "").trim());
    if (!Number.isFinite(v)) return say("Type a volume from 0 to 100.", true);
    const t = toFrame(here());
    if (t < 0 || t > clip.duration + 1e-4) return say("Put the playhead on the clip first.", true);
    field.blur();
    setGainAt(clip, t, clamp(v / 100, 0, 1));
  };
  graph.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const hit = gainHit(e, clip, layer);
    if (hit) return grabGain(e, clip, { ...hit, layer });
    // anywhere else: a keyframe where the press is, at the volume of that height
    e.preventDefault();
    const rect = layer.getBoundingClientRect();
    const t = toFrame(clamp((e.clientX - rect.left) / scale(), 0, clip.duration));
    const v = clamp(1 - ((100 * (e.clientY - rect.top)) / rect.height - 6) / 88, 0, 1);
    setGainAt(clip, t, Math.round(v * 100) / 100);
  }, true);
  graph.onpointermove = (e) => {
    if (gainDrag) return;
    const hit = gainHit(e, clip, layer);
    graph.style.cursor = hit?.i !== undefined ? "move" : hit ? "ns-resize" : "copy";
  };
  return line;
}

/** A keyframe at t (from the clip's start), or a new volume for the one already there. */
function setGainAt(clip, t, v) {
  const points = gainOf(clip).map(({ implicit, ...p }) => p);
  const at = points.findIndex((p) => Math.abs(p.t - t) < 0.5 / film.fps);
  if (at >= 0) points[at] = { ...points[at], v };
  else points.push({ t, v });
  points.sort((a, b) => a.t - b.t);
  gainPoint = { key: clip.key, i: points.findIndex((p) => Math.abs(p.t - t) < 0.5 / film.fps) };
  say(`${clip.id} · keyframe at ${timecode(clip.start + t)} · ${gainText(v)}`);
  sendGain(clip, points);
}

/** The Volume lane's bar follows the playhead: its volume there, and a full diamond on a keyframe. */
function drawGainHead() {
  const field = $("gain-value");
  if (!field) return;
  const clip = film.clips.find((c) => c.key === editing);
  if (!clip) return;
  const t = time - clip.start;
  const inside = t >= -1e-4 && t <= clip.duration + 1e-4;
  const points = gainOf(clip);
  const on = inside && points.some((p) => !p.implicit && Math.abs(p.t - t) < 0.5 / film.fps);
  $("gain-key").classList.toggle("on", on);
  $("gain-key").title = !inside ? "Put the playhead on the clip" : on ? "Remove the keyframe at the playhead" : "Add a keyframe at the playhead";
  field.disabled = !inside;
  if (document.activeElement !== field) field.value = inside ? String(Math.round(valueAt(points, t) * 100)) : "";
}

function dropGainPoint() {
  const clip = film.clips.find((c) => c.key === gainPoint?.key);
  if (!clip || editing !== clip.key) return false;
  const points = gainOf(clip);
  if (!points[gainPoint.i] || points[gainPoint.i].implicit) return false;
  sendGain(clip, points.filter((_, n) => n !== gainPoint.i));
  gainPoint = null;
  return true;
}

function drawBar(clip, k) {
  const bar = make("div", `bar ${clip.kind}`);
  bar.classList.toggle("on", selected.has(clip.key));
  bar.classList.toggle("editing", editing === clip.key);
  bar.classList.toggle("off", clip.hidden);
  bar.classList.toggle("locked", clip.locked);
  bar.classList.toggle("group", clip.group);
  bar.dataset.key = clip.key;
  bar.title = `${clip.id}\n${clip.src ?? ""}`;
  const wave = clip.kind === "audio" && waveOf(clip, k);
  if (wave) bar.append(wave);
  if (clip.sound) bar.append(gainLayer(clip, k));
  place(bar, clip, k);
  const width = clip.duration * k;
  bar.classList.toggle("narrow", width < 44);
  if (width >= 44) {
    const chip = make("button", "chip");
    chip.innerHTML = icon(clip.kind, "kind") + icon(clip.kind === "audio" ? (clip.hidden ? "muted" : "speaker") : "eye", "see");
    chip.title = clip.kind === "audio" ? "Mute or unmute this sound" : "Hide or show the shot";
    chip.onpointerdown = (e) => e.stopPropagation();
    chip.onclick = () => edit({ type: "hide", keys: [clip.key], hidden: !clip.hidden });
    bar.append(chip);
  }
  if (width >= 64) bar.append(make("span", "label-text", clip.id));
  const left = clip.start - (clip.missingHead ?? 0);
  for (const part of missingOf(clip)) {
    const miss = make("i", `miss ${part.edge}`);
    miss.style.left = `${(part.from - left) * k}px`;
    miss.style.width = `${(part.to - part.from) * k}px`;
    miss.title = `Missing material · ${(part.to - part.from).toFixed(2)} s`;
    miss.onpointerdown = (e) => {
      if (gripOf(e, bar) || e.button !== 0) return; // the edge still trims
      e.stopPropagation();
      e.preventDefault();
      showMiss(clip, part, miss);
    };
    bar.append(miss);
  }
  bar.onpointerdown = (e) => grab(e, clip.key);
  bar.onpointermove = (e) => {
    if (drag || clip.locked || e.target.closest(".chip")) return;
    bar.style.cursor = editing !== clip.key ? "default" : gripOf(e, bar) ? "ew-resize" : slippable(clip) ? "grab" : "default";
  };
  return bar;
}

function place(bar, clip, k) {
  const head = clip.missingHead ?? 0;
  bar.style.left = `${(clip.start - head) * k}px`;
  bar.style.width = `${(clip.duration + head + (clip.missingTail ?? 0)) * k}px`;
  for (const miss of bar.querySelectorAll(".miss")) miss.hidden = !!drag; // redrawn after the drag
  const wave = bar.querySelector(".wave"); // a trim uncovers or hides it, without moving it
  if (wave) wave.style.left = `${(drag?.grip ? Number(wave.dataset.start) - clip.start + head : head) * k}px`;
  const gain = bar.querySelector(".gain");
  if (gain) (gain.style.left = `${head * k}px`), (gain.hidden = !!drag?.grip);
}

/** The parts of a shot with no material: those the editor marked when the shot was stretched past it. */
function missingOf(clip) {
  const parts = [];
  if (clip.missingHead > 0) parts.push({ edge: "start", from: clip.start - clip.missingHead, to: clip.start, marked: true });
  // Only what the editor stretched is missing. A scene whose animation ends early still shows its last frame,
  // and often more (videos, CSS), so it is not marked.
  if (clip.missingTail > 0) parts.push({ edge: "end", from: endOf(clip), to: endOf(clip) + clip.missingTail, marked: true });
  return parts;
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
    tick.style.width = `${Math.min(step, film.duration - t) * k}px`;
    out.append(tick);
  }
  const mark = make("div", "head-mark");
  mark.id = "head-mark";
  out.append(mark);
  $("ruler").replaceChildren(out);
  drawWork();
  drawGhost();
}

function drawTime() {
  if (!film) return;
  const x = time * scale();
  $("playhead").style.left = `${NAMES + x}px`;
  if ($("head-mark")) $("head-mark").style.left = `${x}px`;
  $("timecode").textContent = timecode(time);
  drawGainHead();
  $("frames").textContent = `${pad(Math.round(time * film.fps), 5)} (${film.fps} fps)`;
  const clip = clipAt(time);
  drawWhere();
  $("clip-name").textContent = clip && !opened ? `Film · ${clip.id.toUpperCase()}` : "Film";
}

/** The picture on screen at `t`: the last one wins, as it is drawn on top. */
const clipAt = (t) =>
  openedClip() ??
  film.clips.filter((c) => c.kind !== "audio" && !c.fixed && !c.group && !c.hidden && t >= c.start - 1e-4 && t < endOf(c) - 1e-4).at(-1);

// ---- opening a shot on its own ----

function openShot(key) {
  const clip = film.clips.find((c) => c.key === key);
  if (!clip || clip.kind === "audio") return;
  if (playing) togglePlay();
  drag = null;
  newShot = null;
  opened = key;
  if (!tabs.includes(key)) tabs.push(key);
  selected = new Set([key]);
  showRange();
}

function closeShot() {
  if (!opened) return;
  if (playing) togglePlay();
  opened = null;
  showRange();
}

function closeTab(key) {
  tabs = tabs.filter((k) => k !== key);
  if (opened === key) closeShot();
  else drawTabs();
}

function drawTabs() {
  const tab = (name, on, open, close) => {
    const out = make("div", `comp${on ? " on" : ""}`);
    const label = make("button", "", name);
    label.onclick = open;
    out.append(label);
    if (close) {
      const cross = make("button", "close", "✕");
      cross.title = `Close ${name}`;
      cross.onclick = close;
      out.append(cross);
    }
    return out;
  };
  const shots = tabs.map((key) => film.clips.find((c) => c.key === key));
  $("tabs").replaceChildren(
    tab("Film", !opened, closeShot),
    ...shots.map((c) => tab(c.id, c.key === opened, () => c.key !== opened && openShot(c.key), () => closeTab(c.key))),
  );
}

function showRange() {
  aim = null;
  zoom = 0;
  $("zoom").value = 0;
  fillRange($("zoom"));
  seek(time);
  drawShotTab();
  drawTimeline();
  $("scroll").scrollLeft = range().from * scale();
}

function drawShotTab() {
  const clip = openedClip();
  $("shot-name").hidden = !clip;
  $("clip-name").hidden = !!clip;
  $("shot-name").textContent = clip ? clip.id.toUpperCase() : "";
  $("shot-name").title = clip?.src ?? "";
  drawTabs();
  drawSettings();
}

// ---- settings of the opened shot ----

let settings = {}; // file of a shot -> the settings it declares
let settingsDrawn = ""; // what the panel shows, so that it is only rebuilt when it changed
let unapplied = {}; // file of a shot -> the values moved in the panel, until Apply is pressed

function drawSettings() {
  const clip = openedClip();
  const scene = clip?.kind === "scene" ? clip : null;
  $("settings").hidden = !scene;
  if (!scene) return;
  const list = settings[scene.src] ?? [];
  drawApply();
  const shown = JSON.stringify([scene.key, list]);
  if (shown === settingsDrawn) return;
  settingsDrawn = shown;
  if (!list.length) {
    const askClaude = make("button", "", "Ask Claude for settings");
    askClaude.onclick = () => {
      $("chat-text").value = "Add settings to this shot to control ";
      $("chat-text").focus();
    };
    return $("settings-list").replaceChildren(make("p", "", "This shot has no settings yet."), askClaude);
  }
  const groups = new Map();
  for (const s of list) groups.set(s.group ?? "", [...(groups.get(s.group ?? "") ?? []), s]);
  const { scrollTop } = $("settings-list");
  $("settings-list").replaceChildren(
    ...[...groups].flatMap(([name, rows]) => [...(name ? [make("h3", "", name)] : []), ...rows.map((s) => settingRow(scene, s))]),
  );
  $("settings-list").scrollTop = scrollTop;
}

function settingRow(clip, s) {
  const row = make("label");
  const field = make(s.type === "enum" ? "select" : "input");
  const shown = s.type === "number" ? make("output") : null;
  const value = () => (s.type === "boolean" ? field.checked : s.type === "number" ? Number(field.value) : field.value);
  const show = () => shown && (shown.textContent = `${value()}${s.unit ? ` ${s.unit}` : ""}`);
  if (s.type === "enum")
    field.append(...(s.options ?? []).map((o) => new Option(o?.label ?? o?.value ?? o, o?.value ?? o)));
  else field.type = { number: "range", color: "color", boolean: "checkbox", string: "text" }[s.type];
  if (s.type === "number") {
    field.min = s.min ?? Math.min(0, s.default * 2);
    field.max = s.max ?? Math.max(1, s.default * 2);
    field.step = s.step ?? "any";
  }
  const current = unapplied[clip.src]?.[s.id] ?? s.default;
  if (s.type === "boolean") field.checked = current;
  else field.value = current;
  show();
  field.oninput = () => {
    show();
    const values = (unapplied[clip.src] ??= {});
    if (String(value()) === String(s.default)) delete values[s.id];
    else values[s.id] = value();
    drawApply();
  };
  field.onchange = () => field.blur(); // the arrow keys go back to the playhead
  row.append(make("span", "", s.label ?? s.id), ...(shown ? [shown] : []), field);
  return row;
}

function drawApply() {
  const src = openedClip()?.src;
  $("settings-apply").hidden = !settings[src]?.length;
  $("settings-apply").disabled = !Object.keys(unapplied[src] ?? {}).length;
}

$("settings-apply").onclick = () => {
  const clip = openedClip();
  const values = { ...unapplied[clip?.src] };
  if (!Object.keys(values).length) return;
  inOrder(async () => {
    const next = await ask("/api/settings", { key: clip.key, values });
    delete unapplied[clip.src];
    take(next);
  });
};

// The bars are redrawn on every press, so the browser's own double-click never reaches them.
let lastPress = { key: null, at: 0 };
function pressedTwice(key, e) {
  const twice = lastPress.key === key && e.timeStamp - lastPress.at < 350;
  lastPress = { key: twice ? null : key, at: e.timeStamp };
  return twice;
}

// ---- selecting, moving, trimming ----

let drag = null;
let editing = null; // the clip opened for trim and slip by a double-click: its ears trim, its middle slides the content

/** Double-click: the clip's ears trim it and its middle slides its content. A press anywhere else ends it. */
function editClip(key) {
  const group = film.clips.find((c) => c.key === key && c.group);
  if (group) return say(`${group.id} holds other clips: move it, or trim the clips inside it.`, true);
  editing = key;
  selected = new Set([key]);
  drawTimeline();
  drawWhere();
}
addEventListener(
  "pointerdown",
  (e) => {
    if (!editing || e.target.closest?.("#tl-menu, .gain-row")) return;
    const bar = e.target.closest?.(".bar");
    if (bar ? bar.dataset.key === editing : !e.target.closest?.("#rows")) return;
    editing = null;
    gainPoint = null;
    if (film) drawTimeline();
  },
  true, // before the bar's own press, so another clip just moves
);

addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !editing || menuOwner || e.target.matches?.("input, textarea")) return;
  editing = null;
  gainPoint = null;
  drawTimeline();
});

/** Nothing selected, nothing pointed at: the next message is about the whole video. */
function letGo() {
  aim = null;
  wide = true;
  selected.clear();
  drawTimeline();
  drawWhere();
}

function pick(key, e) {
  aim = null; // the picture frames what the timeline selects
  if (e.shiftKey || e.metaKey) selected.has(key) ? selected.delete(key) : selected.add(key);
  else if (!selected.has(key)) selected = new Set([key]);
  drawTimeline();
  drawWhere();
}

function gripOf(e, bar) {
  const box = bar.getBoundingClientRect();
  if (box.width < GRIP * 2.5) return null;
  if (e.clientX - box.left <= GRIP) return "start";
  if (box.right - e.clientX <= GRIP) return "end";
  return null;
}

/** A shot whose content can slide inside it: one with a source longer than what it shows. */
const slippable = (clip) => clip.kind !== "autre" && !!sourceRange(clip);

function grab(e, key) {
  if (e.button !== 0) return;
  e.preventDefault();
  if (pressedTwice(key, e)) return editClip(key);
  const clip = film.clips.find((c) => c.key === key);
  const grip = editing === key ? gripOf(e, e.currentTarget) : null;
  const wasSelected = selected.has(key);
  const adding = e.shiftKey || e.metaKey;
  pick(key, e);
  if (clip.locked) return say(`${clip.id} has a computed timing: it cannot be changed here.`, true);
  if (adding && !selected.has(key)) return;
  // In edit mode, the middle slides the content inside the shot (After Effects' slip): the shot stays where it is.
  const slip = editing === key && !grip && slippable(clip) ? sourceRange(clip) : null;
  const chosen = film.clips.filter((c) => selected.has(c.key));
  const moving = grip || slip ? [clip] : [...new Set(chosen.flatMap((c) => (c.group ? [c, ...heldBy(c)] : [c])))]; // a group takes along what it holds
  const still = film.clips.filter((c) => !moving.includes(c));
  for (const ghost of document.querySelectorAll(".ghost")) ghost.hidden = !grip && !(slip && ghost.dataset.key === key); // how far a trim or a slip can go
  if (slip) e.currentTarget.style.cursor = "grabbing";
  drag = {
    clip,
    grip,
    slip,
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
  const { clip, grip, slip, moving, points } = drag;
  const moved = dx / k;
  if (slip) {
    // The content follows the pointer; the shot's edges stay inside the material.
    const by = clamp(toFrame(moved), endOf(clip) - slip.end, clip.start - slip.start);
    drag.result = { type: "slip", key: clip.key, by };
    const ghost = document.querySelector(`.ghost[data-key="${CSS.escape(clip.key)}"]`);
    if (ghost) ghost.style.transform = `translateX(${by * k}px)`;
    if (playing) togglePlay();
    if (by !== drag.shown) slipPreview(clip, (drag.shown = by));
    say(`${clip.id} · content ${by >= 0 ? "+" : "−"}${Math.abs(by).toFixed(2)} s`);
  } else if (grip) {
    // The edges go past the material: what has none is marked missing, not refused. They stop at the neighbours.
    const head = clip.start - (clip.missingHead ?? 0);
    const tail = endOf(clip) + (clip.missingTail ?? 0);
    const from = grip === "start" ? head : tail;
    let to = snap(from + moved, points, k) ?? toFrame(from + moved);
    const frame = 1 / film.fps;
    const lane = film.clips.filter((c) => c !== clip && c.track === clip.track && (c.kind === "audio") === (clip.kind === "audio"));
    if (grip === "start") {
      const before = Math.max(0, ...lane.map((c) => endOf(c) + (c.missingTail ?? 0)).filter((t) => t <= head + 1e-6));
      to = clamp(to, before, endOf(clip) - frame);
    } else {
      const after = Math.min(Infinity, ...lane.map((c) => c.start - (c.missingHead ?? 0)).filter((t) => t >= tail - 1e-6));
      to = clamp(to, clip.start + frame, after);
    }
    drag.result = { type: "trim", key: clip.key, edge: grip, to };
    const shown = grip === "start" ? { start: to, duration: tail - to } : { start: head, duration: to - head };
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
    if (bar) place(bar, drag?.grip ? shown : { ...clip, ...shown }, k); // a trim shows the edge itself; a move keeps the missing parts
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
  if (drag?.slip) slipPreview(drag.clip, null);
  drag = null;
  say("");
  drawTimeline();
}

// ⌘C keeps the selected clips; ⌘V puts copies of them at the playhead, on free tracks when theirs are taken.
let copied = [];
function copyClips() {
  copied = [...selected];
  say(`Copied ${copied.length} clip${copied.length > 1 ? "s" : ""}`);
}
const pasteClips = () => edit({ type: "paste", keys: copied.filter((k) => film.clips.some((c) => c.key === k)), at: time });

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
const ASSET = "application/x-hf-asset"; // a file dragged from the Media panel
const hasAsset = (e) => e.dataTransfer?.types.includes(ASSET);
let draggedAsset = null; // the kind of the file dragged from the Media drawer: the browser hides the data until the drop

/** "sound" or "picture", from what is dragged. Null when the browser does not say. */
function dropKind(e) {
  if (hasAsset(e)) return draggedAsset === "audio" ? "sound" : "picture";
  const type = [...(e.dataTransfer?.items ?? [])].find((item) => item.kind === "file")?.type ?? "";
  return type.startsWith("audio/") ? "sound" : /^(video|image)\//.test(type) ? "picture" : null;
}

/** The track a file lands on: sounds among the sounds, pictures among the pictures, a new one when it is taken. */
function landingRow(kind, { at, track }) {
  const lines = $("rows").querySelectorAll(".row:not(.gain-row)"); // without the Volume lane
  const rows = rowsOf().map((row, i) => ({ ...row, el: lines[i] }));
  const free = (row) => !row.clips.some((c) => at >= c.start - 1e-4 && at < endOf(c) - 1e-4);
  const origin = $("sheet").getBoundingClientRect().top;
  const box = (row) => {
    const { top, height } = row.el.getBoundingClientRect();
    return { top: top - origin, height };
  };
  if (kind === "sound") {
    const lanes = rows.filter((row) => row.sound);
    const row = lanes.find((r) => String(r.track) === track && free(r)) ?? lanes.find(free);
    if (row) return box(row);
    const last = rows.at(-1);
    return last ? { top: box(last).top + box(last).height + 4, height: 44 } : null;
  }
  const lanes = rows.filter((row) => !row.sound);
  if (!lanes.length) return null;
  const covered = lanes.findIndex((row) => !free(row)); // the highest shot there: the file goes just above it
  if (covered < 0) return box(lanes.at(-1));
  return covered > 0 ? box(lanes[covered - 1]) : { top: box(lanes[0]).top - 5, height: 10 };
}

const showLanding = (spot, kind = null) => {
  const line = $("drop-line");
  line.hidden = !spot;
  if (!spot) return;
  const row = kind && landingRow(kind, spot);
  line.classList.toggle("track", !!row);
  line.classList.toggle("sound", kind === "sound");
  line.style.left = `${NAMES + spot.at * scale()}px`;
  line.style.top = row ? `${row.top}px` : "";
  line.style.height = row ? `${row.height}px` : "";
};

// Caught everywhere: a file dropped beside the timeline would otherwise replace the editor.
addEventListener("dragover", (e) => {
  if (!hasFiles(e) && !hasAsset(e)) return;
  e.preventDefault();
  if (!$("nv-back").hidden) return void (e.dataTransfer.dropEffect = "none"); // the New video pop-in covers the film
  const spot = landing(e);
  e.dataTransfer.dropEffect = spot ? "copy" : "none";
  const kind = dropKind(e);
  showLanding(spot, kind);
  say(spot ? `Add ${kind ? `${kind} ` : ""}at ${timecode(spot.at)}` : "Drop the file on the timeline.");
});
addEventListener("dragleave", (e) => {
  if (e.relatedTarget) return;
  showLanding(null);
  say("");
});
addEventListener("drop", (e) => {
  if (!hasFiles(e) && !hasAsset(e)) return;
  e.preventDefault();
  if (!$("nv-back").hidden) return; // never into the film under the New video pop-in
  showLanding(null);
  const spot = landing(e);
  if (spot && hasAsset(e)) placeAsset(e.dataTransfer.getData(ASSET), spot);
  else if (spot) addFiles([...e.dataTransfer.files], spot);
});

/** Several files land one after the other, the sounds on their side and the pictures on theirs. */
const addFiles = (files, { at, track }) =>
  inOrder(async () => {
    const added = [];
    const starts = { sound: at, picture: at };
    for (const file of files) {
      say(`Adding ${file.name}…`);
      const where = new URLSearchParams({ name: file.name, at: starts[sideOf(file)], ...(track !== null && { track }) });
      const res = await fetch(`/api/add?${where}`, { method: "POST", body: file });
      const next = await res.json();
      if (!res.ok) throw new Error(next.error);
      added.push(...next.created);
      selected = new Set(added);
      take(next);
      starts[sideOf(file)] = endOf(film.clips.find((c) => c.key === next.created[0]));
    }
    say("");
  });
const sideOf = (file) => (file.type.startsWith("audio/") || /\.(mp3|wav|m4a|aac|flac|ogg)$/i.test(file.name) ? "sound" : "picture");

// ---- media panel ----
// Every file in the film's assets/. A picture, video or sound is dragged from here onto the timeline.

let mediaOpen = false; // the Media drawer, risen from the bottom over the picture
let assets = [];
const assetUrl = (src) => `/media/${src.split("/").map(encodeURIComponent).join("/")}`;
const ASSET_ICONS = {
  audio: "M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  file: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6",
};
const assetIcon = (d) => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
};
const lengthText = (t) => (t >= 60 ? `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, "0")}` : `${t.toFixed(1)} s`);

let assetKind = "all"; // the tab of the Media panel

function showMedia(open) {
  mediaOpen = open;
  $("media").classList.toggle("open", open);
  $("media").setAttribute("aria-hidden", String(!open));
  $("media-toggle").classList.toggle("on", open);
  $("media-toggle").setAttribute("aria-expanded", String(open));
  if (open) loadAssets();
}
$("media-toggle").onclick = () => showMedia(!mediaOpen);

// The left bar: Agent is the panel beside it; Media rises over the picture, and Agent brings the panel back.
$("agent-btn").onclick = () => showMedia(false);
$("media-close").onclick = () => showMedia(false);
addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || !mediaOpen) return;
    e.stopPropagation();
    showMedia(false);
  },
  true,
);
for (const b of $("media-kinds").querySelectorAll("button"))
  b.onclick = () => {
    assetKind = b.value;
    $("media-list").scrollTop = 0;
    drawAssets();
  };

const loadAssets = () =>
  app.open &&
  inOrder(async () => {
    assets = (await ask("/api/media")).media;
    drawAssets();
  });

// A thumbnail loads its picture only once it scrolls into view: a film can hold a thousand files.
const thumbs = new IntersectionObserver(
  (seen) => {
    for (const { isIntersecting, target } of seen) {
      if (!isIntersecting) continue;
      thumbs.unobserve(target);
      target.load?.();
    }
  },
  { root: $("media-list"), rootMargin: "300px" },
);

function assetCard(a) {
  const card = make("div", `asset ${a.kind === "file" ? "file" : ""} ${a.used ? "" : "unused"}`);
  card.title = a.used ? a.src : `${a.src}\nNot used in the film`;
  const thumb = make("span", "thumb");
  const length = make("span", "length");
  if (a.kind === "image" || a.kind === "video") {
    thumb.load = () => {
      const pic = make(a.kind === "image" ? "img" : "video");
      if (a.kind === "video") {
        pic.muted = true;
        pic.preload = "metadata";
        pic.onloadedmetadata = () => (length.textContent = lengthText(pic.duration));
      }
      pic.src = assetUrl(a.src) + (a.kind === "video" ? "#t=0.5" : "");
      thumb.prepend(pic);
    };
    thumbs.observe(thumb);
  } else if (a.kind === "audio") {
    thumb.append(assetIcon(ASSET_ICONS.audio));
    thumb.load = () => {
      const sound = make("audio");
      sound.preload = "metadata";
      sound.onloadedmetadata = () => (length.textContent = lengthText(sound.duration));
      sound.src = assetUrl(a.src);
    };
    thumbs.observe(thumb);
  } else thumb.append(assetIcon(ASSET_ICONS.file));
  if (!a.used && a.kind !== "file") thumb.append(make("span", "tag", "UNUSED"));
  thumb.append(length);
  card.append(thumb, make("span", "label", a.src.split("/").at(-1)));
  if (a.kind !== "file") {
    card.draggable = true;
    card.ondragstart = (e) => {
      e.dataTransfer.setData(ASSET, a.src);
      draggedAsset = a.kind;
      e.dataTransfer.effectAllowed = "copy";
    };
  }
  return card;
}

function drawAssets() {
  for (const b of $("media-kinds").querySelectorAll("button")) {
    const count = b.value === "all" ? assets.length : assets.filter((a) => a.kind === b.value).length;
    b.classList.toggle("on", b.value === assetKind);
    const label = { all: "All", video: "Video", image: "Images", audio: "Sound", file: "Other" }[b.value];
    b.replaceChildren(label, make("small", "", count ? String(count) : ""));
  }
  const shown = assets.filter((a) => assetKind === "all" || a.kind === assetKind);
  thumbs.disconnect();
  if (!shown.length)
    return $("media-list").replaceChildren(make("p", "empty", assets.length ? "Nothing of this kind." : "No media yet. Drop files here."));
  const folders = new Map();
  for (const a of shown) {
    const here = a.src.split("/").slice(1, -1).join("/") || "assets";
    if (!folders.has(here)) folders.set(here, []);
    folders.get(here).push(a);
  }
  $("media-list").replaceChildren(
    ...[...folders].flatMap(([name, list]) => {
      const head = make("div", "media-folder");
      head.append(make("b", "", name), make("small", "", String(list.length)));
      const grid = make("div", "media-grid");
      grid.append(...list.map(assetCard));
      return [head, grid];
    }),
  );
}

const placeAsset = (src, { at, track }) =>
  inOrder(async () => {
    say(`Adding ${src.split("/").at(-1)}…`);
    const next = await ask("/api/place", { src, at, track });
    if (next.created.length) selected = new Set(next.created);
    take(next);
    say("");
    loadAssets();
  });

/** Files dropped on the panel are copied into the film's assets/ajouts, without going on the timeline. */
const keepFiles = (files) =>
  inOrder(async () => {
    for (const file of files) {
      say(`Adding ${file.name}…`);
      const res = await fetch(`/api/add?${new URLSearchParams({ name: file.name, keep: "1" })}`, { method: "POST", body: file });
      if (!res.ok) throw new Error((await res.json()).error);
    }
    say("");
    loadAssets();
  });
$("media-files").onchange = () => (keepFiles([...$("media-files").files]), ($("media-files").value = ""));
for (const type of ["dragenter", "dragover"])
  $("media").addEventListener(type, (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    $("media").classList.add("over");
  });
$("media").addEventListener("dragleave", (e) => {
  if (!$("media").contains(e.relatedTarget)) $("media").classList.remove("over");
});
$("media").addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  $("media").classList.remove("over");
  keepFiles([...e.dataTransfer.files]);
});

// ---- scrubbing, zoom, layout ----

let scrubbing = false;
/** The person moves the playhead: the next message is about that moment. */
function goTo(t) {
  wide = false;
  seek(t);
}
const scrub = (e) => goTo((e.clientX - $("ruler").getBoundingClientRect().left) / scale());

$("scroll").addEventListener("pointerdown", (e) => {
  if (film && ["scroll", "sheet", "rows"].includes(e.target.id)) letGo(); // the empty space under the tracks
});
// So does a click on any empty part of the bars and of the Agent panel.
const EMPTY_PARTS = "body > header, #rail, #side-head, #side-title, #tasks, #tasks > p, #viewer-head, #transport, #tl-head, #tabs, #status, #tl-foot, #tl-foot .keys";
addEventListener("pointerdown", (e) => {
  if (film && !e.button && $("home").hidden && e.target.matches?.(EMPTY_PARTS)) letGo();
});
// A press on the ruler lets go of the selection (not of a clip open for editing): the next message is about that frame.
$("ruler").onpointerdown = (e) => {
  if (!film || e.button !== 0) return;
  if (!editing && (selected.size || aim)) {
    aim = null;
    selected.clear();
    drawTimeline();
  }
  scrubbing = true;
  scrub(e);
  drawWhere();
};

// A drag from an empty spot of the timeline draws a rectangle: it selects every clip it touches.
// ⇧ or ⌘ adds them to what is already selected. A press without a drag keeps its own meaning.
let lasso = null; // { x, y, left, top, kept, before, on }: x and y in the sheet, so a scroll moves the start with the clips
$("scroll").addEventListener(
  "pointerdown",
  (e) => {
    lasso = null;
    if (!film || e.button || !(["scroll", "sheet", "rows"].includes(e.target.id) || e.target.matches(".lane, .row"))) return;
    const view = $("scroll").getBoundingClientRect();
    if (e.clientX - view.left >= $("scroll").clientWidth || e.clientY - view.top >= $("scroll").clientHeight) return; // a scroll bar
    const sheet = $("sheet").getBoundingClientRect();
    const before = new Set(selected); // read before the press lets go of it
    lasso = { x: e.clientX - sheet.left, y: e.clientY - sheet.top, left: e.clientX, top: e.clientY, before, kept: e.shiftKey || e.metaKey ? before : new Set(), on: false };
  },
  { capture: true },
);

function lassoTo(e) {
  if (!lasso.on) {
    if (Math.hypot(e.clientX - lasso.left, e.clientY - lasso.top) < 4) return;
    lasso.on = true;
    pressed = null; // no new shot at the release
    hideHint();
  }
  const scroll = $("scroll");
  const view = scroll.getBoundingClientRect();
  const past = (at, from, to) => (at < from ? at - from : at > to ? at - to : 0);
  scroll.scrollLeft += past(e.clientX, view.left + NAMES, view.right - 24);
  scroll.scrollTop += past(e.clientY, view.top + 62, view.bottom - 12);
  const sheet = $("sheet").getBoundingClientRect();
  const x = clamp(e.clientX - sheet.left, NAMES, sheet.width);
  const y = clamp(e.clientY - sheet.top, 0, sheet.height);
  const box = { left: Math.min(x, lasso.x), top: Math.min(y, lasso.y), right: Math.max(x, lasso.x), bottom: Math.max(y, lasso.y) };
  const el = $("lasso");
  el.hidden = false;
  Object.assign(el.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px` });
  const next = new Set(lasso.kept);
  for (const bar of document.querySelectorAll("#rows .bar")) {
    const r = bar.getBoundingClientRect();
    if (r.left - sheet.left < box.right && r.right - sheet.left > box.left && r.top - sheet.top < box.bottom && r.bottom - sheet.top > box.top)
      next.add(bar.dataset.key);
  }
  lassoSelect(next);
}

function lassoSelect(next) {
  if (next.size === selected.size && [...next].every((key) => selected.has(key))) return;
  aim = null;
  selected = next;
  drawTimeline();
  drawWhere();
}

function endLasso(keep = true) {
  if (lasso?.on && !keep) lassoSelect(lasso.before);
  lasso = null;
  $("lasso").hidden = true;
}
addEventListener("pointercancel", () => endLasso());

let resizing = null;
$("splitter").onpointerdown = (e) => (resizing = { y: e.clientY, height: $("timeline").offsetHeight });

addEventListener("pointermove", (e) => {
  if (workDrag) workTo(e);
  else if (scrubbing) scrub(e);
  else if (drag) dragTo(e);
  else if (gainDrag) gainTo(e);
  else if (lasso) lassoTo(e);
  else if (resizing) {
    $("timeline").style.height = `${clamp(resizing.height + resizing.y - e.clientY, 160, innerHeight - 180)}px`;
    fitStage();
  }
});
addEventListener("pointerup", () => {
  if (drag) drop();
  if (gainDrag) gainDrop();
  endLasso();
  scrubbing = false;
  workDrag = null;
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
  fillRange($("zoom"));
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

// ---- Claude ----

let newShot = null; // where the next message asks for a new shot, after a click on "+"

function where() {
  const target = aim && { selector: aim.selector, tag: aim.tag, text: aim.text, html: aim.html, src: aim.src };
  return { opened, time, key: aim?.key ?? clipAt(time)?.key ?? null, selected: [...selected], target };
}

const isWhole = () => wide && !aim && !selected.size;

/** The field below says plainly what a message will be about: a thing clicked in the picture, the shots
 *  selected, the moment the playhead was put on, or the whole video. */
function drawWhere() {
  const names = film.clips.filter((c) => selected.has(c.key)).map((c) => c.id.toUpperCase());
  const owner = aim && film.clips.find((c) => c.key === aim.key);
  if (aim && !owner) aim = null;
  const under = clipAt(time)?.id.toUpperCase();
  let where;
  let ask;
  if (aim) {
    where = `${aim.label} in ${owner.id.toUpperCase()}`;
    ask = `Ask to change ${aim.label} in ${owner.id.toUpperCase()}…`;
  } else if (names.length) {
    const shots = names.length > 3 ? `${names.length} shots` : names.join(", ");
    where = shots;
    ask = `Ask to change ${shots}…`;
  } else if (wide) {
    where = opened ? `Whole shot ${openedClip().id.toUpperCase()}` : "Whole video";
    ask = opened ? "Ask for a change to this shot…" : "Ask for a change to the whole video…";
  } else {
    where = `At ${timecode(time)}${under ? ` · on ${under}` : ""}`;
    ask = `Ask for a change at ${timecode(time)}…`;
  }
  $("chat-where").textContent = where;
  $("chat-text").placeholder = ask;
}
const ICON_SEND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6" /></svg>';

// ---- tasks: one card per request, like an inbox ----

const TASK_ICONS = {
  done: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>',
  failed: '<svg viewBox="0 0 24 24"><path d="M12 7v6m0 4h.01" /></svg>',
  stopped: '<svg viewBox="0 0 24 24"><path d="M9 6v12M15 6v12" /></svg>',
  queued: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /><path d="M12 8v4l2.5 2" /></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18" /></svg>',
  fold: '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6" /></svg>',
};
const GROUPS = [
  ["running", "Running", (t) => ["running", "queued"].includes(t.status)],
  ["needs", "Needs you", (t) => ["needs", "stopped", "held"].includes(t.status)],
  ["done", "Done", (t) => ["done", "failed"].includes(t.status)],
];
const openTasks = new Set();
const foldedGroups = new Set(JSON.parse(localStorage.getItem("folded-groups") ?? "[]"));
let lastStatus = new Map();

const runningTasks = () => (chat.tasks ?? []).filter((t) => t.status === "running");
const stepOf = (task) => (task?.messages.at(-1)?.role === "step" ? task.messages.at(-1).text : "");
const lastSaid = (task) => task.messages.filter((m) => m.role === "claude" && m.text.trim()).at(-1)?.text.trim() ?? "";
function ago(at) {
  const s = Math.max(0, (Date.now() - at) / 1000);
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;
}

/** Why a task has not started. */
function waitsFor(task) {
  if (task.timing) return "Waiting to update the timeline";
  if (task.lock === "index.html") return "Waiting for the other tasks";
  const busy = chat.tasks.filter((t) => t !== task && ["running", "held", "queued"].includes(t.status) && t.at <= task.at);
  if (busy.some((t) => t.lock === task.lock)) return "Waiting for this shot's other task";
  return busy.some((t) => t.lock === "index.html") ? "Waiting for a timeline update" : "Waiting for a free Claude";
}

function drawTask(task) {
  const open = openTasks.has(task.id);
  const past = task.status === "done" || task.status === "failed";
  const li = make("li", `task st-${task.status}${open ? " open" : ""}${past && !open ? " line" : ""}${task.status === "queued" && task.timing ? " shot-done" : ""}`); // history: one line until opened
  li.dataset.id = task.id;
  const head = make("div", "task-head");
  const iconBox = make("span", "task-icon");
  if (task.status === "running") iconBox.append(make("i", "spin"));
  else if (task.status === "needs") iconBox.append(make("i"));
  else iconBox.innerHTML = TASK_ICONS[task.status === "held" ? "stopped" : task.status === "queued" && task.timing ? "done" : task.status] ?? "";
  const main = make("div", "task-main");
  const title = make("b", "", task.about);
  const when = make("small");
  if (task.status === "running") (when.className = "elapsed"), (when.dataset.since = task.started);
  else if (task.status === "held") when.textContent = "paused";
  else when.textContent = task.status === "queued" ? (task.timing ? "shot done" : "waiting") : ago(task.ended ?? task.at);
  title.append(when);
  const asked = task.messages.find((m) => m.role === "user")?.text ?? "";
  main.append(title, make("span", "task-req", asked));
  const said = lastSaid(task);
  const sub =
    task.status === "running" ? stepOf(task) || "Starting…"
    : task.status === "held" ? `Paused${stepOf(task) ? ` · ${stepOf(task)}` : ""}`
    : task.status === "queued" ? waitsFor(task)
    : task.breach && task.status !== "stopped" ? (task.breach === "several" ? "One of the last Claudes changed files outside its shot: check the film" : "Also changed files outside its shot: check the film")
    : task.status === "needs" ? said.split("\n").at(-1)
    : task.status === "failed" ? task.messages.filter((m) => m.role === "error").at(-1)?.text ?? "Failed"
    : task.status === "stopped" ? "Stopped · Resume it, or delete it"
    : open ? "" : said.split("\n")[0];
  if (sub) main.append(make("span", "task-sub", sub));
  const tools = make("div", "task-tools");
  const del = make("button", "del");
  del.title = task.status === "running" ? "Stop and delete" : "Delete";
  del.innerHTML = TASK_ICONS.close;
  del.onclick = (e) => (e.stopPropagation(), chatDo("task-delete", { id: task.id }));
  const fold = make("button", "fold");
  fold.title = open ? "Fold" : "Open";
  fold.innerHTML = TASK_ICONS.fold;
  tools.append(del, fold);
  head.append(iconBox, main, tools);
  head.onclick = () => {
    open ? openTasks.delete(task.id) : openTasks.add(task.id);
    const clip = film?.clips.find((c) => c.key === task.key);
    if (clip && !open) (selected = new Set([clip.key])), drawTimeline();
    drawChat();
  };
  li.append(head);
  if (!open) return li;

  const body = make("div", "task-body");
  let steps = [];
  const flush = () => {
    if (!steps.length) return;
    const d = make("details");
    d.append(make("summary", "", `${steps.length} step${steps.length > 1 ? "s" : ""}`), ...steps.map((t) => make("div", "", t)));
    body.append(d);
    steps = [];
  };
  task.messages.forEach((m, n) => {
    if (n === 0 && m.role === "user") return; // already the card's title line
    if (m.role === "step") return steps.push(m.text);
    flush();
    if (m.text.trim()) body.append(make("p", m.role, m.text.trim()));
  });
  if (task.status !== "running") flush();
  else steps = [];
  const actions = make("div", "task-actions");
  if (task.status === "running" || task.status === "held") {
    const held = task.status === "held";
    const hold = make("button", held ? "go" : "", held ? "Resume" : "Pause");
    hold.onclick = () => chatDo(held ? "task-resume" : "task-pause", { id: task.id });
    const stop = make("button", "stop", "Stop");
    stop.onclick = () => chatDo("chat-stop", { id: task.id });
    actions.append(hold, stop);
  } else if (task.status !== "queued") {
    if (task.status === "stopped") {
      const resume = make("button", "go", "Resume");
      resume.onclick = () => chatDo("chat-resume", { ...where(), task: task.id });
      actions.append(resume);
    }
    const reply = make("input");
    reply.placeholder = task.status === "needs" ? "Answer Claude…" : "Ask a follow-up…";
    reply.dataset.reply = task.id;
    // Files go with the answer too: pasted, dropped on the card's field, or chosen with the paper clip.
    const files = replyFiles.get(task.id) ?? [];
    const media = make("ul", "reply-media");
    const drawMedia = () => {
      media.replaceChildren(...fileThumbs(files, drawMedia));
      if (!files.length) replyFiles.delete(task.id);
    };
    const addFiles = (list) => {
      files.push(...list.map((file) => ({ file, url: URL.createObjectURL(file) })));
      replyFiles.set(task.id, files);
      drawMedia();
      reply.focus();
    };
    drawMedia();
    reply.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key !== "Enter" || e.isComposing) return;
      if (!reply.value.trim()) return files.length ? say("Write what to do with these files, then send.", true) : undefined;
      const text = reply.value;
      const sent = files.splice(0);
      reply.value = "";
      replies.delete(task.id);
      replyFiles.delete(task.id);
      drawMedia();
      inOrder(async () => {
        try {
          if (sent.length) say("Adding the files…");
          const paths = await uploadAll(sent);
          if (sent.length) say("");
          chat = (await ask("/api/chat", { ...where(), key: task.key, whole: task.about === "Whole video" && isWhole(), text, task: task.id, media: paths })).chat;
        } catch (error) {
          replies.set(task.id, replies.get(task.id) || text); // nothing typed or attached is lost
          replyFiles.set(task.id, [...sent, ...(replyFiles.get(task.id) ?? [])]);
          drawChat();
          throw error;
        }
        for (const f of sent) URL.revokeObjectURL(f.url);
        drawChat();
      });
    };
    reply.oninput = () => replies.set(task.id, reply.value);
    reply.addEventListener("paste", (e) => {
      const pasted = pastedFiles(e);
      if (!pasted.length) return;
      e.preventDefault();
      addFiles(pasted);
    });
    const picker = Object.assign(make("input"), { type: "file", multiple: true, hidden: true });
    picker.onchange = () => (addFiles([...picker.files]), (picker.value = ""));
    const clip = make("button", "reply-attach");
    clip.title = "Attach images, videos or sounds";
    clip.setAttribute("aria-label", "Attach files");
    clip.innerHTML = $("chat-attach").innerHTML;
    clip.onclick = () => picker.click();
    const field = make("div", "reply-field");
    field.append(reply, clip, picker);
    for (const type of ["dragenter", "dragover"])
      field.addEventListener(type, (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        field.classList.add("over");
      });
    field.addEventListener("dragleave", (e) => field.contains(e.relatedTarget) || field.classList.remove("over"));
    field.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      field.classList.remove("over");
      addFiles([...e.dataTransfer.files]);
    });
    actions.prepend(field);
    body.append(media);
  }
  if (actions.children.length) body.append(actions);
  li.append(body);
  return li;
}
const replies = new Map(); // what was typed in each card, kept across redraws
const replyFiles = new Map(); // the files attached in each card, kept across redraws: { file, url }

/** A short bip, for a Claude that has finished while the person is in another window. */
let sound = null;
function bip() {
  sound ??= new AudioContext();
  sound.resume();
  const t = sound.currentTime;
  for (const [at, freq] of [[0, 880], [0.12, 1320]]) {
    const osc = sound.createOscillator();
    const gain = sound.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t + at);
    gain.gain.exponentialRampToValueAtTime(0.15, t + at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.1);
    osc.connect(gain).connect(sound.destination);
    osc.start(t + at);
    osc.stop(t + at + 0.11);
  }
}
const WORKING = ["running", "held", "queued"];

function drawChat() {
  const tasks = chat.tasks ?? [];
  drawTransitions();
  // A task that was working and has finished (done, needs the person, or failed) bips once.
  if (tasks.some((t) => WORKING.includes(lastStatus.get(t.id)) && ["done", "needs", "failed"].includes(t.status))) bip();
  // A task that now waits for the person opens by itself; one that starts stays folded until clicked.
  for (const t of tasks) if (lastStatus.get(t.id) !== t.status && ["needs", "stopped"].includes(t.status)) openTasks.add(t.id);
  for (const t of tasks) if (lastStatus.get(t.id) === "running" && t.status === "done") openTasks.delete(t.id);
  lastStatus = new Map(tasks.map((t) => [t.id, t.status]));

  const focused = document.activeElement?.dataset?.reply;
  const caret = focused && document.activeElement.selectionStart;
  const list = $("tasks");
  const keep = list.scrollTop;
  const groups = GROUPS.map(([id, label, test]) => {
    const mine = tasks.filter(test).sort((a, b) =>
      id === "running" ? (a.status === "running" ? -1 : b.status === "running" ? 1 : a.at - b.at) : (b.ended ?? b.at) - (a.ended ?? a.at),
    );
    if (!mine.length) return null;
    const box = make("section", `group ${id}${foldedGroups.has(id) ? " folded" : ""}`);
    const head = make("button");
    head.innerHTML = TASK_ICONS.fold;
    head.append(label, make("span", "", String(mine.length)));
    head.onclick = () => {
      foldedGroups.has(id) ? foldedGroups.delete(id) : foldedGroups.add(id);
      localStorage.setItem("folded-groups", JSON.stringify([...foldedGroups]));
      drawChat();
    };
    const ol = make("ol");
    ol.append(...mine.map(drawTask));
    box.append(head, ol);
    return box;
  }).filter(Boolean);
  list.replaceChildren(
    ...(groups.length ? groups : [make("p", "empty", "No task yet. Click an empty spot of the timeline to create a shot, or ask below.")]),
  );
  list.scrollTop = keep;
  for (const input of list.querySelectorAll("[data-reply]")) input.value = replies.get(input.dataset.reply) ?? "";
  if (focused) {
    const input = list.querySelector(`[data-reply="${focused}"]`);
    input?.focus();
    input?.setSelectionRange(caret, caret);
  }
  const waiting = tasks.filter((t) => t.status === "needs" || t.status === "stopped").length;
  $("tasks-count").textContent = waiting || "";
  $("tasks-count").classList.toggle("hot", waiting > 0);
  $("tasks-count").title = waiting ? `${waiting} task${waiting > 1 ? "s" : ""} need${waiting > 1 ? "" : "s"} you` : "";

  const working = chat.status === "working";
  const busy = runningTasks();
  const step = busy.length === 1 ? stepOf(busy[0]) : "";
  document.body.classList.toggle("claude", working);
  const held = chat.status === "held";
  $("hand").hidden = chat.status === "idle";
  $("hand-text").textContent = busy.length > 1 ? `${busy.length} Claudes are working` : working ? `Claude is working on ${busy[0].lock === "index.html" ? "the film" : "one shot"}${step ? ` · ${step}` : ""}` : held ? "Claude is paused" : "You are in control";
  $("hand-button").textContent = working ? "Take control" : held ? "Resume" : "Hand back to Claude";
  $("hand-leave").hidden = working;
  $("hand-time").hidden = busy.length !== 1;
  $("hand-time").dataset.since = busy[0]?.started ?? "";
  drawElapsed();
  if (film) drawWhere();
  if (ghost?.asked && !["running", "held", "queued"].includes(tasks.find((t) => t.id === ghost.task)?.status)) ghost = null; // the real shot is on the timeline
  drawGhost();
}

/** Claude cannot say how much is left, so the editor shows that it is alive and for how long. */
function drawElapsed() {
  for (const el of document.querySelectorAll(".elapsed[data-since]")) {
    const s = Math.max(0, Math.floor((Date.now() - Number(el.dataset.since)) / 1000));
    el.textContent = `${Math.floor(s / 60)}:${pad(s % 60)}`;
  }
}
setInterval(drawElapsed, 1000);

const chatDo = (path, body = {}) =>
  inOrder(async () => {
    chat = (await ask(`/api/${path}`, body)).chat;
    drawChat();
  });

/** What a message from the field below is about, as the card names it. */
function aboutHere() {
  const owner = aim && film.clips.find((c) => c.key === aim.key);
  if (owner) return `${aim.label} · ${owner.id.toUpperCase()}`;
  const names = film.clips.filter((c) => selected.has(c.key)).map((c) => c.id.toUpperCase());
  if (names.length) return names.length > 3 ? `${names.length} shots` : names.join(", ");
  if (wide) return opened ? openedClip().id.toUpperCase() : "Whole video";
  return `${clipAt(time)?.id.toUpperCase() ?? "Film"} · ${timecode(time)}`;
}

let chatFiles = []; // the files that go with the next message: { file, url }

const drawChatMedia = () => $("chat-media").replaceChildren(...fileThumbs(chatFiles, drawChatMedia));

function addChatFiles(files) {
  for (const file of files) chatFiles.push({ file, url: URL.createObjectURL(file) });
  drawChatMedia();
  $("chat-text").focus();
}

// The microphone: the browser's own speech recognition writes what is said in the message box. Unlike macOS dictation,
// it does not lower the other sounds of the Mac. Chrome sends the voice to Google to transcribe it.
const Listen = window.SpeechRecognition ?? window.webkitSpeechRecognition;
let mic = null;
function stopMic() {
  mic?.stop();
}
function startMic() {
  const field = $("chat-text");
  const before = field.value && !/\s$/.test(field.value) ? `${field.value} ` : field.value;
  mic = new Listen();
  mic.lang = "fr-FR";
  mic.continuous = true;
  mic.interimResults = true;
  mic.onresult = (e) => {
    const said = [...e.results].map((r) => r[0].transcript).join("");
    field.value = before + said.trimStart();
  };
  mic.onerror = (e) => {
    if (e.error === "no-speech" || e.error === "aborted") return;
    say(
      e.error === "not-allowed" || e.error === "service-not-allowed" ? "The microphone is not allowed: allow it for this page in the browser."
      : e.error === "network" ? "This browser cannot transcribe speech. Try Chrome."
      : `Dictation stopped: ${e.error}`,
      true,
    );
  };
  mic.onend = () => {
    mic = null;
    $("chat-mic").classList.remove("on");
    $("chat-mic").title = "Dictate";
  };
  mic.start();
  $("chat-mic").classList.add("on");
  $("chat-mic").title = "Stop dictating";
  field.focus();
}
$("chat-mic").hidden = !Listen;
$("chat-mic").onclick = () => (mic ? stopMic() : startMic());

function sendChat() {
  if (mic) (mic.onresult = null), mic.abort(); // nothing more is written in the box once it is sent
  const text = $("chat-text").value;
  if (!film) return;
  if (!text.trim()) return chatFiles.length ? say("Write what to do with these files, then send.", true) : undefined;
  if (playing) togglePlay();
  // Taken now: the person may select something else while the files are copied.
  const files = chatFiles;
  const sentAim = aim;
  const message = { ...where(), whole: isWhole(), text, about: aboutHere() };
  $("chat-text").value = "";
  chatFiles = [];
  drawChatMedia();
  inOrder(async () => {
    try {
      if (files.length) say("Adding the files…");
      const media = await uploadAll(files);
      if (files.length) say("");
      chat = (await ask("/api/chat", { ...message, media })).chat;
    } catch (error) {
      $("chat-text").value ||= text; // nothing typed is lost
      chatFiles = [...files, ...chatFiles];
      drawChatMedia();
      throw error;
    }
    for (const f of files) URL.revokeObjectURL(f.url);
    if (aim === sentAim) aim = null;
    drawWhere();
    drawChat();
  });
}

$("chat-attach").onclick = () => $("chat-files").click();
$("chat-files").onchange = () => (addChatFiles([...$("chat-files").files]), ($("chat-files").value = ""));
$("chat-text").addEventListener("paste", (e) => {
  const files = pastedFiles(e);
  if (!files.length) return;
  e.preventDefault();
  addChatFiles(files);
});
// A file dropped on the message box goes with the message, not on the timeline.
for (const type of ["dragenter", "dragover"])
  $("ask").addEventListener(type, (e) => {
    if (!hasFiles(e) || !film) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    $("ask").classList.add("over");
    showLanding(null);
    say("Attach to the message");
  });
$("ask").addEventListener("dragleave", (e) => {
  if (!$("ask").contains(e.relatedTarget)) $("ask").classList.remove("over");
});
$("ask").addEventListener("drop", (e) => {
  if (!hasFiles(e) || !film) return;
  e.preventDefault();
  e.stopPropagation();
  $("ask").classList.remove("over");
  say("");
  addChatFiles([...e.dataTransfer.files]);
});

const submit = () => sendChat();
$("chat-send").onclick = submit;
$("hand-button").onclick = () =>
  chat.status === "working" ? chatDo("chat-stop") : chat.status === "held" ? chatDo("task-resume") : chatDo("chat-resume", where());
$("hand-leave").onclick = () => chatDo("chat-leave");
// A right-click on the timeline (or "+", at the playhead) puts a grey zone there. Its edges set its length.
// A click on it opens a popover pointing at it: the prompt, media dropped or browsed, links. "Create shot"
// copies the media into the film and hands it all to Claude; the zone shows Claude's progress until the shot exists.
const GHOST_SECONDS = 3;

function drawGhost() {
  const el = $("new-ghost");
  el.hidden = !ghost || !film;
  $("shot-pop").hidden = el.hidden || !ghost.open || ghost.sent;
  if (el.hidden) return;
  const k = scale();
  el.style.left = `${NAMES + ghost.at * k}px`;
  el.style.top = `${ghost.top}px`;
  el.style.height = `${ghost.height}px`;
  el.style.width = `${Math.max(ghost.length * k, 70)}px`;
  el.classList.toggle("sent", ghost.sent);
  el.classList.toggle("open", ghost.open);
  for (const edge of el.querySelectorAll(".ghost-edge")) edge.hidden = ghost.sent;
  const mine = chat.tasks?.find((t) => t.id === ghost.task);
  const step = stepOf(mine);
  $("new-ghost-text").textContent = ghost.sent
    ? ghost.uploading ? "Copying media…" : mine?.status === "queued" ? "Waiting for Claude…" : `Claude is creating this shot${step ? ` · ${step}` : ""}`
    : ghost.text.trim() ? ghost.text.trim() : "New shot · click to describe";
  $("new-ghost-time").hidden = !ghost.sent;
  if (!$("shot-pop").hidden) placePop();
}

/** The popover sits above the zone, its arrow on the zone's middle. */
function placePop() {
  const pop = $("shot-pop");
  const at = $("new-ghost").getBoundingClientRect();
  const view = $("scroll").getBoundingClientRect();
  const middle = Math.min(Math.max((Math.max(at.left, view.left) + Math.min(at.right, view.right)) / 2, view.left + 20), view.right - 20);
  const left = Math.min(Math.max(middle - pop.offsetWidth / 2, 8), innerWidth - pop.offsetWidth - 8);
  pop.style.left = `${left}px`;
  pop.style.bottom = `${innerHeight - at.top + 12}px`;
  $("shot-arrow").style.left = `${middle - left}px`;
  $("shot-when").textContent = `${timecode(ghost.at)} · ${ghost.length.toFixed(1)} s`;
  $("shot-create").disabled = !ghost.text.trim();
}

/** The small pictures of the files that go with a message, each with its cross. */
const fileThumbs = (files, redraw) =>
  files.map((f, n) => {
    const li = make("li");
    li.title = f.file.name;
    if (f.file.type.startsWith("image/")) li.append(Object.assign(document.createElement("img"), { src: f.url, alt: "" }));
    else if (f.file.type.startsWith("video/")) li.append(Object.assign(document.createElement("video"), { src: f.url, muted: true }));
    else li.append(make("div", "kind", (f.file.name.split(".").at(-1) || "file").toUpperCase()));
    li.append(make("span", "", f.file.name), removeButton(() => (URL.revokeObjectURL(f.url), files.splice(n, 1), redraw())));
    return li;
  });

/** Copies the files of a message into the film's assets/ajouts, and gives their paths. */
async function uploadAll(files) {
  const media = [];
  for (const { file } of files) {
    const res = await fetch(`/api/add?${new URLSearchParams({ name: file.name, keep: "1" })}`, { method: "POST", body: file });
    const next = await res.json();
    if (!res.ok) throw new Error(next.error);
    media.push(next.src);
  }
  return media;
}

/** The files of a paste. A screenshot is named after the time it was pasted. */
function pastedFiles(e) {
  const files = [...e.clipboardData.files];
  const stamp = new Date().toTimeString().slice(0, 8).replaceAll(":", "-");
  return files.map((f, n) =>
    /^image\.\w+$/.test(f.name) || !f.name
      ? new File([f], `screenshot-${stamp}${files.length > 1 ? `-${n + 1}` : ""}.${f.type.split("/")[1] || "png"}`, { type: f.type })
      : f,
  );
}

function drawShotMedia() {
  $("shot-media").replaceChildren(...fileThumbs(ghost.files, drawShotMedia));
  $("shot-links").replaceChildren(
    ...ghost.links.map((link, n) => {
      const li = make("li", "", link);
      li.title = link;
      li.append(removeButton(() => (ghost.links.splice(n, 1), drawShotMedia())));
      return li;
    }),
  );
  placePop();
}

function removeButton(then) {
  const b = make("button", "remove");
  b.type = "button";
  b.title = "Remove";
  b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>';
  b.onclick = (e) => (e.preventDefault(), then());
  return b;
}

function addShotFiles(files) {
  for (const file of files) ghost.files.push({ file, url: URL.createObjectURL(file) });
  drawShotMedia();
}

function addShotLink(text) {
  const links = text.split(/\s+/).filter((t) => /^https?:\/\/\S+$/i.test(t));
  if (!links.length) return false;
  ghost.links.push(...links.filter((l) => !ghost.links.includes(l)));
  drawShotMedia();
  return true;
}

function openGhost(at, lane = pictureLanes()[0]) {
  if (!film) return;
  if (playing) togglePlay();
  if (ghost && !ghost.sent) closeGhost();
  const start = Math.min(Math.max(0, Math.round(at * film.fps) / film.fps), film.duration);
  const { top, height } = laneBox(lane);
  ghost = { at: start, length: GHOST_SECONDS, top, height, sent: false, open: false, text: "", files: [], links: [] };
  aim = null;
  drawGhost();
}

function showPop() {
  if (!ghost || ghost.sent) return;
  ghost.open = true;
  $("shot-text").value = ghost.text;
  drawGhost();
  drawShotMedia();
  $("shot-text").focus();
}

function hidePop() {
  if (!ghost) return;
  if (!ghost.sent && !ghost.text.trim() && !ghost.files.length && !ghost.links.length) return closeGhost(); // nothing asked yet
  ghost.open = false;
  drawGhost();
}

function closeGhost() {
  for (const f of ghost?.files ?? []) URL.revokeObjectURL(f.url);
  ghost = null;
  drawGhost();
}

function createShot() {
  if (!ghost || ghost.sent || !ghost.text.trim()) return;
  const shot = ghost;
  shot.sent = true;
  shot.uploading = shot.files.length > 0;
  drawGhost();
  inOrder(async () => {
    try {
      const media = await uploadAll(shot.files);
      shot.uploading = false;
      drawGhost();
      const body = { opened, time: shot.at, key: null, selected: [], target: null, text: shot.text.trim(), newShot: shot.at, newLength: shot.length, media, links: shot.links };
      const answer = await ask("/api/chat", { ...body, about: `New shot · ${timecode(shot.at)}` });
      chat = answer.chat;
      shot.task = answer.task;
      shot.asked = true;
    } catch (error) {
      shot.sent = shot.uploading = false;
      shot.open = true;
      drawGhost();
      throw error;
    }
    for (const f of shot.files) URL.revokeObjectURL(f.url);
    drawChat();
  });
}

$("new-shot").onclick = () => (pictureLanes()[0] ? newShotOn(pictureLanes()[0], time, false) : openGhost(time));
$("new-ghost").addEventListener("pointerdown", (e) => e.stopPropagation());
// The zone moves like a clip: along the time, and to another picture track. A click without moving opens it.
$("new-ghost").addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest(".ghost-edge") || !ghost || ghost.sent) return;
  const el = $("new-ghost");
  el.setPointerCapture(e.pointerId);
  const from = { x: e.clientX, y: e.clientY, at: ghost.at };
  let moved = false;
  el.onpointermove = (m) => {
    if (!moved && Math.hypot(m.clientX - from.x, m.clientY - from.y) < 4) return;
    if (!moved) (moved = true), el.classList.add("moving"), hidePop();
    ghost.at = Math.max(0, Math.round((from.at + (m.clientX - from.x) / scale()) * film.fps) / film.fps);
    const lane = pictureLanes().find((l) => {
      const r = l.getBoundingClientRect();
      return m.clientY >= r.top && m.clientY < r.bottom;
    });
    if (lane) Object.assign(ghost, laneBox(lane));
    drawGhost();
  };
  el.onpointerup = () => {
    el.onpointermove = el.onpointerup = null;
    el.classList.remove("moving");
    if (moved) showPop();
    else ghost.open ? hidePop() : showPop();
  };
});
// A file dropped on the zone goes to the shot, not to the timeline.
$("new-ghost").addEventListener("dragover", (e) => {
  if (!hasFiles(e) || !ghost || ghost.sent) return;
  e.preventDefault();
  e.stopPropagation();
  e.dataTransfer.dropEffect = "copy";
  $("new-ghost").classList.add("drop");
  showLanding(null);
});
$("new-ghost").addEventListener("dragleave", () => $("new-ghost").classList.remove("drop"));
$("new-ghost").addEventListener("drop", (e) => {
  if (!hasFiles(e) || !ghost || ghost.sent) return;
  e.preventDefault();
  e.stopPropagation();
  $("new-ghost").classList.remove("drop");
  showPop();
  addShotFiles([...e.dataTransfer.files]);
});

const pop = $("shot-pop");
pop.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape") return hidePop();
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return (e.preventDefault(), createShot());
});
pop.addEventListener("pointerdown", (e) => e.stopPropagation());
pop.onsubmit = (e) => (e.preventDefault(), createShot());
$("shot-text").oninput = () => {
  ghost.text = $("shot-text").value;
  $("new-ghost-text").textContent = ghost.text.trim() || "New shot · click to describe";
  $("shot-create").disabled = !ghost.text.trim();
};
$("shot-text").addEventListener("paste", (e) => {
  const text = e.clipboardData.getData("text");
  if (/^\s*https?:\/\/\S+\s*$/i.test(text) && addShotLink(text)) e.preventDefault(); // a bare link becomes a link
});
// A pasted image (a screenshot) joins the media.
pop.addEventListener("paste", (e) => {
  const files = pastedFiles(e);
  if (!files.length || !ghost) return;
  e.preventDefault();
  addShotFiles(files);
});
$("shot-link").onkeydown = (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  e.stopPropagation();
  if (addShotLink($("shot-link").value)) $("shot-link").value = "";
};
$("shot-files").onchange = () => (addShotFiles([...$("shot-files").files]), ($("shot-files").value = ""));
$("shot-close").onclick = hidePop;
$("shot-delete").onclick = closeGhost;
for (const type of ["dragenter", "dragover"])
  $("shot-pop").addEventListener(type, (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    $("shot-drop").classList.add("over");
    showLanding(null);
  });
$("shot-pop").addEventListener("dragleave", (e) => {
  if (!$("shot-pop").contains(e.relatedTarget)) $("shot-drop").classList.remove("over");
});
$("shot-pop").addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  $("shot-drop").classList.remove("over");
  addShotFiles([...e.dataTransfer.files]);
});
addEventListener("pointerdown", (e) => {
  if (ghost?.open && !e.target.closest("#shot-pop, #new-ghost")) hidePop();
});
addEventListener("resize", () => ghost?.open && placePop());
$("scroll").addEventListener("scroll", () => ghost?.open && placePop());

// The edges: drag to set where the shot starts and ends, to the frame.
for (const edge of document.querySelectorAll(".ghost-edge"))
  edge.addEventListener("pointerdown", (e) => {
    if (!ghost || ghost.sent) return;
    e.preventDefault();
    edge.setPointerCapture(e.pointerId);
    const from = { x: e.clientX, at: ghost.at, end: ghost.at + ghost.length };
    const least = 0.5;
    const frame = (t) => Math.round(t * film.fps) / film.fps;
    edge.onpointermove = (m) => {
      const dt = (m.clientX - from.x) / scale();
      if (edge.dataset.edge === "start") {
        ghost.at = frame(Math.min(Math.max(0, from.at + dt), from.end - least));
        ghost.length = from.end - ghost.at;
      } else ghost.length = Math.max(least, frame(from.end + dt) - ghost.at);
      drawGhost();
    };
    edge.onpointerup = () => (edge.onpointermove = edge.onpointerup = null);
  });

// Lanes of picture tracks, and where one sits in the sheet.
const pictureLanes = () => [...document.querySelectorAll("#rows .row:not(.sound, .gain-row) .lane")];
function laneBox(lane) {
  if (!lane) return { top: 62, height: 50 };
  const r = lane.getBoundingClientRect();
  return { top: r.top - $("sheet").getBoundingClientRect().top, height: r.height };
}

// On an empty spot of a picture track the pointer is a hand with a small "+" beside it: a click there
// makes a new shot, as wide as the gap allows, and opens its popover.
let hint = null; // { at, lane }
function hideHint() {
  hint?.lane.closest(".row")?.classList.remove("hint");
  hint = null;
  $("new-hint").hidden = true;
}
function showHint(lane, clientX) {
  const at = Math.max(0, Math.round(((clientX - lane.getBoundingClientRect().left) / scale()) * film.fps) / film.fps);
  if (hint?.lane !== lane) hint?.lane.closest(".row")?.classList.remove("hint");
  lane.closest(".row").classList.add("hint"); // the whole track lights up
  hint = { at, lane };
  const { top, height } = laneBox(lane);
  const el = $("new-hint");
  Object.assign(el.style, { left: `${NAMES + at * scale()}px`, top: `${top + height / 2}px` });
  el.hidden = false;
}
const emptyLane = (e) =>
  film && e.target.classList?.contains("lane") && !e.target.closest(".row.sound, .gain-row") && !drag && !ghost?.sent ? e.target : null;
$("rows").addEventListener("pointermove", (e) => {
  const lane = !e.buttons && !ghost?.open && emptyLane(e);
  lane ? showHint(lane, e.clientX) : hideHint();
});
$("rows").addEventListener("pointerleave", hideHint);
$("scroll").addEventListener("scroll", hideHint);

/** A new shot on that track at that time, as wide as the gap allows, with its popover open. */
/** The empty space around a time on a track, between the clips on each side. Null after the last clip. */
function gapAt(lane, at) {
  const k = scale();
  const bars = [...lane.querySelectorAll(".bar")].map((b) => ({ from: b.offsetLeft / k, to: (b.offsetLeft + b.offsetWidth) / k }));
  if (bars.some((b) => at > b.from + 1e-3 && at < b.to - 1e-3)) return null; // on a clip
  const next = Math.min(Infinity, ...bars.map((b) => b.from).filter((t) => t >= at - 1e-3));
  if (next === Infinity) return null;
  const from = Math.max(0, ...bars.map((b) => b.to).filter((t) => t <= at + 1e-3));
  const frame = 1 / film.fps;
  const start = Math.ceil(from / frame - 1e-3) * frame;
  const end = Math.floor(next / frame + 1e-3) * frame;
  return end - start >= frame ? { at: start, length: end - start } : null;
}

/** A new shot in an empty space between two clips fills it exactly; after the last clip it lasts GHOST_SECONDS. */
function newShotOn(lane, at, describe = true) {
  openGhost(at, lane);
  if (!ghost) return;
  const gap = gapAt(lane, at);
  if (gap) Object.assign(ghost, gap), drawGhost();
  if (describe) showPop();
}
// Read on the press, before the press redraws the tracks (it clears the selection), and acted on at the release.
let pressed = null;
$("rows").addEventListener(
  "pointerdown",
  (e) => {
    const lane = e.button === 0 && emptyLane(e);
    pressed = lane && { x: e.clientX, y: e.clientY, track: pictureLanes().indexOf(lane), at: (e.clientX - lane.getBoundingClientRect().left) / scale() };
  },
  { capture: true },
);
addEventListener("pointerup", (e) => {
  const press = pressed;
  pressed = null;
  if (!press || Math.hypot(e.clientX - press.x, e.clientY - press.y) >= 4) return;
  const lane = pictureLanes()[press.track];
  if (!lane) return;
  hideHint();
  newShotOn(lane, press.at);
});

// ---- cuts: where two shots of a picture track touch ----
// Each side of a seam trims its own shot. Near a seam, a bar marks it, with a "+" for a new transition.

let seam = null; // { a, b, at, lane } — a ends where b starts
function cutNear(lane, clientX) {
  const k = scale();
  const x = clientX - lane.getBoundingClientRect().left;
  const keys = [...lane.querySelectorAll(".bar")].map((b) => b.dataset.key);
  const shots = film.clips.filter((c) => keys.includes(c.key) && !c.fixed && !c.group).sort((p, q) => p.start - q.start);
  for (let n = 1; n < shots.length; n++) {
    const a = shots[n - 1];
    const b = shots[n];
    const end = endOf(a) + (a.missingTail ?? 0);
    const start = b.start - (b.missingHead ?? 0);
    const known =
      chat?.transitions?.some((t) => t.a === a.key && t.b === b.key) || film.transitions?.some((t) => t.between === `${a.id} ${b.id}`);
    if (!known && Math.abs(end - start) < 1.5 / film.fps && Math.abs(x - start * k) < 16) return { a, b, at: start, lane };
  }
  return null;
}
function showCut(found) {
  seam = found;
  const el = $("cut");
  el.hidden = !found;
  if (!found) return;
  const { top, height } = laneBox(found.lane);
  Object.assign(el.style, { left: `${NAMES + found.at * scale()}px`, top: `${top}px`, height: `${height}px` });
}
$("rows").addEventListener("pointermove", (e) => {
  if (e.buttons || drag || $("tr-pop").hidden === false) return;
  const lane = e.target.closest?.(".row:not(.sound) .lane");
  showCut(lane && film ? cutNear(lane, e.clientX) : null);
});
$("rows").addEventListener("pointerleave", (e) => {
  if (!e.relatedTarget?.closest?.("#cut")) showCut(null);
});
$("cut").addEventListener("pointerleave", (e) => {
  if (!e.relatedTarget?.closest?.(".lane") && $("tr-pop").hidden) showCut(null);
});
$("cut-add").addEventListener("pointerdown", (e) => e.stopPropagation());
$("cut-add").onclick = () => seam && openTransition(seam);

let transition = null; // { a, b, at, kind }
/** New transition from a cut's "+", or an existing one (known) from its badge: change it or remove it. */
function openTransition(found, known = null, anchor = $("cut-add")) {
  const kind = known?.kind ?? "dip";
  transition = { ...found, kind, known, params: { ...TR_DEFAULTS, ...known?.params } };
  for (const b of $("tr-kinds").children) b.classList.toggle("on", b.value === kind);
  drawTrParams();
  $("tr-text").value = "";
  $("tr-title").textContent = known ? "Transition" : "New transition";
  $("tr-go").textContent = known ? "Change it" : "Add transition";
  $("tr-remove").hidden = !known;
  $("tr-when").textContent = `${found.a.id} → ${found.b.id} · ${timecode(found.at)}`;
  const pop = $("tr-pop");
  pop.hidden = false;
  const at = anchor.getBoundingClientRect();
  const middle = (at.left + at.right) / 2;
  const left = Math.min(Math.max(middle - pop.offsetWidth / 2, 8), innerWidth - pop.offsetWidth - 8);
  pop.style.left = `${left}px`;
  pop.style.bottom = `${innerHeight - at.top + 12}px`;
  $("tr-arrow").style.left = `${middle - left}px`;
  if (kind === "custom") $("tr-text").focus();
}
const closeTransition = () => {
  transition = null;
  $("tr-pop").hidden = true;
  showCut(null);
};
for (const b of $("tr-kinds").children)
  b.onclick = () => {
    transition.kind = b.value;
    for (const o of $("tr-kinds").children) o.classList.toggle("on", o === b);
    drawTrParams();
  };

// The settings under the types: only those the chosen type has.
const TR_DEFAULTS = { duration: "0.5", direction: "right", color: "#000000", ease: "smooth" }; // as lib/transitions.js
function drawTrParams() {
  const custom = transition.kind === "custom";
  for (const row of $("tr-params").children) row.hidden = !!row.dataset.for && !row.dataset.for.split(" ").includes(transition.kind);
  $("tr-params").hidden = custom;
  $("tr-text").hidden = !custom;
  $("tr-note").textContent = custom ? "Claude makes it · ⌘Enter" : "Instant · ⌘Enter";
  for (const seg of $("tr-params").querySelectorAll(".seg"))
    for (const b of seg.children) b.classList.toggle("on", b.value === transition.params[seg.dataset.param]);
}
for (const seg of $("tr-params").querySelectorAll(".seg"))
  for (const b of seg.children)
    b.onclick = (e) => {
      e.preventDefault();
      transition.params[seg.dataset.param] = b.value;
      drawTrParams();
    };
$("tr-close").onclick = closeTransition;
$("tr-pop").addEventListener("pointerdown", (e) => e.stopPropagation());
$("tr-pop").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape") return closeTransition();
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.preventDefault(), $("tr-pop").requestSubmit());
});
addEventListener("pointerdown", (e) => transition && !e.target.closest("#tr-pop, #cut") && closeTransition());
$("scroll").addEventListener("scroll", () => (transition ? closeTransition() : showCut(null)));
$("tr-pop").onsubmit = (e) => {
  e.preventDefault();
  const { a, b, at, kind, known, params } = transition;
  const more = $("tr-text").value.trim();
  if (kind !== "custom") {
    // The editor's own: written at once, no Claude. Changing one asked of Claude replaces it with this.
    closeTransition();
    return inOrder(async () => {
      take(await ask("/api/transition", { a: a.key, b: b.key, kind, params, id: known?.editor ? known.id : null }));
      if (known && !known.editor) chat = (await ask("/api/transition-forget", { id: known.id })).chat;
      say(`${kind[0].toUpperCase()}${kind.slice(1)} between ${a.id} and ${b.id}`);
    });
  }
  if (!more) return $("tr-text").focus();
  const text =
    `Make a transition between shot #${a.id} and shot #${b.id}, at the cut ${timecode(at)} (${at.toFixed(3)} s): ${more}\n` +
    `It may change the end of the first shot and the start of the second (a morph, a match cut…). Keep the cut where it is and both shots' timing.`;
  closeTransition();
  inOrder(async () => {
    if (known?.editor) take(await ask("/api/transition-remove", { id: known.id }));
    chat = (
      await ask("/api/chat", {
        opened, time: at, key: b.key, selected: [a.key, b.key], target: null, text,
        about: `${a.id.toUpperCase()} → ${b.id.toUpperCase()} · custom`,
        transition: { a: a.key, b: b.key, at, kind: "custom" },
        task: known && !known.editor ? known.task : null,
      })
    ).chat;
    drawChat();
  });
};
$("tr-remove").onclick = () => {
  const { a, b, at, known } = transition;
  closeTransition();
  inOrder(async () => {
    if (known.editor) {
      take(await ask("/api/transition-remove", { id: known.id }));
      return say(`Transition removed between ${a.id} and ${b.id}`);
    }
    await ask("/api/chat", {
      opened, time: at, key: b.key, selected: [a.key, b.key], target: null, task: known.task,
      text: `Remove the transition you made between shot #${a.id} and shot #${b.id} at ${timecode(at)}: go back to a plain cut, keep both shots' timing, and undo any change made only for it.`,
    });
    chat = (await ask("/api/transition-forget", { id: known.id })).chat;
    drawChat();
  });
};

// ---- missing material: a click on the orange part ----

let missing = null; // { clip, part, el }
function showMiss(clip, part, el) {
  missing = { clip, part, el };
  const span = part.to - part.from;
  const name = clip.id;
  $("miss-text").textContent =
    part.edge === "start"
      ? `${span.toFixed(2)} s before ${name}'s material starts. Nothing plays there yet.`
      : part.marked
        ? `${span.toFixed(2)} s after ${name}'s material ends. Nothing plays there yet.`
        : `${name}'s animation ends ${span.toFixed(2)} s before the shot does: its last frame holds.`;
  const pop = $("miss-pop");
  pop.hidden = false;
  const at = el.getBoundingClientRect();
  const middle = (at.left + at.right) / 2;
  const left = Math.min(Math.max(middle - pop.offsetWidth / 2, 8), innerWidth - pop.offsetWidth - 8);
  pop.style.left = `${left}px`;
  pop.style.bottom = `${innerHeight - at.top + 12}px`;
  $("miss-arrow").style.left = `${middle - left}px`;
}
const hideMiss = () => ((missing = null), ($("miss-pop").hidden = true));
$("miss-pop").addEventListener("pointerdown", (e) => e.stopPropagation());
addEventListener("pointerdown", (e) => !e.target.closest("#miss-pop, .miss") && missing && hideMiss());
$("scroll").addEventListener("scroll", () => missing && hideMiss());
$("miss-close").onclick = hideMiss;
$("miss-trim").onclick = () => {
  const { clip, part } = missing;
  hideMiss();
  edit(part.marked ? { type: "unmiss", key: clip.key, edge: part.edge } : { type: "trim", key: clip.key, edge: "end", to: part.from });
};
$("miss-fill").onclick = () => {
  const { clip, part } = missing;
  hideMiss();
  const span = part.to - part.from;
  const where = `${timecode(part.from)} to ${timecode(part.to)} (${span.toFixed(2)} s)`;
  const attr = part.edge === "start" ? "data-hf-missing-head" : "data-hf-missing-tail";
  const text =
    part.edge === "start"
      ? `Shot #${clip.id} was stretched ${span.toFixed(2)} s earlier than its material: ${where} is empty. Make the material for that time, in the shot's own look and motion, so that it leads into what already plays at ${timecode(part.to)} without changing it. Then set the shot's timing to start at ${part.from.toFixed(3)} s and remove the ${attr} attribute.`
      : part.marked
        ? `Shot #${clip.id} was stretched ${span.toFixed(2)} s past the end of its material: ${where} is empty. Make the material for that time, in the shot's own look and motion, continuing from its last moment. Then set the shot's timing to end at ${part.to.toFixed(3)} s and remove the ${attr} attribute.`
        : `Shot #${clip.id} lasts until ${timecode(part.to)}, but its animation ends at ${timecode(part.from)}: ${where} only holds the last frame. Extend the animation so it fills the whole shot, in its own look and motion, without changing what plays before ${timecode(part.from)}.`;
  inOrder(async () => {
    chat = (await ask("/api/chat", { ...where_(clip), timing: true, text, about: `${clip.id.toUpperCase()} · missing ${part.edge === "start" ? "start" : "end"}` })).chat;
    drawChat();
  });
};
const where_ = (clip) => ({ opened, time: clip.start, key: clip.key, selected: [clip.key], target: null });

/** A slider for the volume of the clips, in the right-click menu's place. It is written when the slider is let go. */
function showVolume(keys, x, y) {
  const clips = film.clips.filter((c) => keys.includes(c.key) && ["audio", "video"].includes(c.kind));
  if (!clips.length) return;
  const menu = $("tl-menu");
  const box = make("label", "volume");
  const value = make("b");
  const range = Object.assign(make("input"), { type: "range", min: 0, max: 100, step: 1, value: Math.round(clips[0].volume * 100) });
  const show = () => (value.textContent = `${range.value} %`);
  show();
  range.oninput = show;
  range.onchange = () => edit({ type: "volume", keys: clips.map((c) => c.key), volume: range.value / 100 });
  range.onkeydown = (e) => e.key === "Escape" || e.stopPropagation();
  box.append(make("span", "", clips.length > 1 ? `Volume · ${clips.length} clips` : `Volume · ${clips[0].id}`), value, range);
  menu.replaceChildren(box);
  menu.hidden = false;
  menu.style.left = `${Math.min(x, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - menu.offsetHeight - 8)}px`;
  range.focus();
}

/** Speed of sound clips: −100 is half speed, 0 normal, +100 five times faster. */
function showSpeed(keys, x, y) {
  const clips = film.clips.filter((c) => keys.includes(c.key) && c.kind === "audio" && !c.locked);
  if (!clips.length) return;
  const menu = $("tl-menu");
  const box = make("label", "volume");
  const value = make("b");
  const rateOf = (s) => Math.round((s < 0 ? 2 : 5) ** (s / 100) * 100) / 100;
  const range = Object.assign(make("input"), { type: "range", min: -100, max: 100, step: 1, value: Math.round((100 * Math.log(clips[0].rate || 1)) / Math.log((clips[0].rate || 1) < 1 ? 2 : 5)) });
  const show = () => (value.textContent = `${range.value > 0 ? "+" : ""}${range.value} · ${rateOf(Number(range.value)).toFixed(2)}×`);
  show();
  range.oninput = show;
  range.onchange = () => edit({ type: "speed", keys: clips.map((c) => c.key), rate: rateOf(Number(range.value)) });
  range.ondblclick = () => ((range.value = 0), fillRange(range), show(), range.onchange());
  range.onkeydown = (e) => e.key === "Escape" || e.stopPropagation();
  box.append(make("span", "", clips.length > 1 ? `Speed · ${clips.length} clips` : `Speed · ${clips[0].id}`), value, range);
  menu.replaceChildren(box);
  menu.hidden = false;
  menu.style.left = `${Math.min(x, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - menu.offsetHeight - 8)}px`;
  range.focus();
}

// Right-click on the tracks: one menu item, a new shot where the pointer is.
$("scroll").addEventListener("contextmenu", (e) => {
  if (!film || e.target.closest("#new-ghost")) return;
  const x = e.clientX - $("sheet").getBoundingClientRect().left - NAMES;
  if (x < 0) return;
  e.preventDefault();
  hideHint();
  const bar = e.target.closest(".bar");
  const clip = bar && film.clips.find((c) => c.key === bar.dataset.key);
  const busy = ghost?.sent;
  let items;
  if (clip) {
    if (!selected.has(clip.key)) (selected = new Set([clip.key])), drawTimeline();
    const keys = [...selected];
    items = [
      clip.kind !== "audio" && !clip.fixed && !clip.group && !opened && ["Open shot", () => openShot(clip.key)],
      !clip.locked && !clip.group && [slippable(clip) ? "Trim and slip" : "Trim", () => editClip(clip.key), "Double-click"],
      clip.kind !== "audio" && !clip.locked && ["Move up a layer", () => edit({ type: "layer", key: clip.key, dir: 1 })],
      clip.kind !== "audio" && !clip.locked && ["Move down a layer", () => edit({ type: "layer", key: clip.key, dir: -1 })],
      ["audio", "video"].includes(clip.kind) && ["Volume…", () => showVolume(keys, e.clientX, e.clientY)],
      clip.kind === "audio" && !clip.locked && ["Speed…", () => showSpeed(keys, e.clientX, e.clientY)],
      ["Delete", () => edit({ type: "delete", keys }), "⌫", "danger"],
    ];
  } else {
    const lane = e.target.closest(".row:not(.sound) .lane") ?? undefined;
    const at = x / scale();
    items = [!busy && ["New shot here…", () => (lane ? newShotOn(lane, at) : openGhost(at))]];
  }
  items = items.filter(Boolean);
  if (!items.length) return;
  const menu = $("tl-menu");
  menu.replaceChildren(
    ...items.map(([label, act, key, kind]) => {
      const b = make("button", kind ?? "", label);
      b.setAttribute("role", "menuitem");
      if (key) b.append(make("kbd", "", key));
      b.onclick = () => ((menu.hidden = true), act());
      return b;
    }),
  );
  menu.hidden = false;
  menu.style.left = `${Math.min(e.clientX, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(e.clientY, innerHeight - menu.offsetHeight - 8)}px`;
});
addEventListener("pointerdown", (e) => {
  if (!e.target.closest("#tl-menu")) $("tl-menu").hidden = true;
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("tl-menu").hidden = true;
});
$("chat-text").onkeydown = (e) => {
  e.stopPropagation();
  if (e.key === "Escape") {
    newShot = null;
    if (film) letGo();
    $("chat-text").blur();
  }
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  submit();
};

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
  if (!to) return say("Duration not understood. Type 90, 1:30 or 0:01:30:00.", true);
  edit({ type: "duration", to: toFrame(to) });
};

// ---- keys and buttons ----

addEventListener("keydown", (e) => {
  // Pointing at something in the picture puts the cursor in the chat: while it is empty, Space over the picture is still the hand.
  if (e.key === " " && e.target.id === "chat-text" && !e.target.value && $("stage").matches(":hover")) e.target.blur();
  else if (!film || !$("home").hidden || e.target.matches("textarea, #total, #gain-value, #view-zoom, #settings input:not([type=range]), #settings select")) return;
  const key = e.key.toLowerCase();
  const step = e.shiftKey ? 1 : 1 / film.fps;
  const run = (work) => {
    e.preventDefault();
    work();
  };
  if (e.metaKey) {
    if (key === "z") run(() => travel(e.shiftKey ? "redo" : "undo"));
    if (key === "s") run(() => (menuOwner === $("version-btn") ? $("nav-menu").querySelector(".save-version input")?.focus() : openVersions()));
    const typing = e.target.matches?.("input, textarea, select, [contenteditable]") || String(getSelection()).length > 0;
    if (key === "c" && !typing && selected.size) run(copyClips);
    if (key === "v" && !typing && copied.length) run(pasteClips);
    return;
  }
  if (e.ctrlKey || e.altKey) return;
  if (key === " ")
    run(() => {
      if (e.repeat) return;
      space = { used: false };
      $("stage").classList.add("hand");
    });
  else if (key === ".") run(() => stepView(true));
  else if (key === ",") run(() => stepView(false));
  else if (key === "/") run(() => zoomView(1 / viewScale()));
  else if (key === "?") run(fitView);
  else if (key === "arrowleft") run(() => goTo(time - step));
  else if (key === "arrowright") run(() => goTo(time + step));
  else if (key === "home") run(() => goTo(range().from));
  else if (key === "end") run(() => goTo(film.duration));
  else if (key === "c" && !e.repeat) run(cut);
  else if (key === "escape" && placing) run(() => endPlacing(false));
  else if (key === "escape" && drag) run(cancelDrag);
  else if (key === "escape" && lasso) run(() => endLasso(false));
  else if (key === "escape" && opened) run(closeShot);
  else if ((key === "backspace" || key === "delete") && gainPoint && dropGainPoint()) e.preventDefault();
  else if ((key === "backspace" || key === "delete") && selected.size) run(() => edit({ type: "delete", keys: [...selected] }));
});

// Space must always mean play, never "press the last button clicked".
addEventListener("click", (e) => e.target.closest("button")?.blur());

$("play").onclick = playPause;

// ---- projects ----

const sayHome = (text, bad = false) => {
  for (const id of ["home-message", "nv-message"]) { // the pop-in hides the page's own message
    $(id).textContent = text;
    $(id).classList.toggle("bad", bad);
  }
};

function openProject(dir) {
  if (app.open && dir === app.dir) return showFilm();
  sayHome(dir ? "Opening…" : "Choose a folder in the Finder window.");
  inOrder(async () => {
    const next = await ask("/api/open", dir ? { dir } : {});
    sayHome("");
    if (next.cancelled) return;
    take(next);
    say("");
    showFilm();
  });
}

function showFilm() {
  $("home").hidden = true;
  if (mediaOpen) loadAssets();
  fitStage();
  drawTimeline();
}

async function showProjects() {
  if (playing) togglePlay();
  $("home").hidden = false;
  const { projects } = await ask("/api/projects");
  if (!projects.length) sayHome("No project yet. “Open a folder…” opens the folder of a HyperFrames film (the one with index.html). “New video” makes one.");
  $("projects").replaceChildren(
    ...projects.map((p) => {
      const li = make("li");
      const card = make("button", app.open && p.dir === app.dir ? "on" : "");
      const when = p.at ? new Date(p.at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "";
      card.append(make("b", "", p.name), make("small", "", p.missing ? "Folder not found" : when), make("small", "path", p.dir));
      card.disabled = p.missing;
      card.onclick = () => openProject(p.dir);
      li.append(card);
      return li;
    }),
  );
}

const goProjects = () => {
  sayHome("");
  showProjects().catch((error) => sayHome(error.message, true));
};

// ---- header menus ----
// One small menu at a time, under the button that opened it. An item is [label, act, { sub, icon, key, on, side }],
// a string is a heading, "-" a line, and { none } a grey line of text.

const SVG = {
  plus: "M12 5v14M5 12h14",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  film: "M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM10 9v6l5-3z",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  finder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  export: "M12 15V3m-5 5 5-5 5 5M4 14v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5",
  play: "M8 5v14l11-7z",
};
const svgOf = (d) => {
  const span = make("span");
  span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}" /></svg>`;
  return span.firstChild;
};

let menuOwner = null;
function closeMenu() {
  $("nav-menu").hidden = true;
  menuOwner?.setAttribute("aria-expanded", "false");
  menuOwner = null;
}
function openMenu(owner, items, align = "left") {
  if (menuOwner === owner) return closeMenu();
  closeMenu();
  if (playing) togglePlay();
  const menu = $("nav-menu");
  menu.replaceChildren(
    ...items.filter(Boolean).map((item) => {
      if (item === "-") return make("hr");
      if (typeof item === "string") return make("h5", "", item);
      if (item.none) return make("p", item.bad ? "none bad" : "none", item.none);
      const [label, act, { sub, icon, key, on, side } = {}] = item;
      const row = make("div", `item${on ? " on" : ""}`);
      const b = make("button");
      b.setAttribute("role", "menuitem");
      if (icon) b.append(svgOf(icon));
      const text = make("span", "text");
      text.append(make("span", "", label));
      if (sub) text.append(make("small", "", sub));
      b.append(text);
      if (key) b.append(make("kbd", "", key));
      b.onclick = () => (closeMenu(), act());
      row.append(b);
      if (side) {
        const extra = make("button", "side");
        extra.title = side.title;
        extra.setAttribute("aria-label", side.title);
        extra.append(svgOf(side.icon));
        extra.onclick = () => (closeMenu(), side.act());
        row.append(extra);
      }
      return row;
    }),
  );
  menu.hidden = false;
  const box = owner.getBoundingClientRect();
  const left = align === "right" ? box.right - menu.offsetWidth : box.left;
  menu.style.left = `${clamp(left, 8, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${box.bottom + 6}px`;
  menuOwner = owner;
  owner.setAttribute("aria-expanded", "true");
}
addEventListener("pointerdown", (e) => {
  if (menuOwner && !e.target.closest("#nav-menu") && !menuOwner.contains(e.target)) closeMenu();
});
addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || !menuOwner) return;
    e.stopPropagation();
    closeMenu();
  },
  true,
);

const shortDate = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

$("project-btn").onclick = async () => {
  const owner = $("project-btn");
  if (menuOwner === owner) return closeMenu();
  const { projects } = await ask("/api/projects").catch(() => ({ projects: [] }));
  const others = projects.filter((p) => !p.missing).slice(0, 5);
  openMenu(owner, [
    ["New video…", openNv, { icon: SVG.plus }],
    ["Open a folder…", () => openProject(), { icon: SVG.folder }],
    app.open && ["Show in Finder", () => reveal("project"), { icon: SVG.finder, sub: app.dir }],
    "-",
    "Recent",
    ...(others.length ? others.map((p) => [p.name, () => openProject(p.dir), { icon: SVG.film, sub: p.at ? shortDate(p.at) : "", on: app.open && p.dir === app.dir }]) : [{ none: "No project yet." }]),
    "-",
    ["All projects", goProjects, { icon: SVG.grid }],
    editorVersion && "-",
    editorVersion && [`Check for updates`, () => checkNow($("home").hidden ? $("app-version") : $("home-version")), { icon: SVG.export, sub: `HyperFrames Editor Light · v${editorVersion}` }],
  ]);
};

// ---- new video ----
// A name, a prompt and media (a folder or files). The server makes an empty HyperFrames project where the
// person chooses, the media are copied into its assets/ keeping their folders, then Claude builds the film.

let nvFiles = []; // { file, path }: dropped, or picked one by one
let nvFolders = []; // { dir, name, count, size }: chosen in the Finder, copied by the server

const shownPath = (path) => !path.split("/").some((part) => part.startsWith("."));

function drawNv() {
  const count = nvFiles.length + nvFolders.reduce((sum, f) => sum + f.count, 0);
  $("nv-media").hidden = !count;
  const size = nvFiles.reduce((sum, f) => sum + f.file.size, 0) + nvFolders.reduce((sum, f) => sum + f.size, 0);
  const mb = size > 1e9 ? `${(size / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(size / 1e6))} MB`;
  const tops = [...new Set([...nvFolders.map((f) => f.name), ...nvFiles.map((f) => f.path.split("/")[0])])];
  const what = tops.length === 1 && count > 1 ? `${tops[0]} · ` : "";
  $("nv-media-text").textContent = `${what}${count} file${count > 1 ? "s" : ""} · ${mb}`;
}

function addNv(list) {
  const known = new Set(nvFiles.map((f) => f.path));
  nvFiles.push(...list.filter((f) => shownPath(f.path) && !known.has(f.path)));
  drawNv();
}

/** Every file under what was dropped, folders included, with its path from the dropped item. */
async function droppedFiles(transfer) {
  const entries = [...transfer.items].map((item) => item.webkitGetAsEntry?.()).filter(Boolean); // read now: the list empties after the event
  const out = [];
  const seen = new Set(); // some browsers hand the same batch again: a folder is read once, a file kept once
  const walk = async (entry, base) => {
    const path = base + entry.name;
    if (entry.name.startsWith(".") || seen.has(path) || out.length >= 5000) return;
    seen.add(path);
    if (entry.isFile) return void out.push({ file: await new Promise((ok, ko) => entry.file(ok, ko)), path });
    const reader = entry.createReader();
    for (let batch; (batch = await new Promise((ok, ko) => reader.readEntries(ok, ko))).length; ) {
      const fresh = batch.filter((child) => !seen.has(`${path}/${child.name}`));
      if (!fresh.length) break;
      for (const child of fresh) await walk(child, `${path}/`);
    }
  };
  for (const entry of entries) await walk(entry, "");
  return out;
}

function openNv() {
  closeMenu();
  if (playing) togglePlay();
  $("nv-back").hidden = false;
  $("nv-name").focus();
}

/** Closes the pop-in: whatever screen was under it is still there. */
function closeNv() {
  $("nv-back").hidden = true;
  nvFiles = [];
  nvFolders = [];
  sayHome("");
  $("nv-name").value = $("nv-text").value = "";
  drawNv();
}

$("nv-open").onclick = openNv;
$("home-open").onclick = () => openProject();
$("nv-back").addEventListener("pointerdown", (e) => {
  if (e.target === $("nv-back")) closeNv(); // a click beside the pop-in
});
$("nv-close").onclick = $("nv-cancel").onclick = closeNv;
$("nv").addEventListener("keydown", (e) => {
  e.stopPropagation(); // typing here never drives the editor
  if (e.key === "Escape") closeNv();
});
$("nv-clear").onclick = () => ((nvFiles = []), (nvFolders = []), drawNv());
$("nv-pick-files").onclick = () => $("nv-files").click();
// The Finder window comes from the server: the browser's own folder picker can leave the page blocked.
$("nv-pick-folder").onclick = () => {
  sayHome("Choose your media folder in the Finder window.");
  inOrder(async () => {
    const picked = await ask("/api/pick-media-folder", {});
    sayHome("");
    if (picked.cancelled || $("nv-back").hidden) return;
    nvFolders = [...nvFolders.filter((f) => f.dir !== picked.dir), picked];
    drawNv();
  });
};
$("nv-files").onchange = () => (addNv([...$("nv-files").files].map((file) => ({ file, path: file.name }))), ($("nv-files").value = ""));
for (const type of ["dragenter", "dragover"])
  $("nv-back").addEventListener(type, (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    $("nv").classList.add("over");
  });
$("nv-back").addEventListener("dragleave", (e) => {
  if (!$("nv-back").contains(e.relatedTarget)) $("nv").classList.remove("over");
});
$("nv-back").addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  $("nv").classList.remove("over");
  droppedFiles(e.dataTransfer).then(addNv, (error) => sayHome(error.message, true));
});
$("nv-text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("nv").requestSubmit();
});
$("nv").onsubmit = (e) => {
  e.preventDefault();
  inOrder(async () => {
    $("nv-go").disabled = true;
    try {
      sayHome("Choose where to create the video in the Finder window.");
      const made = await ask("/api/new-video", { name: $("nv-name").value });
      if (made.cancelled) return sayHome("");
      for (const { dir, name, count } of nvFolders) {
        sayHome(`Copying ${name}: ${count} files…`);
        await ask("/api/new-video-folder", { dir });
      }
      let n = 0;
      for (const { file, path } of nvFiles) {
        sayHome(`Copying ${++n} / ${nvFiles.length}: ${path}`);
        const res = await fetch(`/api/new-video-file?${new URLSearchParams({ path })}`, { method: "POST", body: file });
        if (!res.ok) throw new Error((await res.json()).error);
      }
      sayHome("Opening…");
      take(await ask("/api/new-video-start", { prompt: $("nv-text").value }));
      closeNv();
      sayHome("");
      say("");
      showFilm();
    } finally {
      $("nv-go").disabled = false;
    }
  });
};
// ---- export ----

// A frame belongs to a shot when it starts inside it, so both ends go up to the next whole frame.
const frameUp = (t) => Math.ceil(t * film.fps - 1e-4) / film.fps;

let work = { from: 0, to: null }; // the part to export, set by two cursors under the ruler. null: the end of the film
let workDrag = null; // { edge, dx, points }: a cursor being dragged

/** The part to export, inside the film as it is now. */
function workArea() {
  const frame = 1 / film.fps;
  const from = clamp(work.from, 0, film.duration - frame);
  return { from, to: work.to === null ? film.duration : clamp(work.to, from + frame, film.duration) };
}

function setWork(from, to) {
  work = { from, to: to >= film.duration - 0.5 / film.fps ? null : to };
  localStorage.setItem(`work:${app.dir}`, JSON.stringify(work));
  drawWork();
}

function loadWork() {
  try {
    work = JSON.parse(localStorage.getItem(`work:${app.dir}`)) ?? { from: 0, to: null };
  } catch {
    work = { from: 0, to: null };
  }
}

function drawWork() {
  const { from, to } = workArea();
  const k = scale();
  $("work-from").style.left = $("work-on").style.left = `${from * k}px`;
  $("work-to").style.left = `${to * k}px`;
  $("work-on").style.width = `${(to - from) * k}px`;
}

for (const edge of ["from", "to"])
  $(`work-${edge}`).onpointerdown = (e) => {
    if (!film || e.button !== 0) return;
    e.preventDefault();
    // The cursors stop at the cuts, the playhead and both ends of the film.
    const cuts = film.clips.filter((c) => c.kind !== "audio").flatMap((c) => [frameUp(c.start), frameUp(endOf(c))]);
    workDrag = { edge, dx: e.clientX - $("work").getBoundingClientRect().left - workArea()[edge] * scale(), points: [0, film.duration, time, ...cuts] };
  };

function workTo(e) {
  const { edge, dx, points } = workDrag;
  const k = scale();
  const t = (e.clientX - $("work").getBoundingClientRect().left - dx) / k;
  const at = toFrame(snap(t, points, k) ?? t);
  const { from, to } = workArea();
  const frame = 1 / film.fps;
  if (edge === "from") setWork(clamp(at, 0, to - frame), to);
  else setWork(from, clamp(at, from + frame, film.duration));
  fillExport();
  const now = workArea();
  say(`To export: ${timecode(now.from)} → ${timecode(now.to)}`);
}

$("work-on").ondblclick = () => {
  if (!film) return;
  setWork(0, film.duration);
  fillExport();
  say("To export: the whole film");
};

let exportOpen = false;
// The choices of the panel, kept in the browser for the next export.
let choices = { size: 1080, format: "mp4", rate: "", compression: "best", folder: "renders", folders: [] };
// How much the video is compressed, as the CRF each format understands. Best is what HyperFrames picks itself.
const COMPRESSION = {
  mp4: { best: null, high: 20, light: 26 },
  webm: { best: null, high: 24, light: 32 },
};
const COMPRESSION_HELP = {
  best: "Best: looks like the original. The biggest file.",
  high: "High: a file about half as big. The loss is hard to see.",
  light: "Light: a file about 4 times smaller, to send by email or chat. Some loss shows on gradients and fine text.",
};
try {
  choices = { ...choices, ...JSON.parse(localStorage.getItem("export-choices")) };
} catch {}
const keepChoices = () => localStorage.setItem("export-choices", JSON.stringify(choices));

function openExport() {
  if (playing) togglePlay();
  exportOpen = true;
  fillExport();
  drawExport();
  drawRecentExports();
}

function closeExport() {
  exportOpen = false;
  drawExport();
}

const spell = (seconds) => {
  const s = Math.max(1, Math.round(seconds));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${pad(s % 60)} s` : ""}`;
};

const titleOf = (size, format) => `${{ 720: "720p", 1080: "1080p", 2160: "4K" }[size]} ${format.toUpperCase()}`;

function fillExport() {
  const { from, to } = workArea();
  $("export-from").value = timecode(from);
  $("export-to").value = timecode(to);
  for (const name of ["size", "format"])
    for (const b of $(`export-${name}`).children) b.classList.toggle("on", b.value === String(choices[name]));
  $("export-rate").value = choices.rate;
  if (!COMPRESSION_HELP[choices.compression]) choices.compression = "best";
  $("export-crf").value = choices.compression;
  const folders = [
    new Option("Project renders folder", "renders"),
    new Option("Downloads", "downloads"),
    ...choices.folders.map((dir) => new Option(dir.split("/").filter(Boolean).at(-1) ?? dir, dir)),
    new Option("Choose a folder…", "choose"),
  ];
  for (const o of folders) if (o.value.startsWith("/")) o.title = o.value;
  $("export-folder").replaceChildren(...folders);
  $("export-folder").value = choices.folder;
  if ($("export-folder").selectedIndex < 0) $("export-folder").value = choices.folder = "renders";
  drawExportInfo();
}

/** What the panel asks for, or null when the two times make no sense. */
function wantedExport() {
  const [start, end] = [readDuration($("export-from").value), readDuration($("export-to").value)];
  if (start === null || end === null) return null;
  const from = toFrame(start);
  const to = toFrame(end) >= film.duration - 0.5 / film.fps ? film.duration : toFrame(end);
  if (to <= from) return null;
  const crf = COMPRESSION[choices.format]?.[choices.compression] ?? null;
  return {
    from,
    to,
    size: choices.size,
    format: choices.format,
    rate: choices.rate || null,
    crf,
    folder: choices.folder,
    label: from === 0 && to === film.duration ? "film" : "extrait",
  };
}

function drawExportInfo() {
  const mov = choices.format === "mov";
  $("export-crf").disabled = mov;
  $("export-crf-help").textContent = mov
    ? "MOV keeps every detail (ProRes 4444): there is no compression to choose."
    : `Compression makes the file smaller by dropping detail you barely see. ${COMPRESSION_HELP[choices.compression]}`;
  const wanted = wantedExport();
  $("export-go-label").textContent = `Export ${titleOf(choices.size, choices.format)}`;
  $("export-go").disabled = !wanted || !!app.exporting;
  $("export-info").classList.toggle("bad", !wanted);
  if (!wanted) return void ($("export-info").textContent = "The end must come after the start, for example 0:00:12:00.");
  const k = wanted.size / Math.min(film.width, film.height);
  const side = (n) => 2 * Math.round((n * k) / 2);
  const rate = wanted.rate ? (wanted.rate.includes("/") ? wanted.rate.split("/").reduce((a, b) => a / b) : Number(wanted.rate)) : film.fps;
  const pace = Number(localStorage.getItem(`export-pace:${wanted.size}`)); // seconds per frame, from the last export
  const guess = pace ? `. About ${spell(pace * (wanted.to - wanted.from) * rate)} to export` : "";
  $("export-info").textContent = `Duration ${timecode(wanted.to - wanted.from)} · ${side(film.width)} × ${side(film.height)}${guess}`;
}

for (const name of ["size", "format"])
  $(`export-${name}`).onclick = (e) => {
    const button = e.target.closest("button");
    if (!button) return;
    choices[name] = name === "size" ? Number(button.value) : button.value;
    keepChoices();
    fillExport();
  };
$("export-rate").onchange = () => {
  choices.rate = $("export-rate").value;
  keepChoices();
  drawExportInfo();
};
$("export-crf").onchange = () => {
  choices.compression = $("export-crf").value;
  keepChoices();
  drawExportInfo();
};
$("export-folder").onchange = () => {
  const value = $("export-folder").value;
  if (value !== "choose") {
    choices.folder = value;
    keepChoices();
    drawRecentExports(); // the list follows the folder
    return;
  }
  $("export-folder").value = choices.folder;
  inOrder(async () => {
    const { dir } = await ask("/api/choose-folder", {});
    if (!dir) return;
    choices.folders = [dir, ...choices.folders.filter((d) => d !== dir)].slice(0, 5);
    choices.folder = dir;
    keepChoices();
    fillExport();
    drawRecentExports();
  });
};

// Export opens a panel docked on the right, the whole height under the header, that pushes the editor aside.
$("export").onclick = () => (exportOpen ? closeExport() : openExport());

async function drawRecentExports() {
  if (!app.open) return;
  const { files } = await ask("/api/exports", { folder: choices.folder }).catch(() => ({ files: [] }));
  const size = (bytes) => (bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
  const button = (title, icon, act) => {
    const b = make("button", "xp-icon");
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.append(svgOf(icon));
    b.onclick = act;
    return b;
  };
  $("export-list").replaceChildren(
    ...(files.length
      ? files.map((f) => {
          const li = make("li");
          const what = make("span", "what");
          what.append(make("span", "", f.name), make("small", "", `${shortDate(f.at)} · ${size(f.size)}`));
          li.title = f.path;
          li.append(what, button("Play", SVG.play, () => revealPath("file", f.path)), button("Show in Finder", SVG.finder, () => revealPath("export", f.path)));
          return li;
        })
      : [make("li", "none", "Nothing exported yet.")]),
  );
}
$("export-renders").onclick = () => inOrder(() => ask("/api/reveal", { what: "folder", folder: choices.folder }));

for (const id of ["export-from", "export-to"]) {
  $(id).onfocus = () => $(id).select();
  $(id).oninput = () => {
    drawExportInfo();
    const wanted = wantedExport();
    if (wanted) setWork(wanted.from, wanted.to); // the cursors follow what is typed
  };
}
$("export-panel").onkeydown = (e) => {
  e.stopPropagation();
  if (e.key === "Escape") closeExport();
};
$("export-form").onsubmit = (e) => {
  e.preventDefault();
  const wanted = wantedExport();
  if (!wanted || $("export-go").disabled) return;
  $("export-go").disabled = true;
  inOrder(async () => {
    try {
      app.exporting = (await ask("/api/export", wanted)).exporting;
      app.exported = null;
    } finally {
      drawExport();
    }
  });
};


$("export-stop").onclick = () => {
  if (!app.exporting) {
    app.exported = null; // the result is put away
    return drawExport();
  }
  $("export-stop").disabled = true;
  ask("/api/export-stop", {}).catch((error) => say(error.message, true));
};
const reveal = (what) => inOrder(() => ask("/api/reveal", { what }));
const revealPath = (what, path) => inOrder(() => ask("/api/reveal", { what, path, folder: choices.folder }));
$("export-reveal").onclick = () => reveal("export");
$("export-open").onclick = $("export-file").onclick = () => reveal("file");
$("export-close").onclick = closeExport;

function drawExport() {
  const now = app.exporting;
  const last = !now && app.exported;
  $("export").disabled = !app.open;
  $("export-label").textContent = now ? `Export ${now.percent} %` : "Export";
  if ($("export-panel").hidden === exportOpen) {
    $("export-panel").hidden = !exportOpen;
    fitStage(); // the panel takes room from the picture and the timeline
    if (film) drawTimeline();
  }
  $("export-job").hidden = !(now || last);
  if (film && exportOpen) drawExportInfo();
  if (!now && !last) return;

  const job = now ?? last;
  const file = last?.path?.split("/").at(-1) ?? "";
  $("export-job").classList.toggle("bad", !!last && !last.ok);
  $("export-badge").textContent = (job.title ?? "MP4").split(" ").at(-1);
  $("export-title").hidden = !!file;
  $("export-title").textContent = job.title ?? "Export";
  $("export-file").hidden = !file;
  $("export-file").textContent = file;
  const weight = last?.bytes ? ` · ${(last.bytes / 1e6).toLocaleString("en-GB", { maximumFractionDigits: 1 })} MB` : "";
  $("export-stage").textContent = now
    ? `${now.stage} · ${now.percent} %`
    : last.ok
      ? `${job.title ?? ""} · done in ${spell(last.seconds)}${weight}`
      : `Failed: ${last.message}`;
  $("export-stop").title = now ? "Cancel the export" : "Close";
  $("export-bar").hidden = !now;
  $("export-bar").value = now?.percent ?? 0;
  $("export-time").hidden = !now;
  if (now)
    $("export-time").textContent = `${now.left === null ? "Estimating time left…" : `About ${spell(now.left)} left`} · ${spell((Date.now() - now.startedAt) / 1000)} elapsed`;
  drawExportShots(now);
  $("export-where").textContent = last?.path ? last.path.split("/").slice(0, -1).join("/") : "";
  $("export-where").hidden = $("export-actions").hidden = !last?.path;
}

/** One line per shot. Without news of each shot, the lines only give the names. */
function drawExportShots(now) {
  const list = $("export-shots");
  list.hidden = !now;
  if (!now) return list.replaceChildren();
  if (list.children.length !== now.shots.length)
    list.replaceChildren(
      ...now.shots.map(() => {
        const li = make("li");
        const bar = make("progress");
        bar.max = 100;
        li.append(make("span"), bar, make("small"));
        return li;
      }),
    );
  now.shots.forEach((shot, i) => {
    const [name, bar, text] = list.children[i].children;
    const total = shot.to - shot.from;
    const known = now.perShot || shot.done === total;
    name.textContent = name.title = shot.id;
    bar.value = (100 * shot.done) / total;
    text.textContent = !known ? "" : shot.done === total ? "✓" : `${Math.floor((100 * shot.done) / total)} %`;
    list.children[i].classList.toggle("now", shot.done > 0 && shot.done < total);
  });
}

function drawAll() {
  $("film-name").textContent = app.open ? app.name : "Projects";
  $("project-btn").title = app.open ? app.dir : "Project menu";
  drawVersion();
  drawExport();
  if (!app.open) return void showProjects().catch((error) => sayHome(error.message, true));
  $("total").disabled = false;
  if (document.activeElement !== $("total")) $("total").value = timecode(film.duration);
  fitStage();
  drawChat();
  drawShotTab();
  drawTimeline();
}

// ---- sliders ----
// The yellow part of a slider: from its start to the ear, or from 0 when the slider goes below it (Speed).

function fillRange(range) {
  const min = Number(range.min || 0);
  const max = Number(range.max || 100);
  const at = (v) => `${(100 * (clamp(v, min, max) - min)) / (max - min || 1)}%`;
  const value = Number(range.value);
  const zero = min < 0 && max > 0 ? 0 : min;
  range.style.setProperty("--from", at(Math.min(zero, value)));
  range.style.setProperty("--to", at(Math.max(zero, value)));
}
addEventListener("input", (e) => e.target.matches?.('input[type="range"]') && fillRange(e.target), true);
new MutationObserver(() => document.querySelectorAll('input[type="range"]').forEach(fillRange)).observe(document.body, { childList: true, subtree: true });
document.querySelectorAll('input[type="range"]').forEach(fillRange);

// ---- updates ----
// The server compares this editor with the main branch on GitHub. A newer version shows a button in the header:
// its menu lists what changed and installs it (git pull, then a restart).

let update = null;
let editorVersion = ""; // this editor's own version, shown in the project menu and on the Projects page
function drawEditorVersion() {
  $("home-version").textContent = `Editor v${editorVersion}`;
  $("app-version").textContent = `Editor v${editorVersion}`;
}
function drawUpdate() {
  $("update").hidden = !update;
  if (update) $("update-label").textContent = `Update · v${update.version}`;
}
ask("/api/update").then(
  (r) => {
    update = r.update;
    editorVersion = r.version;
    drawEditorVersion();
    drawUpdate();
  },
  () => {},
);
$("update").onclick = () => openUpdate($("update"));
const openUpdate = (owner) =>
  openMenu(
    owner,
    [
      ...update.changes.flatMap((c) => [`v${c.version} · ${c.date}`, ...c.changes.map((line) => ({ none: line }))]),
      "-",
      ["Install the update and restart", installUpdate, { icon: SVG.export }],
    ],
    "right",
  );
/** "Check for updates": asks GitHub now, then offers the update or says the editor is up to date. */
// Its status shows in a small menu under the version button: checking, up to date, the update, or why it could not look.
function checkNow(owner) {
  if (menuOwner === owner) return closeMenu();
  const show = (line, bad) => {
    closeMenu();
    openMenu(owner, [`Editor v${editorVersion}`, { none: line, bad }], "right");
  };
  show("Checking for updates…");
  inOrder(async () => {
    let r;
    try {
      r = await ask("/api/update-check", {});
    } catch (error) {
      if (menuOwner === owner) show(error.message, true);
      return;
    }
    update = r.update;
    editorVersion = r.version;
    drawEditorVersion();
    drawUpdate();
    if (menuOwner !== owner) return; // closed meanwhile: the yellow Update button still says it
    if (r.problem) return show(r.problem, true);
    if (!update) return show("Up to date.");
    closeMenu();
    openUpdate(owner);
  });
}
$("home-version").onclick = () => checkNow($("home-version"));
$("app-version").onclick = () => checkNow($("app-version"));
const installUpdate = () =>
  inOrder(async () => {
    $("update").disabled = true;
    $("update-label").textContent = "Updating…";
    try {
      await ask("/api/update", {});
      restarting = true;
    } catch (error) {
      $("update").disabled = false;
      drawUpdate();
      throw error;
    }
  });

// ---- versions ----

const shortTime = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** Next to the film's name: the version the files come from, and whether they changed since. */
function drawVersion() {
  const btn = $("version-btn");
  const v = app.open ? app.versions : null;
  btn.hidden = !v;
  if (!v) return;
  const entry = v.list.find((x) => x.n === v.current);
  btn.classList.toggle("edited", v.edited);
  $("version-label").textContent = !entry ? "Not saved as a version" : v.edited ? `v${entry.n} · Edited` : `v${entry.n}`;
  btn.title = !entry
    ? "No version saved yet. ⌘S saves one."
    : `v${entry.n} · ${entry.name} · ${shortDate(entry.at)} ${shortTime(entry.at)}${v.edited ? "\nChanged since. ⌘S saves a new version." : ""}`;
}

function openVersions() {
  const btn = $("version-btn");
  if (btn.hidden) return;
  const v = app.versions;
  const next = (v.list[0]?.n ?? 0) + 1;
  openMenu(btn, [
    "Versions",
    ...(v.list.length
      ? v.list.map((x) => [
          `v${x.n} · ${x.name}`,
          () => restoreVersion(x),
          { sub: `${shortDate(x.at)} ${shortTime(x.at)} · ${x.changed} file${x.changed === 1 ? "" : "s"} changed`, on: x.n === v.current },
        ])
      : [{ none: "No version yet." }]),
  ]);
  // the name field goes first: the menu is where a version is saved
  const form = make("form", "save-version");
  const input = make("input");
  input.placeholder = `Version ${next}`;
  input.setAttribute("aria-label", "Name of the new version");
  input.spellcheck = false;
  const save = make("button", "", "Save version");
  save.type = "submit";
  form.append(input, save);
  form.onsubmit = (e) => {
    e.preventDefault();
    closeMenu();
    inOrder(async () => {
      take(await ask("/api/version-save", { name: input.value }));
      say(`Saved as v${next}`);
    });
  };
  const menu = $("nav-menu");
  menu.prepend(form, make("hr"));
  input.focus();
}
$("version-btn").onclick = openVersions;

const restoreVersion = (x) =>
  inOrder(async () => {
    if (x.n === app.versions.current && !app.versions.edited) return say(`v${x.n} is already the current version`);
    say(`Restoring v${x.n}…`);
    take(await ask("/api/version-restore", { n: x.n }), { reload: true });
    say(`v${x.n} restored. ⌘Z undoes it.`);
  });

// ---- news from the server ----

const refresh = (options) => inOrder(async () => take(await ask("/api/state"), options));

/** A Claude finished, or a file changed: the film loads again, once the person lets go of what they drag. */
let changeWaits = null;
function filmChanged() {
  clearTimeout(changeWaits);
  if (drag || lasso) return void (changeWaits = setTimeout(filmChanged, 250));
  say("Film changed, updating…");
  refresh({ reload: true }).then(() => say(""));
}

const events = new EventSource("/events");
let restarting = false;
events.onopen = () => (restarting ? location.reload() : refresh());
$("stale").onclick = () =>
  inOrder(async () => {
    $("stale").disabled = true;
    $("stale").querySelector("span").textContent = "Restarting…";
    try {
      await ask("/api/restart", {});
      restarting = true;
    } catch (error) {
      $("stale").disabled = false;
      $("stale").querySelector("span").textContent = "New version";
      throw error;
    }
  });
events.onerror = () => say("The server is not answering.", true);
events.onmessage = ({ data }) => {
  const news = JSON.parse(data);
  if (news.type === "stale") $("stale").hidden = false;
  else if (news.type === "update") (update = news.update), drawUpdate();
  else if (news.type === "chat") {
    chat = news.chat;
    drawChat();
  } else if (news.type === "chat-text") {
    const task = chat.tasks?.find((t) => t.id === news.id);
    if (!task) return;
    if (task.messages.at(-1)?.role !== "claude") task.messages.push({ role: "claude", text: "" });
    task.messages.at(-1).text += news.text;
    drawChat();
  } else if (news.type === "preview-ready") refresh({ reload: true });
  else if (news.type === "preview-failed") message(`Preview impossible : ${news.message}`);
  else if (news.type === "film-changed") {
    sounds.clear(); // a sound may have been replaced under the same name
    if (mediaOpen) loadAssets();
    filmChanged();
  } else if (news.type === "export-progress") {
    app.exporting = news.progress;
    drawExport();
  } else if (news.type === "export-done") {
    const { exported } = news;
    app.exporting = null;
    app.exported = exported; // null: cancelled, the form comes back
    $("export-stop").disabled = false;
    if (!exported) say("Export cancelled");
    if (!exported) {
    } else if (exported.ok) localStorage.setItem(`export-pace:${exported.size}`, exported.seconds / exported.frames);
    if (exported) exportOpen = true; // closed or not, the result shows
    drawExport();
    if (exported) drawRecentExports();
  }
};

setPlaying(false);
tick();
