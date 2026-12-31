// The command table's entries for `azine env` and its subcommands.

import { groupDeleteTime } from "@azine/engine";

import { formatErrors, localFileNotices, loginErrors, loginFlags, ownershipErrors, writeFormatErrors } from "./shared.ts";

import type { ErrorCode } from "@azine/engine";

import type { CommandDefinition, Flag } from "../command-definition.ts";

// Hints every env command shares: where it runs, and what it waits for.
const envErrors = {
  NOT_LINKED: "run azine env in the Project's folder, or in a folder inside it",
  NOT_DEPLOYED: "run azine deploy first. The App's env exists only after the App is deployed",
  APP_REQUIRED: "ask your user which of details.apps the env is for, then run the same command again with --app <name>",
  DEPLOY_IN_PROGRESS: "wait until the running deploy, destroy or env command ends, then run the same command again. To follow a deploy, run azine status <deployId> --follow",
} as const satisfies Partial<Record<ErrorCode, string>>;

/** Every env command's App: the one named, else the folder's, else the Project's one App; at the root of several, asked at a terminal, APP_REQUIRED otherwise. */
const envAppFlag = {
  name: "app",
  value: "<name>",
  description: "The App to act on, by its name in `azine.json` (default: the App in this folder, or the Project's only App). At the root of a Project with more Apps, azine asks at a terminal",
};

/** The scope an env command acts on: one at a time, none meaning every place a key applies. */
const envScopeFlags: Flag[] = [
  { name: "prod", description: "Act on production's App only" },
  {
    name: "preview",
    value: "<branch>",
    optionalValue: "spaced",
    description: "Act on the Preview values on the env holder. Alone, the value that every Preview gets, which azine also writes to each running Preview. With a branch, the branch's own value, which wins in its Preview. Name the keys before the branch. Not for a Job, which runs in no Preview",
  },
  { name: "development", description: "Act on the Development values on the env holder, which `azine env pull` writes to a file" },
];


/** ENV_CONFLICT's next step, for the command that pushes. */
function envConflictHint(command: string): string {
  return `ask your user which value to keep for each key in details.keys: Azure's value or the env files' value. Then run ${command} again with --env-keep-remote and --env-overwrite. Each flag applies to every conflict, or to the keys you list (--env-overwrite=KEY1,KEY2)`;
}

// Hints of the env commands that write: a key that can't be written, and the App not running the change.
const envWriteErrors = {
  ENV_NAME_INVALID: "rename details.key, then run the same command again. The name must hold a letter or digit, have at most 253 characters and not be AZINE_ENV_STATE",
  ENV_NAME_COLLISION: "rename one of details.keys, then run the same command again. Both keys would use the same secret, details.secret",
  ENV_NAME_RESERVED: "rename details.key, then run the same command again. azine keeps the name for itself: PORT, or a name that maps to azine-env-state",
  ENV_TOO_LARGE: "make the value of details.key smaller than 64 KiB, then run the same command again. All values together must be smaller than 512 KiB (details.totalBytes)",
  REGION_NOT_ALLOWED: "ask the owner of the location policy for an exemption, then run the same command again. The policy refused the change to the Container App",
  TAG_REQUIRED: "run azine deploy with the flag of each tag in details.tags (allowed lists its values if the rule limits them), then run the same command again. The policy refused the change to the App",
  POLICY_DENIED: "show your user details.policies (or the message, if it is empty). Ask the owner of the policy for an exemption, then run the same command again. The policy refused the change to the App",
  QUOTA_EXCEEDED: "free or raise the quota that the message names, then run the same command again",
  RESOURCE_GROUP_DELETING:
    `wait until the App's resource group details.resourceGroup is gone, then run azine deploy to create the App again. Azure deletes the group and the App with it, and the delete can take ${groupDeleteTime}. Until then, the env cannot change`,
  REVISION_UNHEALTHY: "read the App's logs (details.logs tells where), then fix the value with azine env set, or fix the App. Azure keeps the change. The previous revision continues to serve until then",
  URL_UNREACHABLE: "run azine env list in a minute to check the App. The URL of a new revision can take some time to answer",
} as const satisfies Partial<Record<ErrorCode, string>>;


export const envCommands = {
  env: {
    name: "env",
    subcommands: ["list", "set", "rm", "push", "edit", "pull"],
    summary: "Show and change the App's env",
    description: "At a terminal, opens a menu. From it, you can send env files to Azure (`azine env push`) and edit the env in Azure (`azine env edit`). You can also write Development values to a file (`azine env pull`). Without a terminal, with `--json` or with `ACCESSIBLE=1`, it prints what `azine env list` prints: the keys the deployed App runs with, never their values. Scripts, CI and agents change keys with the subcommands, and each change applies before the command returns.",
    details: [
      {
        "heading": "Which App",
        "body": [
          "In a Project with more than one App, every env command acts on one App:",
          "- the App you name with `--app`",
          "- else the App whose folder you run the command in",
          "At the root of the Project, azine asks at a terminal which App to use. Without a terminal, the command fails with `APP_REQUIRED` before it reads or writes anything. `details.apps` lists the Apps."
        ]
      }
    ],
    notices: [
      {
        "kind": "build-env-next-deploy",
        "when": "Every time. A change to a key that your build reads takes effect at the next deploy."
      }
    ],
    positionals: [],
    flags: [envAppFlag, ...loginFlags],
    examples: ["azine env", "azine env list --json", "printf 'API_KEY=%s\\n' \"$API_KEY\" | azine env set --json", "azine env rm OLD_FLAG --json"],
    access: "writes",
    // The menu's entries push and edit.
    arm: "writes",
    errors: {
      ...formatErrors,
      ...ownershipErrors,
      ...envErrors,
      ...loginErrors,
      ...envWriteErrors,
      ENV_FILE_NOT_IGNORED: "add the file named in details.file to .gitignore, then run azine env pull. Then git never commits the values in it",
    },
  },
  "env list": {
    name: "env list",
    summary: "List the App's env keys",
    description: "Lists the env keys of the deployed App, never their values. For each key, azine shows when it last wrote the key, who wrote it, and whether the value changed in Azure since. `--preview` and `--development` list the keys that the env holder keeps for that scope instead.",
    details: [
      {
        "heading": "What it lists",
        "body": [
          "azine lists every key of production's App, except `PORT` on a Container App.",
          "`writtenAt` and `writtenBy` (`objectId`, `name`) give when and by whom azine last wrote the key. They are `null` for a key that azine never wrote, for example a key set in the portal.",
          "`changedInAzure` is `true` if the value changed in Azure since azine wrote it.",
          "`addressOf` names the App whose address the key holds, for a key set with `azine env set KEY --address-of <app>`. At a terminal, the line says `api's address`.",
          "If your login cannot read the App's secret values, azine lists the names only. The other fields are `null`, and `secretsReadable` is `false`."
        ]
      },
      {
        "heading": "Scopes",
        "body": [
          "`--preview` lists the keys that every Preview gets, and `--development` lists the Development keys. Both come from the env holder.",
          "`--preview <branch>` lists what that branch's Preview gets. `own` is `true` for the branch's own keys.",
          "A key that holds another App's address is in both Preview lists, although the env holder does not keep it. Each deploy works it out.",
          "In `--json`, `stage` is `{kind: production}`, the branch's Preview, or `null` for all Previews and for Development. `scope` names the scope."
        ]
      }
    ],
    notices: [
      {
        "kind": "build-env-next-deploy",
        "when": "A list of production's keys. A change to a key that your build reads takes effect at the next deploy."
      }
    ],
    positionals: [],
    flags: [...envScopeFlags, envAppFlag, ...loginFlags],
    examples: ["azine env list", "azine env list --json", "azine env list --preview fix-login"],
    access: "read-only",
    arm: "reads",
    errors: {
      ...formatErrors,
      ...ownershipErrors,
      ...envErrors,
      ...loginErrors,
    },
  },
  "env set": {
    name: "env set",
    summary: "Set env keys, with the values from stdin",
    description: "Sets env keys of the App. azine reads `KEY=VALUE` lines on stdin. At a terminal, it asks for the value of each key you name, and hides what you type. It never takes a value as an argument, so no value goes into your shell history.",
    details: [
      {
        "heading": "How azine writes the keys",
        "body": [
          "Each value is everything after the first `=`, exactly as written.",
          "azine writes every key as a secret, in one change:",
          "- A changed value restarts the App's revision.",
          "- A new key makes a new revision of the same image."
        ]
      },
      {
        "heading": "Scopes",
        "body": [
          "Without a scope flag, azine writes a key everywhere it applies. `apps[].env` in `azine.json` gives the key's scopes. A key can apply in these places:",
          "- production's App",
          "- the env holder",
          "- every running Preview, except the Previews of branches with their own value",
          "A key with no scopes yet gets them as on an upload:",
          "- from `--scope`",
          "- else, at a terminal, from a grid. Until the env holder exists, there is nothing but Production to offer, so azine asks nothing and says that the key went to Production only.",
          "- else Production only, with the notice `env-scope-default`",
          "`--prod`, `--preview [branch]` or `--development` writes only that scope, and adds the scope to the key.",
          "`--scope` never changes where a key applies. If a key already has other scopes, azine writes nothing and fails with `INVALID_ARGUMENTS` (`details.reason`: `key-has-scopes`). `details.keys` gives the scopes of each such key. A key that is on production's App but not in `azine.json` has the Production scope."
        ]
      },
      {
        "heading": "A branch's own value",
        "body": [
          "At a terminal, `--preview <branch>` works before the branch's Preview exists.",
          "Without a terminal, the command fails with `INVALID_ARGUMENTS` (`details.reason`: `branch-is-a-key`) in these cases:",
          "- the branch has no Preview and no values of its own",
          "- the branch has the name of a key on stdin",
          "To set a key on every Preview, pipe it to `azine env set --preview` with no branch."
        ]
      },
      {
        "heading": "Another App's address",
        "body": [
          "`azine env set DOTNET_ACTIONS_URL --address-of api` makes the key hold the address of the Project's App `api`. In production, that is production's `api`. In each Preview, it is that Preview's own `api`.",
          "azine writes the key to production's App and to every running Preview. `apps[].addresses` in `azine.json` records which App it is, and every deploy keeps the address right. This works without a terminal, and reads no stdin.",
          "For an address with a path, add the path after the name: `--address-of api/v1`.",
          "The other App must be a web App on Container Apps, not a Job or a Function App. A Function App cannot have such a key. azine also refuses a key that a framework puts in browser code, such as `NEXT_PUBLIC_API_URL`.",
          "`azine env set KEY` with a value, or `azine env rm KEY`, ends the address, with the notice `address-ended`. `--prod` and `--preview` alone cannot change such a key. `--preview <branch>` gives one branch a value of its own, and `--development` sets the Development value."
        ]
      },
      {
        "heading": "JSON output",
        "body": [
          "`--json` gives production's change (`add`, `change`, `remove`, `applied`, `revision`). It also gives `held` (the keys written to the env holder, by scope), `previews[]` (each running Preview that changed, with its `stage`) and `stage`."
        ]
      }
    ],
    notices: [
      {
        "kind": "env-scope-default",
        "when": "Without a terminal and without `--scope`, keys with no scopes yet went to Production only. `keys` lists them."
      },
      {
        "kind": "address-set",
        "when": "With `--address-of`. `keys` now hold the address of `app`."
      },
      {
        "kind": "address-ended",
        "when": "Keys that held another App's address got a value, and no longer hold the address. `keys` gives each key and the App."
      },
      {
        "kind": "env-not-shell-name",
        "when": "azine wrote a key that is not a valid shell variable name. An app that starts through `sh` cannot read it."
      },
      {
        "kind": "build-env-next-deploy",
        "when": "Every time. A change to a key that your build reads takes effect at the next deploy."
      },
      ...localFileNotices,
    ],
    positionals: [{ name: "keys", description: "At a terminal, the keys to ask a value for", required: false, variadic: true }],
    flags: [
      ...envScopeFlags,
      { name: "address-of", value: "<app>", description: "Set the keys to the address of another App of the Project, which can have a path after it (`api/v1`). Each Preview gets its own App's address" },
      { name: "scope", value: "<scopes>", description: "Where keys with no scopes yet apply, the same for every such key: a comma list of `prod`, `preview` and `development`. A Job's keys take `prod` and `development` only. azine refuses a key that has other scopes" },
      envAppFlag,
      ...loginFlags,
    ],
    examples: ["printf 'API_KEY=%s\\n' \"$API_KEY\" | azine env set --json", "azine env set API_KEY", "azine env set API_URL --preview fix-login", "azine env set DOTNET_ACTIONS_URL --address-of api --app web"],
    access: "writes",
    arm: "writes",
    errors: {
      ...writeFormatErrors,
      ...ownershipErrors,
      ...envErrors,
      ...loginErrors,
      ...envWriteErrors,
    },
  },
  "env push": {
    name: "env push",
    summary: "Send keys from env files to the App, without a deploy",
    description: "Pushes keys from env files to the App, without a deploy. azine reads the env files and writes their differences from Azure in one change, as `azine env set` does. azine builds nothing.",
    details: [
      {
        "heading": "What it pushes",
        "body": [
          "`--env-file` names the files. `--keys` selects keys, and `--all` selects every difference. A push writes these differences:",
          "- keys that the files add",
          "- keys whose value changed",
          "- with `--prune-env`, it deletes keys that azine wrote and the files no longer set",
          "A push leaves out a key that holds another App's address (`azine env set KEY --address-of <app>`). If `--keys` names such a key, the push fails with `INVALID_ARGUMENTS` (`details.reason`: `key-is-address`)."
        ]
      },
      {
        "heading": "Conflicts",
        "body": [
          "Someone may change or create a selected key in Azure after azine last wrote it. azine never overwrites such a key silently. The push fails with `ENV_CONFLICT`, which says who wrote the key and when.",
          "To settle the conflict, pass `--env-keep-remote` or `--env-overwrite`.",
          "The same applies to a key's Preview or Development value on the env holder, if it changed in Azure after azine wrote it.",
          "azine remembers nothing between pushes. If you keep Azure's value, the next push that selects the key raises the conflict again."
        ]
      },
      {
        "heading": "Scopes",
        "body": [
          "A pushed key with no scopes yet gets them in one of these ways:",
          "- from `--scope`, the same for every such key",
          "- at a terminal, from the checklist of differences: a column per scope for each new key, all ticked. For keys that `--keys` or `--all` selects, a grid asks. Until the env holder exists, there are no columns, and azine says that the new keys went to Production only.",
          "- without a terminal, Production only, with the notice `env-scope-default`",
          "A key with scopes keeps them. A Job's keys take `prod` and `development` only, because a Job runs in no Preview.",
          "A push writes the keys that production has. In these cases azine writes nothing and fails with `INVALID_ARGUMENTS`, and `details.keys` gives each key's scopes:",
          "- `--scope` differs from the scopes that a selected key has (`details.reason`: `key-has-scopes`)",
          "- `--keys`, or `--all` with `--scope`, selects a key that does not apply to Production (`details.reason`: `not-on-production`). `azine env set` writes such a key."
        ]
      },
      {
        "heading": "At a terminal",
        "body": [
          "Without these flags, azine asks which of the App's env files to read. It offers these files:",
          "- the env files in the App's folder, or the root's files if the folder has none",
          "- the files that the App's first deploy uploaded",
          "Then azine shows a checklist of the differences, with nothing ticked. Press `v` to see a row's values.",
          "Each flag answers its own part of the questions."
        ]
      }
    ],
    notices: [
      {
        "kind": "env-scope-default",
        "when": "Without a terminal and without `--scope`, new keys went to Production only. `keys` lists them."
      },
      {
        "kind": "env-not-shell-name",
        "when": "azine wrote a key that is not a valid shell variable name. An app that starts through `sh` cannot read it."
      },
      {
        "kind": "build-env-next-deploy",
        "when": "Every time. A change to a key that your build reads takes effect at the next deploy."
      },
      ...localFileNotices,
    ],
    positionals: [],
    flags: [
      { name: "env-file", value: "<path>", multiple: true, description: "The env file to read, required without a terminal. Repeat for more files. A later file wins" },
      { name: "keys", value: "<keys>", description: "Push only the differences of these keys (comma-separated). Without a terminal, give this flag or `--all`" },
      { name: "all", description: "Push every difference between the env files and Azure" },
      { name: "prune-env", description: "Delete keys that azine wrote and the env files no longer set" },
      { name: "scope", value: "<scopes>", description: "Where pushed keys with no scopes yet apply, the same for every such key: a comma list of `prod`, `preview` and `development`. See Scopes" },
      { name: "env-keep-remote", value: "<keys>", optionalValue: true, description: "Keep Azure's value for every key in conflict, or only for the keys you list (comma-separated)" },
      { name: "env-overwrite", value: "<keys>", optionalValue: true, description: "Use the env files' value for every key in conflict, or only for the keys you list (comma-separated)" },
      envAppFlag,
      ...loginFlags,
    ],
    examples: ["azine env push", "azine env push --env-file .env.production --keys SENTRY_DSN --json", "azine env push --env-file .env.production --all --env-overwrite=STRIPE_KEY --env-keep-remote --json", "azine env push --env-file .env --env-file .env.production --prune-env"],
    access: "writes",
    arm: "writes",
    errors: {
      ...writeFormatErrors,
      ...ownershipErrors,
      ...envErrors,
      ...loginErrors,
      ...envWriteErrors,
      ENV_CONFLICT: envConflictHint("azine env push"),
    },
  },
  "env edit": {
    name: "env edit",
    summary: "Show and change the App's keys at a terminal",
    description: "Shows every key the deployed App runs with, and lets you change the keys. It works only at a terminal. Scripts, CI and agents use `azine env set` and `azine env rm`.",
    details: [
      {
        "heading": "The screen",
        "body": [
          "Each key shows its value hidden, and who last wrote it and when. If the key changed in Azure since, the screen says so.",
          "- `v` shows the highlighted key's value until the cursor moves.",
          "- `a` adds a key.",
          "- `e` edits a key, and hides what you type.",
          "- `d` deletes a key.",
          "- `enter` applies every change at once, as `azine env set` does.",
          "- `esc` leaves, and azine writes nothing.",
          "If your login cannot read the App's secret values, you see the names only, and you cannot change them."
        ]
      },
      {
        "heading": "Scopes",
        "body": [
          "Without a scope flag, the screen shows production's App. azine applies each change as `azine env set` and `azine env rm` do without a scope flag.",
          "`--prod`, `--preview [branch]` and `--development` show and change the values of that scope."
        ]
      }
    ],
    positionals: [],
    flags: [...envScopeFlags, envAppFlag, ...loginFlags],
    examples: ["azine env edit"],
    access: "writes",
    arm: "writes",
    errors: {
      ...writeFormatErrors,
      ...ownershipErrors,
      ...envErrors,
      ...loginErrors,
      ...envWriteErrors,
    },
  },
  "env pull": {
    name: "env pull",
    summary: "Write the App's Development values (or production's, or a Preview's) to a local env file",
    description: "Writes the App's Development values into a local env file. azine reads them from the env holder in the Preview group. A scope flag pulls production's values or a Preview's instead. azine writes nothing to Azure, and the JSON names the keys, never a value.",
    details: [
      {
        "heading": "Which values",
        "body": [
          "`--keys` names the keys to pull, and `--all` pulls every key.",
          "- Without a scope flag, azine pulls the Development values.",
          "- `--prod` pulls the values that production's App runs with.",
          "- `--preview` pulls the values that every Preview gets.",
          "- `--preview <branch>` pulls what that branch's Preview gets: the values for every Preview, with the branch's own values over them.",
          "A pull leaves out a key that holds another App's address, because the address works only in Azure. Your file keeps its own value.",
          "None of these needs git.",
          "Without the env holder, a Development or Preview pull fails with `NOT_DEPLOYED`. So does `--preview <branch>` for a branch with no Preview and no values of its own."
        ]
      },
      {
        "heading": "The file",
        "body": [
          "azine writes into the App's folder: `.env.local` for a Next.js or Vite App, `.env` for any other App. `--env-file` names another file.",
          "- azine adds each key that the file does not have.",
          "- It replaces the line of each key that has another value.",
          "- It keeps every other line and comment.",
          "azine quotes a value when it needs quotes, so that the value reads back unchanged. It skips a key and lists it in `skipped` in these cases:",
          "- the value is a Key Vault reference, which azine cannot read (`key-vault-reference`)",
          "- no env file line can read the value back unchanged (`not-writable`)",
          "If the file exists, pass `--update`. azine refuses a file that git does not ignore, so that a secret never goes into git."
        ]
      },
      {
        "heading": "At a terminal",
        "body": [
          "Without these flags, azine shows a checklist of the keys that your file does not have or has with another value, with nothing ticked.",
          "Then azine asks what to do with a file that exists, and whether to add the file to `.gitignore`."
        ]
      }
    ],
    positionals: [],
    flags: [
      { name: "prod", description: "Pull the values that production's App runs with, instead of the Development values" },
      { name: "preview", value: "<branch>", optionalValue: "spaced", description: "Pull the values that every Preview gets, instead of the Development values. With a branch, pull what that branch's Preview gets" },
      { name: "keys", value: "<keys>", description: "Pull only these keys (comma-separated). Without a terminal, give this flag or `--all`" },
      { name: "all", description: "Pull every key that the file does not have or has with another value" },
      { name: "env-file", value: "<path>", description: "The file to write, relative to here (default: `.env.local` in the App's folder for a Next.js or Vite App, else `.env`)" },
      { name: "update", description: "Write into the file even if it exists. Only the keys pulled change" },
      envAppFlag,
      ...loginFlags,
    ],
    examples: ["azine env pull", "azine env pull --all --json", "azine env pull --prod --env-file .env.local --update --keys DATABASE_URL --json", "azine env pull --preview fix-login --all --json"],
    access: "writes",
    arm: "reads",
    errors: {
      ...formatErrors,
      ...ownershipErrors,
      NOT_LINKED: envErrors.NOT_LINKED,
      NOT_DEPLOYED: envErrors.NOT_DEPLOYED,
      APP_REQUIRED: envErrors.APP_REQUIRED,
      ...loginErrors,
      ENV_FILE_EXISTS: "ask your user whether to update details.file. If yes, run azine env pull again with --update, which changes only the keys pulled. If no, run it again with --env-file and a file that does not exist",
      ENV_FILE_NOT_IGNORED: "add details.file to .gitignore, then run azine env pull again. Then git never commits the values in it",
    },
  },
  "env rm": {
    name: "env rm",
    summary: "Delete env keys from the App",
    description: "Deletes the keys you name, in one change that makes a new revision of the same image. It also deletes keys that azine did not write. `--json` prints the same fields as `azine env set`.",
    details: [
      {
        "heading": "Scopes",
        "body": [
          "Without a scope flag, azine deletes a key from everywhere it applies:",
          "- production's App",
          "- the env holder",
          "- every running Preview, except the Previews of branches with their own value",
          "- `apps[].env` in `azine.json`",
          "`--prod`, `--preview` or `--development` deletes the key from that scope only, and takes that scope off the key.",
          "`--preview <branch>` deletes the branch's own value. The branch's Preview then gets the value for every Preview again.",
          "A key that holds another App's address is deleted everywhere, and `azine.json` no longer records the address (notice `address-ended`)."
        ]
      }
    ],
    notices: [
      {
        "kind": "address-ended",
        "when": "A deleted key held another App's address. `keys` gives each key and the App."
      },
      {
        "kind": "build-env-next-deploy",
        "when": "Every time. A change to a key that your build reads takes effect at the next deploy."
      },
      ...localFileNotices,
    ],
    positionals: [{ name: "keys", description: "The keys to delete", required: true, variadic: true }],
    flags: [...envScopeFlags, envAppFlag, ...loginFlags],
    examples: ["azine env rm OLD_FLAG", "azine env rm OLD_FLAG LEGACY_URL --json", "azine env rm API_URL --preview fix-login"],
    access: "writes",
    arm: "writes",
    errors: {
      ...writeFormatErrors,
      ...ownershipErrors,
      ...envErrors,
      ...loginErrors,
      ...envWriteErrors,
    },
  },
} as const satisfies Record<string, CommandDefinition>;
