// Every commit bumps VERSION, here and in package.json, and adds an entry at the top of CHANGELOG.
export const VERSION = "0.3.0";

export const CHANGELOG = [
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
