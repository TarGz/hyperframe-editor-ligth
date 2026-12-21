// Runs the person's own Claude Code on the film's folder, one process per message.

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const RULES = `You are working inside "HyperFrames Editor Light", a small editor the person has open on this film.
Each message starts with the editor's context: the playhead, the shot on screen, the selected shots, or that the request is about the whole video.
- Load the hyperframes skill before you edit a composition. Skip its usage note and never run its "events" command.
- The context says which files are yours: up to three Claudes work on the film at once, each on its own shot. Write no other file.
- Change only what is asked. Leave the timing and order of the other shots alone.
- A new shot is one new file in compositions/, in the style of the film, mounted in index.html at the time given, with its own id, a data-hf-id, and a z-index above the shots it covers.
- A shot that was cut in two shares one file between its pieces: say so when you change it.
- The person can tune a shot with sliders in the editor's "Settings" panel. When they ask for settings ("settings", "sliders", "controls", "réglages", "curseurs"), declare them on the <html> tag of the shot's file, wrapped around its <template> (add <html> and <body> when the file has none): data-composition-variables='[{"id":"size","type":"number","label":"Size","group":"Cubes","min":0,"max":100,"step":1,"default":40}]'. On any other tag the preview ignores them.
  Types: number (min, max, step, optional unit), color, boolean, enum (options: [{"value","label"}]), string. Labels and groups are short, in English. Escape an apostrophe as &#39;. Pick the few settings that really change the look or the motion, with ranges where every value works, and defaults equal to the current look.
  In the script, read them with window.__hyperframes.getVariables() once, before the timeline is built: the editor writes the values and reloads the film when the person presses "Apply". Never set data-variable-values on the shot in index.html, and never make a separate tuner page.
  The editor writes the person's choices in "default": keep those values when you edit the file.
- GSAP: when the film has assets/gsap.min.js, load it with <script src="assets/gsap.min.js"></script>, never from a CDN, so the film plays offline and on another Mac. Media go in assets/ and are linked with relative paths (assets/...), never absolute ones.
- A request marked as a NEW FILM starts from an empty index.html: build the whole film. Set its length on the root's data-duration, make one file per shot in compositions/, and mount them in index.html.
- "My notes" or "mes retours" means RETOURS.md in this folder. Delete each line once it is handled.
- Never start a server, a preview or a render: the editor already shows the film. Never commit.
- When you are done, run "npm run check" once and fix only the errors you caused.
- You cannot ask questions while you work. If you need the person's answer to go on (a choice, a missing file), stop and end your reply with one short question, on its own last line, ending with "?". Otherwise never end your reply with a question.
- Answer in the language of the person, in one to three short plain sentences, without markdown.`;

/** The environment for a fresh Claude, free of what another Claude session may have left in ours. */
function cleanEnv(env) {
  const own = Object.entries(env).filter(([k]) => {
    if (k === "CLAUDE_CONFIG_DIR") return true;
    if (k === "ANTHROPIC_BASE_URL") return !env.CLAUDECODE;
    return k !== "CLAUDECODE" && !k.startsWith("CLAUDE_");
  });
  return { ...Object.fromEntries(own), PATH: `${join(homedir(), ".local", "bin")}:${env.PATH}` };
}

function describeCommand(command = "") {
  if (/\bcheck\b|\blint\b/.test(command)) return "Checking the film";
  if (/\bsnapshot\b/.test(command)) return "Looking at a snapshot";
  if (/ffmpeg|ffprobe|magick|\bsips\b/.test(command)) return "Preparing a media file";
  if (/<<|\b(python3?|node)\b|sed -i|\b(cp|mv|mkdir)\b/.test(command)) return "Running a script";
  if (/^\s*(cd [^&;]+(&&|;)\s*)?(ls|cat|head|tail|grep|rg|find|sed -n|wc)\b/.test(command)) return "Reading the film's files";
  return "Running a command";
}

function describe({ name, input = {} }) {
  const file = basename(input.file_path ?? input.path ?? "");
  if (name === "Read") return `Reading ${file}`;
  if (name === "Edit" || name === "Write") return `Editing ${file}`;
  if (name === "Grep" || name === "Glob") return "Searching the film";
  if (name === "Skill") return `Loading ${input.skill ?? "a skill"}`;
  if (name === "Bash") return input.description ?? describeCommand(input.command);
  return name;
}

function explain(text) {
  if (/no conversation found/i.test(text)) return "This conversation no longer exists. Click “New conversation”.";
  if (/log ?in|logged|authenticat|api key/i.test(text))
    return "Claude is not signed in. Run “claude” in a terminal, sign in, then send your message again.";
  return text || "Claude stopped without answering.";
}

/**
 * Sends one message. `on` receives { type: "session" | "block" | "text" | "step" | "error", ... }.
 * `over` resolves when Claude and what it started are gone.
 */
export function runTurn({ dir, env, prompt, sessionId, on }) {
  const args = [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-mode", "auto", "--permission-prompts", "none", "--strict-mcp-config",
    "--append-system-prompt", RULES,
    ...(sessionId ? ["--resume", sessionId] : []),
  ];
  // Its own group, so stopping it also stops the commands it started.
  const child = spawn("claude", args, { cwd: dir, env: cleanEnv(env), detached: true, stdio: ["pipe", "pipe", "pipe"] });
  let stopped = false;
  let answered = false;
  let errors = "";
  let lost = false;

  const read = (line) => {
    let news;
    try {
      news = JSON.parse(line);
    } catch {
      return;
    }
    if (stopped || news.parent_tool_use_id) return;
    if (news.type === "system" && news.subtype === "init") on({ type: "session", id: news.session_id });
    else if (news.type === "stream_event") {
      const { type, content_block: block, delta } = news.event;
      if (type === "content_block_start" && block.type === "text") on({ type: "block" });
      else if (type === "content_block_delta" && delta.type === "text_delta") on({ type: "text", text: delta.text });
    } else if (news.type === "assistant") {
      for (const block of news.message.content) if (block.type === "tool_use") on({ type: "step", text: describe(block) });
    } else if (news.type === "result") {
      answered = true;
      const refused = news.permission_denials?.length;
      if (refused) on({ type: "step", text: `${refused} action${refused > 1 ? "s" : ""} refused for safety` });
      if (!news.is_error) return;
      const why = news.result || news.errors?.join(" ") || errors.trim();
      lost = /no conversation found/i.test(`${why} ${errors}`);
      if (!lost) on({ type: "error", text: explain(why) });
    }
  };

  const over = new Promise((done) => {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", read);
    child.stderr.on("data", (chunk) => (errors = (errors + chunk).slice(-2000)));
    child.on("error", (error) => {
      answered = true;
      on({
        type: "error",
        text:
          error.code === "ENOENT"
            ? "Claude Code was not found on this Mac. Install it, sign in, then send your message again."
            : error.message,
      });
      done({ lost: false });
    });
    child.on("close", () => {
      if (!lost) lost = /no conversation found/i.test(errors);
      if (!answered && !stopped && !lost) on({ type: "error", text: explain(errors.trim()) });
      done({ lost: lost && !stopped });
    });
  });

  child.stdin.on("error", () => {}); // gone before it read the message: "close" tells the rest
  child.stdin.end(prompt);

  const signal = (name) => {
    try {
      process.kill(-child.pid, name);
    } catch {
      // Already gone.
    }
  };
  return {
    over,
    // A pause freezes Claude and everything it started, as it is; resume lets it go on from there.
    pause: () => signal("SIGSTOP"),
    resume: () => signal("SIGCONT"),
    stop() {
      if (stopped || !child.pid) return;
      stopped = true;
      signal("SIGTERM");
      signal("SIGCONT"); // a paused process only gets the stop once it runs again
      const force = setTimeout(() => signal("SIGKILL"), 3000);
      over.then(() => clearTimeout(force));
    },
  };
}
