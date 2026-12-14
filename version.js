// Every commit bumps VERSION, here and in package.json, and adds an entry at the top of CHANGELOG.
export const VERSION = "0.2.0";

export const CHANGELOG = [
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
