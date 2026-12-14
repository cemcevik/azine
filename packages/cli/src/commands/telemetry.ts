// The command table's entries for `azine telemetry` and its subcommands.

import type { CommandDefinition } from "../command-definition.ts";

export const telemetryCommands = {
  telemetry: {
    name: "telemetry",
    subcommands: ["status", "off", "on"],
    summary: "Show or change whether azine sends anonymous usage data",
    description: "azine sends anonymous usage data: commands, error codes and timings. It removes personal and secret data first. Any setting that turns telemetry off wins. `azine telemetry status` tells you which setting decides.",
    details: [
      {
        "heading": "Turn telemetry off",
        "body": [
          "- `DO_NOT_TRACK=1` or `AZINE_TELEMETRY=0`, for a run or a workflow",
          "- `azine telemetry off`, for this machine",
          "- `\"telemetry\": false` in a Project's `azine.json`, for everyone on the Project"
        ]
      }
    ],
    positionals: [],
    flags: [],
    examples: ["azine telemetry status", "azine telemetry off"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "telemetry status": {
    name: "telemetry status",
    summary: "Show whether telemetry is on, and which setting decided it",
    description: "Prints whether azine sends usage data from here, and which setting decided it. `--show` also prints the last event that this machine sent, exactly as sent. azine keeps only that one event.",
    details: [
      {
        "heading": "The settings",
        "body": [
          "One of these settings decides (`decidedBy` in `--json`):",
          "- `version`: this azine is not a public release",
          "- `DO_NOT_TRACK`",
          "- `AZINE_TELEMETRY`",
          "- `machine`: this machine's setting",
          "- `azine.json`: the Project's `azine.json`",
          "- `default`: no setting, so the default applies"
        ]
      },
      {
        "heading": "In `--json`",
        "body": [
          "`--json` prints `{ enabled, decidedBy }`. With `--show`, it adds `lastEvent`: the event, or `null` if this machine sent none."
        ]
      }
    ],
    positionals: [],
    flags: [{ name: "show", description: "Also print the last event that this machine sent, exactly as sent" }],
    examples: ["azine telemetry status", "azine telemetry status --show", "azine telemetry status --json"],
    access: "read-only",
    arm: "none",
    errors: {},
  },
  "telemetry off": {
    name: "telemetry off",
    summary: "Turn telemetry off on this machine",
    description: "Saves telemetry as off in azine's folder on this machine. azine then sends nothing from this machine, in any Project. Each Project that azine creates on this machine from then on gets `\"telemetry\": false` in its `azine.json`. `--json` prints `{ enabled }`.",
    positionals: [],
    flags: [],
    examples: ["azine telemetry off", "azine telemetry off --json"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "telemetry on": {
    name: "telemetry on",
    summary: "Turn telemetry on again on this machine",
    description: "Saves telemetry as on in azine's folder on this machine. Any other setting that turns telemetry off still wins: `DO_NOT_TRACK`, `AZINE_TELEMETRY=0`, or `\"telemetry\": false` in a Project's `azine.json`. `--json` prints `{ enabled }`: whether azine sends data from here now.",
    positionals: [],
    flags: [],
    examples: ["azine telemetry on", "azine telemetry on --json"],
    access: "writes",
    arm: "none",
    errors: {},
  },
} as const satisfies Record<string, CommandDefinition>;
