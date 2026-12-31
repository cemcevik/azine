// What `--json` prints, as zod types:
// the error envelope, each command's success output, the Plan's rows and
// `--version`'s. They change only by addition, and each has a published JSON
// Schema (`jsonOutputSchemas`).
//
// The commands print through `printJson` (json-print.ts), which takes only
// a value of their type here, so the CLI imports these types alone and
// never loads this module.

import { accessValues, appSettingNames, choiceNames, envScopes, errorCodes, isErrorCode, jobRunStates, linkApp, logsHintSchema, namingKinds, planNoticeSchema, stageSchema, targetNames } from "@azine/engine";
import { z } from "zod";

import { appObjectSchema, deployNotice, deployResult, deployStates, destroyResult, planEntry, stepStates } from "./deploy-state.ts";
import { envNotice } from "./env.tsx";
import { publicRepoNotices } from "./public-repo-notices.ts";
import { ciCopyGoneNotice, linkNotices, linkNoticesField, localFileCompletedNotice } from "./link-notices.ts";
import { keptProjectSchema, templateNotice } from "./template-notices.ts";
import { loginSourceNames } from "./login/logins.ts";

import type { ChoiceOption } from "./choices.ts";
import type { CommandName } from "./commands.ts";
import type { ErrorEnvelope } from "./envelope.ts";
import type { DetachedRun } from "./run-in-driver.ts";
import type { SkillWritten } from "./skill-install.tsx";
import type { TelemetryOutcome, TelemetryStatus } from "./telemetry.tsx";
import type { AppHealth, AppSettingName, CiIdentityIds, ConventionRow, EnvListed, EnvSkipped, HeldListed, JobRun, Json, LastRun, PreviewRow, Principal, ProjectApps, SettingPair } from "@azine/engine";

/** Every error code azine can return, in the engine's order. */
const errorCodeList = Object.keys(errorCodes).filter(isErrorCode);

/** What `--json` prints on stdout when a command fails, whatever the command. */
export const errorEnvelope = z.object({
  error: z.object({
    code: z.enum(errorCodeList).describe("What went wrong: one of the codes in the error reference. azine adds codes, but never removes or renames them."),
    message: z.string().describe("What happened, for a person to read."),
    hint: z.string().describe("What to do next, with the command to run."),
    retryable: z.boolean().describe("true if the same command can succeed when you run it again later."),
    userActionRequired: z.literal(true).exactOptional().describe("true if only a person can do what the hint says, for example sign in."),
    details: z.record(z.string(), z.json()).exactOptional().describe("The fields of this code, as the error reference gives them."),
  }),
});

/** The Plan's rows, as `deploy --json` and CONFIRM_REQUIRED's `details.plan` give them. */
export const planRows = z.array(planEntry);

/** `azine --version --json`. */
const versionOutput = z.object({ version: z.string() });

const stage = stageSchema;
const previewStage = stageSchema.options[1];
const targetName = z.enum(targetNames);

/** An env command's App: the App object and its Target. */
const envApp = { app: appObjectSchema, target: targetName };

const continues = z.object({ deployId: z.string(), step: z.string(), stoppedAt: z.string() });

/** A deploy or destroy that went on in the background once Azure accepted a slow step: `follow` waits for its end. */
function detachedRun<Rows extends z.ZodType>(rows: Rows) {
  return z.object({
    deployId: z.string(),
    status: z.literal("running"),
    projectId: z.string(),
    plan: rows,
    log: z.string(),
    follow: z.string(),
    notices: z.array(deployNotice).exactOptional(),
    continues: continues.exactOptional(),
  });
}

const destroyRows = destroyResult.shape.plan;

const loginOutput = z.object({
  login: z.object({ id: z.string(), source: z.enum(loginSourceNames), account: z.string(), tenants: z.array(z.string()) }),
  logins: z.array(z.object({ id: z.string(), source: z.enum(loginSourceNames), account: z.string(), inUse: z.boolean() })),
});

/** The envelope's error, as a deploy's status repeats it. */
const failure = errorEnvelope.shape.error;

const unchecked = z.object({ group: z.string(), code: z.string(), message: z.string() });

/** `status <deployId>`: the deploy's or destroy's state, its steps, and its error or result. */
const deployStatus = z.object({
  deployId: z.string(),
  projectId: z.string(),
  app: z.string(),
  operation: z.literal("destroy").exactOptional(),
  state: deployStates,
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  steps: z.array(z.object({ id: z.string(), label: z.string(), state: stepStates })),
  error: failure.exactOptional(),
  result: z.union([deployResult, destroyResult]).exactOptional(),
  unchecked: unchecked.exactOptional(),
});

const lastDeploy = z
  .object({
    deployId: z.string(),
    operation: z.enum(["deploy", "destroy"]),
    state: deployStates,
    startedAt: z.string(),
    endedAt: z.string().nullable(),
    unchecked: unchecked.optional(),
    error: failure.optional(),
  })
  .nullable();

const inFlight = z.object({ deployId: z.string(), state: deployStates, startedAt: z.string(), step: z.string().nullable() }).nullable();

const lastRun = z.object({ status: z.enum(jobRunStates), start: z.string().nullable(), end: z.string().nullable(), reason: z.string().nullable(), exitCode: z.number().nullable() });

const rowBase = {
  path: z.string(),
  url: z.string().nullable(),
  internalUrl: z.string().nullable(),
  revision: z.string().nullable(),
  state: z.enum(["healthy", "unhealthy", "updating", "failed", "stopped", "not-deployed"]),
  deployedAt: z.string().nullable(),
};

const webRow = z.object({ name: z.string(), kind: z.literal("web"), ...rowBase });

const jobRow = z.object({
  name: z.string(),
  kind: z.literal("job"),
  ...rowBase,
  schedule: z.string().exactOptional(),
  trigger: z.literal("azure").exactOptional(),
  paused: z.boolean(),
  nextRun: z.string().nullable(),
  lastRuns: z.array(lastRun),
});

const shared = z.object({
  resourceGroup: z.string(),
  region: z.string(),
  environment: z.object({ id: z.string(), name: z.string(), network: z.enum(["vnet", "default"]), keepsLogs: z.boolean().nullable() }).nullable(),
  registry: z.object({ id: z.string(), name: z.string(), sku: z.string().nullable() }).nullable(),
  vnet: z.object({ id: z.string(), name: z.string(), addressRange: z.string().nullable() }).nullable(),
});

const projectApps = z.object({ apps: z.array(z.discriminatedUnion("kind", [webRow, jobRow])), shared });

const access = z.enum(accessValues);

/** An App's login in `status --json`: its access, and its registration when it has a login. */
const loginStatus = { access: access.exactOptional(), appRegistration: z.object({ clientId: z.string(), madeByAzine: z.boolean() }).exactOptional() };

/** A row of `status --json`'s `apps`, with its Target and login beside it. */
const statusRow = z.discriminatedUnion("kind", [webRow.extend({ target: targetName.exactOptional(), ...loginStatus }), jobRow.extend({ target: targetName.exactOptional(), ...loginStatus })]);

/** `status` in a Project's folder: the first App's fields, the last deploy and the one in flight, and with several Apps each one's row and what they share. */
const projectStatus = z.object({
  projectId: z.string(),
  stage,
  app: appObjectSchema.nullable(),
  url: z.string().nullable(),
  internalUrl: z.string().nullable(),
  revision: z.string().nullable(),
  lastDeploy,
  inFlight,
  target: targetName.exactOptional(),
  ...loginStatus,
  apps: z.array(statusRow).exactOptional(),
  shared: shared.exactOptional(),
});

const cancelOutput = z.object({ deployId: z.string().nullable(), state: deployStates.nullable(), cancelled: z.boolean(), log: z.string().exactOptional() });

const choicesOutput = z.object({
  kind: z.enum(choiceNames),
  options: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      tenantId: z.string().exactOptional().describe("A subscription's Microsoft Entra tenant ID."),
      location: z.string().exactOptional(),
      resourceGroup: z.string().exactOptional(),
      private: z.boolean().exactOptional(),
      unsupported: z.string().exactOptional(),
    }),
  ),
  total: z.number(),
  note: z.string().exactOptional(),
});

const envWriter = z.object({ objectId: z.string(), name: z.string() });

const envListed = z.object({ name: z.string(), writtenAt: z.string().nullable(), writtenBy: envWriter.nullable(), changedInAzure: z.boolean().nullable(), addressOf: z.string().exactOptional() });

const envScope = z.enum(["all", ...envScopes]);

/** `env list`: the App's keys at the place asked, never a value; for one branch's Preview, `own` marks its own keys. */
const envListOutput = z.object({
  ...envApp,
  stage: stage.nullable(),
  scope: envScope,
  keys: z.array(envListed.extend({ own: z.boolean().exactOptional() })),
  secretsReadable: z.boolean(),
  notices: z.array(envNotice),
});

const envChange = { add: z.array(z.string()), change: z.array(z.string()), remove: z.array(z.string()) };

const envApplied = { ...envChange, applied: z.enum(["revision", "restart", "nothing"]), revision: z.string().nullable() };

const heldByScope = z.object({ preview: z.array(z.string()).exactOptional(), development: z.array(z.string()).exactOptional(), branch: z.array(z.string()).exactOptional() });

/** `env set` and `env rm`: the keys by name, production's App's change, the env holder's keys by scope, each running Preview changed, and the notices. */
const envScopedOutput = z.object({
  ...envApp,
  stage: stage.nullable(),
  scope: envScope,
  ...envChange,
  applied: envApplied.applied,
  revision: envApplied.revision,
  held: heldByScope.exactOptional(),
  heldRemoved: heldByScope.exactOptional(),
  previews: z.array(z.object({ stage: previewStage, ...envApp, ...envApplied })),
  notices: z.array(envNotice),
});

const envPushOutput = z.object({
  ...envApp,
  stage,
  ...envApplied,
  held: z.object({ preview: z.array(z.string()), development: z.array(z.string()) }).exactOptional(),
  notices: z.array(envNotice),
});

const envPullOutput = z.object({ ...envApp, file: z.string(), written: z.array(z.string()), skipped: z.array(z.object({ name: z.string(), reason: z.enum(["key-vault-reference", "not-writable"]) })) });

const principal = z.object({ id: z.string(), type: z.enum(["user", "group"]), name: z.string(), address: z.string() });

const accessListOutput = z.object({ app: z.string(), access: z.literal("people"), appRegistration: z.object({ name: z.string(), clientId: z.string(), madeByAzine: z.boolean() }), people: z.array(principal) });

/** `job add` and `job set`: the job as azine.json has it (no `path` for one that runs another App's image, `from`), with the App object and its Target, and when it runs next (UTC; null for a trigger set in Azure). */
const jobOutput = linkApp.omit({ name: true, kind: true, containerApp: true }).extend({ path: linkApp.shape.path.exactOptional(), app: appObjectSchema, target: targetName, nextRun: z.string().nullable(), ...linkNoticesField });

const jobRunOutput = z.object({
  app: appObjectSchema,
  target: z.literal("container-apps"),
  execution: z.string(),
  status: z.enum(jobRunStates),
  start: z.string(),
  end: z.string().exactOptional(),
  reason: z.string().nullable(),
  exitCode: z.number().nullable(),
  portalUrl: z.string(),
  logs: logsHintSchema.exactOptional(),
});

/** `app add`: the App as azine.json has it, with the App object and its Target. */
const appAddOutput = linkApp.omit({ name: true, containerApp: true }).extend({ app: appObjectSchema, target: targetName, ...linkNoticesField });

/** `template`: whether the Project is a Template now, the files changed, the fields that left azine.json (or came back), the env keys named there, and the notices. */
const templateOutput = z.object({
  template: z.boolean(),
  changed: z.boolean(),
  files: z.array(z.string()),
  moved: z.array(z.string()),
  envKeys: z.array(z.object({ app: z.string(), env: z.record(z.string(), z.array(z.enum(envScopes))) })),
  apps: z.array(z.string()).exactOptional().describe("In a folder that isn't deployed from here: the Apps that azine added to `azine.json`."),
  restored: keptProjectSchema.exactOptional().describe("With `--restore`: the Project whose `azine.local.json` azine put back, where production is, and the folder and time of the copy azine kept."),
  secrets: z.array(z.string()).exactOptional().describe("The names of the GitHub secrets that azine saved."),
  secretsDeleted: z.array(z.string()).exactOptional().describe("With `--undo`: the names of the GitHub secrets that azine deleted."),
  notices: z.array(templateNotice),
});

const settingValue = z.union([z.number(), z.string()]).nullable();

const appSetOutput = z.object({
  app: appObjectSchema,
  target: targetName,
  applied: z.boolean(),
  revision: z.string().nullable(),
  settings: z.partialRecord(z.enum(appSettingNames), z.object({ azine: settingValue, azure: settingValue })),
  ...linkNoticesField,
});

const settingsBuildOutput = z.object({ project: z.string(), app: z.string(), build: z.enum(["local", "remote"]).nullable() });

const previewApp = appObjectSchema.extend({ url: z.string().nullable(), internalUrl: z.string().nullable(), lastDeploy: z.object({ at: z.string() }).nullable() });

const previewLsOutput = z.object({ projectId: z.string(), resourceGroup: z.string(), previews: z.array(z.object({ stage: previewStage, apps: z.array(previewApp) })) });

const prCommentFailed = deployNotice.options.filter((option) => option.shape.kind.value === "pr-comment-failed");

/** `preview rm` when the branch has no Preview: nothing removed, said as a notice. */
const previewNotFound = z.object({
  stage: previewStage,
  plan: z.tuple([]),
  notices: z.array(z.union([z.object({ kind: z.literal("preview-not-found"), message: z.string() }), ...prCommentFailed])),
});

const previewPruneOutput = z.object({
  removed: z.array(destroyResult),
  kept: z.array(previewStage),
  redirectUris: z.array(z.object({ uri: z.string(), registration: z.string() })).exactOptional(),
  images: z.array(z.object({ preview: z.string(), registry: z.string(), repositories: z.array(z.string()), deleted: z.number() })).exactOptional(),
  notices: z.array(deployNotice).exactOptional(),
});

const ciIdentity = z.object({ name: z.string(), clientId: z.string(), principalId: z.string() });

/** The kinds ci init and ci update print with a message alone (ci-init.ts, ci-sign-in.ts), named so their help's notices table is checked against them. */
const messageNoticeKinds = ["role-delay", "workflow-not-committed", "sign-in-grant-refused", "sign-in-grant-kept"] as const;

/** An app registration as a notice names it. */
const noticeRegistration = z.object({ name: z.string(), clientId: z.string() });

const ciOutput = z.object({
  ok: z.literal(true),
  repository: z.object({ owner: z.string(), ownerId: z.number(), name: z.string(), id: z.number() }),
  identities: z.object({ production: ciIdentity.optional(), preview: ciIdentity.exactOptional() }),
  role: z.object({ id: z.string(), name: z.string() }),
  secrets: z.array(z.string()).exactOptional().describe("Only for a Template: the names of the GitHub secrets that azine saved. Without `AZINE_LOCAL_FILE` if GitHub already has this `azine.local.json`."),
  workflow: z.object({ path: z.string(), written: z.boolean() }),
  notices: z.array(
    z.union([
      ...planNoticeSchema.options,
      z.object({ kind: z.literal("previews-env"), message: z.string(), command: z.string(), app: z.string(), keys: z.array(z.string()) }),
      z.object({ kind: z.literal("registry-wide-push"), message: z.string(), registry: z.string() }),
      z.object({ kind: z.literal("preview-people"), message: z.string(), app: z.string(), command: z.string() }),
      z.object({ kind: z.literal("preview-registration-shared"), message: z.string(), registrations: z.array(z.string()), command: z.string().optional() }),
      z.object({ kind: z.literal("preview-sign-in-stopped"), message: z.string(), previews: z.array(z.object({ branch: z.string(), apps: z.array(z.string()) })) }),
      z.object({ kind: z.literal("redirect-uri-left"), message: z.string(), registration: noticeRegistration, uris: z.array(z.string()), command: z.string() }),
      z.object({ kind: z.literal("registration-left"), message: z.string(), registration: noticeRegistration }),
      ...linkNotices,
      publicRepoNotices[0],
      localFileCompletedNotice,
      ciCopyGoneNotice,
      ...messageNoticeKinds.map((kind) => z.object({ kind: z.literal(kind), message: z.string() })),
      z.object({ kind: z.string(), message: z.string() }),
    ]),
  ),
});

const conventionSaid = z.object({
  convention: z.string().describe("The convention, as text with placeholders."),
  example: z.string().describe("A name that it gives, for the Project shop, the App web, the branch fix-cart and the region westeurope."),
});

/** `defaults`: each kind of resource azine names, with its conventions on this machine; `defaults set`, `defaults reset` and `defaults import`: the kinds they changed. */
const defaultsOutput = z.object({
  names: z.array(
    z.object({
      kind: z.enum(namingKinds).describe("The kind of resource, as azine defaults set and names in azine.json call it."),
      production: conventionSaid.nullable().describe("For production. null if only Previews have this kind."),
      preview: conventionSaid.nullable().describe("For Previews. null if Previews have none of their own."),
      changed: z.boolean().describe("true if this machine's convention differs from azine's default."),
    }),
  ),
});

/** Whether telemetry is on here, and the step that decided it. */
const telemetryOutcome = z.object({ enabled: z.boolean(), decidedBy: z.enum(["version", "DO_NOT_TRACK", "AZINE_TELEMETRY", "machine", "azine.json", "default"]) });

/** `telemetry status`: the outcome; with `--show`, the last event this machine sent. */
const telemetryStatusOutput = telemetryOutcome.extend({
  lastEvent: z.json().exactOptional().describe("With --show only: the last event that this machine sent, exactly as sent (the shared telemetry event schema). null if it sent none."),
});

/** `telemetry off` and `telemetry on`: whether telemetry is on here now. */
const telemetrySetOutput = telemetryOutcome.pick({ enabled: true });

/** `skill install`: each target's skill folder written. */
const skillWritten = z.object({
  target: z.enum(["agents", "claude"]).describe("The target: agents (.agents) or claude (.claude)."),
  scope: z.enum(["project", "global"]).describe("This project (the git repository's root, else the current folder), or the home folder."),
  path: z.string().describe("The skill folder's absolute path."),
  method: z.enum(["symlink", "copy"]).describe("symlink: a link to the skill folder of the other target. copy: a copy of the skill's files."),
});

/** `skill install`: the folders written, and the azine version whose skill they hold. */
const skillInstallOutput = z.object({
  written: z.array(skillWritten).describe("The folders azine wrote. Empty when the project's skills-lock.json installs the azine skill with npx skills."),
  version: z.string().describe("The version of azine whose skill azine wrote."),
  notices: z
    .array(
      z.object({
        kind: z.enum(["skills-lock-has-azine", "skills-lock-without-azine"]).describe("skills-lock-has-azine: npx skills installs the azine skill in this project, so azine wrote nothing. skills-lock-without-azine: npx skills installs the project's other skills."),
        message: z.string().describe("What to tell the person, with the npx skills command to run."),
      }),
    )
    .exactOptional()
    .describe("Present when the project has a skills-lock.json."),
});

/**
 * Each command's `--json` success output; null for one that has none (its
 * `--json` is always an error: a command that only prints its help, or a
 * view for a person at a terminal).
 */
export const jsonOutputs = {
  login: loginOutput,
  deploy: z.union([deployResult, detachedRun(planRows)]),
  status: z.union([deployStatus, projectStatus]),
  cancel: cancelOutput,
  destroy: z.union([destroyResult, detachedRun(destroyRows)]),
  choices: choicesOutput,
  env: envListOutput,
  "env list": envListOutput,
  "env set": envScopedOutput,
  "env push": envPushOutput,
  "env edit": null,
  "env pull": envPullOutput,
  "env rm": envScopedOutput,
  access: accessListOutput,
  "access list": accessListOutput,
  "access add": z.object({ app: z.string(), added: principal }),
  "access rm": z.object({ app: z.string(), removed: principal }),
  job: null,
  "job add": jobOutput,
  "job set": jobOutput,
  "job run": jobRunOutput,
  app: null,
  "app add": appAddOutput,
  "app set": appSetOutput,
  settings: null,
  "settings build": settingsBuildOutput,
  defaults: defaultsOutput,
  "defaults set": defaultsOutput,
  "defaults reset": defaultsOutput,
  "defaults import": defaultsOutput,
  preview: null,
  "preview ls": previewLsOutput,
  "preview rm": z.union([previewNotFound, destroyResult, detachedRun(destroyRows)]),
  "preview prune": previewPruneOutput,
  ci: null,
  "ci init": ciOutput,
  "ci update": ciOutput,
  template: templateOutput,
  telemetry: null,
  "telemetry status": telemetryStatusOutput,
  "telemetry off": telemetrySetOutput,
  "telemetry on": telemetrySetOutput,
  skill: null,
  "skill install": skillInstallOutput,
} as const satisfies Record<CommandName, z.ZodType | null>;

/** A command that prints JSON on success. */
export type JsonCommand = { [Name in CommandName]: (typeof jsonOutputs)[Name] extends null ? never : Name }[CommandName];

/** What `command --json` prints on success. */
export type JsonOutput<Name extends JsonCommand> = z.input<NonNullable<(typeof jsonOutputs)[Name]>>;

/**
 * Every JSON Schema azine publishes for its output, by name: the envelope, the
 * Plan's rows, `--version`'s output, and each command's, its name's words
 * joined by `-` (`env list` → `env-list`).
 */
export function jsonOutputSchemas(): Map<string, z.ZodType> {
  const commands = Object.entries(jsonOutputs).flatMap(([name, schema]): [string, z.ZodType][] => (schema === null ? [] : [[name.replaceAll(" ", "-"), schema]]));

  return new Map([["error", errorEnvelope], ["plan", planRows], ["version", versionOutput], ...commands]);
}

// Each type the engine or a command keeps beside its zod type here must
// stay the same type: one gaining a field fails to compile until its zod
// type does, so the schemas never lag what azine prints.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

type Check<Proof extends true> = Proof;

export type OutputTypesMatch = [
  Check<Same<z.infer<typeof errorEnvelope>, ErrorEnvelope>>,
  Check<Same<z.infer<typeof principal>, Principal>>,
  Check<Same<z.infer<typeof envListed>, EnvListed>>,
  Check<Same<z.infer<typeof envListed>["writtenBy"], EnvListed["writtenBy"]>>,
  Check<Same<z.infer<typeof envListOutput>["keys"][number], EnvListed | HeldListed | Omit<HeldListed, "own">>>,
  Check<Same<z.infer<typeof envPullOutput>["skipped"][number], EnvSkipped>>,
  Check<Same<z.infer<typeof lastRun>, LastRun>>,
  Check<Same<z.infer<typeof jobRunOutput>["status"], JobRun["status"]>>,
  Check<Same<z.infer<typeof projectApps>, ProjectApps>>,
  Check<Same<z.infer<typeof rowBase.state>, AppHealth["state"] | "not-deployed">>,
  Check<Same<z.infer<typeof previewLsOutput>["previews"][number], PreviewRow>>,
  Check<Same<z.infer<typeof ciIdentity>, CiIdentityIds>>,
  Check<Same<z.infer<typeof appSetOutput>["settings"], Partial<Record<AppSettingName, SettingPair>>>>,
  Check<Same<z.infer<typeof errorEnvelope>["error"]["details"], Record<string, Json> | undefined>>,
  Check<Same<z.infer<typeof defaultsOutput>["names"][number], ConventionRow>>,
  Check<Same<z.infer<typeof telemetryOutcome>, TelemetryOutcome>>,
  Check<Same<z.infer<typeof telemetryStatusOutput>, TelemetryStatus>>,
  Check<Same<z.infer<typeof skillWritten>, SkillWritten>>,
  Check<Same<z.infer<typeof choicesOutput>["options"][number], ChoiceOption>>,
  // Same<> lets an optional field one side lacks through: the keys too.
  Check<Same<keyof z.infer<typeof choicesOutput>["options"][number], keyof ChoiceOption>>,
  // The driver prints a deploy's or a destroy's detached run, its Plan either.
  Check<Same<z.infer<ReturnType<typeof detachedRun<z.ZodUnion<[typeof planRows, typeof destroyRows]>>>>, DetachedRun>>,
];
