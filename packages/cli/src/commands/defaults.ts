// The command table's entries for `azine defaults` and its subcommands.

import { namingKinds } from "@azine/engine";

import { namingLabels } from "../tui/kinds.ts";
import { formatErrors } from "./shared.ts";

import type { CommandDefinition } from "../command-definition.ts";

export const defaultsCommands = {
  defaults: {
    name: "defaults",
    subcommands: ["set", "reset", "import"],
    summary: "Show and change how azine names resources in new Projects",
    description: "Lists each kind of resource that azine names, with its naming convention on this machine and an example. A naming convention is a text with placeholders, such as `vnet-{name}`. A new Project takes the conventions of the machine that creates it. A Project that you already deployed keeps its names.",
    details: [
      {
        "heading": "The screen",
        "body": [
          "At a terminal, a screen shows each kind of resource with its convention for production, its convention for Previews and an example of the name. A kind without a convention of its own there says why. Select a convention with the arrow keys and press Enter to edit it. What you type is added to it, and Ctrl+U clears it. The example follows while you type. Press Enter again to save the change. If azine can't use the convention, it says why under the row.",
          "The convention for Previews follows production's until you edit it. After that, Previews keep their own. Press `r` on one to make it follow production again.",
          "The screen also shows the tag values that azine remembers on this machine. You can change them in the same way, or forget them.",
          "Without a terminal, with `--json` or with `ACCESSIBLE=1`, the command prints the list of conventions, with the kind that `azine defaults set` takes."
        ]
      },
      {
        "heading": "Placeholders",
        "body": [
          "- `{name}`: the App's name for a resource of one App, else the Project's name",
          "- `{project}`: the Project's name",
          "- `{region}`: the Project's region, such as `westeurope`",
          "- `{hash}`: 8 characters that keep the name unique",
          "- `{branch}`: the branch of a Preview and a short hash. For Previews only"
        ]
      },
      {
        "heading": "Where azine keeps the conventions",
        "body": [
          "azine keeps your conventions in its folder on this machine. The first deploy saves the convention of every kind as `names` in `azine.json`, also those that you did not change. Everyone who deploys the Project then gets the same names, whatever their machine's conventions are."
        ]
      }
    ],
    positionals: [],
    flags: [],
    examples: ["azine defaults", "azine defaults --json", "azine defaults set vnet net-{name}", "azine defaults reset vnet", "azine defaults import ../shop/azine.json"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "defaults set": {
    name: "defaults set",
    summary: "Set the naming convention of a kind of resource on this machine",
    description: "Sets how azine names a kind of resource in new Projects. azine refuses a convention that gives names Azure does not take, and says which rule it breaks. Quote the convention in a shell that expands braces.",
    details: [
      {
        "heading": "Kinds",
        "body": namingKinds.map((kind) => `- \`${kind}\`: ${namingLabels[kind]}`),
      },
      {
        "heading": "Previews",
        "body": [
          "One convention is for production and Previews. azine adds `-{branch}` to it for a resource that each Preview has, and `-preview` for one that all Previews share. `--preview` gives Previews a convention of their own, which azine uses as it is. For a resource that each Preview has, it needs `{branch}`.",
          "Without `--preview`, a separate convention for Previews that you set earlier goes."
        ]
      },
      {
        "heading": "Names that are too long or taken",
        "body": [
          "azine shortens a name that is too long and adds a hash to it. It also adds a hash if another resource has the name."
        ]
      }
    ],
    positionals: [
      { name: "kind", description: "The kind of resource", required: true, choices: namingKinds },
      { name: "convention", description: "The convention, with its placeholders", required: true },
    ],
    flags: [{ name: "preview", value: "<convention>", description: "A separate convention for Previews" }],
    examples: ["azine defaults set vnet net-{name}-weu", "azine defaults set containerApp ca-{name}", "azine defaults set containerApp ca-{name} --preview pr-{branch}-{name}"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "defaults reset": {
    name: "defaults reset",
    summary: "Go back to azine's default naming conventions on this machine",
    description: "Puts one kind of resource, or every kind, back to azine's default naming convention. New Projects then use it. A Project that you already deployed keeps its names.",
    positionals: [{ name: "kind", description: "The kind of resource (default: every kind)", required: false, choices: namingKinds }],
    flags: [],
    examples: ["azine defaults reset vnet", "azine defaults reset", "azine defaults reset --json"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "defaults import": {
    name: "defaults import",
    summary: "Take the naming conventions of another Project's azine.json",
    description: "Reads the naming conventions in another Project's `azine.json` and sets them on this machine. New Projects then get names like that Project's. azine takes nothing else from the file.",
    details: [
      {
        "heading": "What an import replaces",
        "body": [
          "The conventions of the file replace all the conventions on this machine. The first deploy of a Project writes all kinds to its file. A kind that the file does not name goes back to azine's default.",
          "At a terminal, azine shows what changes. If you set a convention for a kind that the file does not name, azine asks if it goes back to azine's default. If you answer no, you keep it, and azine imports the rest. With `--yes`, azine does not ask, and it goes back.",
          "Without a terminal, an import that changes something needs `--yes`.",
          "If the file has no conventions, there is nothing to import, and this machine keeps its own. `names` is then empty in the `--json` output."
        ]
      }
    ],
    positionals: [{ name: "file", description: "The path of the other Project's `azine.json`", required: true }],
    flags: [],
    examples: ["azine defaults import ../shop/azine.json", "azine defaults import ../shop/azine.json --yes --json"],
    access: "writes",
    arm: "none",
    errors: {
      CONFIRM_REQUIRED: "show your user the conventions in details.names, and in details.replaces the kinds whose own convention goes. Run azine defaults import again with --yes after they confirm",
      FORMAT_NEWER: formatErrors.FORMAT_NEWER,
    },
  },
} as const satisfies Record<string, CommandDefinition>;
