// Every commit bumps VERSION, here and in package.json, and adds an entry at the top of CHANGELOG.
export const VERSION = "0.12.0";

export const CHANGELOG = [
  {
    version: "0.12.0",
    date: "2026-12-24",
    changes: [
      "Timeline: backgrounds, frames and other elements without timing are clips like the others: move, trim, cut, copy, change layer",
      "A frame that holds videos is a group, with a dashed bar: moving it moves its videos",
      "A click on the ruler deselects the shot and points Claude at that moment",
    ],
  },
  {
    version: "0.11.1",
    date: "2026-12-22",
    changes: ["Install: Claude checks every software requirement and shows a table of versions before going on"],
  },
  {
    version: "0.11.0",
    date: "2026-12-22",
    changes: [
      "Message box: an Ask Claude title, a Context chip with what Claude will change, and a bigger field",
    ],
  },
  {
    version: "0.10.6",
    date: "2026-12-22",
    changes: ["Test release of the update system: nothing else changes"],
  },
  {
    version: "0.10.5",
    date: "2026-12-22",
    changes: [
      "Check for updates shows its status under the version button: checking, up to date, the update, or the error",
    ],
  },
  {
    version: "0.10.4",
    date: "2026-12-22",
    changes: [
      "The editor's version stays top right on every screen; a click checks for updates",
    ],
  },
  {
    version: "0.10.3",
    date: "2026-12-22",
    changes: [
      "Check for updates: click the version on the Projects page, or the last line of the project menu",
    ],
  },
  {
    version: "0.10.2",
    date: "2026-12-22",
    changes: [
      "The editor's version shows next to the Projects title and at the bottom of the project menu",
    ],
  },
  {
    version: "0.10.1",
    date: "2026-12-22",
    changes: [
      "Projects page: an Open a folder… button next to New video",
      "Install: the editor goes in the folder where Claude was started",
    ],
  },
  {
    version: "0.10.0",
    date: "2026-12-22",
    changes: [
      "Updates: a button in the header when a newer version is on GitHub, with what changed; one click installs it and restarts",
      "Task reply fields take files: paste a screenshot, drop a file or use the paper clip",
      "Export file names carry the version: v3, or v3-edited when the film changed since",
      "New slider look: a yellow ear on a thin track, everywhere",
    ],
  },
  {
    version: "0.9.0",
    date: "2026-12-22",
    changes: [
      "Volume keyframes: a double-click on a sound opens a Volume lane under it, with keyframes, a value field and ‹ ◆ › at the playhead",
      "Sounds show their volume line, fades included",
      "Edit mode stays open while scrubbing; Esc closes it",
      "Right-click a sound → Speed…: from 0.5× to 5×",
    ],
  },
  {
    version: "0.8.0",
    date: "2026-12-22",
    changes: [
      "Versions: a status next to the film's name (v3, v3 · Edited), save a named version (⌘S) and restore one, as one undo step",
      "Double-click a clip to trim and slip it: its ears trim, its middle slides the content, its whole material shows dashed",
      "Right-click a clip: Open shot, Trim and slip, Move up or down a layer, Volume, Delete",
      "⌘C / ⌘V copy and paste clips at the playhead",
      "Sound tracks have a speaker to mute them; picture tracks keep the eye",
      "The message box takes files: paste a screenshot, drop a file or use the paper clip",
      "Microphone button in the message box: speak, the text is written in French",
      "A beep when a task ends",
      "The + between two clips makes a shot that fills the gap",
      "Export: each shot's line shows its progress",
      "A shot task that waits for a timing change shows it is done and waits to update the timeline",
    ],
  },
  {
    version: "0.7.0",
    date: "2026-12-21",
    changes: [
      "Up to 3 Claudes at once, one per shot; a request that needs index.html runs alone. Pause, Stop and undo are per task",
      "A timeline edit no longer stops a Claude working inside a shot",
      "Sound clips show their waveform",
      "A dragged file shows the track it lands on: sounds with sounds, pictures with pictures",
      "Timeline: drag from an empty spot to select several clips",
      "A click on an empty part deselects, and the message is about the whole video",
      "Fix: New video, the media folder is chosen in the Finder and copied by the server, so the page no longer freezes",
    ],
  },
  {
    version: "0.6.0",
    date: "2026-12-18",
    changes: [
      "New video: a pop-in (projects page and project menu) takes a name, a prompt and dropped media, makes an empty project and hands the prompt to Claude",
      "Media: a drawer from the bottom lists every file of assets/ as thumbnails by folder, with kind tabs; drag one onto the timeline",
      "Navigation: project menu (new, open, Finder, recent projects) and an icon bar with Agent and Media",
      "Export: a panel docked right of the picture, folder button beside Folder, recent exports from renders/ and the chosen folder",
      "Export: Compression menu (Best, High, Light) replaces the CRF field",
      "GSAP 3.15.0 shipped in vendor/ and copied into new videos, never loaded from a CDN",
      "Removed: timed notes in the editor and their API",
      "INSTALL.md: Claude Code is required",
    ],
  },
  {
    version: "0.5.1",
    date: "2026-12-17",
    changes: ["Fix: a scene whose animation ends before the shot is no longer marked as missing material"],
  },
  {
    version: "0.5.0",
    date: "2026-12-17",
    changes: [
      "Install by pasting the repository URL to Claude and saying install: INSTALL.md guides it",
      "start.command: a Desktop launcher that starts the editor and opens the page",
      "README",
    ],
  },
  {
    version: "0.4.0",
    date: "2026-12-17",
    changes: [
      "Interface in English",
      "New export panel: range, quality, advanced format, frame rate and CRF, link to the last export",
      "New shot: click an empty spot of a picture track, a grey zone and a popover with prompt, media, pasted screenshots and links",
      "Tasks inbox replaces the chat: one Claude conversation per request, grouped Running, Needs you, Done; pause, resume, stop",
      "Right-click menu on clips (Edit shot, Delete) and on empty space (New shot here)",
      "Shots stretch past their material on both sides; the missing part shows in orange, with Trim back or Fill with Claude",
      "Transitions on cuts: Dip, Flash, Wipe, Iris and Bars applied at once by the editor, Custom made by Claude; a badge on the cut opens them",
      "The field says what a request is about; a New version button restarts the server when its code changed",
    ],
  },
  {
    version: "0.3.0",
    date: "2026-12-14",
    changes: [
      "Claude in the editor: chat on the film, with steps, stop, take over and hand back; notes are sent from the same place",
      "Project list and a new dark interface",
      "Open a shot on its own, with tabs above the timeline",
      "Settings panel for the opened shot, applied with one button",
      "Click an element in the picture to talk about it; move and resize images and videos in the picture",
      "Zoom and pan the picture as in After Effects, on a grey grid",
      "Two cursors under the ruler set the part to export; playback loops between them",
      "Export panel: start, end, 720p, 1080p or 4K, progress per shot, time left, cancel, show in the Finder",
      "Fix: a shortened shot no longer plays past its new end in the preview",
    ],
  },
  {
    version: "0.2.0",
    date: "2026-12-14",
    changes: [
      "Drop videos, images and sounds from the Finder onto the timeline; files are copied to assets/ajouts",
      "Set the film's duration in the viewer, next to the play button",
    ],
  },
  {
    version: "0.1.0",
    date: "2026-12-14",
    changes: [
      "First version: live preview of a HyperFrames project with an After Effects style timeline",
      "Move, trim, cut, hide and delete clips, with undo and redo",
      "Timed notes saved in RETOURS.md, in the hf-review format",
      "MP4 export through the project's own HyperFrames version",
    ],
  },
];
