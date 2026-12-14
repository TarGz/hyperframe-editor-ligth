// Timed notes, kept in RETOURS.md at the root of the film. One line per note, in the format the
// hf-review skill already reads, so Claude can take them as they are and delete the done ones.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const NOTES_FILE = "RETOURS.md";
const LINE = /^- (\d+):(\d+(?:\.\d+)?) · ([^·]+?) · (.+)$/;

const clock = (t) => {
  const hundredths = Math.round(t * 100);
  const minutes = Math.floor(hundredths / 6000);
  return `${minutes}:${((hundredths % 6000) / 100).toFixed(2).padStart(5, "0")}`;
};

export function readNotes(dir) {
  const file = join(dir, NOTES_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => LINE.exec(line.trim()))
    .filter(Boolean)
    .map((m) => ({ time: Number(m[1]) * 60 + Number(m[2]), where: m[3], text: m[4] }));
}

export function writeNotes(dir, notes) {
  const lines = [...notes]
    .sort((a, b) => a.time - b.time)
    .map((n) => `- ${clock(n.time)} · ${n.where} · ${n.text}`);
  writeFileSync(join(dir, NOTES_FILE), `hf-review notes (${lines.length})\n\n${lines.join("\n")}\n`);
}

/** Where a note points: the clip, its file, and the time inside that file. */
export function placeNote(clip, time) {
  if (!clip) return "index.html";
  const local = clip.offset + (time - clip.start) * clip.rate;
  return `${clip.id} (${clip.src ?? "index.html"} @ ${local.toFixed(2)} s)`;
}
