// The Functions Target: an App as a Function App on the Flex Consumption
// plan, with its own plan, storage account and identity, made by ARM alone
// and keyless. Its code goes up as a zip to the scm site's one-deploy
// endpoint with the login's own ARM token and is built there; the deploy
// is done once Azure lists the App's functions and its URL answers.
// Nothing outside this module reaches `Microsoft.Web`.

import { z } from "zod";

import { nameOf, registry, sameId, subscriptionOf, userAssignedIdentity } from "./arm/resources.ts";
import { importBuildTools } from "./build-tools.ts";
import { registryBody, stagingBody } from "./import.ts";
import { grantPush, grantsLoginIn, reusesImages, usesRegistryCache } from "./registry-access.ts";
import { applyNetwork, functionsSubnetName } from "./network.ts";
import { register } from "./providers.ts";
import { applyLogin, graphClient } from "./easy-auth.ts";
import { loginRead } from "./forced.ts";
import { retryThroughRefusals } from "./deps.ts";
import { spanOf } from "./plural.ts";
import { AzineError } from "./errors.ts";
import { waitForUrl } from "./cloud.ts";
import { functionAppLogs } from "./logs-hint.ts";
import { grantRefused } from "./role-refusal.ts";
import { heldAssignment } from "./rights.ts";
import { builtInRole } from "./roles.ts";
import { apiVersions } from "./api-versions.ts";
import { stableGuid } from "./names.ts";
import { deployTimed, withArm, trackSteps } from "./steps.ts";
import { firstAppSettings, listFunctionAppSettings, readFunctionAppEnv } from "./functions-env.ts";
import { applyHolder, envHolderId, envScopes, previewValues, readHolder } from "./env-holder.ts";
import { holdsScale, scaleSizing, sizedScale } from "./functions-settings.ts";
import { failedReason, itemBody, madeForApp, madeIdentityWrite, packedTagOnly, requiredItem, withSettingsFingerprint } from "./plan.ts";
import { isNotedReason, settingsWithDrift } from "./drift.ts";
import { planDrift } from "./drift-plan.ts";
import { mergeTags } from "./shared-tags.ts";
import { writeTags } from "./tag-writes.ts";
import { settingsChangeReason, settingsChanges } from "./settings-changes.ts";
import { functionAppChoices, settledName } from "./resource-names.ts";
import { holdsName, nameIsFree, readOwnApp } from "./settled-names.ts";

import type { ImageTarget } from "./apply.ts";
import type { AppSettings, AppSettingsApplied } from "./app-settings.ts";
import type { ArmClient } from "./arm/client.ts";
import type { CloudProfile } from "./cloud.ts";
import type { LogsHint } from "./logs-hint.ts";
import type { EngineDeps } from "./deps.ts";
import type { EnvValue } from "./env-files.ts";
import type { HolderWrites } from "./env-holder.ts";
import type { EnvWriter } from "./env-record.ts";
import type { Plan, PlanInput, PlanItem, PlanNotice } from "./plan.ts";
import type { NamedApp, Naming } from "./resource-names.ts";
import type { DeployedApp } from "./env-apply.ts";
import type { AppHealth, AppPlace, AppStatus, LoginRead, OwnAt, OwnResource, Target } from "./target.ts";
import type { LoginConfig } from "./easy-auth.ts";
import type { Json } from "./http/send.ts";
import type { NextStep } from "./next-step.ts";

/** The blob container the Function App's package goes in. */
const deploymentContainer = "app-package";

/** The providers a Function App needs: three, and Microsoft.App, which Flex Consumption requires (Learn's Flex Consumption plan page, 2026-11-17). */
export const functionsProviders = ["Microsoft.Web", "Microsoft.Storage", "Microsoft.ManagedIdentity", "Microsoft.App"] as const;

/** The Node version Flex runs when `package.json` names none of the others it offers. */
export const defaultNodeVersion = "22";

const tags = z.record(z.string(), z.string()).nullish();

/** A Function App as azine reads it (the site PUT's answer: `state`, `defaultHostName`, `enabledHostNames`). */
const site = z.object({
  id: z.string(),
  name: z.string(),
  tags,
  properties: z
    .object({
      state: z.string().nullish(),
      defaultHostName: z.string().nullish(),
      enabledHostNames: z.array(z.string()).nullish(),
      lastModifiedTimeUtc: z.string().nullish(),
      /** Flex Consumption's sizing, which the Plan compares with azine.json's (observed 2026-11-21). */
      functionAppConfig: z.object({ scaleAndConcurrency: z.record(z.string(), z.json()).nullish() }).nullish(),
    })
    .nullish(),
});

type Site = z.infer<typeof site>;

/** A plan or a storage account: only its tags and provisioning are read. */
const tagged = z.object({ id: z.string(), name: z.string(), tags, properties: z.object({ provisioningState: z.string().nullish() }).nullish() });

/** `GET sites/<app>/functions`: `{value: [...]}`, an empty list for an App that loaded none. */
const functionList = z.object({ name: z.string() });

/** One-deploy's deployment record: `status` 1 building, 2 deploying, 3 failed, 4 succeeded; `status_text` the reason of a failure. */
const deploymentRecord = z.object({ id: z.string(), status: z.number(), status_text: z.string().nullish(), complete: z.boolean().nullish() });

/** Kudu's `DeployStatus`. */
const deployFailed = 3;
const deploySucceeded = 4;

/** The ID of the Function App named `name` in the group `groupId`. */
function functionAppId(groupId: string, name: string): string {
  return `${groupId}/providers/Microsoft.Web/sites/${name}`;
}

function planId(groupId: string, name: string): string {
  return `${groupId}/providers/Microsoft.Web/serverfarms/${name}`;
}

function storageId(groupId: string, name: string): string {
  return `${groupId}/providers/Microsoft.Storage/storageAccounts/${name}`;
}

/**
 * The IDs of a Function App's own resources in the group `groupId`, by the names that hold there. `making`: a deploy
 * asks, so a name nothing in the group has must also be free across Azure, for the site and the storage account.
 */
async function functionAppIds(arm: ArmClient, project: NamedApp, groupId: string, exists: boolean, making = false): Promise<{ site: string; plan: string; storage: string }> {
  const { projectId, naming } = project;
  const names = await functionAppChoices(naming, project, nameOf(groupId));
  const read = (idOf: (group: string, name: string) => string, apiVersion: string) => (name: string) => (exists ? arm.get(idOf(groupId, name), apiVersion, tagged) : Promise.resolve(null));
  const held = (found: z.infer<typeof tagged>) => holdsName(projectId, found.tags);
  const free = (kind: "function-app" | "storage-account") => (making ? (name: string) => nameIsFree(arm, subscriptionOf(groupId) ?? "", kind, name) : undefined);

  const [site, plan, storage] = await Promise.all([
    settledName(names.site, read(functionAppId, apiVersions.web), held, free("function-app")),
    settledName(names.plan, read(planId, apiVersions.web), held),
    settledName(names.storage, read(storageId, apiVersions.storage), held, free("storage-account")),
  ]);

  return { site: functionAppId(groupId, site.name), plan: planId(groupId, plan.name), storage: storageId(groupId, storage.name) };
}

/** A read's tags, `failed` when Azure left it Failed: as the Plan wants them. */
function existingOf(resource: z.infer<typeof tagged> | Site | null): PlanInput["existing"] {
  if (resource === null) return null;

  const state = resource.properties && "provisioningState" in resource.properties ? resource.properties.provisioningState : null;

  return state?.toLowerCase() === "failed" ? { tags: resource.tags ?? {}, failed: true } : { tags: resource.tags ?? {} };
}

/** Production's Function App as a Preview reads it: its region and the subnet it joined (`virtualNetworkSubnetId`, null on Azure's default network). */
const productionSite = z.object({ id: z.string(), location: z.string(), tags, properties: z.object({ virtualNetworkSubnetId: z.string().nullish() }).nullish() });

/**
 * Production's Function App of the App, which a Preview of it follows: its region, and the Functions subnet it joined,
 * which the Preview's joins too. `name` is the Link's, else production's own name. Null when production's App isn't there.
 */
export async function readProductionFunctionApp(arm: ArmClient, project: NamedApp, at: { groupId: string; name: string | undefined }): Promise<{ id: string; location: string; subnet: string | null } | null> {
  const id = at.name === undefined ? (await functionAppIds(arm, { ...project, stage: { kind: "production" } }, at.groupId, true)).site : functionAppId(at.groupId, at.name);
  const found = await readOwnApp(arm, { id, projectId: project.projectId }, apiVersions.web, productionSite);

  return found === null ? null : { id: found.id, location: found.location, subnet: found.properties?.virtualNetworkSubnetId ?? null };
}

/**
 * A Function App's own Plan resources beyond its identity, in the order
 * apply makes them and destroy removes them backwards: its storage account,
 * its Flex Consumption plan, and the Function App, each the App's own
 * (tagged `a=<app>`). Read only when the group exists.
 */
export async function planFunctionApp(arm: ArmClient, project: NamedApp, where: AppPlace): Promise<PlanInput[]> {
  const named = await functionAppIds(arm, project, where.groupId, where.groupExists, true);
  // The site `azine.json` names, once a deploy made it.
  const ids = where.linkedName === undefined ? named : { ...named, site: functionAppId(where.groupId, where.linkedName) };
  const read = <T>(id: string, apiVersion: string, schema: z.ZodType<T>) => (where.groupExists ? arm.get(id, apiVersion, schema) : Promise.resolve(null));

  const [storage, plan, app] = await Promise.all([read(ids.storage, apiVersions.storage, tagged), read(ids.plan, apiVersions.web, tagged), read(ids.site, apiVersions.web, site)]);

  // Each resource is this App's own only when its Project tag and `a=<app>` both name it; any other is refused before any write, the first
  // in apply order. The plan: "You can only have one app per Flex Consumption plan" (Learn, "Azure Functions Flex Consumption plan
  // hosting", Considerations, updated 2026-11-19), and Azure refuses a second site on a plan with a 400 in App Service's shape (seen on
  // real Azure). The site and the storage account: another App's, or one azine didn't make, would be written over.
  const taken = (noun: string, id: string, next?: NextStep) =>
    new AzineError("FUNCTION_APP_TAKEN", `The ${noun} ${nameOf(id)} in ${nameOf(where.groupId)} wasn't made by this Project's App ${project.app}, so azine won't deploy to it`, {
      details: { resource: id },
      ...(next !== undefined && { next }),
    });

  const notOwn = (resource: { tags?: Record<string, string> | null | undefined } | null) => resource !== null && !madeForApp(resource.tags ?? {}, project);

  // A storage account may hold another App's data: the App takes other names instead.
  if (notOwn(storage)) throw taken("storage account", ids.storage, { kind: "storage-taken" });

  // The plan's hint is the code's own (commands.ts).
  if (notOwn(plan)) throw taken("Functions plan", ids.plan);

  if (notOwn(app)) {
    // The name azine gives the site when azine.json saves none; any other one a person wrote there.
    const { site: given } = await functionAppChoices({ ...project.naming, apps: project.naming.apps.map((entry) => ({ ...entry, saved: {} })) }, project, nameOf(where.groupId));

    throw [given.name, given.taken].includes(nameOf(ids.site))
      ? taken("Function App", ids.site, { kind: "function-app-taken" })
      : taken("Function App", ids.site, { kind: "function-app-renamed" });
  }

  // azine.json sizes the Function App otherwise than Azure has it: the deploy writes its sizing, as a Container App's.
  // A value changed only in Azure is settled first: one taken from Azure is no change of the sizing, but writes the site so h= gets Azure's hash.
  const drifted = app === null ? null : await planDrift("function-app", app, where, project.app);
  const settings = drifted?.settings ?? where.settings;
  const changes = app === null || settings === undefined ? [] : settingsChanges(scaleSizing(app.properties?.functionAppConfig?.scaleAndConcurrency), settings);
  // Nothing else writes the site, but its drift does: a value taken from Azure, a conflict, a change made alike on both sides (h= moves).
  const change = changes.length > 0 ? settingsChangeReason(changes) : drifted?.reason;

  return [
    { kind: "storage-account", id: ids.storage, name: nameOf(ids.storage), location: where.location, wanted: true, existing: existingOf(storage), app: project.app },
    { kind: "functions-plan", id: ids.plan, name: nameOf(ids.plan), location: where.location, wanted: true, existing: existingOf(plan), app: project.app },
    { kind: "function-app", id: ids.site, name: nameOf(ids.site), location: where.location, wanted: true, existing: existingOf(app), app: project.app, ...(change !== undefined && { change }), ...(drifted !== null && { drift: drifted.drift }), ...(drifted !== null && drifted.conflicts.length > 0 && { conflicts: drifted.conflicts }), ...(drifted !== null && drifted.noted.length > 0 && { noted: drifted.noted }) },
  ];
}

/**
 * A Function App's own resources as destroy reads them, in the order it
 * removes them: the Function App (named `resourceName`, as the Link saves
 * it), its plan, then its storage account, whose identity's Storage Blob
 * Data Owner goes with it (site DELETE 200, then plan DELETE 204,
 * which answers 409 while the site exists, then storage DELETE 200).
 * Nothing is read in a group that doesn't exist.
 */
async function functionAppOwn(arm: ArmClient, project: NamedApp, at: OwnAt): Promise<OwnResource[]> {
  const ids = await functionAppIds(arm, project, at.groupId, at.groupExists);
  const siteId = functionAppId(at.groupId, at.resourceName);
  const read = (id: string, apiVersion: string) => (at.groupExists ? arm.get(id, apiVersion, tagged) : Promise.resolve(null));
  const [app, plan, storage] = await Promise.all([read(siteId, apiVersions.web), read(ids.plan, apiVersions.web), read(ids.storage, apiVersions.storage)]);
  const found = (resource: z.infer<typeof tagged> | null) => (resource === null ? null : { tags: resource.tags ?? {} });

  return [
    { kind: "function-app", id: siteId, name: at.resourceName, existing: found(app) },
    { kind: "functions-plan", id: ids.plan, name: nameOf(ids.plan), existing: found(plan) },
    { kind: "storage-account", id: ids.storage, name: nameOf(ids.storage), existing: found(storage) },
  ];
}

/** The progress IDs of a Function App's steps that are no Plan item: a workspace package's build on this machine, its sign-in's approval, its upload, its build (or deployment) on Azure, and the wait for its functions and URL. */
export type FunctionSteps = { prebuild: string; approval: string; upload: string; build: string; start: string; timers: string };

/** A Function App's steps' progress IDs: `prebuild`, `approval`, `upload`, `build`, `start`, `timers` (a Preview's alone); `<step>:<app>` for one App of several. */
export function functionSteps(app?: string): FunctionSteps {
  const of = (step: string) => (app === undefined ? step : `${step}:${app}`);

  return { prebuild: of("prebuild"), approval: of("approval"), upload: of("upload"), build: of("build"), start: of("start"), timers: of("timers") };
}

/**
 * The App's code as it goes up, which the caller makes (the engine reads
 * no files): a zip of its folder with what azine adds, built on Azure; or
 * a workspace package's flat folder with its dependencies, prebuilt
 * (`remoteBuild` false).
 */
export type FunctionPackage = { bytes: Uint8Array<ArrayBuffer>; remoteBuild: boolean };

/** What a Function App's apply runs with besides the Plan. */
export type FunctionsApplyRun = {
  /** How the Project's resources are named: a new Preview's env comes from the env holder, which its Plan needn't hold. */
  naming: Naming;
  cloud: CloudProfile;
  deployId: string;
  /** Makes the zip that goes up; called once the Function App exists. */
  pack: () => Promise<FunctionPackage>;
  /** Whether the App's own code answers `/`, as azine's entry for Hono and Express does. A Functions project may have nothing there, and then keeps Azure's placeholder page. */
  answersRoot: boolean;
  /**
   * A workspace package's flat folder built, its own step: on this machine
   * (`registry` null) before anything is sent to Azure; in Azure (the Plan's
   * `registryBuilds` names the App) once the registry it runs in and its
   * build tools are made, given where the build pushes: the registry, or a
   * private one's staging registry. Absent for the zip built on Azure.
   */
  prebuild?: (registry: ImageTarget | null) => Promise<void>;
  /** The Node version Flex runs the App on. */
  node: string;
  /** The env keys a new Function App is created with, as app settings with the record of them written by `by`; none for one that exists. */
  env?: { keys: EnvValue[]; by: EnvWriter };
  /** The env holder's writes when the Plan holds a holder this App's apply writes: one running outside the Plan's own Environment. */
  holder?: HolderWrites;
  /** The sizing azine.json holds: a new Function App is created with it, 40 and 2048 for a field it doesn't hold. */
  settings?: AppSettings;
  signal?: AbortSignal;
  /** For one App of several: its own progress IDs. */
  steps?: FunctionSteps;
};

/** What a Function App's deploy leaves: its group and identity, and the Function App serving the code it built, whose URL answered. */
export type AppliedFunctionApp = {
  resourceGroup: string;
  identity: { id: string; principalId: string; clientId: string };
  functionApp: { id: string; name: string; url: string; deployment: string; httpStatus: number; size: number };
  notices: PlanNotice[];
};

/** How long Azure may take to list a deployed App's functions: new code serves 7–15 s after the upload, Flex's cold start on top. */
const functionsWaitMs = 3 * 60_000;

/** How long the build on Azure may take: one took 21 s with a native module; a large `npm install` takes minutes. */
const buildWaitMs = 15 * 60_000;

const pollMs = 3_000;

/**
 * Where a workspace package's build in Azure pushes: the Project's
 * registry, or a private one's staging registry, whose image is read from
 * outside its network and deleted once read (the private registry can't be
 * reached from outside).
 * Nothing is imported, so no image a revision ran counts.
 */
async function buildTarget(arm: ArmClient, registryItem: PlanItem, stagingItem: PlanItem | undefined, plan: Pick<Plan, "items" | "stage">): Promise<ImageTarget> {
  const read = async (item: PlanItem) => {
    const found = await arm.get(item.id, apiVersions.registry, registry);
    const loginServer = found?.properties?.loginServer;

    if (loginServer === undefined) throw new AzineError("AZURE_OPERATION_FAILED", `The registry ${item.name} has no login server yet`, { retryable: true });

    return { found, loginServer };
  };

  const { found, loginServer } = await read(registryItem);

  if (stagingItem === undefined) return { kind: "registry", id: registryItem.id, loginServer, created: registryItem.action === "create", granted: grantsLoginIn(plan, registryItem.id), reuse: reusesImages(plan.stage, found), buildCache: usesRegistryCache(plan.stage, found) };

  return { kind: "staging", id: stagingItem.id, loginServer: (await read(stagingItem)).loginServer, created: stagingItem.action === "create", granted: grantsLoginIn(plan, stagingItem.id), runsFrom: loginServer, ran: [] };
}

/**
 * Applies a Function App's Plan one resource at a time, in order:
 * providers, the group, the identity, the storage account with its
 * deployment container and the identity's Storage Blob Data Owner on it,
 * the plan, the Function App; then the zip's upload, its build on Azure,
 * and the wait until Azure lists its functions and its URL answers.
 * Progress is saved after each step, so running it again carries on; the
 * upload, build and wait run on every deploy, as the code is new.
 */
export function applyFunctionApp(plan: Plan, deps: EngineDeps, run: FunctionsApplyRun): Promise<AppliedFunctionApp> {
  return withArm(deps, run.cloud, run.signal, (arm) => deployTimed(deps, (timed) => applySteps(arm, plan, timed, run)));
}

async function applySteps(arm: ArmClient, whole: Plan, deps: EngineDeps, applyRun: FunctionsApplyRun): Promise<AppliedFunctionApp> {
  const { done, run } = await trackSteps(deps, applyRun.deployId, applyRun.signal);

  const steps = applyRun.steps ?? functionSteps();
  const { prebuild } = applyRun;
  // A workspace package built in Azure runs in the Project's registry, which this App's part of the Plan holds until an App before it made it.
  const inRegistry = whole.registryBuilds?.includes(whole.app) === true && whole.items.some((entry) => entry.kind === "registry");

  // A workspace package's flat folder, built on this machine first: a build that fails creates nothing in Azure.
  if (prebuild !== undefined && !inRegistry) await run(steps.prebuild, () => prebuild(null), "build");

  // The tags of what is there, before anything is made or sent.
  const plan = await writeTags(arm, whole, async (id, change) => {
    if (!done(id)) await run(id, change, "deploy");
  });

  const registryItem = inRegistry ? plan.items.find((entry) => entry.kind === "registry") : undefined;

  const step = async (entry: PlanItem, change: () => Promise<void>) => {
    if (entry.action === "keep" || done(entry.id)) return;

    await run(entry.id, () => {
      deps.logger.log("info", "apply.step", { kind: entry.kind, id: entry.id, action: entry.action });

      return change();
    }, "deploy");
  };

  for (const entry of plan.items.filter((candidate) => candidate.kind === "provider")) await step(entry, () => register(arm, deps, plan.subscription, entry.name));

  const group = requiredItem(plan, "resource-group");

  await step(group, () => arm.put(group.id, apiVersions.resourceGroup, itemBody(group), z.unknown()).then(() => undefined));

  // A key ticked for Preview or Development: the Preview group, then the env holder in production's Environment,
  // or in the holder Environment made beside it in a Project whose Apps all run on Functions. A holder running in the Plan's own
  // Environment isn't in this App's part of the Plan: a Container App's apply writes it.
  const previewGroup = plan.items.find((entry) => entry.kind === "preview-group");

  if (previewGroup !== undefined) await step(previewGroup, () => arm.put(previewGroup.id, apiVersions.resourceGroup, itemBody(previewGroup), z.unknown()).then(() => undefined));

  await applyHolder(arm, { items: plan.items, region: plan.region.value, now: deps.clock.now(), inEnvironment: null }, applyRun.holder, async (id, change) => {
    if (!done(id)) await run(id, change, "deploy");
  });

  // Built in Azure: the registry, a private one's staging registry and the build tools, then the build, before the App's own resources, so a failing build makes none of them.
  if (registryItem !== undefined) {
    const stagingItem = plan.items.find((entry) => entry.kind === "staging-registry");
    const tools = plan.items.find((entry) => entry.kind === "build-tools");

    await step(registryItem, () => arm.put(registryItem.id, apiVersions.registry, registryBody(registryItem), z.unknown()).then(() => undefined));

    if (stagingItem !== undefined) await step(stagingItem, () => arm.put(stagingItem.id, apiVersions.registry, stagingBody(stagingItem), z.unknown()).then(() => undefined));

    // The login's right to push, in a registry in ABAC mode, before the build pushes.
    await grantPush(arm, plan, step);

    if (tools !== undefined) await step(tools, () => importBuildTools(arm, tools.id.slice(0, tools.id.indexOf("/repositories/")), tools.tools ?? [], { clock: deps.clock, logger: deps.logger, stepId: tools.id, signal: applyRun.signal }));

    if (prebuild !== undefined) {
      const target = await buildTarget(arm, registryItem, stagingItem, plan);

      await run(steps.prebuild, () => prebuild(target), "build");
    }
  }

  // The Project's VNet and the Function Apps' subnet, when the first App to need them is this one.
  const notices = await applyNetwork(arm, plan, deps, step);
  // The one subnet a Function App's Plan has: `azine-functions`, or the one `--functions-subnet` names.
  const subnet = plan.items.find((entry) => entry.kind === "subnet");

  const identityItem = requiredItem(plan, "identity");

  await step(identityItem, () => arm.put(identityItem.id, apiVersions.identity, itemBody(identityItem), userAssignedIdentity).then(() => undefined));

  const identity = await arm.get(identityItem.id, apiVersions.identity, userAssignedIdentity);

  if (identity === null) throw new AzineError("AZURE_OPERATION_FAILED", `The identity ${identityItem.name} is gone right after it was made`, { retryable: true });

  const storage = requiredItem(plan, "storage-account");

  await step(storage, () => makeStorage(arm, plan.subscription, storage, identity, identityItem.action !== "create"));

  const farm = requiredItem(plan, "functions-plan");

  // Flex Consumption, one App to a plan: answered 200 at once.
  await step(farm, () => arm.put(farm.id, apiVersions.web, itemBody(farm, { kind: "functionapp", sku: { name: "FC1", tier: "FlexConsumption" }, properties: { reserved: true } }), z.unknown()).then(() => undefined));

  const app = requiredItem(plan, "function-app");
  // A value taken from Azure (or kept) is written as Azure has it (drift.ts).
  const settings = settingsWithDrift(applyRun.settings, app.drift) ?? {};

  // A new App's env keys, with azine's record of them; a later deploy leaves app settings alone. A Preview's go in with its timers
  // off, after the upload.
  const env = app.action === "create" && applyRun.env !== undefined && plan.stage.kind === "production" ? await firstAppSettings(applyRun.env.keys, { at: new Date(deps.clock.now()).toISOString(), by: applyRun.env.by }) : [];

  // A site that exists and only differs in its sizing gets that alone, read whole and sent back whole (`app set`'s way): a new site body would reset its app settings.
  const resized = app.action === "update" && app.reason !== failedReason;

  await step(app, async () => {
    // Only h= learns a value both sides already share: its packed tag alone, by a tags-only write.
    if (isNotedReason(app.reason)) {
      await mergeTags(arm, app.id, packedTagOnly(app.tags ?? {}));

      return;
    }

    if (resized) {
      await resizeSite(arm, app, settings);

      return;
    }

    await arm.put(app.id, apiVersions.web, siteBody(app, { farm, storage, identity, node: applyRun.node, env, subnet: subnet?.id ?? null, settings }), z.unknown());

    // Its App resource is made: the identity says so from now on, so a later 404 is a deletion, not a first deploy resuming.
    const made = madeIdentityWrite(identity, app, plan.app);

    if (made !== null) await arm.put(identityItem.id, apiVersions.identity, made, userAssignedIdentity);
  });

  // The create's answer says `virtualNetworkSubnetId: null`; a read after it names the subnet.
  if (subnet !== undefined && app.action !== "keep" && !done(`${app.id}#joined`)) await run(`${app.id}#joined`, () => waitJoined(arm, deps, app, subnet), "deploy");

  const found = await arm.get(app.id, apiVersions.web, site);
  const host = found?.properties?.defaultHostName ?? null;
  const scm = found?.properties?.enabledHostNames?.find((name) => name.toLowerCase().includes(".scm.")) ?? null;

  if (found === null || host === null || scm === null) throw new AzineError("AZURE_OPERATION_FAILED", `The Function App ${app.name} has no host name yet`, { retryable: true });

  // The App's login, right after its site exists and before its code goes up: new code is never served without the login it
  // was asked with; no progress row but its approval's.
  notices.push(...(await applyLogin(arm, graphClient(deps, applyRun.cloud, applyRun.signal), deps, functionsTarget, app, plan.app, plan.registrations ?? [], plan.stage, (give) => (done(steps.approval) ? give() : run(steps.approval, give, "deploy")))));

  // Whether a version served before this one: Azure listed its functions before the upload. A
  // first deploy that crashed lists none, so a crashing deploy after it still says nothing was serving.
  const servedBefore = app.action !== "create" && (await arm.list(`${app.id}/functions`, apiVersions.web, functionList)).length > 0;

  const packed = await run(steps.upload, async () => {
    const zip = await applyRun.pack();
    // Azure's refusal while the storage role isn't in effect yet is waited out only for the role this deploy just gave, and the storage
    // unreachable for longer only right after this deploy sent the site with its subnet: made, or sent again after a failure.
    const just = { storageRoleJustGranted: storage.action === "create", subnetJustJoined: subnet !== undefined && app.action !== "keep" && !resized };
    const location = await publishThroughPassingFailures(deps, applyRun, scm, zip, { step: steps.upload, app: plan.app }, just);

    deps.logger.log("info", "functions.uploaded", { step: steps.upload, app: app.name, bytes: zip.bytes.length, deployment: location, remoteBuild: zip.remoteBuild });

    return { location, size: zip.bytes.length };
  }, "push");

  const deployment = await run(steps.build, () => followDeployment(deps, applyRun.cloud, scm, packed.location, plan.app), "build");

  const url = `https://${host}`;

  const httpStatus = await run(steps.start, async () => {
    await waitForFunctions(arm, deps, app, { deployment, servedBefore, cloud: applyRun.cloud, name: plan.app });

    const status = await urlAnswers(deps, applyRun.cloud, host, applyRun.answersRoot ? { notYet: placeholderPage, times: servedBefore ? 1 : firstAnswers } : {});

    deps.logger.log("info", "url.answered", { url, status });

    return status;
  }, "deploy");

  // A Preview's timer functions off, in one app-settings write with a new Preview's env.
  const { stage } = plan;

  if (stage.kind === "preview") {
    const writer = app.action === "create" ? applyRun.env?.by : undefined;
    const timers = await run(steps.timers, async () => previewTimersOff(arm, deps, applyRun.cloud, { app, name: plan.app, step: steps.timers }, writer === undefined ? null : { holderId: await envHolderId(arm, applyRun.naming, { subscription: plan.subscription, previewGroup: plan.resourceGroup }), projectId: plan.projectId, branch: stage.branch, by: writer }), "deploy");

    // The notice only when there were timers to turn off: the row still says `no timer functions`, but a notice about nothing is noise for an agent.
    if (timers.length > 0) notices.push({ kind: "timers-off", message: `Timers off in this Preview: ${timers.join(", ")}`, app: plan.app, functions: timers });
  }

  return {
    resourceGroup: group.id,
    identity: { id: identity.id, principalId: identity.properties.principalId, clientId: identity.properties.clientId },
    functionApp: { id: app.id, name: app.name, url, deployment, httpStatus, size: packed.size },
    notices,
  };
}

/**
 * A function as `GET sites/<app>/functions` lists it with its bindings: `name` is `<site>/<function>`, and a timer
 * function's trigger binding is `type: "timerTrigger"` (observed 2026-11-25).
 */
const boundFunction = z.object({ name: z.string(), properties: z.object({ config: z.object({ bindings: z.array(z.object({ type: z.string().nullish() })).nullish() }).nullish() }).nullish() });

/** The app setting that turns a function off: `AzureWebJobs.<name>.Disabled` (Learn, "How to disable functions in Azure Functions"; a read showed `isDisabled: true` once it was set). */
function disabledSetting(name: string): string {
  return `AzureWebJobs.${name}.Disabled`;
}

/**
 * A Function App Preview's timer functions turned off: its functions read with their bindings once its code serves, each
 * `timerTrigger` one's `AzureWebJobs.<name>.Disabled` set to `true` in one app-settings write with a new Preview's env
 * from the holder; nothing is written when the settings already hold it all. Azure restarts the App for the write, so it waits
 * until the App serves again. Returns the timer functions' names.
 */
async function previewTimersOff(
  arm: ArmClient,
  deps: EngineDeps,
  cloud: CloudProfile,
  at: { app: PlanItem; name: string; step: string },
  firstEnv: { holderId: string; projectId: string; branch: string; by: EnvWriter } | null,
): Promise<string[]> {
  const listed = await arm.list(`${at.app.id}/functions`, apiVersions.web, boundFunction);
  const timers = listed.filter((entry) => (entry.properties?.config?.bindings ?? []).some((binding) => binding.type?.toLowerCase() === "timertrigger")).map((entry) => entry.name.split("/").at(-1) ?? entry.name);
  const held = firstEnv === null ? null : await readHolder(arm, firstEnv.holderId, firstEnv.projectId);
  const env = firstEnv === null || held === null ? [] : await firstAppSettings(previewValues(held, at.name, firstEnv.branch).values, { at: new Date(deps.clock.now()).toISOString(), by: firstEnv.by });
  const current = await listFunctionAppSettings(arm, at.app.id);
  const wanted = { ...current, ...Object.fromEntries(env.map(({ name, value }) => [name, value])), ...Object.fromEntries(timers.map((name) => [disabledSetting(name), "true"])) };
  const changed = Object.entries(wanted).some(([name, value]) => current[name] !== value);

  deps.logger.log("info", "functions.timers-off", { step: at.step, app: at.name, functions: timers.join(","), count: timers.length, env: env.length, written: changed });

  if (!changed) return timers;

  // The whole set in one PUT, which replaces every setting (Learn, "Web Apps - Update Application Settings", read 2026-11-20).
  await arm.put(`${at.app.id}/config/appsettings`, apiVersions.web, { properties: wanted }, z.unknown());
  await settingsServed(arm, deps, cloud, { id: at.app.id, name: at.app.name, app: at.name });

  return timers;
}

/**
 * The storage account (no shared keys, no public blobs, TLS 1.2, OAuth by
 * default), its deployment container, and the identity's Storage Blob
 * Data Owner on it: the account's PUT answers 202 and is polled (about
 * 25 s); the container's and the role's 201.
 */
async function makeStorage(arm: ArmClient, subscription: string, storage: PlanItem, identity: { id: string; properties: { principalId: string } }, identityKept: boolean): Promise<void> {
  await arm.put(
    storage.id,
    apiVersions.storage,
    itemBody(storage, { kind: "StorageV2", sku: { name: "Standard_LRS" }, properties: { allowSharedKeyAccess: false, allowBlobPublicAccess: false, minimumTlsVersion: "TLS1_2", defaultToOAuthAuthentication: true } }),
    z.unknown(),
  );

  await arm.put(`${storage.id}/blobServices/default/containers/${deploymentContainer}`, apiVersions.storage, { properties: { publicAccess: "None" } }, z.unknown());

  const assignment = `${storage.id}/providers/Microsoft.Authorization/roleAssignments/${await stableGuid(`${storage.id}|${identity.id}|${builtInRole.blobDataOwner.id}`.toLowerCase())}`;

  // An identity that was there before may hold the role already, made by a platform team at the group: a
  // login without role-assignment rights then writes none. A new identity can't hold it, so it costs no read.
  if (identityKept && (await heldAssignment(arm, storage.id, identity.properties.principalId, builtInRole.blobDataOwner.id, assignment)) !== null) return;

  await arm
    .put(
      assignment,
      apiVersions.roleAssignment,
      {
        properties: {
          roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${builtInRole.blobDataOwner.id}`,
          principalId: identity.properties.principalId,
          // Named so a just-created identity isn't looked up before Entra has replicated it.
          principalType: "ServicePrincipal",
          description: identity.id,
        },
      },
      z.unknown(),
    )
    .catch((error: Error) => {
      if (error instanceof AzineError && error.details?.azureCode === "RoleAssignmentExists") return;

      throw grantRefused(error, { role: "Storage Blob Data Owner", principal: nameOf(identity.id), scope: storage.id, operation: "deploy" });
    });
}

/**
 * The Function App's body: on its plan, HTTPS only,
 * with the identity, its package in the deployment container read with
 * that identity, Node at `node`, and `AzureWebJobsStorage` reached with the
 * identity too. A new App's env keys go in as app settings beside them,
 * and the sizing azine.json holds, else 40 instances of 2048 MB. Only
 * a create sends it: the Plan keeps a Function App that exists (its site is
 * never marked for update), and `app set` changes its sizing in place.
 */
function siteBody(app: PlanItem, at: { farm: PlanItem; storage: PlanItem; identity: { id: string; properties: { clientId: string } }; node: string; env: EnvValue[]; subnet: string | null; settings: AppSettings }): Json {
  return itemBody(app, {
    kind: "functionapp,linux",
    identity: { type: "UserAssigned", userAssignedIdentities: { [at.identity.id]: {} } },
    properties: {
      serverFarmId: at.farm.id,
      httpsOnly: true,
      // In a VNet Project, joined to the Function Apps' subnet: outbound through the VNet, inbound public.
      ...(at.subnet !== null && { virtualNetworkSubnetId: at.subnet }),
      functionAppConfig: {
        deployment: {
          storage: { type: "blobContainer", value: `https://${at.storage.name}.blob.core.windows.net/${deploymentContainer}`, authentication: { type: "UserAssignedIdentity", userAssignedIdentityResourceId: at.identity.id } },
        },
        scaleAndConcurrency: sizedScale(null, at.settings),
        runtime: { name: "node", version: at.node },
      },
      siteConfig: {
        appSettings: [
          { name: "AzureWebJobsStorage__accountName", value: at.storage.name },
          { name: "AzureWebJobsStorage__credential", value: "managedidentity" },
          { name: "AzureWebJobsStorage__clientId", value: at.identity.properties.clientId },
          ...at.env.map((key) => ({ name: key.name, value: key.value })),
        ],
      },
    },
  });
}

/** How long a Function App may take to name the subnet it joined: a GET right after the create already did; 2 min. */
const joinWaitMs = 2 * 60_000;

/** A site's subnet as a read answers it. */
const joinedSite = z.object({ properties: z.object({ virtualNetworkSubnetId: z.string().nullish() }).nullish() });

/**
 * Reads the Function App until it names the subnet it was sent to join
 * (the create's answer says `virtualNetworkSubnetId: null`, a GET right
 * after names the subnet); one that never does is a retryable
 * AZURE_OPERATION_FAILED.
 */
async function waitJoined(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "logger">, app: PlanItem, subnet: PlanItem): Promise<void> {
  const deadline = deps.clock.now() + joinWaitMs;

  for (;;) {
    const found = await arm.get(app.id, apiVersions.web, joinedSite);
    const joined = found?.properties?.virtualNetworkSubnetId ?? null;

    deps.logger.log("info", "functions.joined", { app: app.name, subnet: joined });

    if (joined !== null && sameId(joined, subnet.id)) return;

    if (deps.clock.now() >= deadline) {
      throw new AzineError("AZURE_OPERATION_FAILED", `The Function App ${app.name} didn't join the subnet ${subnet.name}`, {
        next: { kind: "subnet-join-slow" },
        details: { app: app.name, subnet: subnet.id },
        retryable: true,
      });
    }

    await deps.clock.sleep(pollMs);
  }
}

/** The login's ARM token, which the scm site takes as it is (no publishing credentials). */
async function armToken(deps: Pick<EngineDeps, "credential">, cloud: CloudProfile): Promise<string> {
  const token = await deps.credential.getToken(cloud.armScope);

  if (token === null) throw new AzineError("AUTH_REQUIRED", "The login gave azine no token for Azure Resource Manager");

  return token.token;
}

/** A request to the Function App's scm site, with the ARM token: only to that host, never a redirect. */
async function scmRequest(deps: Pick<EngineDeps, "credential" | "fetch">, cloud: CloudProfile, scm: string, path: string, init: { method: string; body?: Uint8Array<ArrayBuffer>; contentType?: string }): Promise<Response> {
  const endpoint = cloud.appEndpoint(scm);
  const headers = new Headers({ authorization: `Bearer ${await armToken(deps, cloud)}` });

  if (endpoint.host !== undefined) headers.set("host", endpoint.host);

  if (init.contentType !== undefined) headers.set("content-type", init.contentType);

  return deps
    .fetch(new Request(new URL(path, endpoint.origin).href, { method: init.method, headers, body: init.body ?? null, redirect: "manual" }))
    .catch((error: Error) => {
      throw new AzineError("NETWORK_UNREACHABLE", `${scm} didn't answer: ${error.message}`, { details: { host: scm }, cause: error });
    });
}

/**
 * `POST /api/publish?RemoteBuild=true` with the zip, `RemoteBuild=false`
 * for a prebuilt one (observed 2026-11-20: deployment status 4 in 6 s,
 * served 19 s after): `202` and a `Location` naming the deployment, which is
 * followed only on the same scm host, the token going nowhere else.
 */
async function publish(deps: Pick<EngineDeps, "credential" | "fetch">, cloud: CloudProfile, scm: string, zip: FunctionPackage): Promise<UploadAnswer> {
  const answer = await scmRequest(deps, cloud, scm, `/api/publish?RemoteBuild=${String(zip.remoteBuild)}`, { method: "POST", body: zip.bytes, contentType: "application/zip" });
  const text = await answer.text();
  const location = answer.headers.get("location");

  if (answer.status !== 202 || location === null) return { kind: "refused", status: answer.status, text };

  const at = new URL(location, `https://${scm}`);

  if (at.host.toLowerCase() !== scm.toLowerCase()) throw new AzineError("AZURE_OPERATION_FAILED", `The upload to ${scm} pointed its deployment elsewhere (${at.host})`);

  return { kind: "taken", location: `${at.pathname}${at.search}` };
}

/** What the scm site answered an upload: taken, at its deployment's path; or refused, with its status and body. */
type UploadAnswer = { kind: "taken"; location: string } | RefusedUpload;

type RefusedUpload = { kind: "refused"; status: number; text: string };

/**
 * The upload's refusals that pass on their own, each a status and the
 * words its body holds. Azure's storage unreachable from the deployment
 * service right after a Function App joined a borrowed subnet:
 * `HTTP 400 {"error":"BlobUploadFailedException: Failed to upload blob to
 * storage account: Resource temporarily unavailable
 * (<storage>.blob.core.windows.net:443)"}`, seen twice on real Azure in
 * swedencentral (2026-11-21), gone an hour later. The scm site itself
 * unavailable for a moment: `HTTP 503` `The service is unavailable.`,
 * seen on real Azure (2026-11-23), and gone the same day. The
 * storage refusing the App's
 * identity while the Storage Blob Data Owner this deploy gave it hasn't
 * taken effect yet: `HTTP 400 {"error":"BlobUploadFailedException: Failed
 * to upload blob to storage account: Response status code does not
 * indicate success: 403 (This request is not authorized to perform this
 * operation using this permission.)."}`, seen on a first deploy on real
 * Azure (2026-11-24); passed only after this deploy's grant, as the
 * AcrPull wait (`pull-wait.ts`): a role lost some other way is refused at
 * once. The storage's refusal right after this deploy joined the App to
 * its subnet is the
 * `subnet` cause, waited out longer: on real Azure in swedencentral it
 * lasted past the storage's 2 minutes, ~2.3 and ~2.5 minutes for two Apps
 * (2026-11-24), and once past ~3 minutes' 5 tries. Another refusal
 * Azure turns out to pass is one more entry. Each names its `cause`, which
 * picks the words of the progress row and of the final failure.
 */
const passingRefusals: readonly PassingRefusal[] = [
  { status: 400, says: [/BlobUploadFailedException/, /Resource temporarily unavailable/], cause: "subnet", after: "subnetJustJoined" },
  { status: 400, says: [/BlobUploadFailedException/, /Resource temporarily unavailable/], cause: "storage" },
  { status: 503, says: [/The service is unavailable/], cause: "service" },
  { status: 400, says: [/BlobUploadFailedException/, /403 \(This request is not authorized to perform this operation using this permission/], cause: "role", after: "storageRoleJustGranted" },
];

/** What this deploy just did that a refusal can follow: gave the storage role, or joined the App to its subnet. */
type JustDone = { storageRoleJustGranted: boolean; subnetJustJoined: boolean };

/** A refusal of the upload that passes on its own: its status, the words its body holds, what didn't answer (`functions.upload-waiting`'s `cause`), and what this deploy must just have done for it to pass so. */
type PassingRefusal = { status: number; says: readonly RegExp[]; cause: UploadCause; after?: keyof JustDone };

/** What refused an upload for a moment: Azure's storage, the upload (scm) service itself, the storage role this deploy gave, not in effect yet, or the storage not reachable yet from the subnet this deploy joined. */
type UploadCause = "storage" | "service" | "role" | "subnet";

/** How many times an upload is sent through passing refusals: 5, 30 s apart on Azure (`CloudProfile.retryWaitMs`), 2 minutes in all. */
const uploadTries = 5;

/**
 * How many times an upload is sent while the storage role this deploy gave
 * isn't in effect yet: 21, 30 s apart on Azure, 10 minutes in all, the AcrPull
 * wait's span (`pull-wait.ts`): a role assignment "can take up to 10 minutes"
 * to take effect (Learn, "Troubleshoot Azure RBAC", Symptom - Role assignment
 * changes are not being detected; ms.date 2026-10-19, read 2026-11-16).
 */
const roleTries = 21;

/**
 * How many times an upload is sent while the subnet this deploy joined
 * can't reach the storage yet: 21, 30 s apart on Azure, 10 minutes in all
 * the storage role's span. No Learn page states how long a new join takes
 * to reach the storage; runs on real Azure saw ~2.5 minutes
 * (`passingRefusals`), so 10 leaves room past them.
 */
const subnetTries = 21;

/** How many tries a refusal's cause allows: the storage role's and a new subnet's 10 minutes, or 2 minutes for the rest. */
function triesFor(cause: UploadCause): number {
  return cause === "role" ? roleTries : cause === "subnet" ? subnetTries : uploadTries;
}

/** The cause of a refusal that passes, or undefined for one that doesn't; one that passes only after something this deploy just did doesn't pass so without it. */
function passingCause(refused: RefusedUpload, just: JustDone): UploadCause | undefined {
  return passingRefusals.find((refusal) => (refusal.after === undefined || just[refusal.after]) && refusal.status === refused.status && refusal.says.every((words) => words.test(refused.text)))?.cause;
}

/** The final failure's words after the last try, by the last refusal's cause; the role's and the subnet's pass later, the deploy run again in a few minutes. */
function exhausted(cause: UploadCause, app: string, span: string): string {
  switch (cause) {
    case "storage":
      return `Azure couldn't store ${app}'s package: its storage didn't answer for ${span}. Nothing is half-made.`;
    case "service":
      return `Azure couldn't take ${app}'s package: its upload service was unavailable for ${span}. Nothing is half-made.`;
    case "role":
      return `Azure couldn't store ${app}'s package: its right to the storage hadn't taken effect yet after ${span}. Nothing is half-made.`;
    case "subnet":
      return `Azure couldn't store ${app}'s package: its storage wasn't reachable from the subnet it just joined after ${span}. Nothing is half-made.`;
  }
}

/**
 * Uploads the zip (`publish`), sending it again while Azure answers with a
 * refusal that passes (`passingRefusals`): up to `uploadTries` tries, or
 * `roleTries` while the storage role this deploy gave isn't in effect yet,
 * `subnetTries` while the subnet this deploy joined can't reach the storage,
 * `retryWaitMs` apart. Each wait is logged as
 * `functions.upload-waiting` (the try that comes next, of how many, when,
 * and what didn't answer)
 * and each new try as `functions.upload-trying`, for the progress row.
 * Nothing the upload refused was taken, so a try again, or a rerun of the
 * deploy, sends the same zip to the same site. Any other refusal fails at
 * once, retryable for Azure's 5xx.
 */
async function publishThroughPassingFailures(
  deps: Pick<EngineDeps, "credential" | "fetch" | "clock" | "logger">,
  run: Pick<FunctionsApplyRun, "cloud" | "signal">,
  scm: string,
  zip: FunctionPackage,
  at: { step: string; app: string },
  just: JustDone,
): Promise<string> {
  const wait = run.cloud.retryWaitMs;

  return retryThroughRefusals(deps.clock, run.signal, {
    send: async (attempt) => {
      const answer = await publish(deps, run.cloud, scm, zip);

      if (answer.kind === "taken") return { done: answer.location };

      const cause = passingCause(answer, just);

      if (cause === undefined) {
        throw new AzineError("AZURE_OPERATION_FAILED", `The upload to ${scm} was refused (HTTP ${answer.status}): ${answer.text.slice(0, 300)}`, { details: uploadDetails(answer, attempt), retryable: answer.status >= 500 });
      }

      return { refused: { answer, cause } };
    },
    waitFor: ({ answer, cause }, attempt) => {
      // At or past: tries made through a longer wait (the role's, the subnet's) count toward another cause's.
      if (attempt >= triesFor(cause)) {
        throw new AzineError("AZURE_OPERATION_FAILED", exhausted(cause, at.app, spanOf(wait * (attempt - 1))), {
          next: { kind: "run-again", operation: "deploy", ...((cause === "role" || cause === "subnet") && { later: true }) },
          details: uploadDetails(answer, attempt),
          retryable: true,
        });
      }

      return wait;
    },
    waiting: ({ answer, cause }, next, retryAt) => {
      deps.logger.log("info", "functions.upload-waiting", {
        step: at.step,
        app: at.app,
        try: next,
        of: triesFor(cause),
        retryAt: new Date(retryAt).toISOString(),
        cause,
        status: answer.status,
        message: answer.text.slice(0, 300),
      });
    },
    trying: (next) => deps.logger.log("info", "functions.upload-trying", { step: at.step, app: at.app, try: next }),
  });

  /** A refused upload's details, as its failure carries them. */
  function uploadDetails(answer: RefusedUpload, attempt: number) {
    return { host: scm, status: answer.status, app: at.app, tries: attempt };
  }
}

/**
 * Polls the deployment until Azure ends it: status 4 succeeded, its ID
 * returned; status 3 failed, BUILD_FAILED with Azure's `status_text` (the
 * npm output of a build that failed). The previous version keeps serving
 * after a failure.
 */
async function followDeployment(deps: Pick<EngineDeps, "credential" | "fetch" | "clock" | "logger">, cloud: CloudProfile, scm: string, path: string, app: string): Promise<string> {
  const deadline = deps.clock.now() + buildWaitMs;

  for (;;) {
    const answer = await scmRequest(deps, cloud, scm, path, { method: "GET" });
    const parsed = deploymentRecord.safeParse(answer.ok ? await answer.json().catch(() => null) : null);

    if (parsed.success) {
      const { status, id } = parsed.data;

      deps.logger.log("info", "functions.deployment", { id, status });

      if (status === deploySucceeded) return id;

      if (status === deployFailed) {
        const reason = parsed.data.status_text ?? "";

        throw new AzineError("BUILD_FAILED", `The build of ${app} on Azure failed${reason === "" ? "" : `: ${reason.split("\n")[0] ?? ""}`}`, {
          next: { kind: "build-failed" },
          details: { app, deployment: id, statusText: reason },
        });
      }
    }

    if (deps.clock.now() >= deadline) throw new AzineError("AZURE_OPERATION_FAILED", `The build of ${app} on Azure didn't end within ${buildWaitMs / 60_000} min`, { retryable: true });

    await deps.clock.sleep(pollMs);
  }
}

/**
 * Waits until the App's functions are listed (an App that crashes on import lists none, while the site, its host and its
 * placeholder page all look healthy). Such a deploy ends with status 4, so its package is the one Azure runs: it is
 * replacing the previous version, which may answer for a short while (observed 2026-11-24), then the URL shows Azure's
 * placeholder page. Not listed is FUNCTIONS_NOT_LOADED.
 *
 * When a version served before, a read can still list its functions after the change ended, so one listed read proves
 * nothing: azine reads for the cloud's `functionsSettleMs` (30 s on Azure), each read must list functions, and the first
 * empty one ends it at once. A first version has nothing to list before it, so
 * its first listed read is enough, an empty one only meaning it is still starting, until `functionsWaitMs`.
 */
async function waitForFunctions(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "logger">, app: Pick<PlanItem, "id" | "name">, run: { deployment: string | null; servedBefore: boolean; cloud: CloudProfile; name: string; failure?: string }): Promise<void> {
  const deadline = deps.clock.now() + (run.servedBefore ? run.cloud.functionsSettleMs : functionsWaitMs);

  for (;;) {
    const listed = await arm.list(`${app.id}/functions`, apiVersions.web, functionList);

    deps.logger.log("info", "functions.listed", { app: app.name, count: listed.length });

    if (listed.length > 0 && (!run.servedBefore || deps.clock.now() >= deadline)) return;

    if (listed.length === 0 && (run.servedBefore || deps.clock.now() >= deadline)) throw notLoaded(run, functionAppLogs(run.cloud, app.id));

    await deps.clock.sleep(pollMs);
  }
}

/** FUNCTIONS_NOT_LOADED for the App `run` names, saying what serves now. */
function notLoaded(run: { deployment: string | null; servedBefore: boolean; name: string; failure?: string }, logs: LogsHint): AzineError {
  const before = run.servedBefore
    ? "The new version is replacing the previous one: the previous version may answer for a short while before the new one takes over, then the URL shows Azure's placeholder page until a fixed version is deployed."
    : "Nothing was serving before; the URL shows Azure's placeholder page.";

  return new AzineError("FUNCTIONS_NOT_LOADED", run.failure ?? `The code of ${run.name} uploaded and built, but Azure lists no functions: it may crash on start. ${before}`, {
    hint: "the app loaded no functions: it may crash on start; run it locally with func start",
    details: { app: run.name, deployment: run.deployment, logs },
  });
}

/** What a 502 means for an Express App: azine's entry answers it when the App's server never started listening. */
const expressNotListening = "for an Express App, a 502 means its server never started listening or stopped answering: check that the file its start script runs calls listen(), on any port";

/**
 * How many answers in a row a first deploy waits for from the App itself. Azure's placeholder page and the App took turns
 * for about 20 s after Azure listed the functions, the App at most twice in a row before the page's last turn (observed
 * 2026-12-22).
 */
const firstAnswers = 5;

/** Why an answer isn't the App's: it is the page Azure shows, with HTTP 200, where no code answers `/` (its title observed 2026-12-22). Null for any other answer. */
function placeholderPage(body: string): string | null {
  return body.includes("<title>Your Azure Function App is up and running.</title>") ? "Azure's placeholder page" : null;
}

/**
 * The Function App's URL answers below HTTP 500. For about 20 s after a
 * deploy the old and the new version both answer: either counts. With
 * `until`, Azure's placeholder page doesn't (`waitForUrl`). Retried while the new host name settles; one that never
 * answers is URL_UNREACHABLE.
 */
function urlAnswers(deps: Pick<EngineDeps, "clock" | "fetch" | "logger">, cloud: CloudProfile, host: string, until: Parameters<typeof waitForUrl>[5] = {}): Promise<number> {
  return waitForUrl(deps, cloud, host, pollMs, (last) => new AzineError("URL_UNREACHABLE", `https://${host} didn't answer within ${Math.round(cloud.urlTimeoutMs / 1_000)} s (${last}); Azure lists its functions`, {
    next: { kind: "url-settling", previous: false },
    ...(last === "HTTP 502" && { hint: expressNotListening }),
    details: { url: `https://${host}` },
  }), until);
}

/** The Function App as Azure has it (a resource read: the Functions read returns nulls on Flex), or null when it doesn't exist. */
async function readFunctionApp(arm: ArmClient, id: string): Promise<AppStatus | null> {
  const found = await arm.get(id, apiVersions.web, site);

  if (found === null) return null;

  const host = found.properties?.defaultHostName ?? null;

  return { id: found.id, name: found.name, url: host === null ? null : `https://${host}`, internalUrl: null, host, revision: null, image: null, provisioningState: found.properties?.state ?? null, latestRevision: null, tags: found.tags ?? {} };
}

/** The scm site's deployments list: Kudu's records, newest first or not; only a succeeded one's `end_time` is read (the list's shape is taken from one record observed). */
const deploymentList = z.array(z.looseObject({ status: z.number(), end_time: z.string().nullish() }));

/** The scm host of a Function App's URL: `<site>.scm.<the rest>` (`<app>.azurewebsites.net` and `<app>.scm.azurewebsites.net`). */
function scmHostOf(url: string): string {
  const [site = "", ...rest] = new URL(url).host.split(".");

  return [site, "scm", ...rest].join(".");
}

/**
 * When the Function App's running code was deployed: the newest succeeded
 * (status 4) deployment's `end_time` from the scm site's
 * `GET /api/deployments`, with the ARM token. Null when the host can't be
 * read: `status` leaves the cell out.
 */
async function lastDeployedAt(arm: ArmClient, url: string): Promise<string | null> {
  const { deps, cloud } = arm.reach;

  const answer = await scmRequest(deps, cloud, scmHostOf(url), "/api/deployments", { method: "GET" }).catch((error: Error) => (error instanceof AzineError ? null : Promise.reject(error)));

  if (answer === null || !answer.ok) return null;

  const parsed = deploymentList.safeParse(await answer.json().catch(() => null));
  const ended = (parsed.data ?? []).flatMap((entry) => (entry.status === deploySucceeded ? [entry.end_time ?? ""] : [])).filter((time) => !Number.isNaN(Date.parse(time)));

  return ended.toSorted((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
}

/** How the Function App runs: `healthy` while Azure has it Running and lists its functions, `unhealthy` when it lists none, `stopped` when it isn't Running; with when its code was deployed. */
async function functionAppHealth(arm: ArmClient, app: AppStatus): Promise<AppHealth> {
  const deployedAt = app.url === null ? null : await lastDeployedAt(arm, app.url);

  if (app.provisioningState?.toLowerCase() !== "running") return { state: "stopped", revision: null, createdAt: deployedAt };

  const listed = await arm.list(`${app.id}/functions`, apiVersions.web, functionList);

  return { state: listed.length > 0 ? "healthy" : "unhealthy", revision: null, createdAt: deployedAt };
}

/**
 * After an env change: Azure restarts a Function App for any change of
 * its app settings (Learn, "Configure an App Service app": "App Service
 * triggers an app restart", read 2026-11-20), so azine restarts nothing
 * and waits until it serves again, its functions listed and its URL
 * answering, as a deploy's end waits. Null: a Function App has no
 * revision.
 */
async function settingsServed(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "fetch" | "logger">, cloud: CloudProfile, app: { id: string; name: string; app: string }): Promise<null> {
  await waitForFunctions(arm, deps, app, { deployment: null, servedBefore: true, cloud, name: app.app, failure: `The new app settings of ${app.app} are written, but Azure lists no functions: it may crash on start with them` });

  const host = (await arm.get(app.id, apiVersions.web, site))?.properties?.defaultHostName ?? null;

  if (host !== null) await urlAnswers(deps, cloud, host);

  return null;
}

/** A site as `app set` reads its sizing: `functionAppConfig.scaleAndConcurrency`, whose other keys are kept (observed 2026-11-21). */
const scaledSite = z.object({ tags: z.record(z.string(), z.string()).nullish(), properties: z.object({ functionAppConfig: z.object({ scaleAndConcurrency: z.record(z.string(), z.json()).nullish() }).nullish() }).nullish() });

/** The Function App's sizing as Azure has it; null when it doesn't exist or isn't the Project's. */
async function readSizing(arm: ArmClient, app: DeployedApp): Promise<{ sizing: AppSettings; tags: Record<string, string> } | null> {
  const found = await readOwnApp(arm, app, apiVersions.web, scaledSite);

  return found === null ? null : { sizing: scaleSizing(found.properties?.functionAppConfig?.scaleAndConcurrency), tags: found.tags ?? {} };
}

/** A site read whole, to be sent back whole. */
const wholeSite = z.record(z.string(), z.json());

/** The site (`found`, read whole) with the fields `settings` holds set in its `functionAppConfig.scaleAndConcurrency` and everything else as it is; null when it already holds them, so nothing is sent. */
function resizedSite(found: z.infer<typeof wholeSite>, settings: AppSettings): z.infer<typeof wholeSite> | null {
  if (holdsScale(scaledSite.parse(found).properties?.functionAppConfig?.scaleAndConcurrency, settings)) return null;

  const properties = wholeSite.parse(found["properties"] ?? {});
  const functionAppConfig = wholeSite.parse(properties["functionAppConfig"] ?? {});
  const scale = wholeSite.nullish().parse(functionAppConfig["scaleAndConcurrency"]);

  return { ...found, properties: { ...properties, functionAppConfig: { ...functionAppConfig, scaleAndConcurrency: sizedScale(scale, settings) } } };
}

/**
 * A deploy's write of a Function App whose sizing alone differs from
 * azine.json's: the site read whole and sent back whole with the fields
 * set, as `app set` does (`writeSizing`).
 * The deploy's own wait for the functions and the URL follows its upload.
 * The site goes with the Plan item's tags, so its `h=` is written; a
 * site that holds the settings is sent for its tags alone when they differ
 * (a value taken from Azure).
 */
async function resizeSite(arm: ArmClient, item: PlanItem, settings: AppSettings): Promise<void> {
  const found = await arm.get(item.id, apiVersions.web, wholeSite);

  if (found === null) return;

  const tags = item.tags ?? z.record(z.string(), z.string()).catch({}).parse(found["tags"]);
  const resized = resizedSite(found, settings);
  const sameTags = JSON.stringify(Object.entries(z.record(z.string(), z.string()).catch({}).parse(found["tags"])).toSorted()) === JSON.stringify(Object.entries(tags).toSorted());
  const retagged = resized === null && !sameTags ? found : resized;

  if (retagged !== null) await arm.put(item.id, apiVersions.web, { ...retagged, tags }, z.unknown());
}

/**
 * `app set` on a Function App: the site read whole, the fields given set
 * in its `functionAppConfig.scaleAndConcurrency`, and the site sent back
 * whole, as `az functionapp scale config set` does (azure-cli
 * `update_scale_config` and `update_flex_functionapp`,
 * `appservice/custom.py` on its dev branch, read 2026-11-23: a raw GET of
 * the site, the two fields set, a PUT of the body; a site's GET gives its
 * app settings as null, and a PUT with them null keeps them: what az
 * relies on, not checked by azine). Settings Azure already holds send
 * nothing. A Function App that listed its functions before is waited for
 * until it lists them again and its URL answers, as after an env change;
 * one that listed none isn't (its code never loaded). The site's `h=`
 * moves with the fields sent. Null for an App that doesn't exist or isn't
 * the Project's; no revision.
 */
async function writeSizing(arm: ArmClient, deps: Pick<EngineDeps, "clock" | "fetch" | "logger">, cloud: CloudProfile, app: DeployedApp, settings: AppSettings, check: (azure: AppSettings) => void): Promise<AppSettingsApplied | null> {
  const found = await arm.get(app.id, apiVersions.web, wholeSite);

  if (found === null || holdsName(app.projectId, scaledSite.parse(found).tags)) return null;

  const azure = scaleSizing(scaledSite.parse(found).properties?.functionAppConfig?.scaleAndConcurrency);

  // Before anything is sent: against the instance counts set in the portal.
  check(azure);

  const resized = resizedSite(found, settings);

  if (resized === null) return { revision: null, azure };

  const tags = scaledSite.parse(found).tags;
  const body = tags === undefined || tags === null ? resized : { ...resized, tags: await withSettingsFingerprint(tags, "function-app", settings) };

  const servedBefore = (await arm.list(`${app.id}/functions`, apiVersions.web, functionList)).length > 0;

  await arm.put(app.id, apiVersions.web, body, z.unknown());

  if (servedBefore) {
    await waitForFunctions(arm, deps, app, { deployment: null, servedBefore: true, cloud, name: app.app, failure: `The new sizing of ${app.app} is set, but Azure lists no functions: it may not start with it` });

    const host = (await arm.get(app.id, apiVersions.web, site))?.properties?.defaultHostName ?? null;

    if (host !== null) await urlAnswers(deps, cloud, host);
  }

  return { revision: null, azure: (await readSizing(arm, app))?.sizing ?? {} };
}

/** The Function App's Easy Auth config: `sites/<site>/config/authsettingsV2`, written by ARM, never by az, whose auth commands refuse a fresh Flex app. */
function authSettingsPath(appId: string): string {
  return `${appId}/config/authsettingsV2`;
}

const authSettings = z.object({ properties: z.json().nullish() });

/**
 * Easy Auth's config as azine writes it in front of the Function App, a
 * Forced setting: no secret, every request needs a login, unauthenticated
 * ones redirected to the login page (API clients get 401), the tenant's
 * v2.0 issuer, the registration's client ID as the one audience. Its write sends it; its Plan compares the site's
 * config with it.
 */
function authSettingsBody(config: LoginConfig): Json {
  return {
    platform: { enabled: true },
    globalValidation: { requireAuthentication: true, unauthenticatedClientAction: "RedirectToLoginPage", redirectToProvider: "azureactivedirectory" },
    identityProviders: {
      azureActiveDirectory: {
        enabled: true,
        registration: { openIdIssuer: `https://login.microsoftonline.com/${config.tenantId}/v2.0`, clientId: config.clientId },
        validation: { allowedAudiences: [config.clientId] },
      },
    },
  };
}

/**
 * The client ID the Function App's Easy Auth signs in with (null when it
 * is off), and whether the config holds what azine writes. GET
 * `config/authsettingsV2` is "Get Auth Settings V2 Without Secrets" (Learn,
 * "Web Apps" REST operations, read 2026-11-20); it echoes azine's values
 * beside Azure's defaults.
 */
async function readAuthSettings(arm: ArmClient, appId: string): Promise<LoginRead> {
  const found = await arm.get(authSettingsPath(appId), apiVersions.web, authSettings);

  return loginRead(found?.properties ?? null, authSettingsBody);
}

/** Easy Auth in front of the Function App, as `authSettingsBody` says. "Update Auth Settings V2" answers 200 (Learn, read 2026-11-20). */
async function putAuthSettings(arm: ArmClient, appId: string, config: LoginConfig): Promise<void> {
  await arm.put(authSettingsPath(appId), apiVersions.web, { properties: authSettingsBody(config) }, z.unknown());
}

/**
 * The Function App public again. Azure has no DELETE for `authsettingsV2`
 * (Learn, "Web Apps" REST operations: Get and Update only, read
 * 2026-11-20), so the whole config is replaced by one turned off, no
 * provider or client ID left.
 */
async function removeAuthSettings(arm: ArmClient, appId: string): Promise<void> {
  await arm.put(authSettingsPath(appId), apiVersions.web, { properties: { platform: { enabled: false } } }, z.unknown());
}

/** Whatever needs an image: a Function App runs none. */
function noImages(): never {
  throw new AzineError("INTERNAL_ERROR", "A Function App runs no image: its code is deployed by applyFunctionApp");
}

/** A Function App as the group's list of sites names it, with the subnet it joined. */
const listedSite = z.object({ id: z.string(), name: z.string(), properties: z.looseObject({ virtualNetworkSubnetId: z.string().nullish() }).nullish() });

/** The group's Function Apps, each with the subnet it joined (`properties.virtualNetworkSubnetId`; observed 2026-11-22). */
async function joinedSites(arm: ArmClient, groupId: string): Promise<{ name: string; subnetId: string | null }[]> {
  const sites = await arm.list(`${groupId}/providers/Microsoft.Web/sites`, apiVersions.web, listedSite);

  return sites.map((entry) => ({ name: entry.name, subnetId: entry.properties?.virtualNetworkSubnetId ?? null }));
}

/** A Function App's health: `running`, `no functions` (Azure lists none) or `stopped`; marked ✓ running, ! no functions, ○ otherwise on a one-App Project's first line. */
const functionStates = {
  healthy: { word: "running", mark: "✓" },
  unhealthy: { word: "no functions", mark: "!" },
  updating: { word: "updating", mark: "○" },
  failed: { word: "failed", mark: "○" },
  stopped: { word: "stopped", mark: "○" },
} as const satisfies Record<AppHealth["state"], { word: string; mark: string }>;

/** The Functions Target: an App as a Function App on its own Flex Consumption plan. */
export const functionsTarget: Target = {
  name: "functions",
  label: "Azure Functions",
  kind: "function-app",
  // Destroy's order: the Function App, then its plan (which refuses with 409 while the App exists), its storage, its identity.
  ownKinds: ["function-app", "functions-plan", "storage-account", "identity"],
  // Of what the Project's Apps share, the providers, the group and the Project's VNet with its subnets: the Environment, Log Analytics and registry are the Container Apps'.
  // The Preview group, the holder Environment and an env holder running outside the Plan's own Environment: a Function App's apply writes the holder too.
  sharedKinds: ["provider", "resource-group", "preview-group", "virtual-network", "subnet", "holder-environment", "env-holder"],
  resource: "Function App",
  runsImage: false,
  serves: true,
  keyScopes: envScopes,
  movedSuffix: "-fn",
  buildDetail: "built on Azure, no Docker",
  alternativePitch: "scales to zero, no registry, a zip upload · cold starts of about 2 s",
  // Flex Consumption's own: the site's `functionAppConfig.scaleAndConcurrency`.
  settingFields: ["maxInstances", "instanceMemory"],
  // No revision: the change goes into the site in place.
  sizing: { applying: (app) => `Applying the change to ${app}`, read: readSizing, write: writeSizing },
  stateWords: { short: "Functions", states: functionStates },
  // A Function App's own (control-plane rights only).
  kindAccess: {
    "storage-account": { apiVersion: apiVersions.storage, write: "Microsoft.Storage/storageAccounts/write" },
    "functions-plan": { apiVersion: apiVersions.web, write: "Microsoft.Web/serverfarms/write" },
    "function-app": { apiVersion: apiVersions.web, write: "Microsoft.Web/sites/write" },
  },
  subnet: { name: functionsSubnetName, joined: joinedSites },
  ownForDestroy: functionAppOwn,
  appId: functionAppId,
  plan: async (arm, project, where) => {
    const inputs = await planFunctionApp(arm, project, where);
    const app = inputs.find((input) => input.kind === "function-app");

    if (app === undefined) throw new AzineError("INTERNAL_ERROR", "A Function App's Plan has no Function App");

    return app;
  },
  servedImage: () => Promise.resolve(null),
  ranImages: () => Promise.resolve([]),
  deploy: noImages,
  waitHealthy: noImages,
  urlAnswers: noImages,
  status: readFunctionApp,
  health: functionAppHealth,
  // Synchronous: 200 once gone.
  destroy: (arm, id) => arm.delete(id, apiVersions.web),
  env: {
    store: "app-settings",
    read: readFunctionAppEnv,
    // The whole set in one PUT, which replaces every setting (Learn, "Web Apps - Update Application Settings", read 2026-11-20).
    write: (arm, _deps, app, sent) => arm.put(`${app.id}/config/appsettings`, apiVersions.web, sent, z.unknown()).then(() => undefined),
    restart: settingsServed,
  },
  login: {
    read: readAuthSettings,
    write: putAuthSettings,
    remove: removeAuthSettings,
  },
};
