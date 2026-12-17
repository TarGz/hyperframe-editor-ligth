// The editor's own transitions: a small scene laid over a cut. It covers the end of the shot before,
// the cut happens under it, then it uncovers the next shot. The two shots are not touched.
// One file per transition, compositions/<id>.html, written from these templates.

export const KINDS = ["dip", "flash", "wipe", "iris", "bars"];

export const DEFAULTS = { duration: "0.5", direction: "right", color: "#000000", ease: "smooth" };

const EASES = { smooth: "power2.inOut", linear: "none", snappy: "power4.inOut" };

/** "duration=0.5;direction=right;…" kept on the host, so the transition can be opened again. */
export const writeParams = (params) =>
  Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join(";");
export const readParams = (text) =>
  Object.fromEntries(
    (text ?? "")
      .split(";")
      .map((pair) => pair.split("="))
      .filter(([k, v]) => k && v !== undefined),
  );

const safeColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(c ?? "") ? c : "#000000");

/** The scene file for one transition. `id` is its composition id; the film's size comes from index.html. */
export function transitionFile({ id, kind, params, width, height }) {
  const p = { ...DEFAULTS, ...params };
  const color = kind === "flash" ? "#ffffff" : safeColor(p.color);
  const D = Math.max(0.1, Number(p.duration) || 0.5);
  const half = D / 2;
  const ease = EASES[p.ease] ?? EASES.smooth;
  const dir = ["left", "right", "up", "down"].includes(p.direction) ? p.direction : "right";
  const axis = dir === "left" || dir === "right" ? "xPercent" : "yPercent";
  const sign = dir === "right" || dir === "down" ? 1 : -1;
  const diagonal = Math.ceil(Math.hypot(width, height) / 2) + 4;

  let markup;
  let moves;
  if (kind === "dip" || kind === "flash") {
    // Flash: fast in, slower out.
    const inn = kind === "flash" ? D * 0.3 : half;
    markup = `<div id="${id}-fill" class="fill"></div>`;
    moves = [
      `tl.fromTo("#${id}-fill", { opacity: 0 }, { opacity: 1, duration: ${inn.toFixed(3)}, ease: "${kind === "flash" ? "power2.in" : ease}" }, 0);`,
      `tl.to("#${id}-fill", { opacity: 0, duration: ${(D - inn).toFixed(3)}, ease: "${kind === "flash" ? "power2.out" : ease}" }, ${inn.toFixed(3)});`,
    ];
  } else if (kind === "wipe") {
    // A flat panel comes in from one side, covers the cut, and goes out the other side.
    markup = `<div id="${id}-fill" class="fill"></div>`;
    moves = [
      `tl.fromTo("#${id}-fill", { ${axis}: ${-100 * sign} }, { ${axis}: 0, duration: ${half.toFixed(3)}, ease: "${ease}" }, 0);`,
      `tl.to("#${id}-fill", { ${axis}: ${100 * sign}, duration: ${half.toFixed(3)}, ease: "${ease}" }, ${half.toFixed(3)});`,
    ];
  } else if (kind === "iris") {
    // A circle closes on the centre, the cut happens in the dark, the circle opens again.
    markup = `<div id="${id}-fill" class="fill iris"></div>`;
    moves = [
      `tl.fromTo("#${id}-fill", { "--r": "${diagonal}px" }, { "--r": "0px", duration: ${half.toFixed(3)}, ease: "${ease}" }, 0);`,
      `tl.to("#${id}-fill", { "--r": "${diagonal}px", duration: ${half.toFixed(3)}, ease: "${ease}" }, ${half.toFixed(3)});`,
    ];
  } else {
    // Bars: six bands grow across the frame one after the other, then shrink away the same way.
    const bands = 6;
    const across = axis === "xPercent"; // bands are horizontal and grow sideways
    const from = sign > 0 ? (across ? "left" : "top") : across ? "right" : "bottom";
    const to = sign > 0 ? (across ? "right" : "bottom") : across ? "left" : "top";
    const scale = across ? "scaleX" : "scaleY";
    markup = Array.from({ length: bands }, (_, n) => {
      const size = 100 / bands;
      const box = across ? `top:${(n * size).toFixed(4)}%;height:${(size + 0.1).toFixed(4)}%;left:0;width:100%` : `left:${(n * size).toFixed(4)}%;width:${(size + 0.1).toFixed(4)}%;top:0;height:100%`;
      return `<div class="bar ${id}-bar" style="${box}"></div>`;
    }).join("\n    ");
    const each = half * 0.6;
    const stagger = (half - each) / (bands - 1);
    moves = [
      `tl.fromTo(".${id}-bar", { ${scale}: 0, transformOrigin: "${from} center" }, { ${scale}: 1, duration: ${each.toFixed(3)}, ease: "${ease}", stagger: ${stagger.toFixed(3)} }, 0);`,
      `tl.set(".${id}-bar", { transformOrigin: "${to} center" }, ${half.toFixed(3)});`,
      `tl.to(".${id}-bar", { ${scale}: 0, duration: ${each.toFixed(3)}, ease: "${ease}", stagger: ${stagger.toFixed(3)} }, ${half.toFixed(3)});`,
    ];
  }

  return `<template>
  <style>
    #${id}-root { position: absolute; inset: 0; overflow: hidden; pointer-events: none; }
    #${id}-root .fill { position: absolute; inset: 0; background: ${color}; }
    #${id}-root .fill.iris { --r: ${diagonal}px; background: radial-gradient(circle at 50% 50%, transparent var(--r), ${color} var(--r)); }
    #${id}-root .bar { position: absolute; background: ${color}; transform: scale(1, 1); }
  </style>
  <div id="${id}-root" data-composition-id="${id}" data-width="${width}" data-height="${height}">
    <!-- Made by the editor: a ${kind} transition. Change it from the badge on the cut. -->
    ${markup}
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    ${moves.join("\n    ")}
    tl.set({}, {}, ${D.toFixed(3)});
    window.__timelines = window.__timelines || {};
    window.__timelines["${id}"] = tl;
  </script>
</template>
`;
}
