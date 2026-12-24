// Reads a HyperFrames index.html into a list of clips, and edits their timing in place.
// Only the attributes that change are rewritten: comments, spacing and everything else stay
// byte for byte as they were.

const VOID = new Set("area base br col embed hr img input link meta source track wbr".split(" "));
const RAW = new Set(["script", "style", "textarea", "title"]);
const EPS = 0.001;
export const FPS = 30;
const FRAME = 1 / FPS;

const round = (n) => Math.round(n * 1000) / 1000;
const decode = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const encode = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");

// ---- reading ----

function scan(html) {
  const doc = { tag: "#doc", attrs: new Map(), children: [], parent: null };
  let node = doc;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    if (html[lt + 1] === "/") {
      const end = html.indexOf(">", lt);
      if (end < 0) break;
      const tag = html.slice(lt + 2, end).trim().toLowerCase();
      let open = node;
      while (open && open.tag !== tag) open = open.parent;
      if (open && open !== doc) {
        for (let n = node; n !== open; n = n.parent) n.end = lt;
        open.end = end + 1;
        node = open.parent;
      }
      i = end + 1;
      continue;
    }
    const name = /^[a-zA-Z][^\s>/]*/.exec(html.slice(lt + 1, lt + 80));
    if (!name) {
      i = lt + 1;
      continue;
    }
    const el = { tag: name[0].toLowerCase(), attrs: new Map(), children: [], parent: node, start: lt };
    let p = lt + 1 + name[0].length;
    el.nameEnd = p;
    const attr = /\s*([^\s=>/"']+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/y;
    while (p < html.length && html[p] !== ">") {
      attr.lastIndex = p;
      const m = attr.exec(html);
      if (!m) {
        p++;
        continue;
      }
      const raw = m[2] ?? "";
      const value = /^["']/.test(raw) ? raw.slice(1, -1) : raw;
      const key = m[1].toLowerCase();
      if (!el.attrs.has(key)) el.attrs.set(key, { value: decode(value), start: p, end: attr.lastIndex });
      p = attr.lastIndex;
    }
    el.openEnd = p + 1;
    el.end = el.openEnd;
    node.children.push(el);
    i = el.openEnd;
    if (VOID.has(el.tag)) continue;
    if (RAW.has(el.tag)) {
      const close = html.toLowerCase().indexOf(`</${el.tag}`, i);
      const end = close < 0 ? -1 : html.indexOf(">", close);
      el.end = end < 0 ? html.length : end + 1;
      i = el.end;
      continue;
    }
    node = el;
  }
  return doc;
}

const get = (el, name) => el.attrs.get(name)?.value ?? null;
const isNumber = (v) => v !== null && v.trim() !== "" && Number.isFinite(Number(v));
const num = (v, fallback) => (isNumber(v) ? Number(v) : fallback);

function find(node, test) {
  for (const child of node.children) {
    if (test(child)) return child;
    const inside = find(child, test);
    if (inside) return inside;
  }
  return null;
}

// Never seen in the picture by themselves.
const NOT_SHOWN = new Set(["script", "style", "link", "meta", "template", "audio", "source", "track"]);
const nameOf = (el) => get(el, "id") ?? get(el, "data-hf-id");

/** Every clip of the film, in the file's order, each with the group it sits in:
 *  - an element with its own data-start;
 *  - `fixed`: an element without one (a background, a frame), there all along until an edit gives it a start;
 *  - `group`: an element without one that holds timed pictures. HyperFrames refuses a timing on it. */
function clipsIn(root) {
  const holdsPicture = (node) =>
    node.children.some((c) => (c.attrs.has("data-start") ? c.tag !== "audio" : holdsPicture(c)));
  const out = [];
  const walk = (node, parent) => {
    for (const child of node.children) {
      if (child.attrs.has("data-start")) out.push({ el: child, parent });
      else if (NOT_SHOWN.has(child.tag)) walk(child, parent);
      else if (holdsPicture(child)) {
        if (nameOf(child)) out.push({ el: child, parent, group: true });
        walk(child, nameOf(child) ? child : parent);
      } else if (nameOf(child)) out.push({ el: child, parent, fixed: true });
      else walk(child, parent);
    }
  };
  walk(root, null);
  return out;
}

/** What the film's own <style> says for one plain selector (#id or .class). */
function cssIn(html) {
  const rules = new Map();
  for (const [, css] of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi))
    for (const [, selectors, body] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g))
      for (const one of selectors.split(",").map((t) => t.trim()))
        if (/^[#.][\w-]+$/.test(one)) rules.set(one, `${rules.has(one) ? `${rules.get(one)};` : ""}${body.trim().replace(/;$/, "")}`);
  return rules;
}

const hasRateLane = (automation) => !!automation && /"target"\s*:\s*"rate"/.test(automation);

const NO_TRACK = -1; // an element without a timing is on no track
const holds = (a, b) => a !== b && a.el.start <= b.el.start && b.el.end <= a.el.end;
/** The timed clips inside a group, however deep. */
const heldBy = (clips, group) => clips.filter((c) => !c.fixed && !c.group && holds(group, c));

/** `sourceDuration(src)` gives a media file's length in seconds, or null. */
export function readFilm(html, sourceDuration = () => null) {
  const root = find(scan(html), (n) => n.attrs.has("data-composition-id"));
  if (!root) throw new Error("index.html has no composition (data-composition-id).");
  const css = cssIn(html);
  let index = -1; // counts the timed clips only
  const clips = clipsIn(root).map(({ el, parent, fixed = false, group = false }) => {
    if (!fixed && !group) index++;
    const compositionSrc = get(el, "data-composition-src");
    const isScene = compositionSrc !== null || el.attrs.has("data-composition-id");
    const isMedia = el.tag === "video" || el.tag === "audio";
    const hfId = get(el, "data-hf-id");
    const id = get(el, "id");
    const src = compositionSrc ?? get(el, "src");
    const rate = num(get(el, "data-playback-rate"), 1) || 1;
    const offset = isScene
      ? num(get(el, "data-playback-start"), num(get(el, "data-media-start"), 0))
      : num(get(el, "data-media-start"), num(get(el, "data-playback-start"), 0));
    const sourceLength = isMedia && src ? sourceDuration(src) : null;
    let duration = num(get(el, "data-duration"), null);
    if (duration === null && sourceLength !== null) duration = round((sourceLength - offset) / rate);
    if (duration === null && el.tag === "img") duration = 3;
    const locked = !fixed && !group && (!isNumber(get(el, "data-start")) || duration === null || hasRateLane(get(el, "data-automation")));
    const style = get(el, "style") ?? "";
    const rule = id ? css.get(`#${id}`) ?? "" : "";
    const layer = [style, rule, ...(get(el, "class") ?? "").split(/\s+/).map((c) => css.get(`.${c}`) ?? "")].find(hasZ);
    return {
      el,
      key: hfId ?? id ?? `n${index}`,
      sel: hfId ? `[data-hf-id="${hfId}"]` : id ? `[id="${id}"]` : null,
      id: id ?? hfId ?? `${el.tag} ${index + 1}`,
      kind: isScene ? "scene" : el.tag === "audio" ? "audio" : el.tag === "video" ? "video" : "autre",
      compId: get(el, "data-composition-id"),
      src,
      start: num(get(el, "data-start"), 0),
      duration: duration ?? 0,
      offset,
      rate,
      sourceLength,
      track: fixed || group ? NO_TRACK : num(get(el, "data-track-index"), 0),
      fixed,
      group,
      parent: parent && (get(parent, "data-hf-id") ?? get(parent, "id")), // the key of the group it sits in
      z: zOf(layer),
      rule,
      link: get(el, "data-link"),
      hidden: el.attrs.has("data-hidden"),
      // The editor's own marks: a shot stretched past its material, by so many seconds at its head or tail.
      // HyperFrames ignores them: nothing plays there until the material is made.
      missingHead: Math.max(0, num(get(el, "data-hf-missing-head"), 0)),
      missingTail: Math.max(0, num(get(el, "data-hf-missing-tail"), 0)),
      // A transition the editor laid over a cut (lib/transitions.js): its kind, the two shots' ids, its settings.
      transition: get(el, "data-hf-transition"),
      between: get(el, "data-hf-between"),
      params: get(el, "data-hf-params"),
      locked,
      attrs: {
        "data-start": get(el, "data-start"),
        "data-duration": get(el, "data-duration"),
        "data-media-start": get(el, "data-media-start"),
        "data-playback-start": get(el, "data-playback-start"),
        "data-track-index": get(el, "data-track-index"),
        "data-volume": get(el, "data-volume"),
        "data-playback-rate": get(el, "data-playback-rate"),
      },
      volume: num(get(el, "data-volume"), 1),
      automation: get(el, "data-automation"),
      fadeIn: num(get(el, "data-fade-in"), 0),
      fadeOut: num(get(el, "data-fade-out"), 0),
      sound: el.tag === "audio" || (el.tag === "video" && get(el, "data-has-audio") === "true"),
      style,
    };
  });
  const duration = num(get(root, "data-duration"), Math.max(0, ...clips.map((c) => c.start + c.duration)));
  for (const c of clips) if (c.fixed) c.duration = duration;
  for (const c of clips) {
    if (!c.group) continue;
    const held = heldBy(clips, c).filter((x) => x.kind !== "audio"); // a group lasts as long as what it holds
    c.start = Math.min(...held.map((x) => x.start));
    c.duration = round(Math.max(...held.map((x) => x.start + x.duration)) - c.start);
  }
  return {
    root,
    clips,
    duration,
    width: num(get(root, "data-width"), 1920),
    height: num(get(root, "data-height"), 1080),
  };
}

/** The film as the browser receives it: no parser nodes. */
export const publicFilm = (film) => ({
  duration: film.duration,
  width: film.width,
  height: film.height,
  fps: FPS,
  // Transitions are not shown as clips: the page draws them as a badge on their cut.
  clips: film.clips.filter((c) => !c.transition).map(({ el, rule, ...clip }) => clip),
  transitions: film.clips.filter((c) => c.transition).map(({ el, rule, ...clip }) => clip),
});

// ---- writing ----

function setAttr(el, name, value) {
  const at = el.attrs.get(name);
  if (value === null) return at ? [{ start: at.start, end: at.end, text: "" }] : [];
  const text = ` ${name}="${encode(value)}"`;
  return at ? [{ start: at.start, end: at.end, text }] : [{ start: el.nameEnd, end: el.nameEnd, text }];
}

const apply = (html, patches) =>
  [...patches]
    .sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce((out, p) => out.slice(0, p.start) + p.text + out.slice(p.end), html);

/** Envelope times are relative to the clip: when its head moves by `by` seconds, so do they. */
function shiftAutomation(json, by) {
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return json;
  }
  for (const lane of data.lanes ?? []) {
    const points = lane.points ?? [];
    const kept = points.filter((p) => p.t >= by - EPS);
    const before = points.filter((p) => p.t < by - EPS).at(-1);
    const next = kept[0];
    lane.points = kept.map((p) => ({ ...p, t: round(Math.max(0, p.t - by)) }));
    if (before && !(next && next.t - by < EPS)) {
      const v = next ? before.v + ((next.v - before.v) * (by - before.t)) / (next.t - before.t) : before.v;
      lane.points.unshift({ t: 0, v: round(v) });
    }
  }
  return JSON.stringify(data);
}

const offsetAttr = (clip) =>
  clip.kind === "scene"
    ? clip.el.attrs.has("data-media-start") && !clip.el.attrs.has("data-playback-start")
      ? "data-media-start"
      : "data-playback-start"
    : "data-media-start";

function withLinked(film, keys) {
  const wanted = new Set(keys);
  const links = new Set(film.clips.filter((c) => wanted.has(c.key) && c.link).map((c) => c.link));
  return film.clips.filter((c) => wanted.has(c.key) || (c.link && links.has(c.link)));
}

/** The keys, with what each group holds in place of the group. */
const opening = (film, keys) => [
  ...new Set(keys.flatMap((key) => {
    const clip = film.clips.find((c) => c.key === key);
    return clip?.group ? heldBy(film.clips, clip).map((c) => c.key) : [key];
  })),
];

/** The attributes that give a clip its place in time. A fixed element becomes a timed clip, on a free track. */
function timing(html, film, clip, start, duration) {
  const at = { kind: clip.kind, start, duration };
  const patches = [...setAttr(clip.el, "data-start", round(start)), ...setAttr(clip.el, "data-duration", round(duration))];
  if (!clip.fixed) return patches;
  patches.push(...setAttr(clip.el, "data-track-index", freeTrack(film.clips.filter((c) => c !== clip), at)));
  const classes = (get(clip.el, "class") ?? "").split(/\s+/).filter(Boolean);
  if (!classes.includes("clip") && !cssIn(html).has(".clip")) patches.push(...setAttr(clip.el, "class", ["clip", ...classes].join(" ")));
  return patches;
}

/** The style of a copy: what the film's CSS gave to the original by its id, which the copy no longer has. */
const styleOfCopy = (clip) => (clip.rule ? [clip.rule, clip.style].filter(Boolean).join(";") : null);

/** True when index.html names #id anywhere else than in the CSS rule a copy takes along: an animation, a longer selector. */
function namedElsewhere(html, clip) {
  const named = new RegExp(`#${clip.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "g");
  return (html.match(named)?.length ?? 0) > (clip.rule ? 1 : 0);
}

function editable(film, keys) {
  const group = film.clips.find((c) => c.group && keys.includes(c.key));
  if (group) throw new Error(`${group.id} holds other clips: move it, or trim and cut the clips inside it.`);
  const clips = withLinked(film, keys);
  if (!clips.length) throw new Error("This shot no longer exists in index.html.");
  const locked = clips.find((c) => c.locked);
  if (locked) throw new Error(`${locked.id} has a computed timing: it cannot be changed here.`);
  return clips;
}

const newHfId = (html) => {
  for (;;) {
    const id = `hf-${Math.random().toString(36).slice(2, 8)}`;
    if (!html.includes(id)) return id;
  }
};

const FULL_FRAME = "position:absolute;left:0;top:0;width:100%;height:100%;object-fit:cover";

const EDITS = {
  /** A new media clip, on top of the others. `track` is the one it was dropped on, if any. */
  add(html, film, { src, kind, name, at, duration, sound, track }) {
    const { root } = film;
    const close = html.lastIndexOf("</", root.end - 1);
    if (close < root.openEnd) throw new Error("The composition in index.html is not closed: cannot add.");
    // A sound dropped inside the film does not make it longer; its end can still be pulled out.
    const left = film.duration - at;
    const length = kind === "audio" && left >= FRAME ? Math.min(duration, left) : duration;

    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^(?=\d|$)/, "m-");
    let id = base;
    for (let n = 2; html.includes(`id="${id}"`); n++) id = `${base}-${n}`;
    const hfId = newHfId(html);
    const clip = { kind, start: at, duration: length };
    const wanted = film.clips.filter((c) => c.track === track && c.track !== NO_TRACK);
    const free = wanted.length > 0 && wanted.every((c) => fits(c, clip));
    const common =
      `data-hf-id="${hfId}" id="${id}" class="clip" src="${encode(src)}" data-start="${round(at)}" ` +
      `data-duration="${round(length)}" data-track-index="${free ? track : freeTrack(film.clips, clip)}"`;
    const top = Math.max(0, ...[...html.matchAll(/z-index\s*:\s*(\d+)/g)].map((m) => Number(m[1]))) + 1;
    const style = `style="${FULL_FRAME};z-index:${top}"`;
    const tag = {
      audio: `<audio ${common} data-media-start="0" data-volume="1"></audio>`,
      video: `<video ${common} data-media-start="0" playsinline ${sound ? 'data-has-audio="true"' : "muted"} ${style}></video>`,
      image: `<img ${common} alt="" ${style}>`,
    }[kind];
    const indent = /[ \t]*$/.exec(html.slice(0, close))[0];
    const end = html.slice(0, close).trimEnd().length;
    return { patches: [{ start: end, end: close, text: `\n${indent}  ${tag}\n${indent}` }], touched: [], created: [hfId] };
  },

  /** A transition laid over a cut, above everything: its scene file is written by the server. */
  transition(html, film, { id, src, start, duration, kind, between, params }) {
    const { root } = film;
    const close = html.lastIndexOf("</", root.end - 1);
    if (close < root.openEnd) throw new Error("The composition in index.html is not closed: cannot add.");
    const clip = { kind: "scene", start, duration };
    const top = Math.max(0, ...[...html.matchAll(/z-index\s*:\s*(\d+)/g)].map((m) => Number(m[1]))) + 1;
    const tag =
      `<div data-hf-id="${newHfId(html)}" id="${id}" data-composition-id="${id}" data-composition-src="${encode(src)}" ` +
      `data-start="${round(start)}" data-duration="${round(duration)}" data-track-index="${freeTrack(film.clips, clip)}" ` +
      `data-track-kind="graphics" data-width="${film.width}" data-height="${film.height}" ` +
      `data-hf-transition="${encode(kind)}" data-hf-between="${encode(between)}" data-hf-params="${encode(params)}" ` +
      `style="position:absolute;left:0;top:0;width:100%;height:100%;z-index:${top}"></div>`;
    const indent = /[ \t]*$/.exec(html.slice(0, close))[0];
    const end = html.slice(0, close).trimEnd().length;
    return { patches: [{ start: end, end: close, text: `\n${indent}  ${tag}\n${indent}` }], touched: [] };
  },

  move(html, film, { keys, delta }) {
    const clips = editable(film, opening(film, keys));
    const by = Math.max(delta, -Math.min(...clips.map((c) => c.start)));
    if (Math.abs(by) < 1e-6) return { patches: [], touched: [] };
    return { patches: clips.flatMap((c) => timing(html, film, c, c.start + by, c.duration)), touched: clips.map((c) => c.key) };
  },

  trim(html, film, { key, edge, to }) {
    const clips = editable(film, [key]);
    const main = clips.find((c) => c.key === key);
    const patches = [];
    if (edge === "start") {
      // Past the material's start, the shot shows all of it and the rest is marked missing.
      // An image has no material to run out of: only scenes, videos and sounds do.
      const limit = Math.max(0, ...clips.filter((c) => c.kind !== "autre").map((c) => c.start - c.offset / c.rate));
      const missing = to < limit - 1e-6 ? round(limit - to) : 0;
      patches.push(...setAttr(main.el, "data-hf-missing-head", missing ? missing : null));
      let by = Math.min(Math.max(to, limit) - main.start, main.duration - FRAME);
      for (const c of clips) by = Math.max(by, c.kind === "autre" ? -Infinity : -c.offset / c.rate, -c.start);
      if (Math.abs(by) > 1e-6) for (const c of clips) {
        patches.push(...timing(html, film, c, c.start + by, c.duration - by));
        if (c.kind !== "autre") patches.push(...setAttr(c.el, offsetAttr(c), round(c.offset + by * c.rate)));
        if (c.automation) patches.push(...setAttr(c.el, "data-automation", shiftAutomation(c.automation, by)));
      }
    } else {
      const wanted = Math.max(to - main.start, FRAME);
      let duration = wanted;
      for (const c of clips)
        if (c.sourceLength !== null) duration = Math.min(duration, Math.max(FRAME, (c.sourceLength - c.offset) / c.rate));
      for (const c of clips) patches.push(...timing(html, film, c, c.start, duration));
      const missing = wanted - duration > 1e-6 ? round(wanted - duration) : 0;
      patches.push(...setAttr(main.el, "data-hf-missing-tail", missing ? missing : null));
    }
    return { patches, touched: clips.map((c) => c.key) };
  },

  /** Slides what a shot shows inside it, by `by` seconds of the timeline: the shot keeps its place and length. */
  slip(html, film, { key, by }) {
    const clips = editable(film, [key]).filter((c) => c.kind !== "autre");
    if (!clips.length || !Number.isFinite(by)) throw new Error("This shot has no material to slide.");
    let shift = by;
    for (const c of clips) {
      shift = Math.min(shift, c.offset / c.rate);
      if (c.sourceLength !== null) shift = Math.max(shift, (c.offset + c.duration * c.rate - c.sourceLength) / c.rate);
    }
    if (Math.abs(shift) < 1e-6) return { patches: [], touched: [] };
    return { patches: clips.flatMap((c) => setAttr(c.el, offsetAttr(c), round(c.offset - shift * c.rate))), touched: [] };
  },

  /** Copies of clips, after their originals in index.html, the first one starting at `at`. Linked clips come along. */
  paste(html, film, { keys, at }) {
    const clips = editable(film, keys);
    if (!Number.isFinite(at) || at < 0) throw new Error("Invalid time.");
    const base = Math.min(...clips.map((c) => c.start));
    const ids = new Set(film.clips.map((c) => c.id));
    const stamp = Date.now().toString(36);
    const patches = [];
    const created = [];
    const warnings = [];
    for (const c of clips) {
      let id = null;
      if (c.el.attrs.has("id")) {
        const root = c.id.replace(/-\d+$/, "");
        for (let n = 2; ; n++) {
          id = `${root}-${n}`;
          if (!ids.has(id) && !html.includes(`id="${id}"`)) break;
        }
        ids.add(id);
        if (namedElsewhere(html, c)) warnings.push(`the style or animation of #${c.id} in index.html does not apply to #${id}`);
      }
      let hfId = newHfId(html);
      while (created.includes(hfId)) hfId = newHfId(html);
      created.push(hfId);
      const copy = html.slice(c.el.start, c.el.end);
      const local = find(scan(copy), () => true);
      const changes = [
        ...setAttr(local, "data-hf-id", hfId),
        ...(id ? setAttr(local, "id", id) : []),
        ...timing(html, film, { ...c, el: local }, at + c.start - base, c.duration),
        ...(id && styleOfCopy(c) ? setAttr(local, "style", styleOfCopy(c)) : []),
        ...(c.link ? setAttr(local, "data-link", `${c.link}-${stamp}`) : []),
      ];
      const lineStart = html.lastIndexOf("\n", c.el.start) + 1;
      const indent = /^\s*/.exec(html.slice(lineStart, c.el.start))[0];
      patches.push({ start: c.el.end, end: c.el.end, text: `\n${indent}${apply(copy, changes)}` });
    }
    return { patches, touched: created, created, warnings };
  },

  split(html, film, { keys, at }) {
    if (keys.length === 1) editable(film, keys); // says why a group or a computed clip cannot be cut
    const clips = withLinked(film, keys).filter(
      (c) => !c.locked && !c.group && at > c.start + FRAME / 2 && at < c.start + c.duration - FRAME / 2,
    );
    if (!clips.length) throw new Error("Put the playhead inside the shot to cut it.");
    const ids = new Set(film.clips.map((c) => c.id));
    const patches = [];
    const created = [];
    const warnings = [];
    for (const c of clips) {
      const done = at - c.start;
      let id = null;
      if (c.el.attrs.has("id")) {
        const base = c.id.replace(/-\d+$/, "");
        for (let n = 2; ; n++) {
          id = `${base}-${n}`;
          if (!ids.has(id) && !html.includes(`id="${id}"`)) break;
        }
        ids.add(id);
        if (namedElsewhere(html, c)) warnings.push(`the style or animation of #${c.id} in index.html does not apply to #${id}`);
      }
      const hfId = newHfId(html);
      created.push(hfId);

      const copy = html.slice(c.el.start, c.el.end);
      const local = find(scan(copy), () => true);
      const right = [
        ...setAttr(local, "data-hf-id", hfId),
        ...(id ? setAttr(local, "id", id) : []),
        ...timing(html, film, { ...c, el: local }, at, c.duration - done),
        ...(id && styleOfCopy(c) ? setAttr(local, "style", styleOfCopy(c)) : []),
        ...(c.kind === "autre" ? [] : setAttr(local, offsetAttr(c), round(c.offset + done * c.rate))),
        ...(c.automation ? setAttr(local, "data-automation", shiftAutomation(c.automation, done)) : []),
        ...setAttr(local, "data-fade-in", null),
        ...(c.link ? setAttr(local, "data-link", `${c.link}-${Math.round(at * 1000)}`) : []),
      ];
      const lineStart = html.lastIndexOf("\n", c.el.start) + 1;
      const indent = /^\s*/.exec(html.slice(lineStart, c.el.start))[0];
      patches.push(...timing(html, film, c, c.start, done), ...setAttr(c.el, "data-fade-out", null));
      patches.push({ start: c.el.end, end: c.el.end, text: `\n${indent}${apply(copy, right)}` });
    }
    return { patches, touched: [], created, warnings };
  },

  delete(html, film, { keys }) {
    const all = withLinked(film, [...keys, ...opening(film, keys)]);
    if (!all.length) throw new Error("This shot no longer exists in index.html.");
    const clips = all.filter((c) => !all.some((other) => holds(other, c))); // a group goes with what it holds
    return { patches: clips.map((c) => ({ start: c.el.start, end: c.el.end, text: "" })), touched: [] };
  },

  /** Sets the film's own length. Clips are left alone: what runs past the end is not shown. */
  duration(html, film, { to }) {
    if (!Number.isFinite(to) || to < FRAME) throw new Error("Invalid duration.");
    return { patches: setAttr(film.root, "data-duration", round(to)), touched: [] };
  },

  /** Puts an image or a video somewhere in the frame, in the film's pixels. */
  place(html, film, { key, box }) {
    const clip = film.clips.find((c) => c.key === key);
    if (!clip || !["img", "video"].includes(clip.el.tag)) throw new Error("Only images and videos can be placed here.");
    const { left, top, width, height } = box ?? {};
    if (![left, top, width, height].every(Number.isFinite) || width < 1 || height < 1) throw new Error("Invalid size.");
    const replaced = /^(position|inset|left|top|right|bottom|width|height)$/;
    const kept = (clip.style.match(/(?:[^;(]|\([^)]*\))+/g) ?? [])
      .map((rule) => rule.trim())
      .filter((rule) => rule && !replaced.test(rule.split(":")[0].trim().toLowerCase()));
    const px = (n) => `${Math.round(n * 10) / 10}px`;
    const place = ["position:absolute", `left:${px(left)}`, `top:${px(top)}`, `width:${px(width)}`, `height:${px(height)}`];
    return { patches: setAttr(clip.el, "style", [...place, ...kept].join(";")), touched: [] };
  },

  /** Gives up the missing part at one end of a shot. */
  unmiss(html, film, { key, edge }) {
    const clip = film.clips.find((c) => c.key === key);
    if (!clip) throw new Error("This shot no longer exists in index.html.");
    return { patches: setAttr(clip.el, edge === "start" ? "data-hf-missing-head" : "data-hf-missing-tail", null), touched: [key] };
  },

  /** The volume of sounds and videos, from 0 to 1. */
  volume(html, film, { keys, volume }) {
    if (!Number.isFinite(volume)) throw new Error("Invalid volume.");
    const clips = withLinked(film, keys).filter((c) => c.kind === "audio" || c.kind === "video");
    const v = Math.min(Math.max(Math.round(volume * 100) / 100, 0), 1);
    return { patches: clips.flatMap((c) => setAttr(c.el, "data-volume", String(v))), touched: [] };
  },

  /** The volume line of a sound, as keyframes: `points` are [{t, v}] in seconds from the clip's start, v from 0 to 1.
   *  They are the whole gain: data-volume goes back to 1 and the fades become points. Other lanes (rate, effects) stay. */
  gain(html, film, { key, points }) {
    const clip = film.clips.find((c) => c.key === key);
    if (!clip) throw new Error("This clip no longer exists in index.html.");
    if (!clip.sound) throw new Error(`${clip.id} has no sound.`);
    let data = { version: 1, lanes: [] };
    try {
      if (clip.automation) data = JSON.parse(clip.automation);
    } catch {
      throw new Error(`${clip.id} has a volume line the editor cannot read.`);
    }
    const kept = (points ?? [])
      .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
      .map((p) => ({ ...p, t: round(Math.min(Math.max(p.t, 0), clip.duration)), v: Math.round(Math.min(Math.max(p.v, 0), 1) * 1000) / 1000 }))
      .sort((a, b) => a.t - b.t);
    const lanes = (data.lanes ?? []).filter((l) => l.target !== "volume");
    if (kept.length) lanes.unshift({ target: "volume", points: kept });
    const json = lanes.length ? JSON.stringify({ version: 1, lanes }) : null;
    return {
      patches: [
        ...setAttr(clip.el, "data-automation", json),
        ...setAttr(clip.el, "data-volume", "1"),
        ...setAttr(clip.el, "data-fade-in", null),
        ...setAttr(clip.el, "data-fade-out", null),
      ],
      touched: [],
    };
  },

  /** The playback speed of sounds, from 0.5 to 5. The clip keeps its place and its length, shortened only when the
   *  file ends sooner at the new speed. */
  speed(html, film, { keys, rate }) {
    if (!Number.isFinite(rate)) throw new Error("Invalid speed.");
    const r = Math.min(Math.max(Math.round(rate * 100) / 100, 0.5), 5);
    const clips = film.clips.filter((c) => keys.includes(c.key) && c.kind === "audio" && !c.locked);
    if (!clips.length) throw new Error("Select a sound clip.");
    return {
      patches: clips.flatMap((c) => {
        const most = c.sourceLength !== null ? Math.max(FRAME, (c.sourceLength - c.offset) / r) : Infinity;
        return [
          ...setAttr(c.el, "data-playback-rate", r === 1 ? null : String(r)),
          ...(c.duration > most + EPS ? setAttr(c.el, "data-duration", String(round(most))) : []),
        ];
      }),
      touched: [],
    };
  },

  /** Puts a picture clip one layer up or down: above (or under) the next clip it plays with. Every picture clip
   *  beside it gets an inline z-index in its paint order, so no other pair changes order. */
  layer(html, film, { key, dir }) {
    const clip = film.clips.find((c) => c.key === key);
    if (!clip) throw new Error("This shot no longer exists in index.html.");
    if (clip.locked) editable(film, [key]);
    // Inside a group, a clip only goes above or under what the same group holds.
    const order = paintOrder(film.clips.filter((c) => c.kind !== "audio" && c.parent === clip.parent));
    const at = order.indexOf(clip);
    const plays = (c) => c !== clip && overlaps(c, clip);
    const target = dir > 0 ? order.slice(at + 1).find(plays) : order.slice(0, at).reverse().find(plays);
    if (!target) {
      const group = film.clips.find((c) => c.key === clip.parent);
      throw new Error(`Nothing ${dir > 0 ? "above" : "under"} ${clip.id} ${group ? `inside ${group.id}: move ${group.id} instead` : "at that time"}.`);
    }
    order.splice(at, 1);
    order.splice(order.indexOf(target) + (dir > 0 ? 1 : 0), 0, clip);
    const patches = [];
    order.forEach((c, n) => {
      if (c.z === n + 1) return;
      const rules = (c.style.match(/(?:[^;(]|\([^)]*\))+/g) ?? []).map((r) => r.trim()).filter((r) => r && !/^z-index\s*:/i.test(r));
      patches.push(...setAttr(c.el, "style", [...rules, `z-index:${n + 1}`].join(";")));
    });
    return { patches, touched: [] };
  },

  hide(html, film, { keys, hidden }) {
    const clips = film.clips.filter((c) => keys.includes(c.key));
    return { patches: clips.flatMap((c) => setAttr(c.el, "data-hidden", hidden ? "" : null)), touched: [] };
  },
};

const lastEnd = (film) => Math.max(0, ...film.clips.filter((c) => !c.fixed && !c.group).map((c) => c.start + c.duration));
const Z = /(?:^|;)\s*z-index\s*:\s*(-?\d+)/i;
const hasZ = (style) => Z.test(style);
/** The z-index of a style, 0 when it has none. */
const zOf = (style) => Number(Z.exec(style ?? "")?.[1] ?? 0);
/** Clips from the one painted first to the one painted last: by z-index, then by their order in the file. What a group
 *  holds is painted with it. */
export function paintOrder(clips) {
  const keys = new Set(clips.map((c) => c.key));
  const inside = (parent) =>
    clips.filter((c) => (keys.has(c.parent) ? c.parent : null) === parent).sort((a, b) => a.z - b.z).flatMap((c) => [c, ...(c.group ? inside(c.key) : [])]);
  return inside(null);
}

const overlaps = (a, b) => a.start < b.start + b.duration - EPS && b.start < a.start + a.duration - EPS;

/** Two clips can share a track when they are of the same nature and never play together. */
const fits = (a, b) => (a.kind === "audio") === (b.kind === "audio") && !overlaps(a, b);

function freeTrack(all, clip) {
  const others = all.filter((c) => c.track !== NO_TRACK);
  const tracks = [...new Set(others.map((c) => c.track))].sort((a, b) => a - b);
  return tracks.find((t) => others.filter((c) => c.track === t).every((c) => fits(c, clip))) ?? Math.max(0, ...tracks) + 1;
}

/** HyperFrames wants no overlap inside one track. The track never changes the picture. */
function separateTracks(html, touched, sourceDuration) {
  for (const key of touched) {
    const film = readFilm(html, sourceDuration);
    const clip = film.clips.find((c) => c.key === key);
    const others = film.clips.filter((c) => c !== clip && c.track !== NO_TRACK);
    if (!clip || !others.some((c) => c.track === clip.track && overlaps(c, clip))) continue;
    html = apply(html, setAttr(clip.el, "data-track-index", freeTrack(others, clip)));
  }
  return html;
}

/** Applies one edit and returns the new html. Throws a readable error when it can't. */
export function editFilm(html, op, sourceDuration) {
  const before = readFilm(html, sourceDuration);
  if (!Object.hasOwn(EDITS, op.type)) throw new Error(`Unknown action: ${op.type}`);
  const { patches, touched, created = [], warnings = [] } = EDITS[op.type](html, before, op);
  let next = separateTracks(apply(html, patches), touched, sourceDuration);

  if (op.type === "duration") return { html: next, created, warnings };

  // The film's length follows its last clip, when that is how it was set. A longer film only grows
  // when a clip passes its end, and one set shorter than its clips keeps its length.
  const after = readFilm(next, sourceDuration);
  const end = lastEnd(after);
  const followed = Math.abs(lastEnd(before) - before.duration) < 0.02;
  const shorter = !followed && lastEnd(before) > before.duration;
  if (end > 0 && !shorter && Math.abs(end - after.duration) > EPS && (followed || end > after.duration))
    next = apply(next, setAttr(after.root, "data-duration", round(end)));
  return { html: next, created, warnings };
}
