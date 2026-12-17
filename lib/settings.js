// The settings of a shot: the variables its file declares on its <html> tag, in HyperFrames' own format.
// On any other tag, the preview of a mounted shot ignores them.

const DECLARED = /(<html\b[^>]*?\sdata-composition-variables\s*=\s*)(?:'([^']*)'|"([^"]*)")/i;
const TYPES = ["number", "color", "boolean", "enum", "string"];

const ENTITIES = { quot: '"', apos: "'", "#39": "'", "#34": '"', lt: "<", gt: ">", amp: "&" };
const decode = (text) => text.replace(/&(quot|apos|#39|#34|lt|gt|amp);/g, (_, name) => ENTITIES[name]);
const encode = (text) => text.replace(/&/g, "&amp;").replace(/'/g, "&#39;");

function declared(html) {
  const found = html.match(DECLARED);
  if (!found) return [];
  try {
    const list = JSON.parse(decode(found[2] ?? found[3]));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export const readSettings = (html) => declared(html).filter((s) => s?.id && TYPES.includes(s.type) && "default" in s);

function accepted(setting, value) {
  if (setting.type === "boolean") return Boolean(value);
  if (setting.type === "number") {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error("This value is not a number.");
    return Math.min(Math.max(n, setting.min ?? -Infinity), setting.max ?? Infinity);
  }
  if (setting.type === "enum") {
    const option = (setting.options ?? []).map((o) => o?.value ?? o).find((o) => String(o) === String(value));
    if (option === undefined) throw new Error("This choice does not exist.");
    return option;
  }
  return String(value);
}

/** The shot's file with one setting changed. */
export function writeSetting(html, id, value) {
  const list = declared(html);
  const setting = list.find((s) => s?.id === id);
  if (!setting) throw new Error("This setting no longer exists in the shot.");
  setting.default = accepted(setting, value);
  const text = encode(`[\n${list.map((s) => `  ${JSON.stringify(s)}`).join(",\n")}\n]`);
  return html.replace(DECLARED, (_, start) => `${start}'${text}'`);
}
