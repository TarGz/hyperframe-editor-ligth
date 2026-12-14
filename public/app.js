const $ = (id) => document.getElementById(id);
const NAMES = 44; // where the tracks start, after the column of eyes, same as --names in app.css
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
    if (chat.status === "working") say("Claude s'arrête…");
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
  settings = next.settings ?? {};
  chat = next.chat;
  if (!sameFilm) {
    tabs = [];
    view = { zoom: 1, x: 0, y: 0 };
    unapplied = {};
    loadWork();
    newShot = noteTime = null;
    opened = null;
    time = 0;
    zoom = 0;
    $("zoom").value = 0;
    sceneLength = {};
    selected.clear();
    dropPlayers();
  }
  const keys = new Set(film.clips.map((c) => c.key));
  selected = new Set([...selected].filter((k) => keys.has(k)));
  tabs = tabs.filter((k) => keys.has(k));
  if (!openedClip()) opened = null;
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
  next.addEventListener("error", (e) => coming === next && message(`Preview : ${e.detail?.message ?? "erreur"}`));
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

const PLACE = ["position", "left", "top", "width", "height"];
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
    if (old.key !== next.key || old.hidden !== next.hidden || old.automation !== next.automation) return false;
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

// ---- pointing at something in the picture ----

let aim = null; // what the next message is about: { el, key, selector, tag, text, html, src, label }

const KINDS = { img: "Image", video: "Vidéo", svg: "Dessin", canvas: "Rendu 3D ou canvas" };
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
    const clip = film.clips.find((c) => c.sel && el.closest(c.sel));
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
      label: KINDS[tag] ?? (short ? `« ${short} »` : "Bloc"),
    };
    newShot = null;
    if (noteTime !== null) closeNote();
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
  if (!used) togglePlay();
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
  pause: '<path d="M7 5h3v14H7zM14 5h3v14h-3z"/>',
};
const icon = (name, className = "") => `<svg class="${className}" viewBox="0 0 24 24">${ICONS[name]}</svg>`;

/** Picture: clips side by side on one track, and a clip drawn over another on the track above. Sound: its own tracks. */
function rowsOf() {
  const levels = [];
  const placed = [];
  for (const clip of film.clips.filter((c) => c.kind !== "audio" && (!opened || c.key === opened))) {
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
    if (row.sound) {
      const hidden = row.clips.every((c) => c.hidden);
      const eye = make("button", `eye${hidden ? " off" : ""}`);
      eye.innerHTML = icon("eye");
      eye.title = "Couper ou remettre le son de la piste";
      eye.onclick = () => edit({ type: "hide", keys: row.clips.map((c) => c.key), hidden: !hidden });
      name.append(eye);
      lane.dataset.track = row.track;
    }
    lane.onpointerdown = (e) => {
      if (e.target === lane) letGo();
    };
    for (const clip of row.clips) {
      const source = !row.sound && selected.has(clip.key) && sourceRange(clip);
      if (source) {
        const ghost = make("div", "ghost");
        const from = Math.max(source.start, 0);
        ghost.style.left = `${from * k}px`;
        ghost.style.width = `${Math.max(0, source.end - from) * k}px`;
        lane.append(ghost);
      }
      lane.append(drawBar(clip, k));
    }
    line.append(name, lane);
    body.append(line);
  }
  $("rows").replaceChildren(body);
  drawTime();
}

function drawBar(clip, k) {
  const bar = make("div", `bar ${clip.kind}`);
  bar.classList.toggle("on", selected.has(clip.key));
  bar.classList.toggle("off", clip.hidden);
  bar.classList.toggle("locked", clip.locked);
  bar.dataset.key = clip.key;
  bar.title = `${clip.id}\n${clip.src ?? ""}`;
  place(bar, clip, k);
  const width = clip.duration * k;
  bar.classList.toggle("narrow", width < 44);
  if (width >= 44) {
    const chip = make("button", "chip");
    chip.innerHTML = icon(clip.kind, "kind") + icon("eye", "see");
    chip.title = clip.kind === "audio" ? "Couper ou remettre ce son" : "Masquer ou afficher le plan";
    chip.onpointerdown = (e) => e.stopPropagation();
    chip.onclick = () => edit({ type: "hide", keys: [clip.key], hidden: !clip.hidden });
    bar.append(chip);
  }
  if (width >= 64) bar.append(make("span", "label-text", clip.id));
  bar.onpointerdown = (e) => grab(e, clip.key);
  bar.onpointermove = (e) =>
    !drag && (bar.style.cursor = !clip.locked && !e.target.closest(".chip") && gripOf(e, bar) ? "ew-resize" : "default");
  return bar;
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
    tick.style.width = `${Math.min(step, film.duration - t) * k}px`;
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
  drawWork();
}

function drawTime() {
  if (!film) return;
  const x = time * scale();
  $("playhead").style.left = `${NAMES + x}px`;
  if ($("head-mark")) $("head-mark").style.left = `${x}px`;
  $("timecode").textContent = timecode(time);
  $("frames").textContent = `${pad(Math.round(time * film.fps), 5)} (${film.fps} fps)`;
  const clip = clipAt(time);
  drawWhere();
  $("clip-name").textContent = clip && !opened ? `Film · ${clip.id.toUpperCase()}` : "Film";
}

/** The picture on screen at `t`: the last one wins, as it is drawn on top. */
const clipAt = (t) =>
  openedClip() ??
  film.clips.filter((c) => c.kind !== "audio" && !c.hidden && t >= c.start - 1e-4 && t < endOf(c) - 1e-4).at(-1);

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
      cross.title = `Fermer ${name}`;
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
    const askClaude = make("button", "", "Demander des réglages à Claude");
    askClaude.onclick = () => {
      if (noteTime !== null) closeNote();
      $("chat-text").value = "Ajoute des réglages à ce plan pour ";
      $("chat-text").focus();
    };
    return $("settings-list").replaceChildren(make("p", "", "Ce plan n'a pas encore de réglages."), askClaude);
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

/** Nothing selected, nothing pointed at. */
function letGo() {
  aim = null;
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

function grab(e, key) {
  if (e.button !== 0) return;
  e.preventDefault();
  if (pressedTwice(key, e) && !opened) return openShot(key);
  const clip = film.clips.find((c) => c.key === key);
  const grip = gripOf(e, e.currentTarget);
  const wasSelected = selected.has(key);
  const adding = e.shiftKey || e.metaKey;
  pick(key, e);
  if (clip.locked) return say(`${clip.id} a un timing calculé : il ne se modifie pas ici.`, true);
  if (adding && !selected.has(key)) return;
  const moving = grip ? [clip] : film.clips.filter((c) => selected.has(c.key));
  const still = film.clips.filter((c) => !moving.includes(c));
  for (const ghost of document.querySelectorAll(".ghost")) ghost.hidden = !grip; // it shows how far a trim can go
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

$("scroll").addEventListener("pointerdown", (e) => {
  if (film && ["scroll", "sheet", "rows"].includes(e.target.id)) letGo(); // the empty space under the tracks
});
$("ruler").onpointerdown = (e) => {
  if (!film || e.button !== 0) return;
  scrubbing = true;
  scrub(e);
};

let resizing = null;
$("splitter").onpointerdown = (e) => (resizing = { y: e.clientY, height: $("timeline").offsetHeight });

addEventListener("pointermove", (e) => {
  if (workDrag) workTo(e);
  else if (scrubbing) scrub(e);
  else if (drag) dragTo(e);
  else if (resizing) {
    $("timeline").style.height = `${clamp(resizing.height + resizing.y - e.clientY, 160, innerHeight - 180)}px`;
    fitStage();
  }
});
addEventListener("pointerup", () => {
  if (drag) drop();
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

let noteTime = null; // set while the field holds a note instead of a message to Claude
let draft = ""; // the message that was being written when the note started

function startNote() {
  if (!film) return;
  if (playing) togglePlay();
  if (noteTime === null) {
    draft = $("chat-text").value;
    $("chat-text").value = "";
  }
  noteTime = time;
  newShot = aim = null;
  drawWhere();
  $("chat-text").focus();
}

function closeNote() {
  noteTime = null;
  $("chat-text").value = draft;
  draft = "";
  $("chat-text").blur();
  drawWhere();
}

function saveNote() {
  const note = { time: noteTime, key: clipAt(noteTime)?.key ?? null, text: $("chat-text").value };
  if (!note.text.trim()) return closeNote();
  inOrder(async () => {
    notes = (await ask("/api/note", note)).notes;
    closeNote();
    drawNotes();
    drawTimeline();
  });
}

/** Hands all the notes to Claude at once. It deletes each one from the list when it is done. */
$("notes-send").onclick = () => {
  if (!notes.length || chat.status === "working") return;
  if (playing) togglePlay();
  const text = notes.length > 1 ? `Traite mes ${notes.length} retours.` : "Traite mon retour.";
  chatDo("chat", { text, time, key: clipAt(time)?.key ?? null });
};

function drawNotes() {
  $("pending").hidden = !notes.length;
  $("pending-title").textContent = `${notes.length} retour${notes.length > 1 ? "s" : ""} en attente`;
  $("notes-send").textContent = notes.length > 1 ? `Envoyer les ${notes.length} retours` : "Envoyer le retour";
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

// ---- Claude ----

let newShot = null; // where the next message asks for a new shot, after a click on "+"

function where() {
  const target = aim && { selector: aim.selector, tag: aim.tag, text: aim.text, html: aim.html, src: aim.src };
  return { opened, time, key: aim?.key ?? clipAt(time)?.key ?? null, selected: [...selected], target };
}

function drawWhere() {
  const names = film.clips.filter((c) => selected.has(c.key)).map((c) => c.id.toUpperCase());
  const shot = names.length > 3 ? `${names.length} plans` : names.join(", ") || clipAt(time)?.id.toUpperCase() || "Film";
  const owner = aim && film.clips.find((c) => c.key === aim.key);
  if (aim && !owner) aim = null;
  const about = aim ? `${aim.label} · ${owner.id.toUpperCase()}` : shot;
  const noting = noteTime !== null;
  $("chat-where").textContent = noting
    ? `Retour · ${clipAt(noteTime)?.id.toUpperCase() ?? "Film"} · ${timecode(noteTime)}`
    : newShot === null
      ? `${about} · ${timecode(time)}`
      : `Nouveau plan à ${timecode(newShot)}`;
  $("chat-text").placeholder = noting
    ? "Écris ton retour, il attendra dans la liste"
    : newShot === null
      ? "Dis à Claude ce qu'il faut changer"
      : "Décris le nouveau plan";
  const stoppable = !noting && chat.status === "working";
  $("chat-send").textContent = noting ? "Ajouter le retour" : stoppable ? "■ Stop" : "Envoyer";
  $("chat-send").classList.toggle("stop", stoppable);
}

function drawChat() {
  const log = $("chat-log");
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.replaceChildren(...chat.messages.filter((m) => m.text).map((m) => make("li", m.role, m.text)));
  if (atEnd || chat.status === "working") log.scrollTop = log.scrollHeight;

  const working = chat.status === "working";
  const step = chat.messages.at(-1)?.role === "step" ? ` · ${chat.messages.at(-1).text}` : "";
  document.body.classList.toggle("claude", working);
  $("hand").hidden = chat.status === "idle";
  $("hand-text").textContent = working ? `Claude utilise l'éditeur${step}` : "Tu as la main";
  $("hand-button").textContent = working ? "Reprendre la main" : "Rendre la main à Claude";
  $("hand-leave").hidden = working;
  $("hand-time").hidden = !working;
  drawElapsed();
  $("notes-send").disabled = working;
  if (film) drawWhere();
  $("new-shot").disabled = working;
}

/** Claude cannot say how much is left, so the editor shows that it is alive and for how long. */
function drawElapsed() {
  if (chat.status !== "working" || !chat.since) return;
  const s = Math.max(0, Math.floor((Date.now() - chat.since) / 1000));
  for (const el of document.querySelectorAll(".elapsed")) el.textContent = `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
setInterval(drawElapsed, 1000);

const chatDo = (path, body = {}) =>
  inOrder(async () => {
    chat = (await ask(`/api/${path}`, body)).chat;
    drawChat();
  });

function sendChat() {
  const text = $("chat-text").value;
  if (!film || !text.trim() || chat.status === "working") return;
  if (playing) togglePlay();
  inOrder(async () => {
    chat = (await ask("/api/chat", { ...where(), text, newShot })).chat;
    $("chat-text").value = "";
    newShot = null;
    drawWhere();
    drawChat();
  });
}

const submit = () => (noteTime === null ? sendChat() : saveNote());
$("chat-send").onclick = () => (noteTime === null && chat.status === "working" ? chatDo("chat-stop") : submit());
$("chat-new").onclick = () => film && chatDo("chat-new");
$("hand-button").onclick = () => (chat.status === "working" ? chatDo("chat-stop") : chatDo("chat-resume", where()));
$("hand-leave").onclick = () => chatDo("chat-leave");
$("new-shot").onclick = () => {
  if (!film) return;
  if (playing) togglePlay();
  if (noteTime !== null) closeNote();
  newShot = time;
  aim = null;
  drawWhere();
  $("chat-text").focus();
};
$("chat-text").onkeydown = (e) => {
  e.stopPropagation();
  if (e.key === "Escape" && noteTime !== null) return closeNote();
  if (e.key === "Escape") {
    newShot = aim = null;
    if (film) drawWhere();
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
  if (!to) return say("Durée non comprise. Écris 90, 1:30 ou 0:01:30:00.", true);
  edit({ type: "duration", to: toFrame(to) });
};

// ---- keys and buttons ----

addEventListener("keydown", (e) => {
  // Pointing at something in the picture puts the cursor in the chat: while it is empty, Space over the picture is still the hand.
  if (e.key === " " && e.target.id === "chat-text" && !e.target.value && $("stage").matches(":hover")) e.target.blur();
  else if (!film || !$("home").hidden || e.target.matches("textarea, #total, #view-zoom, #settings input:not([type=range]), #settings select")) return;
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
  else if (key === "arrowleft") run(() => seek(time - step));
  else if (key === "arrowright") run(() => seek(time + step));
  else if (key === "home") run(() => seek(range().from));
  else if (key === "end") run(() => seek(film.duration));
  else if (key === "c" && !e.repeat) run(cut);
  else if (key === "n") run(startNote);
  else if (key === "escape" && placing) run(() => endPlacing(false));
  else if (key === "escape" && drag) run(cancelDrag);
  else if (key === "escape" && opened) run(closeShot);
  else if ((key === "backspace" || key === "delete") && selected.size) run(() => edit({ type: "delete", keys: [...selected] }));
});

// Space must always mean play, never "press the last button clicked".
addEventListener("click", (e) => e.target.closest("button")?.blur());

$("play").onclick = togglePlay;

// ---- projects ----

const sayHome = (text, bad = false) => {
  $("home-message").textContent = text;
  $("home-message").classList.toggle("bad", bad);
};

function openProject(dir) {
  if (app.open && dir === app.dir) return showFilm();
  sayHome(dir ? "Ouverture…" : "Choisis un dossier dans la fenêtre du Finder.");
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
  fitStage();
  drawTimeline();
}

async function showProjects() {
  if (playing) togglePlay();
  $("home").hidden = false;
  const { projects } = await ask("/api/projects");
  if (!projects.length) sayHome("Aucun projet pour l'instant. Ouvre un dossier HyperFrames.");
  $("projects").replaceChildren(
    ...projects.map((p) => {
      const li = make("li");
      const card = make("button", app.open && p.dir === app.dir ? "on" : "");
      const when = p.at ? new Date(p.at).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" }) : "";
      card.append(make("b", "", p.name), make("small", "", p.missing ? "Dossier introuvable" : when), make("small", "path", p.dir));
      card.disabled = p.missing;
      card.onclick = () => openProject(p.dir);
      li.append(card);
      return li;
    }),
  );
}

$("back").onclick = () => {
  sayHome("");
  showProjects().catch((error) => sayHome(error.message, true));
};
$("open").onclick = () => openProject();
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
  say(`À exporter : ${timecode(now.from)} → ${timecode(now.to)}`);
}

$("work-on").ondblclick = () => {
  if (!film) return;
  setWork(0, film.duration);
  fillExport();
  say("À exporter : tout le film");
};

let exportOpen = false;

function openExport() {
  if (playing) togglePlay();
  exportOpen = true;
  fillExport();
  drawExport();
}

function closeExport() {
  exportOpen = false;
  drawExport();
}

const spell = (seconds) => {
  const s = Math.max(1, Math.round(seconds));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${pad(s % 60)} s` : ""}`;
};

function fillExport() {
  const { from, to } = workArea();
  $("export-from").value = timecode(from);
  $("export-to").value = timecode(to);
  drawExportInfo();
}

/** What the panel asks for, or null when the two times make no sense. */
function wantedExport() {
  const size = Number($("export-size").value);
  const [start, end] = [readDuration($("export-from").value), readDuration($("export-to").value)];
  if (start === null || end === null) return null;
  const from = toFrame(start);
  const to = toFrame(end) >= film.duration - 0.5 / film.fps ? film.duration : toFrame(end);
  if (to <= from) return null;
  return { from, to, size, label: from === 0 && to === film.duration ? "film" : "extrait" };
}

function drawExportInfo() {
  const wanted = wantedExport();
  $("export-go").disabled = !wanted;
  $("export-info").classList.toggle("bad", !wanted);
  if (!wanted) return void ($("export-info").textContent = "La fin doit être après le début, par exemple 0:00:12:00.");
  const k = wanted.size / Math.min(film.width, film.height);
  const side = (n) => 2 * Math.round((n * k) / 2);
  const pace = Number(localStorage.getItem(`export-pace:${wanted.size}`)); // seconds per frame, from the last export
  const guess = pace ? `. Environ ${spell(pace * (wanted.to - wanted.from) * film.fps)} d'export` : "";
  $("export-info").textContent = `Durée ${timecode(wanted.to - wanted.from)} · ${side(film.width)} × ${side(film.height)}${guess}`;
}

$("export").onclick = () => (exportOpen ? closeExport() : openExport());
$("export-size").onchange = drawExportInfo;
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
$("export-panel").onsubmit = (e) => {
  e.preventDefault();
  const wanted = wantedExport();
  if (!wanted) return;
  $("export-go").disabled = true;
  inOrder(async () => {
    try {
      app.exporting = (await ask("/api/export", wanted)).exporting;
      app.exported = null;
    } finally {
      drawExportInfo();
      drawExport();
    }
  });
};
// The panel stays while it exports and once it is done. Only the empty form closes on a click elsewhere.
addEventListener("pointerdown", (e) => {
  if (exportOpen && !app.exporting && !app.exported && !e.target.closest("#export-panel, #export, #work")) closeExport();
});

$("export-stop").onclick = () => {
  $("export-stop").disabled = true;
  ask("/api/export-stop", {}).catch((error) => say(error.message, true));
};
$("export-again").onclick = () => {
  app.exported = null;
  fillExport();
  drawExport();
};
const reveal = (what) => inOrder(() => ask("/api/reveal", { what }));
$("export-reveal").onclick = () => reveal("export");
$("film-path").onclick = () => reveal("project");

function drawExport() {
  const now = app.exporting;
  const last = !now && app.exported;
  $("export").disabled = !app.open;
  $("export").textContent = now ? `Export ${now.percent} %` : "Exporter";
  $("export-panel").hidden = !exportOpen || !!now || !!last;
  $("export-status").hidden = !exportOpen || !(now || last);
  if (!now && !last) return;

  $("export-status").classList.toggle("bad", !!last && !last.ok);
  $("export-stage").textContent = now ? now.stage : last.ok ? last.message : `Export raté : ${last.message}`;
  $("export-percent").textContent = now ? `${now.percent} %` : "";
  $("export-bar").hidden = !now;
  $("export-bar").value = now?.percent ?? 0;
  const spent = now ? (Date.now() - now.startedAt) / 1000 : last.seconds;
  $("export-time").textContent = now
    ? `${now.left === null ? "Calcul du temps restant…" : `Reste environ ${spell(now.left)}`} · ${spell(spent)} écoulées`
    : `En ${spell(spent)}`;
  drawExportShots(now);
  $("export-path").textContent = last?.path ?? "";
  $("export-path").hidden = $("export-reveal").hidden = !last?.path;
  $("export-again").hidden = !!now;
  $("export-stop").hidden = !now;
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
  $("film-name").textContent = app.open ? app.name : "";
  $("film-path").textContent = app.dir ?? "";
  $("film-path").hidden = !app.open;
  drawExport();
  if (!app.open) return void showProjects().catch((error) => sayHome(error.message, true));
  $("total").disabled = false;
  if (document.activeElement !== $("total")) $("total").value = timecode(film.duration);
  fitStage();
  drawNotes();
  drawChat();
  drawShotTab();
  drawTimeline();
}

// ---- news from the server ----

const refresh = (options) => inOrder(async () => take(await ask("/api/state"), options));

const events = new EventSource("/events");
events.onopen = () => refresh();
events.onerror = () => say("Le serveur ne répond plus.", true);
events.onmessage = ({ data }) => {
  const news = JSON.parse(data);
  if (news.type === "chat") {
    chat = news.chat;
    drawChat();
  } else if (news.type === "chat-text") {
    if (chat.messages.at(-1)?.role !== "claude") chat.messages.push({ role: "claude", text: "" });
    chat.messages.at(-1).text += news.text;
    drawChat();
  } else if (news.type === "preview-ready") refresh({ reload: true });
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
  else if (news.type === "export-progress") {
    app.exporting = news.progress;
    drawExport();
  } else if (news.type === "export-done") {
    const { exported } = news;
    app.exporting = null;
    app.exported = exported; // null: cancelled, the form comes back
    $("export-stop").disabled = false;
    if (!exported) {
      fillExport();
      say("Export annulé");
    } else if (exported.ok) localStorage.setItem(`export-pace:${exported.size}`, exported.seconds / exported.frames);
    if (exported) exportOpen = true; // closed or not, the result shows
    drawExport();
  }
};

setPlaying(false);
tick();
