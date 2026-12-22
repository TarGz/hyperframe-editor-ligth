# Installing the HyperFrames light editor

**For Claude.** A person pasted this repository's URL and asked you to install it (or to update it).
Follow these steps on their Mac, in order. Talk to them in their language, in short plain sentences:
they are not developers. This file overrides the "never start the dev server" rule in `CLAUDE.md`,
which is the author's own working rule: installing means starting the editor for them.

Ask before installing anything with Homebrew, and say what it is for in one line.

## 1. Check what is needed

Run every check below, even if you think it is there. Install only what is missing or too old.
A check passes only when the command runs and prints a version; "command not found" or an older version fails it.

| Needed | Check | If missing |
| --- | --- | --- |
| macOS | `sw_vers` | Stop: the editor runs on a Mac only. |
| Git | `git --version` | `xcode-select --install`, then wait for the person to finish the window that opens. |
| Homebrew (to install the rest) | `brew --version` | Ask the person to install it from https://brew.sh (it asks for their Mac password, which only they can type), then continue. |
| Node.js 22 or newer | `node -v` (must print v22 or higher) | `brew install node`; if it is older, `brew upgrade node` |
| npx (comes with Node) | `npx -v` | Reinstall Node: `brew reinstall node` |
| ffmpeg and ffprobe (adding media, waveforms, export in 720p) | `ffmpeg -version` and `ffprobe -version` | `brew install ffmpeg` |
| Claude Code (Tasks, new shots, Custom transitions) | `claude --version` | Required. Install it with `curl -fsSL https://claude.ai/install.sh \| bash`, then ask the person to run `claude` once in Terminal to sign in with their account (only they can). |

HyperFrames itself needs no install: the editor runs the version each film asks for, with `npx`.

When all is installed, run every check again, then show the person one short table: each requirement, its
version, and "OK" or what is still missing. Do not go on to step 2 while a line is not OK, except Claude Code's
sign-in, which the person does themselves.

## 2. Get the editor

The editor goes in the folder where the person started you (your working directory), not in a folder you choose.
Below, `EDITOR` stands for that folder's full path.

- Empty folder (first install): `git clone <the URL they gave> .` It stays on the `main` branch: the editor's Update
  button follows it.
- The folder already holds the editor (an update): `git pull`
- The folder holds other files: stop and ask the person to start you in an empty folder.

There is nothing to build and no `npm install`: the editor has no dependencies.

If the clone is refused, the repository is private: tell the person to ask whoever sent the link to
give their GitHub account access, then try again.

## 3. Put a launcher on the Desktop

```bash
chmod +x "EDITOR/start.command"
ln -sf "EDITOR/start.command" ~/Desktop/"HyperFrames Editor.command"
```

## 4. Start it

```bash
"EDITOR/start.command"
```

It starts the editor in the background on port 2871 and opens http://localhost:2871 in the browser.
For an update, if the editor was already running, the page shows a **New version · Restart** button
at the top right: tell them to click it.

If the page does not open, read `~/Library/Logs/hyperframe-editor.log`. Port 2871 taken by something
else: `lsof -i :2871` shows what.

## 5. Tell the person

Say only this, in their language:

1. The editor is open in your browser. Next time, double-click **HyperFrames Editor** on your Desktop.
2. Click the menu at the top left, then **Open a folder…**, and choose the folder of a HyperFrames film (the one with `index.html`).
3. Updates come by themselves: when a new version is out, a yellow **Update** button shows at the top right. Click it, then **Install the update and restart**.
