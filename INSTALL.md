# Installing the HyperFrames light editor

**For Claude.** A person pasted this repository's URL and asked you to install it (or to update it).
Follow these steps on their Mac, in order. Talk to them in their language, in short plain sentences:
they are not developers. This file overrides the "never start the dev server" rule in `CLAUDE.md`,
which is the author's own working rule: installing means starting the editor for them.

Ask before installing anything with Homebrew, and say what it is for in one line.

## 1. Check what is needed

Run each check. Install only what is missing.

| Needed | Check | If missing |
| --- | --- | --- |
| macOS | `sw_vers` | Stop: the editor runs on a Mac only. |
| Git | `git --version` | `xcode-select --install`, then wait for the person to finish the window that opens. |
| Homebrew (to install the rest) | `brew --version` | Ask the person to install it from https://brew.sh (it asks for their Mac password, which only they can type), then continue. |
| Node.js 22 or newer | `node -v` | `brew install node` |
| ffmpeg (adding media, export in 720p) | `ffprobe -version` | `brew install ffmpeg` |
| Claude Code (Tasks, new shots, Custom transitions) | `claude --version` | Required. Install it with `curl -fsSL https://claude.ai/install.sh \| bash`, then ask the person to run `claude` once in Terminal to sign in with their account (only they can). |

HyperFrames itself needs no install: the editor runs the version each film asks for, with `npx`.

## 2. Get the editor

- First install: `git clone <the URL they gave> ~/hyperframe-editor-ligth`
- Already there (an update): `git -C ~/hyperframe-editor-ligth pull`

There is nothing to build and no `npm install`: the editor has no dependencies.

If the clone is refused, the repository is private: tell the person to ask whoever sent the link to
give their GitHub account access, then try again.

## 3. Put a launcher on the Desktop

```bash
chmod +x ~/hyperframe-editor-ligth/start.command
ln -sf ~/hyperframe-editor-ligth/start.command ~/Desktop/"HyperFrames Editor.command"
```

## 4. Start it

```bash
~/hyperframe-editor-ligth/start.command
```

It starts the editor in the background on port 2871 and opens http://localhost:2871 in the browser.
For an update, if the editor was already running, the page shows a **New version · Restart** button
at the top right: tell them to click it.

If the page does not open, read `~/Library/Logs/hyperframe-editor.log`. Port 2871 taken by something
else: `lsof -i :2871` shows what.

## 5. Tell the person

Say only this, in their language:

1. The editor is open in your browser. Next time, double-click **HyperFrames Editor** on your Desktop.
2. Click **Open…** and choose the folder of a HyperFrames film (the one with `index.html`).
3. To update it later, paste the same link to Claude and say "update".
