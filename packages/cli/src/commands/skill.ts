// The command table's entries for `azine skill` and `azine skill install`.

import type { CommandDefinition } from "../command-definition.ts";

export const skillCommands = {
  skill: {
    name: "skill",
    subcommands: ["install"],
    summary: "Install the azine skill for coding agents",
    description: "The azine skill teaches a coding agent to deploy with azine: Claude Code, Codex, Cursor, Copilot or Gemini. `azine skill install` writes the skill that matches this azine, into the project or into your home folder.",
    positionals: [],
    flags: [],
    examples: ["azine skill install", "azine skill install --json"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "skill install": {
    name: "skill install",
    summary: "Install the azine skill for this azine, in this project or for all projects",
    description: "Writes the azine skill that matches this azine: `skills/azine/`, with `SKILL.md` and `references/`. azine writes it into the project, or into your home folder with `--global`. The project is the git repository's root, else this folder. azine replaces an existing azine skill folder, or a link in its place, as a whole. It changes nothing else, and it does not touch git.",
    details: [
      {
        "heading": "Targets",
        "body": [
          "azine writes the skill under one or both of these folders:",
          "- `.agents`, which Codex, Cursor, Copilot and Gemini read",
          "- `.claude`, which Claude Code reads",
          "With both targets, `.claude/skills/azine` is a symlink to `.agents/skills/azine` (recommended), or a copy with `--copy`. If the system refuses a symlink, for example on Windows without the right, azine writes a copy."
        ]
      },
      {
        "heading": "Questions",
        "body": [
          "At a terminal, azine asks which targets to write (both selected), and where. With both targets, it also asks whether to link or copy. Without a terminal, it writes both targets, linked, where the skill already is: into the home folder when only the home folder has an azine skill, else into the project."
        ]
      },
      {
        "heading": "Projects that use `npx skills`",
        "body": [
          "When the project's `skills-lock.json` lists the azine skill, `npx skills` manages it, and azine writes nothing: run `npx skills update azine` instead. azine leaves the skill alone because `npx skills` would report a skill that another tool changed as modified. When the lock file lists only other skills, azine writes the skill and suggests `npx skills add cemcevik/azine`. With `--global`, azine ignores the lock file."
        ]
      },
      {
        "heading": "In `--json`",
        "body": [
          "`--json` prints `{ written: [{ target, scope, path, method }], version }`, and `notices` when the project has a `skills-lock.json`."
        ]
      }
    ],
    positionals: [],
    flags: [
      { name: "agent", value: "agents|claude", multiple: true, description: "Write this target only: `agents` (`.agents`) or `claude` (`.claude`). Repeat it for both (default: both)" },
      { name: "global", description: "Write into the `.agents` and `.claude` folders in your home folder, for every project on this machine" },
      { name: "copy", description: "With both targets, write `.claude/skills/azine` as a copy, not as a symlink to `.agents/skills/azine`" },
    ],
    examples: ["azine skill install", "azine skill install --json", "azine skill install --agent claude --global"],
    access: "writes",
    arm: "none",
    errors: {},
  },
} as const satisfies Record<string, CommandDefinition>;
