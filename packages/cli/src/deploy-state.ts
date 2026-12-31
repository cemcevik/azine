import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { ownTagsOf, AzineError, accessValues, appSorts, ciWorkflowPath, driftConflictSchema, driftSchema, envSummarySchema, errorCodes, isErrorCode, plain, plannedAddressSchema, planNoticeSchema, stageSchema, targetNames } from "@azine/engine";
import { z } from "zod";

import { ciRunSchema } from "./ci-run.ts";
import { Watched } from "./deploy-progress.tsx";
import { deployIdOfFile, isDeployId, logExtension, logFileOf, logsFolder, parseLog } from "./deploy-log.ts";
import { writeAtomically } from "./files.ts";
import { planReason } from "./drift-words.ts";
import { linkNotices, localFileCompletedNotice, localFileKeepNotice } from "./link-notices.ts";
import { publicRepoNotices } from "./public-repo-notices.ts";
import { approvalKind, approvalWords } from "./sign-in-approval.ts";

import type { LogEntry } from "./deploy-log.ts";
import type { Io } from "./cli.ts";
import type { DestroyPlan, KeptUri, Plan, RegistrationDestroy, RegistrationItem, Stage } from "@azine/engine";

// What azine knows about a deploy on this machine: its log, which says what
// it did, and its state file, which holds only what Azure can't tell (the
// driver's process ID, the operation in flight). Azure is the source of
// truth for everything else, so deleting either only loses history.

/** The hidden command that starts a deploy's background driver: the same binary, detached. */
export const driverCommand = "__drive";

/** `deleting`: a destroy that ended once Azure accepted its resource group's one delete, while Azure still deletes it; `azine status` reads it from Azure, never from the log. */
export const deployStates = z.enum(["running", "interrupted", "failed", "cancelled", "succeeded", "deleting"]);

export type DeployState = z.infer<typeof deployStates>;

/** A step as `azine status` reports it. */
export const stepStates = z.enum(["waiting", "running", "done", "failed", "skipped", "stopped", "kept"]);

export type StepState = z.infer<typeof stepStates>;

export const planEntry = z.object({
  symbol: z.string(),
  kind: z.string(),
  name: z.string(),
  ownership: z.string().nullable(),
  id: z.string(),
  reason: z.string().exactOptional(),
  /** The tags a resource azine creates gets, beside azine's own. */
  tags: z.record(z.string(), z.string()).exactOptional(),
  env: envSummarySchema.exactOptional(),
  /** The App's keys that stand for another App's address, and what the deploy does with each. */
  addresses: z.array(plannedAddressSchema).exactOptional(),
  /** A VNet's address range. */
  addressRange: z.string().exactOptional(),
  /** A registry with public access off, fed by import from its staging registry. */
  private: z.literal(true).exactOptional(),
  /** A Shared resource's owner: the App of the Project that made it, or took it over. */
  sharedWith: z.string().exactOptional(),
  /** The build tools a remote build copies into the registry, for the build-tools row. */
  tools: z.array(z.string()).exactOptional(),
  /** A registration azine makes: the object ID of the login it adds as owner of it and of its enterprise app. */
  owner: z.string().exactOptional(),
  /** An App resource's fingerprinted fields that drifted and what the deploy does about each: `drift[]`'s entries without the App, Stage and resource the row names. */
  drift: z.array(driftSchema.omit({ set: true })).exactOptional(),
  /** A Container App with no public address: only the Project's other Apps reach it. */
  internal: z.literal(true).exactOptional(),
  /** Azure keeps the ASP.NET Core App's sign-in keys once this deploy wrote its Container App, so people stay signed in across deploys. */
  keepsSignIns: z.literal(true).exactOptional(),
  /** Fields changed both in `azine.json` and in Azure that no flag settled yet, as DRIFT_CONFLICT names them: CONFIRM_REQUIRED's Plan shows them before DRIFT_CONFLICT would. */
  conflicts: z.array(driftConflictSchema.pick({ field: true, file: true, azure: true })).exactOptional(),
});

/**
 * A deploy's notice for an agent: something to tell the user that never
 * stops the deploy; `message` is what to tell them as it is, `kind` lets a
 * caller that knows it treat it its own way (env commands' notices have
 * the same shape). `env-missing`: keys the env files name that Azure
 * lacks, each with the first file naming it, and in a deploy of several
 * Apps the App they are of; `azine env push` adds them.
 * `env-not-shell-name`: keys a first deploy uploads that an app started
 * through `sh` won't see, nor a Railpack App's build. The Plan's notices (`network-default`,
 * `address-range-overlap`, `networks-unseen`, `endpoint-approval`,
 * `staging-image-kept`, `sign-in-keys-refused`) come from the engine.
 */
export const deployNotice = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("env-missing"), message: z.string(), app: z.string().exactOptional(), keys: z.array(z.object({ name: z.string(), file: z.string() })) }),
  /** A Template's App deployed without a value for keys azine.json names, in production or in a Preview: `command` sets them. One per App. */
  z.object({ kind: z.literal("env-no-value"), message: z.string(), app: z.string(), keys: z.array(z.object({ name: z.string() })), command: z.string() }),
  z.object({ kind: z.literal("env-not-shell-name"), message: z.string(), keys: z.array(z.object({ name: z.string() })) }),
  /** Keys uploaded with no terminal to ask their scopes and no --scope: Production only. */
  z.object({ kind: z.literal("env-scope-default"), message: z.string(), keys: z.array(z.object({ name: z.string() })) }),
  /** Railpack's generic path: no framework named in the folder, so Railpack works out how to build and start it. */
  /** A first upload's key that holds a URL on this computer, where the Project has other Apps it may be: `targets`. */
  z.object({ kind: z.literal("env-local-address"), message: z.string(), app: z.string(), key: z.string(), targets: z.array(z.string()) }),
  /** A key that stands for another App's address (`target`), whose value was changed in Azure: the deploy leaves it. */
  z.object({ kind: z.literal("address-changed-in-azure"), message: z.string(), app: z.string(), key: z.string(), target: z.string() }),
  /** A key that stands for the address of an App (`target`) that isn't on this Stage yet. */
  z.object({ kind: z.literal("address-not-deployed"), message: z.string(), app: z.string(), key: z.string(), target: z.string() }),
  z.object({ kind: z.literal("framework-unknown"), message: z.string() }),
  /** A saved Route detection no longer agrees with, kept: the saved framework's slug and the one detected. */
  z.object({ kind: z.literal("framework-disagrees"), message: z.string(), saved: z.string(), detected: z.string() }),
  /** A folder that looks like an App but isn't in azine.json, left out of a deploy that didn't ask about it: its path from the Project's root. */
  z.object({ kind: z.literal("app-not-listed"), message: z.string(), path: z.string() }),
  /** A copy's first deploy, of a Template's folder without its local file, with nobody at a terminal: the alert a person sees above it. */
  z.object({ kind: z.literal("new-copy"), message: z.string() }),
  /** azine.json names another azine (`azineVersion`, the one that made the file) than the one deploying (`running`). */
  z.object({ kind: z.literal("azine-version"), message: z.string(), azineVersion: z.string(), running: z.string() }),
  /** A copy whose network differs from the original's, or may: azine.json names no VNet, DNS zone or private registry that someone else made. */
  z.object({ kind: z.literal("copy-network"), message: z.string() }),
  /** The new local file (`file`) of a Template's first deploy, which nobody else has yet: keep it. */
  localFileKeepNotice,
  /** A folder a first deploy skipped as a library: its path from the Project's root. */
  z.object({ kind: z.literal("library-skipped"), message: z.string(), path: z.string() }),
  /** A Function App with another package manager's lockfile and no npm one: built with npm from package.json's versions, the lockfile left out. */
  z.object({ kind: z.literal("lockfile-not-used"), message: z.string(), lockfile: z.string(), app: z.string() }),
  /** A Function App deployed on a machine whose saved build setting for it is `local`: built on Azure all the same; said to an agent, whose deploy has no line for it. */
  z.object({ kind: z.literal("local-build-ignored"), message: z.string(), app: z.string() }),
  /** A plain deploy without a terminal on a git branch other than the default one: the branch's Preview, as nothing could ask. */
  z.object({ kind: z.literal("preview-default"), message: z.string() }),
  /** `--tag` over a saved value of the Stage this deploy isn't for (production's on a Preview deploy, the Previews' own on production's): `stage` had `from` in azine.json and gets `to`. One per tag. */
  z.object({ kind: z.literal("tag-replaced"), message: z.string(), tag: z.string(), stage: z.enum(["production", "preview"]), from: z.string(), to: z.string() }),
  /** A production deploy's `--preview-group` naming a group that isn't there, in a Plan that needs none: its name saved in azine.json, nothing made; the first Preview deploy makes it. */
  z.object({ kind: z.literal("preview-group-saved"), message: z.string() }),
  /** A Preview deploy that left out the jobs it picked: Previews carry no jobs. Once per deploy. */
  z.object({ kind: z.literal("jobs-not-in-preview"), message: z.string() }),
  /** A Preview's removal whose login may not change the app registration: the redirect URI it left there, which an owner's later `preview prune` or `destroy` removes. One per URI. */
  z.object({ kind: z.literal("redirect-uri-kept"), message: z.string(), uri: z.string(), registration: z.string() }),
  /** A `preview prune` on a Project whose registry is private: the images of gone Previews there are left, since only a purge inside its network reaches them. Once per prune. */
  z.object({ kind: z.literal("preview-images-unreachable"), message: z.string(), registry: z.string() }),
  /** A `preview prune` that kept gone Previews' images, one of each pushed in the last 30 minutes, as a Preview deploy elsewhere may be using them: their repositories. Once per prune. */
  z.object({ kind: z.literal("prune-skipped-recent"), message: z.string(), repositories: z.array(z.string()) }),
  /** Of a deploy of several Apps, those whose image key and resources are as Azure has them: not built, nothing sent for them; each ends `unchanged`. `--json` alone: a person's Plan shows their rows kept. */
  z.object({ kind: z.literal("apps-unchanged"), message: z.string(), apps: z.array(z.string()) }),
  /** Every Preview deploy: the keys production has that the Previews of each App go without, by name; production's values are never copied. */
  z.object({ kind: z.literal("preview-keys-missing"), message: z.string(), keys: z.array(z.object({ name: z.string(), app: z.string() })) }),
  /** A first deploy off a terminal from a folder whose git remote is on github.com: the command that sets CI up, as nothing could ask. */
  z.object({ kind: z.literal("ci-offer"), message: z.string(), command: z.string() }),
  /** An App's Previews limited to people whose list was just made: it starts with the login alone or empty, or is production's copied without the login on it. `command` adds someone. One per App. */
  z.object({ kind: z.literal("preview-people"), message: z.string(), app: z.string(), command: z.string() }),
  /** A production deploy that made a registration for its Apps' Previews and couldn't finish sign-in on it: the login couldn't give CI its right, or the Environment is made by this same deploy. */
  z.object({ kind: z.literal("sign-in-grant-refused"), message: z.string() }),
  z.object({ kind: z.literal("ci-update-needed"), message: z.string(), command: z.string() }),
  /** A CI run whose pull request comment GitHub refused (no `pull-requests: write`, no GITHUB_TOKEN, a token an organisation's SAML SSO hasn't authorised): the deploy or removal stands. `pullRequest` is null when the refusal came before it was found. */
  z.object({ kind: z.literal("pr-comment-failed"), message: z.string(), pullRequest: z.number().nullable() }),
  /** A destroy that removed the Project's CI setup in Azure (or found it gone): the workflow file `ci init` wrote, whose runs can no longer sign in, for the person to delete; the repository's secret is left alone. */
  z.object({ kind: z.literal("ci-workflow-left"), message: z.string(), path: z.string() }),
  /** A deploy on a person's machine that took values changed only in Azure into azine.json, before its apply: commit it. `fields`: each, by App and `drift[]`'s field name. */
  z.object({ kind: z.literal("drift-taken"), message: z.string(), fields: z.array(z.object({ app: z.string(), field: z.string() })) }),
  /** A CI deploy that kept values changed only in Azure (`h=` unchanged, so the next deploy on a machine takes them) or replaced Azure's with azine.json's: the `--json` twin of its `::warning` annotations, whose texts `message` joins (one for kept and replaced alike). `fields`: each, by App and `drift[]`'s field name. */
  z.object({ kind: z.literal("drift-ci"), message: z.string(), fields: z.array(z.object({ app: z.string(), field: z.string() })) }),
  /**
   * A production deploy whose tag held another image than the one its build pushed, when azine read the tag right after the push (said, the deploy doesn't stop).
   * The deploy pins its own push's digest. `tag`: `<login server>/<repository>:<tag>` in the registry the build pushed to, `registry` its login server; `pushed`: the digest the build's push reported; `holds`: the digest the tag held.
   */
  z.object({ kind: z.literal("image-tag-moved"), message: z.string(), app: z.string(), tag: z.string(), registry: z.string(), pushed: z.string(), holds: z.string() }),
  /** A Template's local file that lacked Apps azine.json lists, which this deploy found in Azure. */
  localFileCompletedNotice,
  /** A first deploy from a GitHub repository that anyone can read, or that GitHub gave no answer on, where nobody was asked about it. */
  ...publicRepoNotices,
  /** What writing a Template's files had to say: its local file changed or tracked by git, or Azure details taken out of azine.json. */
  ...linkNotices,
  ...planNoticeSchema.options,
]);

export type DeployNotice = z.infer<typeof deployNotice>;

/**
 * Notice `image-tag-moved`: what was seen, that the deploy
 * runs the image it pushed, and what to check. It names no one: another
 * deploy of the same code pushing at the same moment leaves the same trace
 * as someone pushing over the tag.
 */
export function imageTagMoved(app: string, moved: { tag: string; registry: string; pushed: string; holds: string }): Extract<DeployNotice, { kind: "image-tag-moved" }> {
  return {
    kind: "image-tag-moved",
    message: `Another image was under ${app}'s tag right after this deploy pushed it: ${moved.tag} held ${moved.holds}, this deploy pushed ${moved.pushed}. The deploy runs the image it pushed. Check who can push to ${moved.registry}.`,
    app,
    ...moved,
  };
}

/** What the finish's Next says of the workflow file once destroy removed CI's setup. */
export const ciWorkflowNext = `delete ${ciWorkflowPath}, commit and push: its runs can no longer sign in to Azure`;

/** Notice `ci-workflow-left`. */
export function ciWorkflowLeft(): DeployNotice {
  return { kind: "ci-workflow-left", message: `Removed the Project's CI setup in Azure: ${ciWorkflowNext}.`, path: ciWorkflowPath };
}

/** Notice `redirect-uri-kept` for a URI a Preview's removal left on its registration. */
export function redirectUriKept(kept: KeptUri): DeployNotice {
  return {
    kind: "redirect-uri-kept",
    message: `Kept the redirect URI ${kept.uri} on ${kept.registration}: this login may not change it. An owner's azine preview prune or azine destroy removes it.`,
    uri: kept.uri,
    registration: kept.registration,
  };
}

/**
 * Where a deploy builds its image, and why there: `remembered` (this
 * machine's choice for the App), `asked` (the person answered the build
 * question), `docker-missing` or `docker-stopped` (no Docker to build on
 * here, so in Azure), `docker-running` (an agent's deploy with nothing
 * remembered and Docker working here), `flag` (`--local` or `--remote`),
 * `target` (Function Apps alone, which are built on Azure).
 */
const buildChoice = z.object({
  location: z.enum(["local", "remote"]),
  reason: z.enum(["remembered", "asked", "docker-missing", "docker-stopped", "docker-running", "flag", "target"]),
});

export type BuildChoice = z.infer<typeof buildChoice>;

/** The registration an App's login signs in with, as `--json` gives it. */
const appRegistrationResult = z.object({ clientId: z.string(), madeByAzine: z.boolean() });

export type AppRegistrationResult = z.infer<typeof appRegistrationResult>;

/** Where an App goes and why. */
export const routeResult = z.object({ target: z.enum(targetNames), framework: z.string(), reason: z.string(), alternatives: z.array(z.enum(targetNames)), saved: z.boolean() });

/** An App as every `--json` names it: its name in azine.json, its own resource's ID, and its kind. */
export const appObjectSchema = z.object({ name: z.string(), id: z.string(), kind: z.enum(appSorts) });

/**
 * One App of the deploy: its name, its folder from the
 * Project's root, its Route, how it ended, its URL and the address the
 * Environment's other Apps reach it at (`http://<container app name>`).
 */
export const appResult = z.object({
  name: z.string(),
  path: z.string(),
  route: routeResult,
  /** `moved`: an App azine.json keeps after a Target change made a new App beside it, not deployed again until `destroy --app` drops it. `unchanged`: one whose image and resources were already as Azure has them, nothing built or sent; it counts as deployed. */
  outcome: z.enum(["deployed", "unchanged", "failed", "skipped", "moved"]),
  /** Whether this deploy deployed it: false for one that failed, was skipped or was moved. Absent from the record of an older azine. */
  deployed: z.boolean().exactOptional(),
  /** The new App a `moved` one was made beside, on the other Target. */
  movedTo: z.string().exactOptional(),
  url: z.string().nullable(),
  internalUrl: z.string().nullable(),
  /** Why the App failed, or why it was skipped: its error's code, message and hint. */
  error: z.object({ code: z.string(), message: z.string(), hint: z.string().exactOptional() }).exactOptional(),
  /** Who may visit the App: `public`, `tenant`, `people` or `internal` as saved for an App this deploy deployed; null for one it didn't (failed, skipped, moved). */
  access: z.enum(accessValues).nullable(),
  /** The registration the App's login signs in with, when it has one. */
  appRegistration: appRegistrationResult.exactOptional(),
});

export type AppResult = z.infer<typeof appResult>;

/** One `drift[]` entry: the App, its Stage and resource, the field (CPU and memory as one `cpuMemory`), `azine.json`'s value and Azure's, normalised and typed as in `azine.json`, and what the deploy did. */
const fieldDrift = driftSchema.extend({ app: z.string(), stage: stageSchema, resource: z.string() });

/** An App resource gone from Azure and made again: no field, nothing on either side. */
const recreatedDrift = z.object({ app: z.string(), stage: stageSchema, resource: z.string(), field: z.null(), file: z.null(), azure: z.null(), action: z.literal("recreated") });

export const deployDrift = z.union([fieldDrift, recreatedDrift]);

/** A `drift[]` entry of one field. */
export type FieldDrift = z.infer<typeof fieldDrift>;

export type DeployDrift = z.infer<typeof deployDrift>;

/** Where the Project's last deploy (or destroy) stopped, which the next one carries on from. */
export const continuesSchema = z.object({ deployId: z.string(), step: z.string(), stoppedAt: z.string() });

export type Continues = z.infer<typeof continuesSchema>;

/**
 * What a deploy that succeeded returns: `azine deploy --json`'s output, and `status --json`'s `result`.
 * With several Apps, the top-level fields are the first App's and `apps` lists each.
 */
export const deployResult = z.object({
  deployId: z.string(),
  status: z.literal("succeeded"),
  projectId: z.string(),
  /** The Stage deployed; absent from a deploy recorded by an older azine. */
  stage: stageSchema.exactOptional(),
  /** The CI run that deployed; absent outside CI. */
  ci: ciRunSchema.exactOptional(),
  /** The first App's address; null for a job, which serves nothing. */
  url: z.string().nullable(),
  /** The first App's revision (a Function App's deployment); null for a job, which has none. */
  revision: z.string().nullable(),
  httpStatus: z.number().nullable(),
  /** The first App: its name, the ID of its own resource (its Container App, or its Function App, whose `revision` is the deployment that built it) and its kind, with its Target beside it. */
  app: appObjectSchema,
  target: z.enum(targetNames),
  choices: z.object({
    subscription: z.string(),
    resourceGroup: z.string(),
    /** Null, with `registry`, for a Project of Function Apps alone, which has neither. */
    environment: z.string().nullable(),
    registry: z.string().nullable(),
    region: z.object({ value: z.string(), source: z.string() }),
    build: buildChoice,
  }),
  /** `docker`: the version of the Docker found working on this machine; null when there is none, as a build in Azure needs none. */
  detected: z.object({ app: z.string(), build: z.enum(["dockerfile", "railpack", "azure"]), docker: z.string().nullable(), notice: z.string().exactOptional() }),
  /** Where the App goes and why: its Target, the framework azine.json saves, the Route line's reason, the other Targets, and whether azine.json gave it. Absent from a deploy recorded by an older azine. */
  route: routeResult.exactOptional(),
  /** Every App the deploy deployed, one App too. Absent from a deploy recorded by an older azine. */
  apps: z.array(appResult).exactOptional(),
  plan: z.array(planEntry),
  infrastructure: z.object({
    resourceGroup: z.string(),
    environment: z.object({ id: z.string(), defaultDomain: z.string().nullable() }).nullable(),
    registry: z.object({ id: z.string(), loginServer: z.string().nullable() }).nullable(),
    identity: z.object({ id: z.string(), principalId: z.string(), clientId: z.string() }),
  }),
  /** The image the App runs; null for a Function App, whose code is uploaded and built on Azure. */
  image: z.object({ reference: z.string(), sourceHash: z.string(), envHash: z.string(), built: z.boolean(), digest: z.string().nullable() }).nullable(),
  /** Where the image was built, and for a build in Azure the ACR Tasks run that built it (none when the build was skipped). */
  build: z.object({ location: z.enum(["local", "remote"]), runId: z.string().exactOptional() }),
  portal: z.object({ resourceGroup: z.string(), app: z.string() }),
  notices: z.array(deployNotice).exactOptional(),
  /** Each fingerprinted field that drifted on an App resource, and what the deploy did about it: empty when nothing drifted. Absent from a deploy recorded by an older azine. */
  drift: z.array(deployDrift).exactOptional(),
  continues: continuesSchema.exactOptional(),
  log: z.string(),
});

export type DeployResult = z.infer<typeof deployResult>;

/**
 * What a deploy of several Apps left one of them with, as its log says once
 * the App is done (`deploy.app-done`): the result names these of the first
 * App alone. `revision`: a Function App's deployment, null for a job;
 * `image`: null for a Function App.
 */
export const appDone = z.object({ app: z.string(), revision: z.string().nullable(), httpStatus: z.number().nullable(), image: z.object({ reference: z.string(), built: z.boolean(), digest: z.string().nullable() }).nullable() });

export type AppDone = z.infer<typeof appDone>;

/** A deploy Plan's items as `--json` shows them. */
export function planSummary(plan: Plan): DeployResult["plan"] {
  return [...itemsSummary(plan), ...(plan.registrations ?? []).flatMap((entry) => [registrationSummary(entry), ...approvalSummary(entry, plan.stage.kind === "preview")])];
}

/** A login row of the Plan as `--json` shows it, as the rows of its other resources: kind `app-registration`, Owned when azine makes it, why it changes, and the owner azine adds to one it makes. */
function registrationSummary(entry: RegistrationItem): DeployResult["plan"][number] {
  return { symbol: entry.symbol, kind: "app-registration", name: entry.name, ownership: entry.madeByAzine ? "owned" : "borrowed", id: entry.id, reason: registrationReason(entry), ...(entry.owner !== undefined && { owner: entry.owner.objectId }) };
}

/** The approval a registration still needs, as an entry of its own after the registration's: `+` when the deploy gives it, `=` when an administrator has to. */
function approvalSummary({ approval, ...entry }: RegistrationItem, previews: boolean): DeployResult["plan"] {
  if (approval === undefined) return [];

  return [{ symbol: approval.action === "grant" ? "+" : "=", kind: approvalKind, name: entry.name, ownership: entry.madeByAzine ? "owned" : "borrowed", id: `${entry.id}/approval`, reason: approvalWords(approval, { ...entry, previews }) }];
}

/**
 * What a login row says: `login for web` on a new registration, `+
 * login for admin` and `− login for web` on one that changes; a `people`
 * App's own adds `· only people you add`, and once the App signs in
 * otherwise reads as destroy's row, `made by azine`.
 * A new one ends with its owner, the login: `· you as owner`, or `· this
 * service principal as owner`.
 */
export function registrationReason(entry: RegistrationItem): string {
  if (entry.action === "delete") return "made by azine";

  const people = entry.access === "people" && entry.apps.length > 0 ? " · only people you add" : "";

  const owner = entry.owner === undefined ? "" : entry.owner.kind === "user" ? " · you as owner" : " · this service principal as owner";

  if (entry.action === "create" || entry.action === "keep") return `login for ${entry.apps.join(", ")}${people}${owner}`;

  // ID tokens turned on: `+ login for web · ID tokens on`, or `ID tokens on` alone.
  return [...(entry.add.length > 0 ? [`+ login for ${entry.add.join(", ")}`] : []), ...(entry.remove.length > 0 ? [`− login for ${entry.remove.join(", ")}`] : []), ...(entry.idTokensOff === true ? ["ID tokens on"] : [])].join(" · ") + people;
}

function itemsSummary(plan: Plan): DeployResult["plan"] {
  return plan.items.map((entry) => {
    const summary = { symbol: entry.symbol, kind: entry.kind, name: entry.name, ownership: entry.ownership, id: entry.id };

    const tags = ownTagsOf(entry);

    return {
      ...summary,
      ...(entry.reason !== undefined && { reason: planReason(entry) ?? entry.reason }),
      ...(tags !== undefined && { tags }),
      ...(entry.internal === true && { internal: true as const }),
      ...((entry.signInKeys === "set" || entry.signInKeys === "kept") && { keepsSignIns: true as const }),
      ...(entry.env !== undefined && { env: entry.env }),
      ...(entry.addresses !== undefined && { addresses: entry.addresses }),
      ...(entry.addressRange !== undefined && { addressRange: entry.addressRange }),
      ...(entry.private === true && { private: true as const }),
      ...(entry.sharedWith !== undefined && { sharedWith: entry.sharedWith }),
      ...(entry.tools !== undefined && { tools: [...entry.tools] }),
      // A reset's `set` is the terminal row's alone; a conflict's hashes and command args are azine's own.
      ...(entry.drift !== undefined && entry.drift.length > 0 && { drift: entry.drift.map(({ field, file, azure, action }) => ({ field, file, azure, action })) }),
      ...(entry.conflicts !== undefined && entry.conflicts.length > 0 && { conflicts: entry.conflicts.map(({ field, file, azure }) => ({ field, file, azure })) }),
    };
  });
}

const destroyedResource = z.object({ kind: z.string(), name: z.string(), id: z.string() });

/** What a destroy that succeeded returns: `azine destroy --json`'s output, and `status --json`'s `result`. */
export const destroyResult = z.object({
  deployId: z.string(),
  status: z.literal("succeeded"),
  operation: z.literal("destroy"),
  projectId: z.string(),
  /** A Preview's removal: its Stage; absent from production's destroy. */
  stage: stageSchema.exactOptional(),
  /** The CI run that removed it (a closed pull request's `preview rm`); absent outside CI. */
  ci: ciRunSchema.exactOptional(),
  app: z.string().describe("What the run removed, by name. For destroy: the App that --app gives, else the Project's only App, else the Project. For preview rm and each removal of preview prune: the Preview's Stage name (stage.name)."),
  plan: z.array(
    z.object({
      symbol: z.enum(["-", "="]),
      kind: z.string(),
      name: z.string(),
      ownership: z.string(),
      id: z.string(),
      reason: z.string().exactOptional(),
      /** A private registry's images: the Job that deletes them from inside its Environment's network. */
      purge: z.object({ job: z.string(), environment: z.string(), location: z.string().exactOptional() }).exactOptional(),
    }),
  ),
  kept: z.array(destroyedResource.extend({ reason: z.string() })).describe("What the Plan kept, or tried to delete and kept (a purge that failed), each with the reason. The removal of a Preview never changes production, the other Previews or the Preview group. So they are not in plan or in kept."),
  gone: z.array(destroyedResource),
  /** The repositories deleted whole from a registry that stays, and how many manifests went with them, tagged or not; null when no wipe ran. */
  images: z.object({ registry: z.string(), repositories: z.array(z.string()), deleted: z.number() }).nullable(),
  /** The purge of a private registry that survives: its Job's execution and how it ended; null when there was none. */
  purge: z.object({ registry: z.string(), repositories: z.array(z.string()), job: z.string(), execution: z.string().nullable(), status: z.enum(["succeeded", "failed"]) }).nullable(),
  continues: continuesSchema.exactOptional(),
  /** The resource group deleted in one request, its delete accepted and left to Azure. */
  deleting: z.object({ id: z.string(), name: z.string() }).exactOptional(),
  /** A Preview's removal: notice `redirect-uri-kept` for each redirect URI it left. */
  notices: z.array(deployNotice).exactOptional(),
  log: z.string(),
});

export type DestroyResult = z.infer<typeof destroyResult>;

/** A purge as `--json` shows it: without the tags its Job is made with. */
function withoutTags({ tags: _tags, ...purge }: NonNullable<DestroyPlan["items"][number]["purge"]>) {
  return purge;
}

/** A destroy Plan's items as `--json` shows them. */
export function destroySummary(plan: DestroyPlan): DestroyResult["plan"] {
  const items = plan.items.map((entry) => {
    const summary = { symbol: entry.symbol, kind: entry.kind, name: entry.name, ownership: entry.ownership, id: entry.id };

    return { ...summary, ...(entry.reason !== undefined && { reason: entry.reason }), ...(entry.purge !== undefined && { purge: withoutTags(entry.purge) }) };
  });

  // A registration's row: `-` deleted for good, or `~` with azine's redirect URIs removed, as `=` is a row kept.
  const logins = (plan.registrations ?? []).map((entry) => ({ symbol: entry.symbol === "-" && entry.notOwned !== true ? ("-" as const) : ("=" as const), kind: "app-registration", name: entry.name, ownership: entry.madeByAzine ? "owned" : "borrowed", id: entry.id, reason: registrationDestroyReason(entry) }));

  // The Previews' sign-in grant: each removed, its registration named.
  const grants = (plan.signInGrants ?? []).map((entry) => ({ symbol: "-" as const, kind: entry.kind, name: entry.name, ownership: "owned", id: entry.id, ...(entry.registration !== undefined && { reason: `on ${entry.registration}` }) }));

  return [...items, ...grants, ...logins];
}

/** A destroy's notice in place of a brought registration's row the login doesn't own: azine's redirect URIs stay on it. */
const notOwnedReason = "keeps azine's redirect URIs: you don't own it any more · ask your platform team to remove them";

/** A destroy's notice in place of a brought registration's row when Graph won't let the login read it (a platform team's service principal): azine's redirect URIs stay on it. */
const unreadReason = "keeps azine's redirect URIs: this login can't read it · ask your platform team to remove them";

/** The same for a registration azine made for the Previews: it stays in Entra whole. */
const madeUnreadReason = "stays in Entra ID: this login can't read it · ask your platform team to delete it";

/** The same for addresses named as the Previews' on a registration someone else made, once production's Apps are gone and nothing says whose they are. */
function unprovenReason(uris: string[]): string {
  const them = uris.length === 1 ? "it" : "them";

  return `keeps ${uris.map((uri) => plain(uri)).join(", ")}: with production's Apps gone, azine can't tell that it added ${them} · its owner can take ${them} off if nothing uses ${them}`;
}

/** What a destroy's login row says. */
export function registrationDestroyReason(entry: RegistrationDestroy): string {
  if (entry.action === "delete") return "made by azine";

  if (entry.unproven !== undefined) return unprovenReason(entry.unproven);

  // A brought one Graph won't let the login read, or one it doesn't own any more: kept as it is.
  if (entry.unread === true) return entry.madeByAzine ? madeUnreadReason : unreadReason;

  if (entry.notOwned === true) return notOwnedReason;

  return entry.madeByAzine ? `− login for ${entry.remove.join(", ")}` : "yours · azine's redirect URIs removed";
}

/** What a deploy log is the log of: a deploy, or a destroy, which runs and is followed the same way. */
export type Operation = "deploy" | "destroy";


/** A failure as a deploy's log keeps it: the error envelope's fields. */
const loggedError = z.object({
  code: z.string(),
  message: z.string(),
  hint: z.string().exactOptional(),
  retryable: z.boolean(),
  details: z.record(z.string(), z.json()).exactOptional(),
});

type LoggedError = z.infer<typeof loggedError>;

/** One row of a deploy's checklist: an apply step, by the progress ID the engine logs it under. The log's start lists them, and `azine status` reads them back with every word the live deploy showed. */
const stepSchema = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string(),
  /** What the detail says once the step is done, when that differs (`3 images copied into …` after `copying 3 images into …`). */
  doneDetail: z.string().exactOptional(),
  /** What the label says once the step is done, when that differs (`Uploaded` after `Uploading`). */
  doneLabel: z.string().exactOptional(),
  /** The resource's portal page. */
  link: z.string().exactOptional(),
  /** The row before it that it waits for, by label. */
  waitsFor: z.string().exactOptional(),
  /** The slow step (a new Environment): yellow, with its fixed line. */
  slow: z.boolean(),
  /** Shows the build's last output line under it while it runs. */
  tail: z.boolean(),
  /** The start of the detail that names the App (`api · `, `api-fn  `), which a wait's words keep. */
  whose: z.string().exactOptional(),
});

export type Step = z.infer<typeof stepSchema>;

/** A log's start; `operation` is there for a destroy, absent for a deploy. */
const started = z.object({ event: z.literal("deploy.start"), deployId: z.string(), projectId: z.string(), app: z.string(), stage: stageSchema.optional(), steps: z.array(stepSchema), operation: z.literal("destroy").optional() });

/**
 * `starting`: written by `azine deploy` (or `destroy`) itself, its own PID,
 * before the deploy's log starts and until the driver writes its own: the
 * deploy counts as running from the moment it is accepted, so a second one
 * started meanwhile is refused.
 */
const stateFile = z.object({ driverPid: z.number(), operationUrl: z.string().exactOptional(), starting: z.literal(true).exactOptional() });

export type DriverState = z.infer<typeof stateFile>;

function stateFileOf(config: string, deployId: string): string {
  return join(config, "deploys", `${deployId}.json`);
}

export async function readDriverState(config: string, deployId: string): Promise<DriverState | null> {
  const parsed = stateFile.safeParse(await Bun.file(stateFileOf(config, deployId)).json().catch(() => null));

  return parsed.success ? parsed.data : null;
}

export async function writeDriverState(config: string, deployId: string, state: DriverState): Promise<void> {
  await writeAtomically(stateFileOf(config, deployId), `${JSON.stringify(state)}\n`, 0o600);
}

/** The file `azine cancel` writes to ask a driver that doesn't hear signals (on Windows) to cancel; the driver polls for it. */
export function cancelRequestOf(config: string, deployId: string): string {
  return join(config, "deploys", `${deployId}.cancel`);
}

/** A deploy's scratch folder's name after its deployId. */
const scratchExtension = ".scratch";

/** The deploy's own owner-only folder for throwaway files that hold a secret (docker's registry login), beside its state file. */
export function scratchOf(config: string, deployId: string): string {
  return join(config, "deploys", `${deployId}${scratchExtension}`);
}

/** Removes the deploy's state file and its scratch folder, so a killed build leaves no registry login behind. */
export async function removeDriverState(config: string, deployId: string): Promise<void> {
  await Promise.all([rm(stateFileOf(config, deployId), { force: true }), rm(cancelRequestOf(config, deployId), { force: true }), rm(scratchOf(config, deployId), { recursive: true, force: true })]);
}

/** Removes the scratch folders of deploys no longer running: a driver killed mid-build (SIGKILL, out of memory) couldn't. */
export async function sweepScratch(io: OnMachine): Promise<void> {
  const names = await readdir(join(io.configFolder, "deploys")).catch(() => []);
  const ids = names.flatMap((name) => deployIdOfFile(name, scratchExtension) ?? []);

  await Promise.all(ids.map(async (deployId) => ((await driverAlive(io, deployId)) ? undefined : rm(scratchOf(io.configFolder, deployId), { recursive: true, force: true }))));
}

/** What the deploy commands read on this machine: its config folder, and the processes running there. */
export type OnMachine = Pick<Io, "configFolder" | "processes">;

/**
 * Whether the deploy's driver still runs: its process is alive and, where
 * the machine tells, is azine's driver for this deploy (`__drive <deployId>`)
 * rather than a process that took its ID since. No state file means no
 * driver azine knows of.
 */
export async function driverAlive(io: OnMachine, deployId: string): Promise<boolean> {
  const state = await readDriverState(io.configFolder, deployId);

  if (state === null) return false;

  const args = await io.processes.running(state.driverPid);

  if (args === null) return false;

  if (args === "unknown") return true;

  // The command that accepted the deploy, still starting its driver: alive while it is (a zombie's command line is empty).
  if (state.starting === true) return args.length > 0;

  const at = args.indexOf(driverCommand);

  return at !== -1 && args[at + 1] === deployId;
}

/** What one deploy's log says, with whether its driver is still alive. */
export type DeploySummary = {
  deployId: string;
  projectId: string;
  app: string;
  operation: Operation;
  state: DeployState;
  startedAt: string;
  endedAt: string | null;
  /** The time of the log's last entry. */
  lastAt: string;
  steps: Step[];
  /** Each step's state, as `azine status` shows it. */
  stepStates: { step: Step; state: StepState }[];
  watched: Watched;
  error?: LoggedError;
  result?: DeployResult;
  /** A destroy's result, once it succeeded. */
  destroyed?: DestroyResult;
  /** The production or Preview it deployed or removed; absent from a log an older azine wrote. */
  stage?: Stage;
};

const endings = new Set(["deploy.succeeded", "deploy.failed", "deploy.cancelled"]);

/** The summary of a deploy's log entries; null when they don't hold its start. */
function summarise(entries: readonly LogEntry[], alive: boolean): DeploySummary | null {
  const start = entries.flatMap((entry) => started.safeParse(entry).data ?? [])[0];

  if (start === undefined) return null;

  const steps = start.steps;
  const watched = new Watched(steps);
  const fromStart = entries.slice(entries.findIndex((entry) => entry.event === "deploy.start"));

  for (const entry of fromStart) watched.take(entry);

  const startedAt = fromStart[0]?.time ?? "";
  const ending = fromStart.find((entry) => endings.has(entry.event));
  const lastAt = fromStart.at(-1)?.time ?? startedAt;

  const state: DeployState =
    ending?.event === "deploy.succeeded" ? "succeeded" : ending?.event === "deploy.failed" ? "failed" : ending?.event === "deploy.cancelled" ? "cancelled" : alive ? "running" : "interrupted";

  const stepStates = steps.map((step) => {
    const row = watched.rows.get(step.id)?.state ?? "waiting";

    return { step, state: row === "running" && state !== "running" ? ("stopped" as const) : row };
  });

  const operation: Operation = start.operation ?? "deploy";
  const summary: DeploySummary = { deployId: start.deployId, projectId: start.projectId, app: start.app, operation, state, startedAt, endedAt: ending?.time ?? null, lastAt, steps, stepStates, watched };

  if (start.stage !== undefined) summary.stage = start.stage;

  if (ending !== undefined) {
    const read = loggedEnding(ending);

    if (read.result !== null) summary.result = read.result;

    if (read.destroyed !== null) summary.destroyed = read.destroyed;

    if (read.error !== null) summary.error = read.error;
  }

  if (state === "interrupted") summary.error = interruptedError(summary);

  return summary;
}

/** What a `deploy.succeeded` or `deploy.failed` entry holds: a deploy's or a destroy's result, or the error; each null when the entry holds none azine can read. */
type LoggedEnding = { result: DeployResult | null; destroyed: DestroyResult | null; error: LoggedError | null };

/** The `LoggedEnding` of a log entry: all null for an entry that ends nothing. */
export function loggedEnding(entry: LogEntry): LoggedEnding {
  if (entry.event === "deploy.succeeded") return { result: deployResult.safeParse(entry.result).data ?? null, destroyed: destroyResult.safeParse(entry.result).data ?? null, error: null };

  if (entry.event === "deploy.failed") return { result: null, destroyed: null, error: loggedError.safeParse(entry).data ?? null };

  return { result: null, destroyed: null, error: null };
}

/** The step a deploy stopped at: the last one running, else the first not done. */
export function stoppedStep(summary: DeploySummary): string {
  const stopped = summary.stepStates.findLast((entry) => entry.state === "stopped" || entry.state === "running");

  return (stopped ?? summary.stepStates.find((entry) => entry.state === "waiting") ?? summary.stepStates.at(-1))?.step.label ?? "the start";
}

/** The label of the step a running deploy is at; null before its first step starts. */
export function runningStep(summary: DeploySummary): string | null {
  return summary.stepStates.findLast((entry) => entry.state === "running")?.step.label ?? null;
}

function interruptedError(summary: DeploySummary): LoggedError {
  return {
    code: "DEPLOY_INTERRUPTED",
    message: `The ${summary.operation} stopped at ${stoppedStep(summary)}: its background process on this machine is gone (shut down or killed)`,
    hint: `run azine ${summary.operation}; it carries on where Azure is`,
    retryable: errorCodes.DEPLOY_INTERRUPTED.retryable,
  };
}

/** A logged error as the error azine raises. */
export function errorOf(logged: LoggedError): AzineError {
  const extra: NonNullable<ConstructorParameters<typeof AzineError>[2]> = { retryable: logged.retryable };

  if (logged.hint !== undefined) extra.hint = logged.hint;

  if (logged.details !== undefined) extra.details = logged.details;

  return new AzineError(isErrorCode(logged.code) ? logged.code : "INTERNAL_ERROR", logged.message, extra);
}

/** One deploy on this machine, by its ID; null when it has no log here. */
export async function readDeploy(io: OnMachine, deployId: string): Promise<DeploySummary | null> {
  if (!isDeployId(deployId)) return null;

  // Liveness first, then the log: the driver logs its end before it goes, so a log read after it went holds that end.
  // Read the other way round, a deploy ending between the two reads would show as interrupted.
  const alive = await driverAlive(io, deployId);
  const text = await readFile(logFileOf(io.configFolder, deployId), "utf8").catch(() => null);

  if (text === null) return null;

  const summary = summarise(parseLog(text), alive);

  // A log is only the deploy its file is named for.
  return summary?.deployId === deployId ? summary : null;
}

/** Every deploy of a Project on this machine, the latest first. */
export async function projectDeploys(io: OnMachine, projectId: string): Promise<DeploySummary[]> {
  const names = await readdir(logsFolder(io.configFolder)).catch(() => []);
  const ids = names.flatMap((name) => deployIdOfFile(name, logExtension) ?? []);
  const summaries = await Promise.all(ids.map((deployId) => readDeploy(io, deployId)));

  return summaries.flatMap((summary) => (summary?.projectId === projectId ? [summary] : [])).toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** The Project's deploy running on this machine, if one is. */
export async function runningDeploy(io: OnMachine, projectId: string): Promise<DeploySummary | null> {
  return (await projectDeploys(io, projectId)).find((summary) => summary.state === "running") ?? null;
}

/**
 * `DEPLOY_IN_PROGRESS`: the Project's deploy or destroy running on this
 * machine, and how to follow it; `command` is the one refused, run again
 * once the running one has ended.
 */
export function inProgress(running: DeploySummary, command: Operation | `env${string}` | "app set" | "template"): AzineError {
  const follow = `azine status ${running.deployId} --follow --json`;
  const step = runningStep(running) ?? "its start";
  const rule = running.operation === "deploy" && command === "deploy" ? "one deploy of a Project runs at a time" : command.startsWith("env") ? "a Project's deploys, destroys and env commands run one at a time" : "a Project's deploys and destroys run one at a time";

  return new AzineError("DEPLOY_IN_PROGRESS", `A ${running.operation} of ${running.app} already runs on this machine (${running.deployId}, at ${step}); ${rule}`, {
    hint: `run ${follow} to wait for it, or azine cancel ${running.deployId}, then azine ${command} again`,
    details: { deployId: running.deployId, follow },
  });
}

/**
 * The Project's last deploy or destroy on this machine, when it is of
 * this `operation` and stopped before its end (interrupted or
 * cancelled): where, and when.
 */
export async function lastStopped(io: OnMachine, projectId: string, operation: Operation): Promise<Continues | null> {
  const [last] = await projectDeploys(io, projectId);

  if (last === undefined || last.operation !== operation || (last.state !== "interrupted" && last.state !== "cancelled")) return null;

  return { deployId: last.deployId, step: stoppedStep(last), stoppedAt: last.lastAt };
}

/** How many of a Project's deploys this machine keeps. */
const keptDeploys = 20;

/**
 * Deletes the logs and state files of a Project's deploys past its latest
 * 20 on this machine; a running one is never deleted.
 */
export async function pruneDeploys(io: OnMachine, projectId: string): Promise<void> {
  const older = (await projectDeploys(io, projectId)).slice(keptDeploys).filter((summary) => summary.state !== "running");

  await Promise.all(older.map(async ({ deployId }) => Promise.all([rm(logFileOf(io.configFolder, deployId), { force: true }), removeDriverState(io.configFolder, deployId)])));
}
