// The command table's entries for `azine access` and its subcommands.

import { formatErrors, loginErrors, loginFlags } from "./shared.ts";

import type { ErrorCode } from "@azine/engine";

import type { CommandDefinition, Section } from "../command-definition.ts";

/** The sections every access command's help shares. */
const accessDetails: readonly Section[] = [
  {
    heading: "The list",
    body: [
      "The list holds the assignments on the enterprise app of the App's own Entra registration. azine reads and changes it through Microsoft Graph, with your login's token.",
      "The App's deploy puts the person who deployed it on the list. A service principal's deploy puts no one on it.",
      "If the App has no sign-in (it is public, or only the Project's other Apps reach it), or anyone in the tenant can sign in to it, the command fails with `INVALID_ARGUMENTS`.",
    ],
  },
  {
    heading: "Which App",
    body: [
      "In a Project with several Apps, the command acts on one of these:",
      "- the App that `--app` names",
      "- else the App whose folder it runs in",
      "At the root, azine asks which App at a terminal. Without a terminal, the command fails with `APP_REQUIRED`, and `details.apps` lists the Apps.",
    ],
  },
  {
    heading: "Previews",
    body: [
      "With `--previews`, the command acts on the list of the App's Previews. That list is on the registration that the App's Previews have to themselves, `azine-<project>-<app>-previews`, so access to one App's Previews gives no access to another's. If `ci.previewRegistration` is `shared`, the list is production's.",
      "If the App's Previews are not set to `people`, the command fails with `INVALID_ARGUMENTS`.",
    ],
  },
];

/** `add`'s and `rm`'s section on a name that matches more than one user or group. */
const choiceDetails: Section = {
  heading: "A name that matches several",
  body: ["If the name matches more than one user or group, azine asks which at a terminal. Without a terminal, the command fails with `CHOICE_REQUIRED`, and `details.matches` lists them."],
};

/** Every access command's App, as the env commands'. */
const accessAppFlag = {
  name: "app",
  value: "<name>",
  description: "The App whose list to use, by its name in `azine.json` (default: the App whose folder this runs in, or the Project's only App). See Which App",
};

/** `--previews`: the list of the App's Previews, set to people you choose by ci init's question or --preview-access people. */
const accessPreviewsFlag = {
  name: "previews",
  description: "Use the list of the App's Previews instead of production's. See Previews",
};

// Hints every access command shares.
const accessErrors = {
  NOT_LINKED: "run azine access in the Project's folder, or in a folder inside it",
  NOT_DEPLOYED: "run azine deploy first. The App's registration exists only after a deploy sets the App to only the people that you add",
  APP_REQUIRED: "ask your user which of details.apps they mean, then run the same command again with --app <name>",
} as const satisfies Partial<Record<ErrorCode, string>>;


export const accessCommands = {
  access: {
    name: "access",
    subcommands: ["list", "add", "rm"],
    summary: "Show and change who can sign in to an App",
    description: "Lists the people and groups who can sign in to an App set to `people` (`azine deploy --access people`). `azine access add` and `azine access rm` change the list.",
    details: accessDetails,
    positionals: [],
    flags: [accessAppFlag, accessPreviewsFlag, ...loginFlags],
    examples: ["azine access --app api", "azine access add ada@contoso.com --app api", "azine access rm platform-team --app api --json"],
    access: "writes",
    arm: "reads",
    errors: { ...loginErrors, ...formatErrors, ...accessErrors },
  },
  "access list": {
    name: "access list",
    summary: "List who can sign in to an App",
    description: "Lists the people and groups who can sign in to an App set to `people`, and the App's registration. For each entry, `people[]` gives its `id`, its `type` (`user` or `group`), its `name` and its `address`. For a user, the `address` is the sign-in name, else the e-mail. For a group, it is the mail nickname (`mailNickname` in Microsoft Graph). If there is none, it is the object ID.",
    details: accessDetails,
    positionals: [],
    flags: [accessAppFlag, accessPreviewsFlag, ...loginFlags],
    examples: ["azine access list --app api", "azine access list --app api --json"],
    access: "read-only",
    arm: "reads",
    errors: { ...loginErrors, ...formatErrors, ...accessErrors },
  },
  "access add": {
    name: "access add",
    summary: "Let a person or group sign in to an App",
    description: "Lets a person or group sign in to an App set to `people`. Give a user by sign-in name or e-mail, or a group by name or object ID. If the user or group is on the list already, azine leaves it as it is.",
    details: [...accessDetails, choiceDetails],
    positionals: [{ name: "who", description: "A user's sign-in name or e-mail, or a group's name or object ID", required: true }],
    flags: [accessAppFlag, accessPreviewsFlag, ...loginFlags],
    examples: ["azine access add ada@contoso.com --app api", "azine access add platform-team --app api --json"],
    access: "writes",
    arm: "reads",
    errors: { ...loginErrors, ...formatErrors, ...accessErrors, CHOICE_REQUIRED: "ask your user which of details.matches they meant, then run azine access add again with its id" },
  },
  "access rm": {
    name: "access rm",
    summary: "Stop a person or group from signing in to an App",
    description: "Removes a person or group from the list of who can sign in to an App set to `people`. Name them as `azine access list` shows them: sign-in name, e-mail, name or object ID.",
    details: [...accessDetails, choiceDetails],
    positionals: [{ name: "who", description: "A user's sign-in name or e-mail, or a group's name or object ID, as `azine access list` shows it", required: true }],
    flags: [accessAppFlag, accessPreviewsFlag, ...loginFlags],
    examples: ["azine access rm ada@contoso.com --app api", "azine access rm platform-team --app api --json"],
    access: "writes",
    arm: "reads",
    errors: { ...loginErrors, ...formatErrors, ...accessErrors, CHOICE_REQUIRED: "ask your user which of details.matches they meant, then run azine access rm again with its id" },
  },
} as const satisfies Record<string, CommandDefinition>;
