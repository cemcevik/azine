// The command table's entries for what a Project holds: `azine job`, `app` and `settings`, and their subcommands.

import { groupDeleteTime } from "@azine/engine";

import { formatErrors, localFileNotices, loginErrors, loginFlags, writeFormatErrors } from "./shared.ts";

import type { CommandDefinition, Flag } from "../command-definition.ts";

/** A job's settings as `job add` and `job set` take them: each left as Azure has it when never given. */
const jobSettingFlags: readonly Flag[] = [
  { name: "timeout", value: "<seconds>", description: "The most seconds a run can take before Azure stops it (`1800` when azine creates the Job)" },
  { name: "retries", value: "<n>", description: "How many times Azure tries a failed run again (`1` when azine creates the Job)" },
  { name: "parallelism", value: "<n>", description: "How many replicas each run starts. All of them must finish (`1` when azine creates the Job). Not for a Job on a trigger set in Azure" },
  { name: "cpu", value: "<cores>", description: "CPU cores, from `0.25` to `4` in steps of `0.25`. Give `--memory` with twice as many Gi (`0.25` with `0.5Gi` up to `4` with `8Gi`)" },
  { name: "memory", value: "<size>", description: "Memory, such as `1Gi`. Give `--cpu` with half as many cores" },
];

export const jobCommands = {
  // Jobs: `job add` writes azine.json only.
  job: {
    name: "job",
    subcommands: ["add", "set", "run"],
    summary: "Add, change and run Jobs: Apps that run to the end, on a schedule or when you start them",
    description: "A Job is an App that runs to completion and serves no requests. On Container Apps, it is a Container Apps Job in the Project's Environment. It builds from its own folder like an App, or it runs a web App's image.",
    details: [
      {
        "heading": "Commands",
        "body": [
          "- `azine job add` writes the Job into `azine.json`. The next `azine deploy` builds and creates it, and shows it in the Plan like any App.",
          "- `azine job set` changes the Job in `azine.json`. The next deploy applies the change.",
          "- `azine job run` runs the Job once, now.",
          "- `azine destroy --app <job>` removes the Job."
        ]
      }
    ],
    positionals: [],
    flags: [],
    examples: ['azine job add seed --path seed --schedule "0 2 * * *"', "azine job run seed"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "job add": {
    name: "job add",
    summary: "Add a Job to `azine.json`. The next deploy creates it",
    description: "Writes a Job into `azine.json` and does nothing else. The next `azine deploy` builds the Job's folder like an App's and creates its Container Apps Job. The Plan shows it like any App. The Job gets its own identity, never the identity of an App.",
    details: [
      {
        "heading": "The image",
        "body": [
          "With `--path`, the deploy builds the Job from that folder. Apps and Jobs with the same folder share one build per deploy. If you deploy one of them with `--app`, the deploy also deploys the others.",
          "With `--from <app>`, the Job builds nothing and runs the image of that web App. It then needs its own `--command`, because the App's start command serves requests and never ends.",
          "- A deploy that builds the App moves the Job to the new image.",
          "- `azine deploy --app <job>` alone runs the image that the App runs now. If the App never ran an image, the deploy fails with `NOT_DEPLOYED`."
        ]
      },
      {
        "heading": "The command",
        "body": [
          "The command goes through the image's own entrypoint, as `docker run <image> <command>` does:",
          "- A Railpack image's shell gets the whole command.",
          "- A Dockerfile image gets the command split into words.",
          "Without `--command`, a `--path` Job runs its image's own start command."
        ]
      },
      {
        "heading": "When the Job runs",
        "body": [
          "Give one of these:",
          "- `--schedule`: a cron of five fields in UTC: minute, hour, day of the month, month, day of the week. Weekdays are `0`–`6`, and Sunday is `0`.",
          "- `--trigger azure`: a trigger that you set in the Azure portal.",
          "With `--trigger azure`, the deploy creates the Job to run only when started, for example with `azine job run`. The deploy ends with the Job's portal link, where you set its trigger. After that, the portal owns the trigger type, its rules and the scaling. Every deploy and env command keeps them, and keeps the secrets that the rules use."
        ]
      },
      {
        "heading": "Missing values",
        "body": [
          "At a terminal, azine asks for each value you did not give: the folder or the App, when the Job runs, and the command of a `--from` Job. Without a terminal, a missing value fails with `INVALID_ARGUMENTS`."
        ]
      },
      {
        "heading": "JSON output",
        "body": [
          "`--json` prints the Job's entry as `azine.json` has it, with `app` and `target`. A `--from` Job has no `path`. `nextRun` gives the next run in UTC, and is `null` for a trigger set in Azure."
        ]
      }
    ],
    notices: localFileNotices,
    positionals: [{ name: "name", description: "The Job's name. It must be unique among the Project's Apps and Jobs, with a Container App's naming rules", required: true }],
    flags: [
      { name: "path", value: "<folder>", description: "The folder to build the Job from, relative to here, as for an App" },
      { name: "from", value: "<app>", description: "The web App whose image the Job runs, instead of `--path`. Needs `--command`" },
      { name: "schedule", value: "<cron>", description: "When the Job runs: a cron of five fields, in UTC (`\"0 2 * * *\"` is daily at 02:00 UTC)" },
      { name: "trigger", value: "azure", description: "Run the Job only when started, or by a trigger that you set in the Azure portal, instead of on a schedule" },
      { name: "command", value: "<command>", description: "The command the Job runs, instead of its image's own start command. Required with `--from`" },
      ...jobSettingFlags,
    ],
    examples: [
      'azine job add seed --path seed --schedule "0 2 * * *"',
      'azine job add seed --from web --schedule "0 2 * * *" --command "node scripts/seed.js"',
      'azine job add sync-hourly --path sync --schedule "0 * * * *" --command "npm run sync:hourly" --json',
      "azine job add sb-consumer --path sync --trigger azure",
    ],
    access: "writes",
    arm: "none",
    errors: {
      ...writeFormatErrors,
      NOT_LINKED: "run azine deploy to deploy the Project first, then azine job add from its folder",
      SCHEDULE_INVALID: "run azine job add again with a --schedule of five fields: minute hour day-of-month month day-of-week. Weekdays are 0–6, and times are UTC",
      APP_KIND_UNKNOWN: "fix the kind of details.app in azine.json. The kind must be web or job",
    },
  },
  // A job's changes: azine.json only, the next deploy applies them.
  "job set": {
    name: "job set",
    summary: "Change a Job in `azine.json`. The next deploy applies the change",
    description: "Changes a Job's entry in `azine.json` and does nothing else. The next `azine deploy` applies the change, and updates the Job even if its code did not change. The Job keeps the folder that `azine job add` gave it.",
    details: [
      {
        "heading": "What you can change",
        "body": [
          "- when the Job runs: `--schedule`, or `--trigger azure`",
          "- its `--command`, or `\"\"` for its image's own start command",
          "- `--timeout`, `--retries` and `--parallelism`",
          "- `--cpu` and `--memory`, always together, as for a Container App",
          "A Job on a trigger set in Azure takes no `--parallelism`. The portal sets its scaling."
        ]
      },
      {
        "heading": "Changes made in the portal",
        "body": [
          "If `azine.json` does not hold a setting, every deploy keeps the value that Azure has. So a change made in the portal stays.",
          "If `azine.json` holds a setting, every deploy sets it.",
          "A scheduled Job's schedule belongs to azine. The next deploy puts back a schedule that someone changed in the portal.",
          "A Job paused in the portal stays paused."
        ]
      },
      {
        "heading": "JSON output",
        "body": [
          "`--json` prints the Job's entry as `azine.json` has it, with `app` and `target`. `nextRun` gives the next run in UTC, and is `null` for a trigger set in Azure."
        ]
      }
    ],
    notices: localFileNotices,
    positionals: [{ name: "name", description: "The Job to change, by its name in `azine.json`", required: true }],
    flags: [
      { name: "schedule", value: "<cron>", description: "Run the Job on this cron of five fields, in UTC (`\"0 3 * * *\"` is daily at 03:00 UTC)" },
      { name: "trigger", value: "azure", description: "Run the Job only when started, or by a trigger that you set in the Azure portal, instead of on a schedule" },
      { name: "command", value: "<command>", description: "The command the Job runs, instead of its image's own start command. `\"\"` sets the image's own command again" },
      ...jobSettingFlags,
    ],
    examples: ['azine job set seed --schedule "0 3 * * *" --timeout 600', "azine job set seed --cpu 1 --memory 2Gi --json", "azine job set sb-consumer --trigger azure"],
    access: "writes",
    arm: "none",
    errors: {
      ...writeFormatErrors,
      NOT_LINKED: "run azine job set in the Project's folder, or in a folder inside it",
      SCHEDULE_INVALID: "run azine job set again with a --schedule of five fields: minute hour day-of-month month day-of-week. Weekdays are 0–6, and times are UTC",
      APP_KIND_UNKNOWN: "fix the kind of details.app in azine.json. The kind must be web or job",
    },
  },
  // One run now.
  "job run": {
    name: "job run",
    summary: "Run a deployed Job one time now, and wait for its result",
    description: "Starts one run of a deployed Job now and waits for the result. The run is in addition to the Job's schedule, and works for a `--trigger azure` Job too. While the run continues, one row counts its time. Then azine shows how the run ended, with the Job's portal link.",
    details: [
      {
        "heading": "A failed run",
        "body": [
          "azine gives the reason as far as Azure gives it:",
          "- the exit code of the command",
          "- killed (code `137`, usually out of memory)",
          "- stopped at the Job's timeout",
          "The run's console output stays in the Environment's logs. azine names the `az` command that prints it. That command needs `az extension add --name containerapp`.",
          "If the run fails, azine exits with `1`."
        ]
      },
      {
        "heading": "The wait",
        "body": [
          "azine waits until one minute after the Job's own timeout. If the run continues after that, azine leaves it to the portal: the status is `Running`, and the exit code is `0`.",
          "With `--no-wait`, azine returns when the run starts."
        ]
      },
      {
        "heading": "JSON output",
        "body": [
          "`--json` prints these fields:",
          "- `app` and `target`: the Job",
          "- `execution`: the run",
          "- `status`: `Succeeded`, `Failed` or `Running`",
          "- `start`, and `end` once the run ended",
          "- `reason`: Azure's reason",
          "- `exitCode`: `null` if Azure gives none",
          "- `portalUrl`",
          "- `logs`, for a failed run only: `{ kind: job-run, portalUrl, commands: [{ kind: run, command }] }`. It gives the Job's execution history and the `az` command that prints the run's console output"
        ]
      }
    ],
    positionals: [{ name: "name", description: "The Job to run, by its name in `azine.json`", required: true }],
    flags: [{ name: "no-wait", description: "Return when the run starts, and do not wait for its result" }, ...loginFlags],
    examples: ["azine job run seed", "azine job run seed --no-wait --json"],
    access: "writes",
    arm: "writes",
    errors: {
      ...formatErrors,
      ...loginErrors,
      NOT_LINKED: "run azine job run in the Project's folder, or in a folder inside it",
      NOT_DEPLOYED: "run azine deploy to create the Job, then run azine job run again",
      REGION_NOT_ALLOWED: "ask the owner of the location policy for an exemption, then run the same command again. The policy refused the run",
      TAG_REQUIRED: "run azine deploy with the flag of each tag in details.tags (allowed lists its values if the rule limits them), then run the same command again. The policy refused the run",
      POLICY_DENIED: "show your user details.policies (or the message, if it is empty). Ask the owner of the policy for an exemption, then run the same command again. The policy refused the run",
      QUOTA_EXCEEDED: "free or raise the quota that the message names, then run the same command again",
      RESOURCE_GROUP_DELETING: `wait until the Job's resource group details.resourceGroup is gone, then run azine deploy to create the Job again. Azure deletes the group and the Job with it, and the delete can take ${groupDeleteTime}`,
      AZURE_OPERATION_FAILED: "resume the Job in the portal if it is paused there. If retryable is true, Azure was busy, so run the same command again later. Otherwise, fix what Azure's message (details.azureCode) names, then run the same command again",
    },
  },
} as const satisfies Record<string, CommandDefinition>;

export const appCommands = {
  // An App's sizing, and a copy of an App.
  app: {
    name: "app",
    subcommands: ["add", "set"],
    summary: "Add an App, or change its replicas, CPU and memory",
    description: "Adds an App to `azine.json`, or changes how an App runs. `azine app add` adds a web App from a folder, which another App can already use. `azine app set` sets an App's replicas, CPU and memory, or a Function App's instances and instance memory.",
    positionals: [],
    flags: [],
    examples: ["azine app add --path web --name shop-acme --env-file web/.env.acme", "azine app set web --min-replicas 1 --max-replicas 5", "azine app set web --cpu 0.5 --memory 1Gi --json"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  // A standalone App from a folder another may already use.
  "app add": {
    name: "app add",
    summary: "Add an App to `azine.json` from a folder, also a folder of a different App. The next deploy creates it",
    description: "Adds a web App to `azine.json` and does nothing else. The App builds from `--path`, and another App can already use that folder. This gives the same code under another name, with its own env. The next `azine deploy --app <name>` creates the App in production, in a Plan like any first deploy.",
    details: [
      {
        "heading": "What the new App takes from the folder",
        "body": [
          "The first deploy builds the App on its own. It never shares the build of another App.",
          "From the App already in that folder, the new App takes these:",
          "- the Target",
          "- the framework",
          "- the build and start commands",
          "It does not take who can open the App, its size or its env."
        ]
      },
      {
        "heading": "Env",
        "body": [
          "With `--env-file`, the first deploy uploads those files, and `azine.json` records them.",
          "Without `--env-file`, the first deploy offers the folder's env files, as on any first deploy. An agent gets `CHOICE_REQUIRED`."
        ]
      },
      {
        "heading": "Errors",
        "body": [
          "The command fails with `INVALID_ARGUMENTS` in these cases:",
          "- `azine.json` already has the name",
          "- the folder does not exist, or holds no App",
          "- azine cannot read an env file"
        ]
      },
      {
        "heading": "JSON output",
        "body": [
          "`--json` prints the App (`app`, `target`) and the other fields of its entry as written."
        ]
      }
    ],
    notices: localFileNotices,
    positionals: [],
    flags: [
      { name: "path", value: "<folder>", description: "The folder to build the App from, relative to here. Another App can already use it" },
      { name: "name", value: "<name>", description: "The App's name. It must be unique among the Project's Apps and Jobs, with a Container App's naming rules. At a terminal, azine asks for it if you do not give it" },
      { name: "env-file", value: "<path>", multiple: true, description: "An env file for the first deploy to upload, relative to here. Repeat for more files. A later file wins" },
    ],
    examples: ["azine app add --path web --name shop-acme", "azine app add --path web --name shop-acme --env-file web/.env.acme --json"],
    access: "writes",
    arm: "none",
    errors: {
      ...writeFormatErrors,
      NOT_LINKED: "run azine deploy to deploy the Project first, then azine app add from its folder",
    },
  },
  "app set": {
    name: "app set",
    summary: "Set an App's replicas, CPU and memory",
    description: "Sets an App's size. azine writes it to `azine.json`. If the App is already deployed, azine also applies the size at once, and a Container App starts a new revision.",
    details: [
      {
        "heading": "What you can set",
        "body": [
          "- Container Apps: replicas (`--min-replicas`, `--max-replicas`), and CPU with memory (`--cpu` and `--memory`, always together, with twice as many Gi as cores)",
          "- Functions: instances and instance memory (`--max-instances`, `--instance-memory`)",
          "The command fails with `INVALID_ARGUMENTS` if you give a flag of the other Target, or name a Job."
        ]
      },
      {
        "heading": "An App not yet deployed",
        "body": [
          "For an App that was never deployed, azine writes only `azine.json`. The first deploy creates the App with that size.",
          "You can also name a folder that looks like an App but that `azine.json` does not list. Use the name that `azine deploy` would give it. azine then adds that App to `azine.json` with the size."
        ]
      },
      {
        "heading": "Changes made in the portal",
        "body": [
          "If `azine.json` does not hold a setting, every deploy keeps the value that Azure has. So a change made in the portal stays.",
          "If `azine.json` holds a setting, every deploy that writes the App sets it."
        ]
      },
      {
        "heading": "JSON output",
        "body": [
          "`--json` prints these fields:",
          "- `app` and `target`: the App",
          "- `applied` and `revision`: whether Azure took the change at once",
          "- `settings.<field>.azine` and `settings.<field>.azure`: each field of the App's Target, as `azine.json` and Azure have it. The value is `null` if it is not set or the App is not deployed"
        ]
      }
    ],
    notices: localFileNotices,
    positionals: [{ name: "name", description: "The App to size, by its name in `azine.json`", required: true }],
    flags: [
      { name: "min-replicas", value: "<n>", description: "Container Apps: the fewest replicas that run, `0`–`1000`. `0` lets the App scale to zero" },
      { name: "max-replicas", value: "<n>", description: "Container Apps: the most replicas that run, `1`–`1000`" },
      { name: "cpu", value: "<cores>", description: "Container Apps: CPU cores, from `0.25` to `4` in steps of `0.25`. Give `--memory` with twice as many Gi (`0.25` with `0.5Gi` up to `4` with `8Gi`)" },
      { name: "memory", value: "<size>", description: "Container Apps: memory, such as `1Gi`. Give `--cpu` with half as many cores" },
      { name: "max-instances", value: "<n>", description: "Functions: the most instances that run, `1`–`1000`" },
      { name: "instance-memory", value: "<MB>", description: "Functions: the memory of each instance in MB: `512`, `2048` or `4096`" },
      ...loginFlags,
    ],
    examples: ["azine app set web --min-replicas 0 --max-replicas 5", "azine app set web --cpu 0.5 --memory 1Gi --json"],
    access: "writes",
    arm: "writes",
    errors: {
      ...writeFormatErrors,
      ...loginErrors,
      NOT_LINKED: "run azine app set in the Project's folder, or in a folder inside it",
      NOT_DEPLOYED: "run azine deploy to create the App again, then run azine app set again. Someone deleted the App from Azure while azine app set ran",
      DEPLOY_IN_PROGRESS: "wait until the running deploy, destroy, env command or app set ends, then run the same command again. To follow a deploy, run azine status <deployId> --follow",
      REGION_NOT_ALLOWED: "ask the owner of the location policy for an exemption, then run the same command again. The policy refused the change to the App",
      TAG_REQUIRED: "run azine deploy with the flag of each tag in details.tags (allowed lists its values if the rule limits them), then run the same command again. The policy refused the change to the App",
      POLICY_DENIED: "show your user details.policies (or the message, if it is empty). Ask the owner of the policy for an exemption, then run the same command again. The policy refused the change to the App",
      QUOTA_EXCEEDED: "free or raise the quota that the message names, or ask for fewer replicas or less CPU. Then run the same command again",
      RESOURCE_GROUP_DELETING: `wait until the App's resource group details.resourceGroup is gone, then run azine deploy to create the App again. Azure deletes the group and the App with it, and the delete can take ${groupDeleteTime}`,
      REVISION_UNHEALTHY: "read the App's logs (details.logs tells where), then give the App more memory or fix the App. Azure keeps the new size. The previous revision continues to serve until then",
    },
  },
} as const satisfies Record<string, CommandDefinition>;

export const settingsCommands = {
  // Machine-level choices.
  settings: {
    name: "settings",
    subcommands: ["build"],
    summary: "Show and change this machine's choices for the Project",
    description: "Shows and changes the choices for this machine only. azine keeps them in its folder on this machine, never in `azine.json`, which holds the Project's settings. `azine settings build` sets where this machine builds the App's image.",
    positionals: [],
    flags: [],
    examples: ["azine settings build", "azine settings build remote"],
    access: "writes",
    arm: "none",
    errors: {},
  },
  "settings build": {
    name: "settings build",
    summary: "Show or change where this machine builds the App's image",
    description: "Sets where `azine deploy` builds the linked Project's App from this machine. The choice stays until you change it. Without a location, the command shows the choice, or that you did not make one yet. `--local` and `--remote` on `azine deploy` still apply to a single deploy.",
    details: [
      {
        "heading": "Locations",
        "body": [
          "- `local`: with Docker on this machine",
          "- `remote`: in Azure, as an ACR Tasks run. Azure bills this run"
        ]
      }
    ],
    positionals: [{ name: "location", description: "Where to build from now on", required: false, choices: ["local", "remote"] }],
    flags: [],
    examples: ["azine settings build", "azine settings build remote", "azine settings build --json"],
    access: "writes",
    arm: "none",
    errors: {
      ...formatErrors,
      NOT_LINKED: "run azine settings build in the folder that holds the Project's azine.json",
    },
  },
} as const satisfies Record<string, CommandDefinition>;
