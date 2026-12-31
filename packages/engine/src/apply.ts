import { z } from "zod";

import {
  managedEnvironment,
  nameOf,
  privateDnsZone,
  privateDnsZoneGroup,
  privateEndpoint,
  registry,
  resourceGroup,
  sameId,
  sharedKeys,
  userAssignedIdentity,
  virtualNetworkLink,
  workspace,
} from "./arm/resources.ts";
import { targetOfKind } from "./target.ts";
import { checkApproved, endpointBody, linkBody, zoneGroupBody, zoneGroupName } from "./endpoints.ts";
import { AzineError } from "./errors.ts";
import { apiVersions } from "./api-versions.ts";
import { deleteResource, environmentHolds } from "./infrastructure.ts";
import { builtInRole } from "./roles.ts";
import { register } from "./providers.ts";
import { importBuildTools } from "./build-tools.ts";
import { importImage, importModeFor, registryBody, stagingBody } from "./import.ts";
import { pinnedDigest, pinnedReference } from "./image-sources.ts";
import { applyNetwork, environmentSubnetName } from "./network.ts";
import { inGroupRefusedWords, inGroupTakenWords, infrastructureGroup } from "./environment-group.ts";
import { sendThroughUnseenSubnet } from "./environment-wait.ts";
import { failedReason, itemBody, madeIdentityWrite, packedTagOnly, requiredItem } from "./plan.ts";
import { tagChanges } from "./project-tags.ts";
import { stageSettings } from "./stage.ts";
import { isNotedReason, settingsWithDrift } from "./drift.ts";
import { mergeTags } from "./shared-tags.ts";
import { writeTags } from "./tag-writes.ts";
import { conditionOf, grantPush, grantsLoginIn, putGrant, reusesImages, usesRegistryCache } from "./registry-access.ts";
import { addressesToWrite, withAddresses } from "./planned-addresses.ts";
import { applyHolder, previewValues, readHolder } from "./env-holder.ts";
import { applyLogin, graphClient } from "./easy-auth.ts";
import { deployTimed, trackSteps, withArm } from "./steps.ts";
import { assignmentMadeAt } from "./rights.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ManagedEnvironment, Registry } from "./arm/resources.ts";
import type { CloudProfile } from "./cloud.ts";
import type { PushedImage, Target } from "./target.ts";
import type { EngineDeps } from "./deps.ts";
import type { AppSettings } from "./app-settings.ts";
import type { EnvValue } from "./env-files.ts";
import type { EnvWriter } from "./env-record.ts";
import type { HeldWrite } from "./env-holder.ts";
import type { ImportMode } from "./import.ts";
import type { Plan, PlanItem, PlanNotice, ResourceKind } from "./plan.ts";
import type { Json } from "./http/send.ts";
import type { Phase } from "./telemetry.ts";

/** What the Project's infrastructure is once applied. */
export type AppliedInfrastructure = {
  resourceGroup: string;
  environment: { id: string; defaultDomain: string | null };
  registry: { id: string; loginServer: string | null };
  identity: { id: string; principalId: string; clientId: string };
};

/** What a deploy leaves running: the infrastructure, and the Container App serving a healthy revision whose URL answered, or the job made to run its new image. */
export type Applied = {
  infrastructure: AppliedInfrastructure;
  containerApp: {
    id: string;
    name: string;
    /** Null for a job, which serves nothing, and for an App only its Environment's other Apps reach. */
    url: string | null;
    /** Null for a job, which has no revisions. */
    revision: string | null;
    /** What the URL answered with; null when it wasn't checked, as on a private Environment, which only its virtual network reaches, or for an App with no public URL. */
    httpStatus: number | null;
    image: PushedImage;
  };
  /** What applying found to tell the user without stopping: a VNet that took an overlapping range while azine made its own. */
  notices: PlanNotice[];
};

/** The HTTP status an ARM refusal carries in its details, when there was a response. */
const refusedStatus = z.object({ status: z.number() });

/**
 * Where the image step puts the image. `registry`: the App's own public
 * registry, which the step reuses an image from when it holds the tag.
 * `staging`: a private registry's staging registry, which the image is
 * built and pushed to (staging is never trusted for reuse) and then
 * imported from into the private registry at `runsFrom`. `ran`: the images
 * the Container App's revisions ran from that private registry, which it
 * still holds; one with this deploy's tag is reused, the step then
 * answering a null digest, as nothing reads the private registry from
 * outside its network. `created`: this deploy made the registry the image
 * is pushed to (the staging one for a private registry), whose name Azure
 * may not resolve yet for a build in Azure. `granted`: this deploy gave
 * the login its push grant there, or widened it, which the registry may
 * not honour for a while: a refusal is waited out (observed 2026-11-29: a
 * tag lookup 3 s after a new Repository Contributor answered 401).
 * `reuse`: whether an image the registry already holds under the tag may
 * run instead of a build: false for production in a registry not in ABAC
 * mode (`reusesImages`), which then always builds and pushes.
 * `buildCache`: whether the build reads and writes the registry build
 * cache beside the image; false for that same production
 * (`usesRegistryCache`). A field of its own: it answers for another
 * reference than `reuse` does (`:buildcache`, not the image's tag), so a
 * change to one never moves the other unseen.
 */
export type ImageTarget =
  | { kind: "registry"; id: string; loginServer: string; created: boolean; granted: boolean; reuse: boolean; buildCache: boolean }
  | { kind: "staging"; id: string; loginServer: string; created: boolean; granted: boolean; runsFrom: string; ran: RanImage[] };

/** An image a Container App's revision ran, as `repository:tag` in its registry, and the digest it was pinned by (null for one named by its tag alone). */
export type RanImage = { repository: string; tag: string; digest: string | null };

/**
 * The image's build and push, which the caller runs (the engine builds
 * nothing itself): called once the registry and the identity's AcrPull
 * exist, while the Environment's create is still running. It returns where
 * the image is in the registry and its digest. A failure ends the deploy
 * there: nothing after it is sent. `stop` aborts once the deploy has failed
 * elsewhere (the Environment's create), so the build gives way.
 */
export type ImageStep = (target: ImageTarget, stop: AbortSignal) => Promise<PushedImage>;

/** Deletes an imported image from the staging registry, which the caller runs (the engine has no registry client); staging keeps no build cache, so it is left empty. */
export type Unstage = (staging: { id: string; name: string; loginServer: string }, image: { repository: string; digest: string }) => Promise<void>;

/** What `apply` runs with besides the Plan and its dependencies: the image step, and the port the App listens on. */
export type ApplyRun = {
  cloud: CloudProfile;
  deployId: string;
  image: ImageStep;
  /** Deletes an image from the staging registry once imported; a failure is a notice. */
  unstage?: Unstage;
  port: number;
  /** The App's folder from the Project's root (`web`, `.`), which REVISION_UNHEALTHY's hint names in the `azine job add` it gives; absent where none is known. */
  path?: string;
  /** The env keys a new Container App is created with (a first deploy's env files) and who writes them; none for one that exists. */
  env?: { keys: EnvValue[]; by: EnvWriter };
  /**
   * Who writes to the env holder, and what: a production
   * deploy's keys ticked for Preview or Development, none on a Preview
   * deploy, whose new App takes its env from the holder as this login.
   */
  holder?: { set: HeldWrite[]; by: EnvWriter };
  /** Who writes the App's keys that stand for another App's address, on its Plan item. */
  addressesBy?: EnvWriter;
  /** The App's sizing as `azine.json` holds it: set when the App is written, every field absent kept as Azure has it. */
  settings?: AppSettings;
  /** Aborted when the person cancels: no further request goes out, and apply rejects with the abort's reason. */
  signal?: AbortSignal;
  /** The deploy goes on after one that stopped a moment ago: Azure may still be making the Environment that one sent, which is waited for before it is sent again. */
  goesOn?: boolean;
  /** The progress IDs of the steps that are no Plan item, for one App of several (`image:web`); absent: `image`, `approval`, `health`, `url`. */
  steps?: AppSteps;
};

/** The progress IDs of an App's build, its sign-in's approval, health check and URL check. */
export type AppSteps = { image: string; approval: string; health: string; url: string };

/** The progress IDs of one App's steps in a deploy of several (`image:web`, `approval:web`, `health:web`, `url:web`). */
export function appSteps(app: string): AppSteps {
  return { image: `${imageStepId}:${app}`, approval: `${approvalStepId}:${app}`, health: `${healthStepId}:${app}`, url: `${urlStepId}:${app}` };
}

/** The progress step of the image's build and push. */
const imageStepId = "image";

/** The progress step of the approval a deploy gives an App's sign-in for the tenant. */
export const approvalStepId = "approval";

/** The progress steps after the Container App's: its new revision healthy, then its URL answering. */
const healthStepId = "health";
const urlStepId = "url";

/** The item of each kind in the Plan; exactly one of each but providers. */
function itemOf(plan: Plan, kind: ResourceKind): PlanItem | undefined {
  return plan.items.find((entry) => entry.kind === kind);
}

/** The App's own item in the Plan, the one item a Target owns, and the Target it runs on. */
function appOf(plan: Plan) {
  for (const app of plan.items) {
    const target = targetOfKind(app.kind);

    if (target !== undefined) return { app, target };
  }

  throw new AzineError("INTERNAL_ERROR", "The Plan has no App");
}

/**
 * Applies the Plan one resource at a time, in order: providers,
 * resource group, Log Analytics, the Environment's create (sent, then
 * waited for last, as it can take minutes), registry, identity, AcrPull,
 * the Reader on a Shared Environment, then the caller's image step while
 * the Environment provisions, then the Container App, the wait for its
 * revision to be healthy and the check that its URL answers (skipped on a
 * private Environment). Progress is saved, and logged, after each step; a
 * step already done in this deploy, or an item the Plan keeps, is
 * skipped, so running it again carries on.
 */
export function apply(plan: Plan, deps: EngineDeps, run: ApplyRun): Promise<Applied> {
  // A failure stops the Environment's create, which may still be polling with nothing waiting for it any more.
  return withArm(deps, run.cloud, run.signal, (arm) => deployTimed(deps, (timed) => applySteps(arm, plan, timed, run)));
}

async function applySteps(arm: ArmClient, whole: Plan, deps: EngineDeps, applyRun: ApplyRun): Promise<Applied> {
  // The Environment's step runs alongside the others, so their states are saved one at a time, in order.
  const { done, run } = await trackSteps(deps, applyRun.deployId, applyRun.signal);

  /** Runs a step unless this deploy already did it. */
  const tracked = async (id: string, change: () => Promise<void>) => {
    if (!done(id)) await run(id, change, "deploy");
  };

  // The tags of what is there, before anything is made or sent.
  const plan = await writeTags(arm, whole, tracked);

  /**
   * Runs a step whose answer later steps need. Done earlier in this deploy,
   * it is asked again without a new state: it changes nothing once done
   * (the image is found already pushed, a health or URL check only reads).
   */
  const answered = <T>(id: string, work: () => Promise<T>, phase: Phase): Promise<T> => (done(id) ? work() : run(id, work, phase));

  const step = async (entry: PlanItem, change: () => Promise<void>) => {
    if (entry.action === "keep") return;

    await tracked(entry.id, () => {
      deps.logger.log("info", "apply.step", { kind: entry.kind, id: entry.id, action: entry.action });

      return change();
    });
  };

  for (const entry of plan.items.filter((candidate) => candidate.kind === "provider")) {
    await step(entry, () => register(arm, deps, plan.subscription, entry.name));
  }

  const group = requiredItem(plan, "resource-group");

  await step(group, () => arm.put(group.id, apiVersions.resourceGroup, itemBody(group), resourceGroup).then(() => undefined));

  // A production deploy's Preview group, for the env holder.
  const previewGroup = itemOf(plan, "preview-group");

  if (previewGroup !== undefined) await step(previewGroup, () => arm.put(previewGroup.id, apiVersions.resourceGroup, itemBody(previewGroup), resourceGroup).then(() => undefined));

  // The VNet before the Environment it holds; once made, Azure is listed again for a VNet that took an overlapping range meanwhile.
  const vnet = itemOf(plan, "virtual-network");
  const notices: PlanNotice[] = await applyNetwork(arm, plan, deps, step);

  const logs = itemOf(plan, "log-analytics");

  if (logs !== undefined) {
    await step(logs, () => arm.put(logs.id, apiVersions.workspace, itemBody(logs, { properties: { sku: { name: "PerGB2018" }, retentionInDays: 30 } }), workspace).then(() => undefined));
  }

  const environment = requiredItem(plan, "environment");
  // Read before the Environment's step starts, so its PUT is the next request sent.
  const environmentBody = sentWhole(environment) ? await newEnvironmentBody(arm, environment, environmentRegion(plan, environment), logs, vnet) : null;

  // Sent now, waited for last. Its failure ends the deploy at once: nothing more starts, and what is running gives way to it.
  const halt = new AbortController();

  // A VNet this deploy made: Container Apps may not see its subnet for a moment.
  const sent = { deps, run: applyRun, vnetJustMade: vnet?.action === "create" };

  const environmentDone = step(environment, () => changeEnvironment(arm, plan, environment, environmentBody, sent)).then(
    () => null,
    (error: Error) => {
      halt.abort(error);

      return error;
    },
  );

  const halted = new Promise<never>((_resolve, reject) => {
    halt.signal.addEventListener("abort", () => reject(halt.signal.reason), { once: true });
  });

  halted.catch(() => undefined);

  // Every await until the Environment is waited for goes through this, one by one: racing the whole run at once would let its next write go out after the Environment failed.
  const unlessHalted = <T>(work: Promise<T>): Promise<T> => Promise.race([work, halted]);

  const registryItem = requiredItem(plan, "registry");

  await unlessHalted(step(registryItem, () => arm.put(registryItem.id, apiVersions.registry, registryBody(registryItem), registry).then(() => undefined)));

  // The VNet's door to a private registry, once the registry exists: run alongside staging, the build and the import; only the Container App waits for it. Its failure ends the deploy as the Environment's does.
  const doorDone = openDoor(arm, plan, step).then(
    () => null,
    (error: Error) => {
      halt.abort(error);

      return error;
    },
  );

  const stagingItem = itemOf(plan, "staging-registry");

  if (stagingItem !== undefined) {
    await unlessHalted(step(stagingItem, () => arm.put(stagingItem.id, apiVersions.registry, stagingBody(stagingItem), registry).then(() => undefined)));
  }

  const identityItem = requiredItem(plan, "identity");

  await unlessHalted(step(identityItem, () => arm.put(identityItem.id, apiVersions.identity, itemBody(identityItem), userAssignedIdentity).then(() => undefined)));

  const identity = await unlessHalted(arm.get(identityItem.id, apiVersions.identity, userAssignedIdentity));

  if (identity === null) throw new AzineError("AZURE_OPERATION_FAILED", `The identity ${identityItem.name} is gone right after it was made`, { retryable: true });

  const acrPull = requiredItem(plan, "pull-grant");

  await unlessHalted(step(acrPull, () => grantRole(arm, plan.subscription, acrPull, acrPull.grant?.role ?? builtInRole.acrPull.id, identity)));

  // The login's right to push, in a registry in ABAC mode, before the build pushes.
  await grantPush(arm, plan, (entry, work) => unlessHalted(step(entry, work)));

  // Before the build: a Project in the middle of its first deploy already counts as using another Project's Environment.
  const reader = itemOf(plan, "reader");

  if (reader !== undefined) await unlessHalted(step(reader, () => grantRole(arm, plan.subscription, reader, builtInRole.reader.id, identity)));

  const registryFound = await unlessHalted(arm.get(registryItem.id, apiVersions.registry, registry));
  const loginServer = registryFound?.properties?.loginServer;

  if (loginServer === undefined) {
    throw new AzineError("AZURE_OPERATION_FAILED", `The registry ${registryItem.name} has no login server yet`, { retryable: true });
  }

  const { app, target } = appOf(plan);

  // A build in Azure runs on its tools, copied into the registry it pushes to before it starts.
  const tools = itemOf(plan, "build-tools");

  if (tools !== undefined) await unlessHalted(step(tools, () => importBuildTools(arm, tools.id.slice(0, tools.id.indexOf("/repositories/")), tools.tools ?? [], { clock: deps.clock, logger: deps.logger, stepId: tools.id, signal: applyRun.signal })));

  const imageWork =
    stagingItem === undefined
      ? () => applyRun.image({ kind: "registry", id: registryItem.id, loginServer, created: registryItem.action === "create", granted: grantsLoginIn(plan, registryItem.id), reuse: reusesImages(plan.stage, registryFound), buildCache: usesRegistryCache(plan.stage, registryFound) }, halt.signal)
      : () => privateImage(arm, applyRun, { app, target, registry: registryItem, staging: stagingItem, loginServer, granted: grantsLoginIn(plan, stagingItem.id), mode: importModeFor(plan.stage) }, { halt: halt.signal, notices, logger: deps.logger });

  const image = await unlessHalted(answered(applyRun.steps?.image ?? imageStepId, imageWork, "build"));
  const environmentFailure = await environmentDone;

  if (environmentFailure !== null) throw environmentFailure;

  const doorFailure = await doorDone;

  if (doorFailure !== null) throw doorFailure;

  // The env holder runs in the Environment, so it waits for it: made (empty on a Preview deploy), or written with the values ticked for Preview or Development.
  await applyHolder(arm, { items: plan.items, region: plan.region.value, now: deps.clock.now(), inEnvironment: environment.id }, applyRun.holder, tracked);
  const holderItem = itemOf(plan, "env-holder");

  // Everything else is done: the Container App pulls through the endpoint only once its owner approved it.
  const endpoint = itemOf(plan, "private-endpoint");

  if (endpoint !== undefined) await checkApproved(arm, endpoint, { app: plan.app, clock: deps.clock, resourceApiVersion: apiVersions.registry });

  // Deleted last, in reverse order: what depends on a resource goes before it.
  for (const entry of plan.items.toReversed().filter((candidate) => candidate.action === "delete")) {
    await step(entry, async () => {
      await deleteResource(arm, entry.kind, entry.id);
    });
  }

  // What served before this deploy, read before the App changes: the URL check's failure names it, since azine has no rollback.
  const previousImage = app.action === "create" ? null : await target.servedImage(arm, { id: app.id, projectId: plan.projectId });
  // The image as the App runs it from now on: by the digest its reference pins, which azine prints and `--json` names.
  const running = { ...image, digest: pinnedDigest(image, [previousImage]) };
  // A Preview scales to zero whatever azine.json asks.
  const settings = settingsWithDrift(stageSettings(plan.stage, applyRun.settings), app.drift);
  // A new Preview's env, from the holder as it is now; production's own come from its files.
  const held = plan.stage.kind === "preview" && app.action === "create" && holderItem !== undefined && applyRun.holder !== undefined ? await readHolder(arm, holderItem.id, plan.projectId) : null;
  const heldEnv = held === null || plan.stage.kind !== "preview" || applyRun.holder === undefined ? null : { keys: previewValues(held, plan.app, plan.stage.branch).values, by: applyRun.holder.by };
  const files = heldEnv ?? applyRun.env;
  // The keys that stand for another App's address, over the values a new App is made with; on one that exists, alone.
  const addressed = addressesToWrite(app.addresses);

  if (addressed.length > 0 && applyRun.addressesBy === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan sets another App's address on ${app.name}, and the deploy names no writer`);

  const addresses = applyRun.addressesBy === undefined || addressed.length === 0 ? undefined : { keys: addressed, by: applyRun.addressesBy };
  const env = addresses === undefined ? files : { keys: withAddresses(files?.keys ?? [], app.addresses), by: files?.by ?? addresses.by };

  const signIn = () => applyLogin(arm, graphClient(deps, applyRun.cloud, applyRun.signal), deps, target, app, plan.app, plan.registrations ?? [], plan.stage, (give) => answered(applyRun.steps?.approval ?? approvalStepId, give, "deploy"));

  // An App that had no public address gets its login before it gets one: a change of ingress reaches the running revision at once.
  if (app.ingress === "opens") notices.push(...(await signIn()));

  await step(app, async () => {
    // Only h= learns a value both sides already share: its packed tag alone, by a tags-only write.
    if (isNotedReason(app.reason)) {
      await mergeTags(arm, app.id, packedTagOnly(app.tags ?? {}));

      return;
    }

    const told = await target.deploy(
      arm,
      deps,
      app,
      {
        app: plan.app,
        environmentId: environment.id,
        identityId: identity.id,
        loginServer,
        // By tag and digest: a later push to the tag never changes what a new revision pulls.
        image: pinnedReference(applyRun.cloud.registryImagePrefix(loginServer), image, [previousImage]),
        port: applyRun.port,
        ...(env !== undefined && { env }),
        ...(addresses !== undefined && { addresses }),
        ...(settings !== undefined && { settings }),
        ...(app.internal === true && { internal: true as const }),
      },
      // Azure's pull refusal is waited out only for a new pull right: the one this apply just granted, or one an earlier
      // deploy granted minutes before, as a deploy stopped for an endpoint's approval does.
      { pullJustGranted: acrPull.action === "create", grantedAt: () => assignmentMadeAt(arm, acrPull.id) },
    );

    notices.push(...told);

    // Its App resource is made: the identity says so from now on, so a later 404 is a deletion, not a first deploy resuming.
    const made = madeIdentityWrite(identity, app, plan.app);

    if (made !== null) await arm.put(identityItem.id, apiVersions.identity, made, userAssignedIdentity);
  });

  // The App's wait until it runs its new image: a Container App's revision healthy, a job made.
  const healthy = () => target.waitHealthy(arm, deps, applyRun.cloud, app, { firstDeploy: app.action === "create", app: plan.app, ...(applyRun.path !== undefined && { path: applyRun.path }) });

  // What the deploy leaves, as Azure has it once settled.
  const infrastructureOf = (settledEnvironment: ManagedEnvironment | null, settledRegistry: Registry | null): AppliedInfrastructure => ({
    resourceGroup: group.id,
    environment: { id: environment.id, defaultDomain: settledEnvironment?.properties?.defaultDomain ?? null },
    registry: { id: registryItem.id, loginServer: settledRegistry?.properties?.loginServer ?? null },
    identity: { id: identity.id, principalId: identity.properties.principalId, clientId: identity.properties.clientId },
  });

  // A job serves nothing: made with its new image is deployed; it has no login, revision or URL.
  if (!target.serves) {
    await healthy();

    const settledRegistry = await arm.get(registryItem.id, apiVersions.registry, registry);
    const settledEnvironment = await arm.get(environment.id, apiVersions.environment, managedEnvironment);

    return {
      infrastructure: infrastructureOf(settledEnvironment, settledRegistry),
      containerApp: { id: app.id, name: app.name, url: null, revision: null, httpStatus: null, image: running },
      notices,
    };
  }

  // The App's login, before its health wait: a new App is never served without the login it was asked with.
  if (app.ingress !== "opens") notices.push(...(await signIn()));

  // Checked on every deploy, even when the App is kept as it was: deployed means healthy and answering.
  const { revision, fqdn, internal } = await answered(applyRun.steps?.health ?? healthStepId, healthy, "deploy");

  deps.logger.log("info", "health.ready", { revision });

  if (fqdn === null) throw new AzineError("AZURE_OPERATION_FAILED", `${app.name} has no ingress address`, { retryable: true });

  // Null for an App only its Environment's other Apps reach: this machine can't ask it, so nothing says it answered.
  const url = internal === true ? null : `https://${fqdn}`;

  const [settledEnvironment, settledRegistry] = await Promise.all([
    arm.get(environment.id, apiVersions.environment, managedEnvironment),
    arm.get(registryItem.id, apiVersions.registry, registry),
  ]);

  // A private Environment's Apps answer only inside its virtual network, which this machine may not be in: the check is skipped, not failed.
  const reachable = settledEnvironment?.properties?.vnetConfiguration?.internal !== true;

  const httpStatus = url === null ? null : await answered(applyRun.steps?.url ?? urlStepId, async () => {
    if (!reachable) {
      deps.logger.log("info", "url.skipped", { url, environment: environment.name });

      return null;
    }

    const status = await target.urlAnswers(deps, applyRun.cloud, fqdn, { revision, previousImage });

    deps.logger.log("info", "url.answered", { url, status });

    return status;
  }, "deploy");

  return {
    infrastructure: infrastructureOf(settledEnvironment, settledRegistry),
    containerApp: { id: app.id, name: app.name, url, revision, httpStatus, image: running },
    notices,
  };
}

/**
 * The VNet's door to its private registry: the zone, then its link to the
 * VNet, while the endpoint is sent alongside them; then the endpoint's one
 * zone group naming the zone, which has Azure write the registry's records
 * once the endpoint's connection is approved (`checkApproved`, before the Container App). Nothing when the
 * Plan has no endpoint.
 */
async function openDoor(arm: ArmClient, plan: Plan, step: (entry: PlanItem, change: () => Promise<void>) => Promise<void>): Promise<void> {
  const endpoint = itemOf(plan, "private-endpoint");

  if (endpoint === undefined) return;

  const zone = itemOf(plan, "dns-zone");
  const link = itemOf(plan, "dns-zone-link");

  const zoneAndLink = (async () => {
    if (zone !== undefined) await step(zone, () => arm.put(zone.id, apiVersions.privateDns, { location: "global", tags: zone.tags ?? {} }, privateDnsZone).then(() => undefined));

    if (link !== undefined) await step(link, () => arm.put(link.id, apiVersions.privateDns, linkBody(link), virtualNetworkLink).then(() => undefined));
  })();

  // Awaited below, after the endpoint's own step or with it.
  zoneAndLink.catch(() => undefined);

  const zoneGroupId = `${endpoint.id}/privateDnsZoneGroups/${zoneGroupName}`;
  const writeZoneGroup = () => arm.put(zoneGroupId, apiVersions.virtualNetwork, zoneGroupBody(endpoint), z.unknown()).then(() => undefined);

  await step(endpoint, async () => {
    await arm.put(endpoint.id, apiVersions.virtualNetwork, endpointBody(endpoint, `azine ${plan.app}`), privateEndpoint);
    await zoneAndLink;
    await writeZoneGroup();
  });

  await zoneAndLink;

  // A kept endpoint whose zone group is gone or names another zone (an earlier deploy stopped before writing it, or the zone was remade) gets it again: without it Azure writes no records.
  if (endpoint.action === "keep") {
    const group = await arm.get(zoneGroupId, apiVersions.virtualNetwork, privateDnsZoneGroup);
    const named = group?.properties?.privateDnsZoneConfigs?.some((config) => config.properties?.privateDnsZoneId !== undefined && endpoint.endpoint !== undefined && sameId(config.properties.privateDnsZoneId, endpoint.endpoint.zone)) ?? false;

    if (!named) await writeZoneGroup();
  }
}

/**
 * The image of a deploy to a private registry: reused when one of the
 * Container App's revisions, current or inactive (a rollback by
 * redeploying older code), ran this image key from the private registry,
 * which can't be read from outside its network (staging is never trusted
 * for reuse); otherwise built and pushed to the staging registry,
 * imported by digest, and deleted from staging, whether the import went
 * through or failed; a failed delete is a notice. Production's import
 * overwrites a tag already there and pins the digest staging gave, so an
 * image a Preview's CI imported under that tag never runs; a Preview's
 * keeps the tag, which then runs by tag alone.
 */
async function privateImage(
  arm: ArmClient,
  applyRun: ApplyRun,
  at: { app: PlanItem; target: Target; registry: PlanItem; staging: PlanItem; loginServer: string; granted: boolean; mode: ImportMode },
  run: { halt: AbortSignal; notices: PlanNotice[]; logger: EngineDeps["logger"] },
): Promise<PushedImage> {
  const stagingServer = (await arm.get(at.staging.id, apiVersions.registry, registry))?.properties?.loginServer;

  if (stagingServer === undefined) throw new AzineError("AZURE_OPERATION_FAILED", `The staging registry ${at.staging.name} has no login server yet`, { retryable: true });

  const ran = at.app.action === "create" ? [] : await at.target.ranImages(arm, at.app.id, `${applyRun.cloud.registryImagePrefix(at.loginServer)}/`);
  const pushed = await applyRun.image({ kind: "staging", id: at.staging.id, loginServer: stagingServer, created: at.staging.action === "create", granted: at.granted, runsFrom: at.loginServer, ran }, run.halt);
  const { digest } = pushed;

  // Reused: a revision ran it from the private registry already, pinned by the digest it ran by, if any.
  if (digest === null) return { ...pushed, digest: ran.find((image) => image.repository === pushed.repository && image.tag === pushed.tag)?.digest ?? null };

  const staged = { id: at.staging.id, name: at.staging.name, loginServer: stagingServer };

  const outcome = await importImage(arm, { privateId: at.registry.id, stagingId: at.staging.id }, { repository: pushed.repository, digest, tag: pushed.tag }, at.mode).catch(async (error: Error) => {
    // Staging keeps no image it doesn't need: a failed import's goes too.
    await unstaged(applyRun, staged, { repository: pushed.repository, digest }, run);

    throw error;
  });

  run.logger.log("info", "image.imported", { registry: at.registry.name, image: `${pushed.repository}:${pushed.tag}`, digest, outcome });
  await unstaged(applyRun, staged, { repository: pushed.repository, digest }, run);

  // Copied: the tag holds the digest staging gave (production's import overwrites any other). A Preview's tag already there may hold another build of the same code (builds aren't byte for byte the same), and the private registry can't be asked from here: the tag alone.
  return outcome === "copied" ? pushed : { ...pushed, digest: null };
}

/** Deletes an image from the staging registry; a failure is a notice, never the deploy's end. */
async function unstaged(applyRun: ApplyRun, staging: { id: string; name: string; loginServer: string }, image: { repository: string; digest: string }, run: { notices: PlanNotice[]; logger: EngineDeps["logger"] }): Promise<void> {
  const { unstage } = applyRun;

  if (unstage === undefined) return;

  await unstage(staging, image).catch((error: Error) => {
    const shown = `${image.repository}@${image.digest}`;

    run.logger.log("warn", "image.unstage-failed", { registry: staging.name, image: shown, error: error.message });
    run.notices.push({
      kind: "staging-image-kept",
      message: `the image is still in the staging registry ${staging.name}, as deleting it failed (${error.message}); delete it with az acr repository delete --name ${staging.name} --image ${shown}`,
      registry: staging.name,
      image: shown,
    });
  });
}

/** The region the Environment is made in. */
function environmentRegion(plan: Plan, environment: PlanItem): string {
  return environment.location ?? plan.region.value;
}

/** Whether an item is sent as a whole resource, as when it is created: a new one, or an Owned one left Failed. */
function sentWhole(entry: PlanItem): boolean {
  return entry.action === "create" || entry.reason === failedReason;
}

/**
 * Creates the Environment from its body, or sends an Owned one left Failed
 * again. An Owned Environment that fails again and holds no Container App
 * is deleted and created once more. Either PUT is sent again while
 * Container Apps can't see the subnet of the VNet this deploy just made
 * (`sendThroughUnseenSubnet`).
 */
async function changeEnvironment(
  arm: ArmClient,
  plan: Plan,
  environment: PlanItem,
  whole: Json,
  sent: { deps: Pick<EngineDeps, "clock" | "logger">; run: Pick<ApplyRun, "cloud" | "signal" | "goesOn">; vnetJustMade: boolean },
): Promise<void> {
  const { subscription } = plan;

  const send = () =>
    sendThroughUnseenSubnet(sent.deps, sent.run, environment, sent.vnetJustMade, () => arm.put(environment.id, apiVersions.environment, whole, managedEnvironment).then(() => undefined)).catch(async (error: Error) => {
      throw await inGroupRefusedWords(arm, environment, environmentRegion(plan, environment), await inGroupTakenWords(environment, environmentRegion(plan, environment), error));
    });

  const left = sent.run.goesOn === true ? await leftByStopped(arm, environment) : null;

  if (left === "made") return;

  if (environment.reason !== failedReason && left !== "failed") {
    await send();

    return;
  }

  await send().catch(async (error: Error) => {
    if (!(error instanceof AzineError) || error.code !== "AZURE_OPERATION_FAILED" || error.retryable) throw error;

    // Only an Environment that failed again: Azure accepted the PUT and its provisioning ended Failed. A refused request (4xx) is passed on as it is.
    const refused = refusedStatus.safeParse(error.details).data?.status;

    if (refused !== undefined && refused >= 400) throw error;

    const inside = await environmentHolds(arm, subscription, environment.id);

    if (inside.length > 0) {
      const extra: NonNullable<ConstructorParameters<typeof AzineError>[2]> = {
        next: { kind: "environment-failed", environment: environment.name },
        cause: error,
      };

      // Azure's code stays with the error.
      if (error.details !== undefined) extra.details = error.details;

      throw new AzineError("AZURE_OPERATION_FAILED", `${error.message}; ${environment.name} failed again, and azine won't delete it while it holds ${inside.map((entry) => entry.name).join(", ")}`, extra);
    }

    await arm.delete(environment.id, apiVersions.environment);
    await send();
  });
}

/** What became of the Environment a stopped deploy sent, once Azure is done with it; one that was made gets the tags given since. Null when it isn't there. */
async function leftByStopped(arm: ArmClient, environment: PlanItem): Promise<"made" | "failed" | null> {
  const found = await arm.ended(environment.id, apiVersions.environment, managedEnvironment);

  if (found === null) return null;

  if (found.properties?.provisioningState?.toLowerCase() !== "succeeded") return "failed";

  const added = tagChanges(found.tags ?? {}, environment.tags ?? {});

  if (Object.keys(added).length > 0) await mergeTags(arm, environment.id, added);

  return "made";
}

/**
 * A new Environment's body: standard (workload profiles), which Azure makes
 * Express unless asked, sending its logs to the Project's Log Analytics
 * workspace; with a VNet, in its Environment subnet, its ingress
 * external, and the resource group of its own parts named where Azure
 * would cut the name (`infrastructureGroup`).
 */
async function newEnvironmentBody(arm: ArmClient, environment: PlanItem, region: string, logs: PlanItem | undefined, vnet: PlanItem | undefined): Promise<Json> {
  if (logs === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan creates ${environment.name} without a Log Analytics workspace`);

  const found = await arm.get(logs.id, apiVersions.workspace, workspace);
  const customerId = found?.properties?.customerId;

  if (customerId === undefined) throw new AzineError("AZURE_OPERATION_FAILED", `Log Analytics workspace ${logs.name} has no workspace ID yet`, { retryable: true });

  const keys = await arm.post(`${logs.id}/sharedKeys`, apiVersions.sharedKeys, null, sharedKeys);
  const group = vnet === undefined ? null : await infrastructureGroup(environment.id, region);

  return itemBody(environment, {
    properties: {
      environmentMode: "WorkloadProfiles",
      appLogsConfiguration: { destination: "log-analytics", logAnalyticsConfiguration: { customerId, sharedKey: keys.primarySharedKey } },
      workloadProfiles: [{ name: "Consumption", workloadProfileType: "Consumption" }],
      // In the subnet someone else made (`--subnet`), else in the VNet azine made's Environment subnet.
      ...(vnet !== undefined && { vnetConfiguration: { infrastructureSubnetId: environment.subnet ?? `${vnet.id}/subnets/${environmentSubnetName}`, internal: false } }),
      ...(group?.custom === true && { infrastructureResourceGroup: group.name }),
    },
  });
}

/** Gives the identity a role (AcrPull or Repository Reader on the registry, Reader on a Shared Environment); an assignment Azure already has under another name counts as done. */
async function grantRole(arm: ArmClient, subscription: string, assignment: PlanItem, role: string, identity: { id: string; properties: { principalId: string } }): Promise<void> {
  await putGrant(arm, assignment, {
    roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${role}`,
    principalId: identity.properties.principalId,
    // Named so a just-created identity isn't looked up before Entra has replicated it.
    principalType: "ServicePrincipal",
    // Which identity holds it, for a login that can't list that identity's group (resourceUsers).
    description: identity.id,
    ...conditionOf(assignment),
  }, nameOf(identity.id));
}

