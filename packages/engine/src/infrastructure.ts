import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { AzineError, whenRefused } from "./errors.ts";
import {
  containerApp,
  containerAppJob,
  expressReason,
  geoRegion,
  groupIdOf,
  groupNameOf,
  groupOf,
  isExpressEnvironment,
  location,
  managedEnvironment,
  nameOf,
  provider,
  registry,
  resourceGroup,
  roleAssignment,
  sameId,
  subscriptionOf,
  userAssignedIdentity,
  virtualNetwork,
  vnetOfSubnet,
  workspace,
} from "./arm/resources.ts";
import { jobPlanSchema } from "./job-spec.ts";
import { isJob } from "./app-object.ts";
import { targetNames } from "./target-names.ts";
import { isAppResource, kindAccessOf, sharesKind, targetOf } from "./target.ts";
import { approvalNotices, planEndpoint, registryZoneName } from "./endpoints.ts";
import { isPrivateRegistry, ownStagingRegistryName, stagedFor, stagingRegistryName } from "./import.ts";
import { borrowedFunctionsVnetId, noVnet, planFunctionsNetwork, planNetwork, readBorrowedVnet, readsEveryNetwork, vnetIds } from "./network.ts";
import { checkEnvironmentSubscription, environmentIdOf, environmentIdParts, regionKey, registryIdParts, shortHash, stableGuid } from "./names.ts";
import { imageRepository, productionStage, projectRepositories, pushRepositories, stageSettings } from "./stage.ts";
import { conditionPrefixes, conditionText, grantCondition, grantId, isAbacRegistry, listGrant, registryByIdNotFound, pullGrant, pushGrant } from "./registry-access.ts";
import { builtInRole, pullRoles } from "./roles.ts";
import { plannedAddressSchema } from "./planned-addresses.ts";
import { envHolderId, holderEnvironmentId, holderRead, previewValues, readHolder } from "./env-holder.ts";
import { readDeployedValues } from "./env-apply.ts";
import { projectTagsSchema, tagItems } from "./project-tags.ts";
import { assignmentKinds, azineTagsOf, diffPlan, withRecreated, madeForProject, ownershipOf, projectTags, sharedInputs, fingerprintTagged, withFingerprint, withScheduleMark } from "./plan.ts";
import { appliedValues, fingerprintOf, isFingerprintKind } from "./fingerprint.ts";
import { withInternal } from "./internal-app.ts";
import { withSignInKeysMark } from "./sign-in-keys.ts";
import { driftHashes, settingsWithDrift } from "./drift.ts";
import { checkBroughtSubnet, deleteSubnet, isSubnetId, notASubnet, readBroughtSubnet } from "./subnets.ts";
import { assignmentsAt } from "./tag-policies.ts";
import { providerNotRegistered } from "./providers.ts";
import { refuseTasksOffer, subscriptionOffer } from "./remote-build.ts";
import { buildTools, buildToolsItem } from "./build-tools.ts";
import { functionsProviders, planFunctionApp, readProductionFunctionApp } from "./functions.ts";
import { assignmentScope } from "./role-refusal.ts";
import { allows, assignmentFound, assignReasons, checkNeeded, checkRights, deployRights, heldAssignment, joinAction, RightsCheck, rightsAt, vnetJoinAction, zoneJoinAction } from "./rights.ts";

import { locationPolicies } from "./arm/client.ts";
import { appIdentityChoice, previewIdentityChoice, previewResourceName, workspaceChoice } from "./resource-names.ts";
import { listedIn, settledId, settledIdentity } from "./settled-names.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ContainerApp, ManagedEnvironment, Registry, ResourceGroup, Workspace } from "./arm/resources.ts";
import type { ProjectTags } from "./project-tags.ts";
import type { AppIdentity, Plan, PlanInput, PlanItem, PlanNotice, RegionChoice, ResourceKind, Tags } from "./plan.ts";
import type { PlannedNetwork } from "./network.ts";
import type { Join } from "./rights.ts";
import type { BuildTool } from "./build-tools.ts";
import type { SubscriptionOffer } from "./remote-build.ts";
import type { NamedApp, Naming } from "./resource-names.ts";
import type { PreviewStage } from "./stage.ts";
import type { DeployedApp } from "./env-apply.ts";
import type { HeldWrite } from "./env-holder.ts";
import type { AssignmentsRead } from "./tag-policies.ts";
import type { NextStep } from "./next-step.ts";

/**
 * How a deploy's Plan is made beyond its choices. `remoteBuild`: the image
 * is built in Azure: the subscription's offer is checked for ACR Tasks, the
 * Plan copies the build tools the run's registry lacks (`missingTools`,
 * which reads an existing registry's own API), and the rights check asks
 * for the Tasks actions there.
 */
export type PlanOptions = {
  remoteBuild?: { missingTools: (registry: { id: string; exists: boolean }) => Promise<BuildTool["name"][]> };
  /**
   * A workspace Function App's folder built in Azure (with `remoteBuild`):
   * its Plan holds the Project's registry, a private one's staging registry
   * and the build tools, as a Container App's built in Azure does.
   */
  registryBuild?: true;
  /** Called with the policy assignments the Plan read for its regions, for `requiredTags` to read them no second time. */
  onAssignments?: (read: AssignmentsRead) => void;
};

/** What runs in an Environment, by `environmentId` (either name ARM gives it). */
export function runningIn<T extends { properties?: { environmentId?: string | null | undefined; managedEnvironmentId?: string | null | undefined } | undefined }>(entries: T[], environmentId: string): T[] {
  return entries.filter(({ properties }) => (properties?.environmentId ?? properties?.managedEnvironmentId ?? "").toLowerCase() === environmentId.toLowerCase());
}

/**
 * Everything that runs in an Environment: its Container Apps and its
 * Container Apps Jobs, from anyone, less those going with a group Azure is
 * deleting (`withoutGoing`). An Environment holding any of them is never
 * deleted.
 */
export async function environmentHolds(arm: ArmClient, subscription: string, environmentId: string, known: KnownGroups = {}): Promise<{ id: string; name: string }[]> {
  const [apps, jobs] = await Promise.all([
    arm.list(`/subscriptions/${subscription}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp),
    arm.list(`/subscriptions/${subscription}/providers/Microsoft.App/jobs`, apiVersions.job, containerAppJob),
  ]);

  return withoutGoing(arm, [...runningIn(apps, environmentId), ...runningIn(jobs, environmentId)].map(({ id, name }) => ({ id, name })), known);
}

/** Resource groups a caller has read already, by ID: those `staying` (not being deleted, or gone) and those Azure is `deleting`. Neither is read again. */
type KnownGroups = { staying?: string[]; deleting?: string[] };

/**
 * `resources` less those in a resource group Azure is deleting: they go
 * with it, though until it is gone Azure still reads them and its lists
 * still name them (observed 2026-12-01: a Container App's GET `200
 * Succeeded`; the subscription's Container Apps and registries lists). So
 * nothing in one keeps a shared registry or Environment in use.
 *
 * One read of each group they are in, none for an empty list, and none of
 * the `known` groups. A group the login can't read counts as staying, as
 * does one gone: a delete is for good, so only `Deleting` lets one go.
 */
export async function withoutGoing<T extends { id: string }>(arm: ArmClient, resources: T[], known: KnownGroups = {}): Promise<T[]> {
  const deleting = known.deleting ?? [];
  const isKnown = (group: string) => [...(known.staying ?? []), ...deleting].some((entry) => sameId(entry, group));
  const groups = [...new Set(resources.map(({ id }) => groupOf(id).toLowerCase()))].filter((group) => !isKnown(group));

  const read = await Promise.all(
    groups.map(async (group) => {
      const found = await whenRefused(arm.get(group, apiVersions.resourceGroup, resourceGroup), "unreadable" as const);

      return found !== null && found !== "unreadable" && isDeletingGroup(found) ? [group] : [];
    }),
  );

  const going = [...read.flat(), ...deleting];

  return resources.filter(({ id }) => !going.some((group) => sameId(group, groupOf(id))));
}

/** The api-version azine sends for each kind of resource it creates, deletes or retags that no one Target alone makes. */
const kindApiVersions: Partial<Record<ResourceKind, string>> = {
  provider: apiVersions.provider,
  "resource-group": apiVersions.resourceGroup,
  "virtual-network": apiVersions.virtualNetwork,
  subnet: apiVersions.virtualNetwork,
  "log-analytics": apiVersions.workspace,
  environment: apiVersions.environment,
  registry: apiVersions.registry,
  "staging-registry": apiVersions.registry,
  "private-endpoint": apiVersions.virtualNetwork,
  "dns-zone": apiVersions.privateDns,
  "dns-zone-link": apiVersions.privateDns,
  identity: apiVersions.identity,
  "pull-grant": apiVersions.roleAssignment,
  "push-grant": apiVersions.roleAssignment,
  "list-grant": apiVersions.roleAssignment,
  reader: apiVersions.roleAssignment,
  // Imported into a registry: the registry's own version (build-tools.ts).
  "build-tools": apiVersions.registry,
  // A Container Apps job's (env-holder.ts); deleted by `destroy`.
  "env-holder": apiVersions.job,
  // The env holder's own Environment in a Project whose Apps all run on Functions.
  "holder-environment": apiVersions.environment,
};

/** The action that creates or updates a resource of a kind one Target alone makes, as that Target says (its `kindAccess`), for `deployRights`. */
function targetWrite(kind: ResourceKind): string | undefined {
  return kindAccessOf(kind)?.write;
}

/** The api-version for a resource of `kind`: the shared table's, or the one Target making it says (its `kindAccess`). */
export function apiVersionOf(kind: ResourceKind): string {
  const version = kindApiVersions[kind] ?? kindAccessOf(kind)?.apiVersion;

  if (version === undefined) throw new AzineError("INTERNAL_ERROR", `No api-version for a resource of kind ${kind}`);

  return version;
}

/**
 * Deletes the resource of `kind` at `id`; one already gone counts as
 * deleted. A role assignment's delete that finds none is `204` for most
 * logins (Learn, "Role Assignments - Delete"), but `403
 * AuthorizationFailed` for one whose Owner or User Access Administrator
 * carries a condition on role assignment deletes, Learn's "delegate with
 * conditions" (real Azure, 2026-11-16). So a refused AcrPull or Reader
 * delete is read again: gone (`404`) is deleted, as after a destroy cut
 * short once Azure took the delete; still there, the refusal stands. Gone with its scope (a registry deleted since the
 * destroy read its assignments) it is `"scope-gone"`: Azure refuses that
 * delete with `403 AuthorizationFailed` even for an Owner, and the
 * assignment and its scope read `404` (observed 2026-11-30).
 */
export async function deleteResource(arm: ArmClient, kind: ResourceKind, id: string): Promise<Deleted> {
  const apiVersion = apiVersionOf(kind);

  if (kind === "subnet") {
    await deleteSubnet(arm, id);

    return "deleted";
  }

  try {
    await arm.delete(id, apiVersion);

    return "deleted";
  } catch (error) {
    if (!assignmentKinds.has(kind) || !(error instanceof AzineError) || error.code !== "PERMISSION_DENIED") throw error;

    // A read that fails too leaves Azure's refusal of the delete to say what happened.
    const still = await arm.get(id, apiVersion, roleAssignment).catch(() => "unread" as const);

    if (still !== null) throw error;

    return (await scopeGone(arm, id)) ? "scope-gone" : "deleted";
  }
}

/** How a delete ended: done (or found done), or a role assignment found gone with the scope it was under. */
export type Deleted = "deleted" | "scope-gone";

/** The api-version to read a role assignment's scope with, by the scope's type: those azine's assignments are under. */
const scopeApiVersions: [RegExp, string][] = [
  [/\/providers\/Microsoft\.ContainerRegistry\/registries\/[^/]+$/i, apiVersions.registry],
  [/\/providers\/Microsoft\.App\/managedEnvironments\/[^/]+$/i, apiVersions.environment],
  [/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+$/i, apiVersions.resourceGroup],
];

/** Whether the scope the role assignment `id` is under answers 404; one azine can't read, or reads otherwise, is not gone. */
async function scopeGone(arm: ArmClient, id: string): Promise<boolean> {
  const scope = id.split(/\/providers\/Microsoft\.Authorization\/roleAssignments\//i)[0] ?? "";
  const apiVersion = scopeApiVersions.find(([pattern]) => pattern.test(scope))?.[1];

  if (apiVersion === undefined) return false;

  return (await arm.get(scope, apiVersion, z.looseObject({})).catch(() => "unread" as const)) === null;
}

/** The resource providers a Container Apps deploy needs registered. */
export const providerNamespaces = ["Microsoft.App", "Microsoft.OperationalInsights", "Microsoft.ContainerRegistry", "Microsoft.ManagedIdentity"] as const;


/** A choice whose resource someone else made, as `azine.json` remembers it. */
const pickedAsExisting = z.enum(["resourceGroup", "environment", "registry", "subnet"]);

type PickedAsExisting = z.infer<typeof pickedAsExisting>;

/** The answers a deploy plans with; the region's are candidates in order, the first that fits wins. */
export const infrastructureChoicesSchema = z.object({
  subscription: z.string(),
  resourceGroup: z.string(),
  environment: z.string(),
  registry: z.string(),
  region: z.object({
    /** `--region`, the Link's, or the one picked at a terminal: used as given. */
    given: z.object({ value: z.string(), source: z.enum(["flag", "link", "picked"]) }).exactOptional(),
    lastUsed: z.string().exactOptional(),
    /** The region nearest the user's time zone. */
    timeZone: z.string().exactOptional(),
  }),
  /** The Target the App runs on, as `azine.json` or its Route says; the default when absent. */
  target: z.enum(targetNames).exactOptional(),
  /** Some App of the deploy runs on Azure Functions: its regions are those where Flex Consumption runs too, whichever App is planned. Absent: Container Apps' regions. */
  withFunctions: z.literal(true).exactOptional(),
  /** A job's schedule or trigger and its command: the App is a Container Apps Job, on the Container Apps Target. Absent for an App that serves. */
  job: jobPlanSchema.exactOptional(),
  /** The sizing azine.json holds for the App, which the Plan compares with what Azure has on every deploy. Absent: none held. */
  settings: z
    .object({
      minReplicas: z.number().exactOptional(),
      maxReplicas: z.number().exactOptional(),
      cpu: z.number().exactOptional(),
      memory: z.string().exactOptional(),
      maxInstances: z.number().exactOptional(),
      instanceMemory: z.number().exactOptional(),
    })
    .exactOptional(),
  /** The App's keys that stand for another App's address, as the deploy settled them against its env. */
  addresses: z.array(plannedAddressSchema).exactOptional(),
  /** Who deploys where, the Drift decision's column: `machine` for a person's production deploy off CI, `ci` for CI's, `preview` for any Preview's. Absent: no drift settled, `azine.json` applies. */
  drift: z.enum(["machine", "ci", "preview"]).exactOptional(),
  /** The App gets no public address: only its Environment's other Apps reach it. */
  internal: z.literal(true).exactOptional(),
  /** The App is an ASP.NET Core one on .NET 8 or later, whose sign-in keys Azure keeps (sign-in-keys.ts). */
  keepsKeys: z.literal(true).exactOptional(),
  /** The port the App's build serves on, as detected before the Plan: what its forced target port and probes follow. Absent: not compared. */
  port: z.number().exactOptional(),
  /** The Container App's name from `azine.json`, once a deploy named it. */
  containerApp: z.string().exactOptional(),
  /** The image key (source hash and env hash) this deploy runs, when it is known before the Plan: the Container App changes only for another. */
  imageTag: z.string().exactOptional(),
  /** Which of the resource group, Environment and registry were picked as existing when the Project was linked: never recreated once gone. */
  existing: z.array(pickedAsExisting).readonly().exactOptional(),
  /**
   * `vnet`: a new Environment goes into a VNet azine makes; `default`:
   * Azure's default network. Absent: nothing asked, so an existing
   * Environment decides and a new one is on the default network.
   */
  network: z.enum(["vnet", "default"]).exactOptional(),
  /** The network `azine.json` names, when it differs from `network` (`--network vnet` over a Link that says `default`): refused, as the Project would change shape. */
  linkedNetwork: z.enum(["vnet", "default"]).exactOptional(),
  /** The VNet's range as given (`--address-range`, `azine.json`'s `addressRange`): used as given, an overlap only warned of. */
  addressRange: z.string().exactOptional(),
  /** Ranges declared taken (`--taken-range`): networks azine can never see, such as on-premises ones. */
  takenRanges: z.array(z.string()).readonly().exactOptional(),
  /** `--private-registry`, or `azine.json`'s `registryPrivate`: a new registry is made private, with its staging registry. */
  privateRegistry: z.literal(true).exactOptional(),
  /** The staging registry's name as `azine.json` remembers it; else `<registry>stg`. */
  stagingRegistry: z.string().exactOptional(),
  /** `--subnet`, or `azine.json`'s `subnet`: the full ID of a subnet someone else made, which a new Environment goes into (its VNet Borrowed). */
  subnet: z.string().exactOptional(),
  /** `--endpoint-subnet`, or `azine.json`'s `endpointSubnet`: where the endpoints go in that VNet. */
  endpointSubnet: z.string().exactOptional(),
  /** `--functions-subnet`, or `azine.json`'s `functionsSubnet`: the Function Apps' subnet in a VNet someone else made. */
  functionsSubnet: z.string().exactOptional(),
  /** `--dns-zone`, or `azine.json`'s `dnsZones`: zone IDs by zone name, used as they are. */
  dnsZones: z.record(z.string(), z.string()).exactOptional(),
  /** The Project's Function Apps, by name: what a notice names when an existing Environment is outside their VNet. */
  functionApps: z.array(z.string()).readonly().exactOptional(),
  /** A Preview deploy's production: its resource group, and its Function Apps by the Link's names, App by App, which a Function App Preview follows. */
  production: z.object({ resourceGroup: z.string(), apps: z.record(z.string(), z.string()).exactOptional() }).exactOptional(),
  /** The Project's own tags, `azine.json`'s `tags`: on everything the Plan creates. */
  tags: projectTagsSchema.exactOptional(),
});

export type InfrastructureChoices = z.infer<typeof infrastructureChoicesSchema>;

/** Where each of the Project's resources lives, as the deploy's Plan and the destroy's name them. */
type ProjectResourceIds = {
  resourceGroup: string;
  environment: string;
  registry: string;
  identity: string;
  acrPull: string;
  /** The identity's Reader on the Environment, made only when another Project owns it. */
  reader: string;
};

/**
 * The IDs of the Project's identity and of its AcrPull and Reader
 * assignments, from where its resource group, Environment and
 * registry are (each by full ID): one derivation for deploy and destroy,
 * each name the one that holds in Azure.
 */
export async function projectResourceIds(arm: ArmClient, project: NamedApp, at: { resourceGroup: string; environment: string; registry: string; groupExists: boolean }): Promise<ProjectResourceIds> {
  const { naming, projectId } = project;

  const identity = await settledIdentity(arm, await appIdentityChoice(naming, project), { groupId: at.resourceGroup, projectId, exists: at.groupExists, given: { on: at.registry, roles: pullRoles } });

  return {
    resourceGroup: at.resourceGroup,
    environment: at.environment,
    registry: at.registry,
    identity,
    acrPull: `${at.registry}/providers/Microsoft.Authorization/roleAssignments/${await stableGuid(`${at.registry}|${identity}|${builtInRole.acrPull.id}`.toLowerCase())}`,
    reader: `${at.environment}/providers/Microsoft.Authorization/roleAssignments/${await stableGuid(`${at.environment}|${identity}|${builtInRole.reader.id}`.toLowerCase())}`,
  };
}

/** The ID of the Log Analytics workspace azine makes with the Project's Environment, in that one's group, by the name that holds there: asked for an Environment azine makes or made, as no other has one of azine's. */
export async function projectWorkspaceId(arm: ArmClient, project: NamedApp, at: { environment: string; groupExists: boolean }): Promise<string> {
  const idOf = (name: string) => `${groupOf(at.environment)}/providers/Microsoft.OperationalInsights/workspaces/${name}`;

  return settledId(arm, await workspaceChoice(project.naming, nameOf(at.environment)), { idOf, apiVersion: apiVersions.workspace, projectId: project.projectId, exists: at.groupExists });
}

/**
 * The workspace of the Project's own Environment, `found` as Azure has it
 * (null when it is gone). An Environment another Project handed over came
 * with the workspace named after that Project, so one that isn't there by
 * this Project's name is looked for in the Environment's group: this
 * Project's by its tag, the one the Environment sends its logs to first.
 */
export async function environmentWorkspaceId(arm: ArmClient, project: NamedApp, at: { environment: string; found: ManagedEnvironment | null; groupExists: boolean }): Promise<string> {
  const named = await projectWorkspaceId(arm, project, at);
  const sentTo = at.found?.properties?.appLogsConfiguration?.logAnalyticsConfiguration?.customerId ?? null;

  if (project.naming.older) return named;

  const own = (entry: Workspace) => madeForProject(entry.tags ?? {}, project.projectId);
  const sentHere = (entry: Workspace) => sentTo === null || entry.properties?.customerId === sentTo;
  const byName = await whenRefused(arm.get(named, apiVersions.workspace, workspace), null);

  if (byName !== null && own(byName) && sentHere(byName)) return named;

  const listed = (await listedIn(arm, `${groupOf(at.environment)}/providers/Microsoft.OperationalInsights/workspaces`, apiVersions.workspace, workspace)).filter(own);

  return (listed.find(sentHere) ?? (byName !== null && own(byName) ? byName : listed[0]))?.id ?? named;
}

/**
 * The App identity's right to pull: by the registry's mode, Repository
 * Reader on the Project's repositories or AcrPull (`pullGrant`), at azine's
 * ID for that role. Held at the registry or above it under any name; a
 * registry not made yet only at its group or above (`listAt`), when that is
 * the Project's and exists.
 */
export async function pullInput(
  arm: ArmClient,
  project: AppIdentity,
  at: { registry: string; abac: boolean; identity: string; principalId: string | null; listAt: string | null },
): Promise<PlanInput> {
  const grant = pullGrant(at.abac, project.projectId);
  const id = await grantId(at.registry, at.identity, grant);
  const held = at.principalId === null || at.listAt === null ? null : await heldAssignment(arm, at.registry, at.principalId, grant.role.id, id, at.listAt, projectRepositories(project.projectId));

  return { kind: "pull-grant", id: held?.id ?? id, name: grant.role.name, wanted: true, existing: assignmentFound(held, id), ...(grant.condition !== null && { grant: { role: grant.role.id, condition: conditionText(grant.condition) } }) };
}

/**
 * The login's rights where the image goes: in a registry in ABAC mode,
 * where the login's Owner pushes nothing (observed), Repository Contributor
 * on the Project's repositories reading the build tools too, and the
 * Catalog Lister beside it, given before the build. None in a classic
 * registry, or when the login's token names no object ID.
 * The push is held when the login has a repository write role whose
 * condition reaches the repository it pushes to: a CI identity's own grant
 * counts. The login holds one push grant per registry (observed), so one
 * azine made for another Project gains this Project's prefix: an update.
 */
export async function pushInput(arm: ArmClient, project: AppIdentity, at: { registry: string; abac: boolean; exists: boolean; groupListAt?: string | null }): Promise<PlanInput[]> {
  if (!at.abac) return [];

  const login = (await arm.login())?.objectId ?? null;

  if (login === null) return [];

  const prefix = projectRepositories(project.projectId);
  const pushId = await grantId(at.registry, login, pushGrant(prefix));
  const listId = await grantId(at.registry, login, listGrant);

  // A registry still to make: grants a platform team made on its group beforehand count (infrastructure/made-beforehand).
  const listAt = at.exists ? at.registry : (at.groupListAt ?? null);

  const [pushHeld, listHeld] =
    listAt === null
      ? [null, null]
      : await Promise.all([
          heldAssignment(arm, at.registry, login, [builtInRole.repositoryWriter.id, builtInRole.repositoryContributor.id], pushId, listAt, imageRepository(project.projectId, project.stage, project.app)),
          heldAssignment(arm, at.registry, login, builtInRole.catalogLister.id, listId, listAt),
        ]);

  // azine's own push grant, made for other Projects: rewritten to add this one's prefix.
  const other = at.exists && pushHeld === null ? await arm.get(pushId, apiVersions.roleAssignment, roleAssignment) : null;
  const others = other === null ? [] : (conditionPrefixes(other.properties.condition) ?? []);
  const push = pushGrant(...others, prefix);
  const pushFound = other === null ? assignmentFound(pushHeld, pushId) : { tags: {} };

  return [
    { kind: "push-grant", id: pushHeld?.id ?? pushId, name: push.role.name, wanted: true, existing: pushFound, ...(other !== null && { change: `adds ${prefix}` }), grant: { role: push.role.id, condition: grantCondition(push) ?? "", principal: login } },
    { kind: "list-grant", id: listHeld?.id ?? listId, name: listGrant.role.name, wanted: true, existing: assignmentFound(listHeld, listId), grant: { role: listGrant.role.id, principal: login } },
  ];
}

/**
 * Where the login pushes through a private registry's staging registry, and
 * its mode: ABAC when it is in that mode, and when it isn't there or the
 * login can't read it (`found` null), since azine makes staging registries
 * in ABAC mode and a mode it can't read has nothing else to go by.
 */
function pushedVia(staging: PlannedStaging) {
  return { registry: staging.input.id, abac: staging.found === null || isAbacRegistry(staging.found), exists: staging.found !== null };
}

/** A private registry and its staging registry as the Plan's rights check reads them (`deployRights`). */
function privateScopes(registryId: string, exists: boolean, staging: PlannedStaging) {
  const via = pushedVia(staging);

  return { privateRegistry: { id: registryId, exists, staging: { id: via.registry, exists: via.exists, abac: via.abac } } };
}

/** The region when nothing else decides one. */
export const fallbackRegion = "eastus";

const regionList = z.array(z.string());

/**
 * The regions the "Allowed locations" policy assignments binding the
 * deploy allow, null when none restricts them, or "unreadable" when the
 * login can't read them (Azure's refusal of a write then says so instead).
 * Read at the deploy's resource group when it exists, else at the
 * subscription (`assignmentsAt`). A login with a role on one group only reads the
 * subscription's own assignments at its group, and gets an empty list at
 * the subscription rather than a refusal (observed 2026-11-08): an empty list where
 * the login can't read assignments is "unreadable", not "none".
 */
async function allowedRegions(arm: ArmClient, subscription: string, group: string | null, onAssignments?: PlanOptions["onAssignments"]): Promise<Set<string> | null | "unreadable"> {
  const read = await assignmentsAt(arm, subscription, group);
  const { scope, assignments } = read;

  onAssignments?.(read);

  if (assignments === "unreadable") return "unreadable";

  if (assignments.length === 0) {
    const granted = await rightsAt(arm, scope);

    if (granted !== null && !allows(granted, "Microsoft.Authorization/policyAssignments/read")) return "unreadable";
  }

  let allowed: Set<string> | null = null;

  for (const assignment of assignments) {
    const { policyDefinitionId, enforcementMode, parameters } = assignment.properties;

    if (enforcementMode === "DoNotEnforce" || !locationPolicies.some((id) => policyDefinitionId.toLowerCase().endsWith(id))) continue;

    const listed = regionList.safeParse(parameters?.listOfAllowedLocations?.value);
    const regions = (listed.success ? listed.data : []).map(regionKey);

    allowed = new Set(allowed === null ? regions : regions.filter((name) => allowed?.has(name)));
  }

  return allowed;
}


/** The resource IDs of the Project's infrastructure for these choices; an existing registry is wherever it is. */
function infrastructureIds(arm: ArmClient, project: NamedApp, choices: InfrastructureChoices, registryId: string | null, groupExists: boolean): Promise<ProjectResourceIds> {
  const group = `/subscriptions/${choices.subscription}/resourceGroups/${choices.resourceGroup}`;

  return projectResourceIds(arm, project, {
    groupExists,
    resourceGroup: group,
    environment: environmentIdOf(choices.subscription, choices.resourceGroup, choices.environment),
    registry: registryId ?? `${group}/providers/Microsoft.ContainerRegistry/registries/${choices.registry}`,
  });
}

/**
 * `Promise.all`, except that a failure is the first failing read in the
 * order given rather than the first to arrive, so a login refused every
 * read gets the same error each time.
 */
async function allInOrder<T extends readonly unknown[] | []>(reads: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  await Promise.allSettled(reads);

  // Every read has settled: Promise.all now rejects with the first rejected one in order.
  return Promise.all(reads);
}

/**
 * The subscription's offer, as `GET /subscriptions/<id>` answers it; null
 * when the login may not read it. What the Plan's check refuses a build in
 * Azure by, and what greys `In Azure` out before it is chosen.
 */
export function readSubscriptionOffer(arm: ArmClient, subscription: string): Promise<SubscriptionOffer | null> {
  return whenRefused(arm.get(`/subscriptions/${subscription}`, apiVersions.subscription, subscriptionOffer), null);
}

/**
 * Adds to `items` the build tools' row for what the registry a build in
 * Azure runs in lacks (a private registry's staging registry, else the
 * registry), right after that registry, none when it lacks none; returns
 * that registry as the Plan's rights check reads it (`deployRights`), none
 * without a build in Azure. An existing registry's Tasks rights are read
 * first (`RightsCheck.lacksTasks`, its read kept for the Plan's check),
 * then its own API is asked which tools it holds, unless the login lacks
 * them or can't read it before the Plan's push grant.
 */
async function addBuildToolsRow(rights: RightsCheck, items: PlanItem[], remoteBuild: PlanOptions["remoteBuild"]): Promise<{ remoteBuild?: { id: string; exists: boolean; importsTools: boolean } }> {
  const runsIn = remoteBuild === undefined ? undefined : (items.find((entry) => entry.kind === "staging-registry") ?? items.find((entry) => entry.kind === "registry"));

  if (remoteBuild === undefined || runsIn === undefined) return {};

  const runsInAt = { id: runsIn.id, exists: runsIn.action !== "create" };

  // A login lacking the Tasks actions there is refused by the Plan's check, listing every right it lacks; the lookup, which in ABAC mode
  // would refuse it 401 first, isn't asked, and the row copies every tool. On a registry already holding them, the
  // refusal then asks for importImage the deploy wouldn't use: an over-ask, never an under-ask.
  const tasksLacking = runsInAt.exists && (await rights.lacksTasks(runsInAt.id));

  // A login whose push grant there the Plan still makes, in ABAC mode, can't read the registry yet: Azure answers its lookup 401 (observed).
  // The row copies every tool instead, a copy of a tool already there counting as copied (importBuildTools), and the build waits out the grant.
  const tools = buildToolsItem(runsIn, tasksLacking || pushGrantToMake(items, runsIn.id) ? buildTools.map((tool) => tool.name) : await remoteBuild.missingTools(runsInAt));

  if (tools !== null) items.splice(items.indexOf(runsIn) + 1, 0, tools);

  return { remoteBuild: { ...runsInAt, importsTools: tools !== null } };
}

/**
 * Whether the Plan gives the login its push grant (ABAC mode alone has one)
 * on the registry `registryId`, which it holds none of yet. Only a grant
 * to create counts: one widened to this Project (`update`) is a grant the
 * login already holds for another Project's repositories, whose condition
 * reads the build tools' prefix too (`contributorCondition`), so the build
 * tools' lookup is answered and asked.
 */
function pushGrantToMake(items: readonly PlanItem[], registryId: string): boolean {
  return items.some((entry) => entry.kind === "push-grant" && entry.action === "create" && sameId(assignmentScope(entry.id), registryId));
}

/**
 * Reads what exists and returns the deploy's Plan: providers to register,
 * then the resource group, Log Analytics, the Environment, the registry,
 * the identity and its AcrPull, and the App's own resource, which the
 * Plan writes with the Fingerprint of what it applies (`h=`). Refuses
 * before any write when a provider can't be registered or the region
 * isn't allowed.
 */
export async function planInfrastructure(arm: ArmClient, project: NamedApp, choices: InfrastructureChoices, options: PlanOptions = {}): Promise<Plan> {
  const plan = await fingerprinted(await planStage(arm, project, choices, options), project, choices);

  return { ...plan, items: tagItems(plan.items.map((item) => withSignInKeysMark(withInternal(item, choices.internal === true))), choices.tags, project.stage.kind) };
}

/**
 * The Plan with the Fingerprint of the values the Stage applies on each
 * App resource it writes (created or updated): a Preview's `minReplicas`
 * hashed as the 0 it is written with (`stageSettings`). One the Plan
 * keeps isn't written, so its tags stay as Azure has them.
 */
async function fingerprinted(plan: Plan, project: AppIdentity, choices: InfrastructureChoices): Promise<Plan> {
  const items = await Promise.all(
    plan.items.map(async (entry) => {
      if (!isFingerprintKind(entry.kind) || entry.tags === undefined || entry.action === "keep") return entry;

      // A value taken from Azure is hashed as Azure has it; a kept one keeps the tag's hash (drift.ts).
      const applied = { settings: settingsWithDrift(stageSettings(project.stage, choices.settings), entry.drift), job: entry.job ?? choices.job };
      const hashes = driftHashes(entry.kind, await fingerprintOf(entry.kind, appliedValues(entry.kind, applied)), fingerprintTagged(entry.tags, entry.kind), entry.drift);

      return { ...entry, tags: withFingerprint(entry.tags, hashes) };
    }),
  );

  return { ...plan, items };
}

/** The deploy's Plan for the Stage, before its App resources get their Fingerprint. */
async function planStage(arm: ArmClient, project: NamedApp, choices: InfrastructureChoices, options: PlanOptions): Promise<Plan> {
  checkNetworkChoices(choices);

  // A Function App needs no Environment, Log Analytics or registry.
  if (project.stage.kind === "preview") return planPreviewInfrastructure(arm, { ...project, stage: project.stage }, choices, options);

  if (!sharesKind(targetOf(choices), "environment")) return planFunctionsInfrastructure(arm, project, choices, options);

  const subscription = `/subscriptions/${choices.subscription}`;
  const group = `${subscription}/resourceGroups/${choices.resourceGroup}`;

  // A VNet needs Microsoft.Network; an existing Environment's VNet is there already.
  const namespaces = choices.network === "vnet" ? [...providerNamespaces, "Microsoft.Network"] : providerNamespaces;

  const [providers, regions, existingGroup, registries, offer] = await allInOrder([
    allInOrder(namespaces.map(async (namespace) => ({ namespace, found: await arm.get(`${subscription}/providers/${namespace}`, apiVersions.provider, provider) }))),
    regionsOf(arm, choices.subscription, choices.resourceGroup, choices.withFunctions === true, options.onAssignments),
    readGroup(arm, choices.subscription, choices.resourceGroup),
    arm.list(`${subscription}/providers/Microsoft.ContainerRegistry/registries`, apiVersions.registry, registry),
    // A build in Azure: the offer the subscription is on, which may refuse ACR Tasks. Unreadable, Azure's refusal at scheduleRun says instead.
    options.remoteBuild === undefined ? Promise.resolve(null) : readSubscriptionOffer(arm, choices.subscription),
  ]);

  // Before anything else is read or written: a student's one Environment isn't spent on a deploy that can't build.
  refuseTasksOffer(offer);

  refuseDeletingGroup(existingGroup);

  // Every other group the Plan writes in or depends on, read once each where its resource ID says it is.
  const otherGroups = groupStates(arm, group);

  // A registry named by ID: its group before the registry, which may read as gone already.
  if (registryIdParts(choices.registry) !== null) await otherGroups.refuse(choices.registry, { holds: `the registry ${nameOf(choices.registry)}`, instead: "registry" });

  const existingRegistry = await findRegistry(arm, choices, registries);
  const ids = await infrastructureIds(arm, project, choices, existingRegistry?.id ?? null, existingGroup !== null);
  // Nothing exists inside a resource group that doesn't.
  const inGroup = <T>(read: () => Promise<T | null>) => (existingGroup === null ? Promise.resolve(null) : read());

  // An Environment named by its ID is wherever it is, read whether or not the Project's group exists yet.
  const environmentById = environmentIdParts(choices.environment) !== null;
  const environmentName = nameOf(ids.environment);

  const [environment, identity] = await Promise.all([
    environmentById ? arm.get(ids.environment, apiVersions.environment, managedEnvironment) : inGroup(() => arm.get(ids.environment, apiVersions.environment, managedEnvironment)),
    inGroup(() => arm.get(ids.identity, apiVersions.identity, userAssignedIdentity)),
  ]);

  if (environmentById && environment === null) throw environmentByIdNotFound(choices.environment);

  // Another Project's Environment: the identity's Reader on it records that this Project uses it. An Owned one needs none, its tag says so.
  const sharedEnvironment = environment !== null && ownershipOf(project, "environment", environment.tags ?? {}) === "shared";

  // A registry azine makes starts in ABAC mode; one there is in whichever mode Azure answers.
  const registryAbac = existingRegistry === null || isAbacRegistry(existingRegistry);

  const workspaceAt = { environment: ids.environment, groupExists: existingGroup !== null };
  const workspaceId = environment === null ? await projectWorkspaceId(arm, project, workspaceAt) : provisioningFailed(environment) ? await environmentWorkspaceId(arm, project, { ...workspaceAt, found: environment }) : null;

  const [logs, acrPull, reader] = await Promise.all([
    workspaceId === null ? Promise.resolve(null) : inGroup(() => arm.get(workspaceId, apiVersions.workspace, workspace)),
    pullInput(arm, project, {
      registry: ids.registry,
      abac: registryAbac,
      identity: ids.identity,
      principalId: identity?.properties.principalId ?? null,
      listAt: existingRegistry !== null ? existingRegistry.id : existingGroup !== null && sameId(groupOf(ids.registry), group) ? group : null,
    }),
    !sharedEnvironment || identity === null ? Promise.resolve(null) : heldAssignment(arm, ids.environment, identity.properties.principalId, builtInRole.reader.id, ids.reader),
  ]);

  checkPickedStillExist(choices, { group: existingGroup, environment, registry: existingRegistry });

  refuseStagingRegistry(registries, existingRegistry);

  if (environment !== null && isExpressEnvironment(environment)) {
    throw new AzineError(
      "ENVIRONMENT_EXPRESS",
      `Environment ${environmentName} is an Express Environment, which azine doesn't deploy to: ${expressReason}`,
      { details: { environment: environmentName } },
    );
  }

  // An Owned Environment left Failed is sent again whole, so it needs its Log Analytics workspace as a new one does.
  const environmentSentWhole = environment === null || (provisioningFailed(environment) && madeForProject(environment.tags ?? {}, project.projectId));
  // A new Environment's subnet someone else made (`--subnet`): read first, as its VNet's region is the Environment's.
  const brought = choices.subnet !== undefined && environmentSentWhole ? await readBroughtSubnetOutside(arm, otherGroups, choices.subnet) : null;

  const region = chooseRegion(choices.region, regions, environment?.location ?? null, existingGroup?.location ?? null, brought?.vnet?.location ?? null);

  refuseGroupRegion(regions, existingGroup, choices.resourceGroup);

  // An existing registry stays as it is: a public one is never made private, so asking for it is refused.
  const registryPrivate = existingRegistry === null ? choices.privateRegistry === true : isPrivateRegistry(existingRegistry);

  if (choices.privateRegistry === true && !registryPrivate && existingRegistry !== null) throw registryNotPrivate(existingRegistry.name);

  const network = brought !== null ? "vnet" : networkFor(choices, { privateRegistry: existingRegistry !== null && registryPrivate ? existingRegistry.name : null, newEnvironment: environmentSentWhole });

  // A VNet the existing private registry implies needs Microsoft.Network too.
  if (network === "vnet" && !providers.some((entry) => entry.namespace === "Microsoft.Network")) {
    providers.push({ namespace: "Microsoft.Network", found: await arm.get(`${subscription}/providers/Microsoft.Network`, apiVersions.provider, provider) });
  }

  await checkProviders(arm, choices.subscription, providers.flatMap((entry) => (entry.found?.registrationState.toLowerCase() === "registered" ? [] : [entry.namespace])));

  const tagsOf = (resource: { tags?: Tags | null | undefined; properties?: { provisioningState?: string | undefined } | undefined } | null) => {
    if (resource === null) return null;

    return provisioningFailed(resource) ? { tags: resource.tags ?? {}, failed: true as const } : { tags: resource.tags ?? {} };
  };

  if (registryPrivate) checkVnetForPrivate(environmentName, network, environment, environmentSentWhole, existingRegistry?.name ?? choices.registry);

  // The subscription's Environments, listed once for the brought subnet's check and the taken-name lookup alike.
  let listedEnvironments: Promise<ManagedEnvironment[]> | null = null;
  const everyEnvironment = () => (listedEnvironments ??= arm.list(`${subscription}/providers/Microsoft.App/managedEnvironments`, apiVersions.environment, managedEnvironment));

  // The brought subnet's checks: its size, delegation, region, its VNet's DNS servers, and no other Environment in it (any the login can list).
  const broughtChecked =
    brought === null
      ? undefined
      : {
          subnet: brought,
          ...checkBroughtSubnet(brought, {
            environments: await everyEnvironment(),
            environmentId: ids.environment,
            region: region.value,
          }),
        };

  const zoneNamed = choices.dnsZones?.[registryZoneName];
  // The Project's VNets by name: a Functions-only Project's, which a new Environment goes into, and the one made with a new Environment.
  const vnets = await vnetIds(arm, project.naming, { groupId: group, environmentId: ids.environment, exists: existingGroup !== null, subnet: environment?.properties?.vnetConfiguration?.infrastructureSubnetId ?? null });

  const vnet = await planNetwork(arm, {
    subscription: choices.subscription,
    resourceGroup: { name: choices.resourceGroup, id: group, exists: existingGroup !== null },
    environmentId: ids.environment,
    environment,
    environmentSentWhole,
    network,
    linkedNetwork: choices.linkedNetwork,
    addressRange: choices.addressRange,
    takenRanges: choices.takenRanges ?? [],
    region: region.value,
    readsEveryNetwork: () => readsEveryNetwork(arm, choices.subscription),
    ...(broughtChecked !== undefined && { brought: broughtChecked }),
    ...(choices.subnet !== undefined && { subnet: choices.subnet }),
    ...(choices.endpointSubnet !== undefined && { endpointSubnet: choices.endpointSubnet }),
    needsEndpoint: registryPrivate,
    vnets,
    projectId: project.projectId,
  });

  // Someone else made the VNet: the Environment is in a subnet of theirs (subnet rows), or the VNet is outside the Environment's group.
  const borrowedVnet = vnet !== null && vnet.projectOwn !== true && (vnet.subnets !== undefined ||!sameId(groupOf(vnet.input.id), group));

  // A zone named with --dns-zone: its group before the zone, which may read as gone already.
  if (registryPrivate && vnet !== null && zoneNamed !== undefined) await otherGroups.refuse(zoneNamed, { holds: `the private DNS zone ${nameOf(zoneNamed)}`, instead: "dns-zone" });

  // A private registry's door from the Environment's VNet: its endpoint, and the zone its records go in, linked to the VNet.
  const door =
    registryPrivate && vnet !== null
      ? await planEndpoint(arm, {
          vnet: { id: vnet.input.id, name: vnet.input.name, exists: vnet.input.existing !== null },
          registry: { id: ids.registry, name: existingRegistry?.name ?? choices.registry },
          region: region.value,
          endpointSubnet: vnet.endpointSubnet,
          environmentGroup: groupOf(ids.environment),
          borrowedVnet,
          ...(zoneNamed !== undefined && { namedZone: zoneNamed }),
        })
      : null;

  const staging = registryPrivate
    ? await stagingInput(arm, { registries, registryId: ids.registry, existing: existingRegistry !== null, registryTags: existingRegistry === null ? null : (existingRegistry.tags ?? {}), projectGroup: group, named: choices.stagingRegistry, location: existingRegistry?.location ?? region.value })
    : null;

  // The login pushes to the staging registry when there is one, else to the registry.
  const push = await pushInput(arm, project, staging === null ? { registry: ids.registry, abac: registryAbac, exists: existingRegistry !== null, groupListAt: existingGroup !== null && sameId(groupOf(ids.registry), group) ? group : null } : pushedVia(staging));

  const inputs: PlanInput[] = [
    ...providers.map((entry): PlanInput => ({
      kind: "provider",
      id: `${subscription}/providers/${entry.namespace}`,
      name: entry.namespace,
      wanted: true,
      existing: entry.found?.registrationState.toLowerCase() === "registered" ? { tags: {} } : null,
    })),
    { kind: "resource-group", id: ids.resourceGroup, name: choices.resourceGroup, location: region.value, wanted: true, existing: tagsOf(existingGroup) },
    // The VNet before the Environment it holds; in a VNet someone else made, the subnets azine writes or uses there.
    ...(vnet === null ? [] : [vnet.input, ...(vnet.subnets ?? []).map((row) => row.input)]),
    // Log Analytics comes with a new Environment; an existing one already sends its logs somewhere.
    ...(environmentSentWhole && workspaceId !== null
      ? [{ kind: "log-analytics", id: workspaceId, name: nameOf(workspaceId), location: region.value, wanted: true, existing: tagsOf(logs) } as const]
      : []),
    { kind: "environment", id: ids.environment, name: environmentName, location: region.value, wanted: true, existing: tagsOf(environment) },
    { kind: "registry", id: ids.registry, name: existingRegistry?.name ?? choices.registry, location: region.value, wanted: true, existing: tagsOf(existingRegistry) },
    // A private registry's staging registry, beside it in its resource group, or in the Project's.
    ...(staging === null ? [] : [{ ...staging.input, existing: tagsOf(staging.found) }]),
    ...(door?.inputs ?? []),
    { kind: "identity", id: ids.identity, name: nameOf(ids.identity), location: region.value, wanted: true, existing: tagsOf(identity), app: project.app },
    acrPull,
    ...push,
    ...(sharedEnvironment ? [{ kind: "reader", id: reader?.id ?? ids.reader, name: "Reader", wanted: true, existing: assignmentFound(reader, ids.reader) } as const] : []),
    await targetOf(choices).plan(arm, project, {
      groupId: ids.resourceGroup,
      groupExists: existingGroup !== null,
      location: region.value,
      linkedName: choices.containerApp,
      imageTag: choices.imageTag,
      // Production in a registry not in ABAC mode builds on every deploy, and runs the digest its push left; a private registry's image comes through staging, reused when a revision ran its tag.
      rebuilds: project.stage.kind === "production" && staging === null && !registryAbac,
      job: choices.job,
      settings: choices.settings,
      addresses: choices.addresses,
      drift: choices.drift,
      keepsKeys: choices.keepsKeys,
      forced: { internal: choices.internal, port: choices.port, identityId: ids.identity, loginServer: existingRegistry?.properties?.loginServer },
    }),
  ];

  const items = withRecreated(diffPlan(project, inputs, await sharedOwnersApps(arm, choices.subscription, sharedInputs(project, inputs)), arm.telemetry), tagsOf(identity), isAppResource);

  refuseFailedNotOwned(inputs, items);

  for (const entry of items) {
    if (entry.kind === "virtual-network" && vnet !== null) Object.assign(entry, vnet.item);

    if (entry.kind === "registry" && registryPrivate) entry.private = true;

    if (entry.kind === "private-endpoint" && door !== null) entry.endpoint = door.endpoint;

    if (entry.kind === "dns-zone-link" && door !== null) entry.vnet = door.vnet;

    if (entry.kind === "environment" && vnet?.environmentSubnet !== undefined) entry.subnet = vnet.environmentSubnet;

    // What the job's write sends of its trigger and command.
    const jobInput = entry.kind === "job" ? inputs.find((input) => input.kind === "job" && input.id === entry.id)?.job : undefined;

    if (entry.kind === "job" && choices.job !== undefined) {
      entry.job = jobInput ?? choices.job;

      // Its packed tag says whether azine wrote its schedule, so a later `job set --trigger azure` stops only that one.
      if (entry.tags !== undefined) entry.tags = withScheduleMark(entry.tags, choices.job);
    }

    const row = entry.kind === "subnet" ? vnet?.subnets?.find((candidate) => sameId(candidate.input.id, entry.id)) : undefined;

    if (row !== undefined) Object.assign(entry, row.patch);
  }

  // The rest of what the Plan writes in or uses outside the deploy's group: an existing registry's or its staging registry's, a VNet's, a zone's.
  await otherGroups.refuseAll(
    items.flatMap((entry) => [
      { id: entry.id, holds: `the ${kindLabels[entry.kind]} ${entry.name}` },
      ...(entry.subnet === undefined ? [] : [{ id: entry.subnet, holds: `the subnet ${nameOf(entry.subnet)}` }]),
      ...(entry.endpoint?.zone === undefined ? [] : [{ id: entry.endpoint.zone, holds: `the private DNS zone ${nameOf(entry.endpoint.zone)}` }]),
    ]),
  );

  // A build in Azure copies the build tools its registry lacks (a private registry's staging registry, else the registry): their row right after it.
  const rights = new RightsCheck(arm);
  const remoteBuildAt = await addBuildToolsRow(rights, items, options.remoteBuild);

  // Every right the Plan needs on every group it writes in, read before any write:
  // a login with a role on existing groups only is refused the new group's PUT, Contributor the identity's AcrPull, a narrow role on a private registry's group its import.
  const privateAt = staging === null ? {} : privateScopes(ids.registry, existingRegistry !== null, staging);
  const joins = [...subnetJoins(items, vnet), ...doorJoins(items, { projectGroup: group, borrowedVnet })];

  const waived = await rights.check(deployRights(items, { subscription, group: { id: group, exists: existingGroup !== null }, pushesTo: pushRepositories(project.projectId, project.stage), ...privateAt, ...(joins.length > 0 && { joins }), ...remoteBuildAt }, { newGroup: newGroupHint, roleAssignment: roleAssignmentHint }, targetWrite));

  const plan: Plan = { version: 1, projectId: project.projectId, stage: project.stage, app: project.app, subscription: choices.subscription, resourceGroup: choices.resourceGroup, region, items };
  const outside = environment === null || environmentSentWhole ? [] : await outsideFunctionsVnet(arm, choices, { environment, projectVnet: vnets.project, groupExists: existingGroup !== null });
  const notices = [...defaultNetworkNotice(choices, items), ...(await takenNameNotices(everyEnvironment, choices, items)), ...outside, ...(vnet?.notices ?? []),...approvalNotices(items, { mayApprove: !waived.some((need) => need.whenMissing === "request-approval"), keptPending: door?.pending === true })];

  if (notices.length > 0) plan.notices = notices;

  return plan;
}

/**
 * A Function App Preview's Plan: the Preview group
 * (`choices.resourceGroup`: found and used as it is, else made), and in it
 * the App's own identity, storage account, Flex Consumption plan and
 * Function App, named after the Preview, in production's region; in a VNet
 * Project the Function App joins the Functions subnet production's joined
 * (two Flex plans share one delegated subnet: observed 2026-11-25).
 * Production's Function App not there is NOT_DEPLOYED, a Preview group
 * neither there nor one the login may make PREVIEW_GROUP_MISSING, a name
 * another resource holds FUNCTION_APP_TAKEN: all before any write. A new
 * Preview's env comes from the env holder when the Project has one (a
 * Project with Container Apps).
 */
async function planPreviewFunctions(arm: ArmClient, project: NamedApp & { stage: PreviewStage }, choices: InfrastructureChoices): Promise<Plan> {
  const subscription = `/subscriptions/${choices.subscription}`;
  const group = `${subscription}/resourceGroups/${choices.resourceGroup}`;
  const productionGroup = choices.production?.resourceGroup;

  if (productionGroup === undefined) throw new AzineError("INTERNAL_ERROR", `A Preview of the Function App ${project.app} was planned without production's resource group`);

  const [previewGroup, production, providers] = await allInOrder([
    readPreviewGroup(arm, choices.subscription, choices.resourceGroup),
    readProductionFunctionApp(arm, project, { groupId: `${subscription}/resourceGroups/${productionGroup}`, name: choices.production?.apps?.[project.app] }),
    allInOrder(functionsProviders.map(async (namespace) => ({ namespace, found: await arm.get(`${subscription}/providers/${namespace}`, apiVersions.provider, provider) }))),
  ]);

  if (production === null) {
    throw new AzineError("NOT_DEPLOYED", `${project.app} isn't deployed to production, and a Preview takes its settings and network from production; nothing was changed`, {
      next: { kind: "preview-before-production" },
      details: { app: project.app },
    });
  }

  if (previewGroup === "missing") throw await previewGroupMissing(arm, choices.subscription, choices.resourceGroup);

  const existingGroup = previewGroup;

  refuseDeletingGroup(existingGroup);

  const registered = (entry: (typeof providers)[number]) => entry.found?.registrationState.toLowerCase() === "registered";

  await checkProviders(arm, choices.subscription, providers.flatMap((entry) => (registered(entry) ? [] : [entry.namespace])));

  // Production's region: a Preview sits beside it, and a subnet takes Function Apps of its own region only.
  const region: RegionChoice = { value: production.location, source: "link" };
  const found = (resource: { tags?: Tags | null | undefined } | null) => (resource === null ? null : { tags: resource.tags ?? {} });
  const identityId = await settledIdentity(arm, await appIdentityChoice(project.naming, project), { groupId: group, projectId: project.projectId, exists: existingGroup !== null, given: { on: group, roles: [builtInRole.blobDataOwner.id] } });
  const identity = existingGroup === null ? null : await arm.get(identityId, apiVersions.identity, userAssignedIdentity);
  const holderAt = { subscription: choices.subscription, previewGroup: choices.resourceGroup, exists: existingGroup !== null };
  const holderId = await envHolderId(arm, project.naming, holderAt);
  const holder = existingGroup === null ? null : await arm.get(holderId, apiVersions.job, holderRead);
  // A Project whose Apps all run on Functions: its first Preview makes the env holder, as a Container Apps Project's does, in the holder Environment
  // made beside it when the holder isn't there yet or runs in it. A Project with an Environment gets its holder from a Container App.
  const holderEnvironment = choices.environment === "" ? await holderEnvironmentId(arm, project.naming, holderAt) : null;
  const runsIn = holder?.properties?.environmentId ?? holderEnvironment;

  const holderInputs: PlanInput[] =
    holderEnvironment === null
      ? []
      : [
          ...(await holderEnvironmentInputs(arm, holderEnvironment, holder, { groupFound: existingGroup !== null, location: production.location, projectId: project.projectId })),
          { kind: "env-holder", id: holderId, name: nameOf(holderId), location: production.location, wanted: true, existing: found(holder), madeWith: previewGroupTags(project.projectId) },
        ];

  // In a Project with an Environment, one that is there is in the Plan for its tags alone.
  if (holderEnvironment === null && holder !== null) holderInputs.push({ kind: "env-holder", id: holderId, name: nameOf(holderId), wanted: true, existing: found(holder) });

  const inputs: PlanInput[] = [
    ...providers.map((entry): PlanInput => ({ kind: "provider", id: `${subscription}/providers/${entry.namespace}`, name: entry.namespace, wanted: true, existing: registered(entry) ? { tags: {} } : null })),
    { kind: "resource-group", id: group, name: choices.resourceGroup, location: region.value, wanted: true, existing: found(existingGroup) },
    ...holderInputs,
    // Production's Functions subnet, used as it is: never sent.
    ...(production.subnet === null ? [] : [{ kind: "subnet" as const, id: production.subnet, name: nameOf(production.subnet), wanted: true, existing: { tags: {} } }]),
    { kind: "identity", id: identityId, name: nameOf(identityId), location: region.value, wanted: true, existing: found(identity), app: project.app },
    ...(await planFunctionApp(arm, project, { groupId: group, groupExists: existingGroup !== null, location: region.value, linkedName: await previewResourceName(project.naming, project.stage, project.app), imageTag: undefined, settings: choices.settings })),
  ];

  const items = withRecreated(diffPlan(project, inputs, [], arm.telemetry), found(identity), isAppResource).map((item) => (item.kind === "env-holder" && runsIn !== null ? { ...item, runsIn } : item));

  refuseFailedNotOwned(inputs, items);

  // A new Preview's env: every Preview value the holder keeps for its App, its branch's own over them.
  const appItem = items.find((entry) => entry.kind === "function-app");
  const held = holder === null || appItem?.action !== "create" ? null : await readHolder(arm, holderId, project.projectId);

  if (appItem !== undefined && held !== null) {
    const { values, own } = previewValues(held, project.app, project.stage.branch);

    if (values.length > 0) appItem.env = { files: [], add: values.map((value) => value.name), change: [], remove: [], held: { own } };
  }

  // The identity's Storage Blob Data Owner on a new storage account: a role assignment, which Contributor can't make (observed).
  const storage = items.find((entry) => entry.kind === "storage-account" && entry.action === "create");

  const roles =
    storage === undefined
      ? []
      : [{ role: builtInRole.blobDataOwner, principal: { id: identityId, principalId: identity?.properties.principalId ?? null }, scope: group, readAt: existingGroup === null ? subscription : group, expectedId: "", why: assignReasons.blobDataOwner, hint: roleAssignmentHint }];
  // Joining production's subnet asks `subnets/join/action` on it (Learn, "Integrate your app with an Azure virtual network", Permissions, 2026-10-29).

  const joins = production.subnet === null || appItem === undefined || appItem.action === "keep" ? [] : [{ action: joinAction, id: production.subnet, exists: true, why: `join the Function App ${appItem.name} to the subnet ${nameOf(production.subnet)}` }];
  const scopes = { subscription, group: { id: group, exists: existingGroup !== null }, pushesTo: pushRepositories(project.projectId, project.stage), ...(joins.length > 0 && { joins }) };

  await checkNeeded(arm, { rights: deployRights(items, scopes, { newGroup: newGroupHint, roleAssignment: roleAssignmentHint }, targetWrite), roles });

  return { version: 1, projectId: project.projectId, stage: project.stage, app: project.app, subscription: choices.subscription, resourceGroup: choices.resourceGroup, region, items };
}

/**
 * A Container App Preview's Plan: production's Environment and registry as
 * they are (`choices.environment` and `choices.registry` name them, the
 * Environment by full ID), the Preview group (`choices.resourceGroup`:
 * found and used as it is, else made), the Preview identity in it with
 * AcrPull on the registry, and the App's own Container App
 * `<app>-<branch-slug>-<hash4>`, scaled to zero. Before any write:
 * production not deployed (no Environment or registry) is NOT_DEPLOYED, a
 * Preview group neither there nor one the login may make
 * PREVIEW_GROUP_MISSING.
 */
async function planPreviewInfrastructure(arm: ArmClient, project: NamedApp & { stage: PreviewStage }, choices: InfrastructureChoices, options: PlanOptions): Promise<Plan> {
  if (!sharesKind(targetOf(choices), "environment")) return planPreviewFunctions(arm, project, choices);

  if (isJob(choices)) throw new AzineError("INVALID_ARGUMENTS", `${project.app} is a job, and jobs are left out of Previews`, { details: { app: project.app } });

  const subscription = `/subscriptions/${choices.subscription}`;
  const group = `${subscription}/resourceGroups/${choices.resourceGroup}`;
  const byId = registryIdParts(choices.registry) !== null;

  const [previewGroup, environment, registries] = await allInOrder([
    readPreviewGroup(arm, choices.subscription, choices.resourceGroup),
    arm.get(choices.environment, apiVersions.environment, managedEnvironment),
    byId ? Promise.resolve([]) : arm.list(`${subscription}/providers/Microsoft.ContainerRegistry/registries`, apiVersions.registry, registry),
  ]);

  const existingRegistry = byId ? await arm.get(choices.registry, apiVersions.registry, registry) : (registries.find((entry) => entry.name.toLowerCase() === choices.registry.toLowerCase()) ?? null);

  if (environment === null || existingRegistry === null) {
    const missing = environment === null ? `the Environment ${nameOf(choices.environment)}` : `the registry ${nameOf(choices.registry)}`;

    throw new AzineError("NOT_DEPLOYED", `${missing} isn't there, and a Preview runs in production's Environment and uses its registry; nothing was changed`, {
      next: { kind: "preview-before-production" },
      details: { resource: environment === null ? choices.environment : choices.registry },
    });
  }

  if (previewGroup === "missing") throw await previewGroupMissing(arm, choices.subscription, choices.resourceGroup);

  const existingGroup = previewGroup;

  refuseDeletingGroup(existingGroup);

  const identityId = await settledIdentity(arm, await previewIdentityChoice(project.naming), { groupId: group, projectId: project.projectId, exists: existingGroup !== null, given: { on: existingRegistry.id, roles: pullRoles } });
  const identity = existingGroup === null ? null : await arm.get(identityId, apiVersions.identity, userAssignedIdentity);
  // Production's registry in whichever mode it is.
  const registryAbac = isAbacRegistry(existingRegistry);
  const acrPull = await pullInput(arm, project, { registry: existingRegistry.id, abac: registryAbac, identity: identityId, principalId: identity?.properties.principalId ?? null, listAt: existingRegistry.id });
  const holderAt = { subscription: choices.subscription, previewGroup: choices.resourceGroup, exists: existingGroup !== null };
  const holderId = await envHolderId(arm, project.naming, holderAt);
  const holder = existingGroup === null ? null : await arm.get(holderId, apiVersions.job, holderRead);
  // The Preview's resources go where the Environment is: an App and its Environment share a region.
  const region: RegionChoice = { value: environment.location, source: "environment" };
  const found = (resource: { tags?: Tags | null | undefined } | null) => (resource === null ? null : { tags: resource.tags ?? {} });
  const privateRegistry = isPrivateRegistry(existingRegistry);

  // A private registry's image goes through its staging registry, as production's does.
  const staging = privateRegistry
    ? await stagingInput(arm, { registries, registryId: existingRegistry.id, existing: true, registryTags: existingRegistry.tags ?? {}, projectGroup: groupOf(existingRegistry.id), named: choices.stagingRegistry, location: region.value })
    : null;

  const push = await pushInput(arm, project, staging === null ? { registry: existingRegistry.id, abac: registryAbac, exists: true } : pushedVia(staging));

  const inputs: PlanInput[] = [
    { kind: "resource-group", id: group, name: choices.resourceGroup, location: region.value, wanted: true, existing: found(existingGroup) },
    // Production's, used as they are: never sent, whatever state they are in.
    { kind: "environment", id: environment.id, name: environment.name, location: region.value, wanted: true, existing: found(environment) },
    { kind: "registry", id: existingRegistry.id, name: existingRegistry.name, location: region.value, wanted: true, existing: found(existingRegistry) },
    ...(staging === null ? [] : [{ ...staging.input, existing: found(staging.found) }]),
    { kind: "identity", id: identityId, name: nameOf(identityId), location: region.value, wanted: true, existing: found(identity) },
    acrPull,
    ...push,
    // The env holder, in production's Environment: a new Preview's env comes from it; the first Preview deploy makes it empty.
    { kind: "env-holder", id: holderId, name: nameOf(holderId), location: region.value, wanted: true, existing: found(holder), madeWith: previewGroupTags(project.projectId) },
    await targetOf(choices).plan(arm, project, {
      groupId: group,
      groupExists: existingGroup !== null,
      location: region.value,
      linkedName: await previewResourceName(project.naming, project.stage, project.app),
      imageTag: choices.imageTag,
      settings: stageSettings(project.stage, choices.settings),
      addresses: choices.addresses,
      drift: choices.drift,
      keepsKeys: choices.keepsKeys,
      forced: { internal: choices.internal, port: choices.port, identityId, loginServer: existingRegistry.properties?.loginServer },
    }),
  ];

  const items = diffPlan(project, inputs, [], arm.telemetry);

  // A new Preview's env: every Preview value the holder keeps for its App, its branch's own over them, nothing from production.
  const appItem = items.find((entry) => entry.kind === "container-app");
  const held = holder === null || appItem?.action !== "create" ? null : await readHolder(arm, holderId, project.projectId);

  if (appItem !== undefined && held !== null) {
    const { values, own } = previewValues(held, project.app, project.stage.branch);

    if (values.length > 0) appItem.env = { files: [], add: values.map((value) => value.name), change: [], remove: [], held: { own } };
  }

  for (const entry of items) {
    if (entry.kind === "registry" && privateRegistry) entry.private = true;
  }

  // A build in Azure copies the build tools the registry it runs in lacks: their row right after it.
  const rights = new RightsCheck(arm);
  const remoteBuildAt = await addBuildToolsRow(rights, items, options.remoteBuild);

  const privateAt = staging === null ? {} : privateScopes(existingRegistry.id, true, staging);

  await rights.check(deployRights(items, { subscription, group: { id: group, exists: existingGroup !== null }, pushesTo: pushRepositories(project.projectId, project.stage), ...privateAt, ...remoteBuildAt }, { newGroup: newGroupHint, roleAssignment: roleAssignmentHint }, targetWrite));

  return { version: 1, projectId: project.projectId, stage: project.stage, app: project.app, subscription: choices.subscription, resourceGroup: choices.resourceGroup, region, items };
}

/**
 * A Function App's Plan: the providers it needs, the resource group, the
 * App's identity, then its own storage account, plan and Function App; no
 * Environment, Log Analytics or registry. Refuses before any write as a Container App's
 * Plan does: a group Azure is deleting, a region the policy forbids, a
 * provider the login can't register, a right it lacks (the identity's
 * Storage Blob Data Owner on its account among them).
 */
async function planFunctionsInfrastructure(arm: ArmClient, project: NamedApp, choices: InfrastructureChoices, options: PlanOptions): Promise<Plan> {
  const subscription = `/subscriptions/${choices.subscription}`;
  const group = `${subscription}/resourceGroups/${choices.resourceGroup}`;
  // A workspace Function App built in Azure: its build runs in the Project's registry, as a Container App's does.
  const remoteBuild = options.registryBuild === true ? options.remoteBuild : undefined;
  const namespaces = remoteBuild === undefined ? functionsProviders : [...functionsProviders, "Microsoft.ContainerRegistry"];

  const [providers, regions, existingGroup, registries, offer] = await allInOrder([
    allInOrder(namespaces.map(async (namespace): Promise<{ namespace: string; found: z.infer<typeof provider> | null }> => ({ namespace, found: await arm.get(`${subscription}/providers/${namespace}`, apiVersions.provider, provider) }))),
    // A Function App goes only where Flex Consumption runs.
    regionsOf(arm, choices.subscription, choices.resourceGroup, true, options.onAssignments),
    readGroup(arm, choices.subscription, choices.resourceGroup),
    remoteBuild === undefined ? Promise.resolve([]) : arm.list(`${subscription}/providers/Microsoft.ContainerRegistry/registries`, apiVersions.registry, registry),
    remoteBuild === undefined ? Promise.resolve(null) : readSubscriptionOffer(arm, choices.subscription),
  ]);

  // As for a Container App's build in Azure: an offer that runs no ACR Tasks is refused before anything is written.
  refuseTasksOffer(offer);
  refuseDeletingGroup(existingGroup);

  const existingRegistry = remoteBuild === undefined ? null : await findRegistry(arm, choices, registries);
  refuseStagingRegistry(registries, existingRegistry);

  checkPickedStillExist(choices, { group: existingGroup, environment: {}, registry: remoteBuild === undefined ? {} : existingRegistry });

  const identityId = await settledIdentity(arm, await appIdentityChoice(project.naming, project), { groupId: group, projectId: project.projectId, exists: existingGroup !== null, given: { on: group, roles: [builtInRole.blobDataOwner.id] } });
  const identity = existingGroup === null ? null : await arm.get(identityId, apiVersions.identity, userAssignedIdentity);

  // The Project's VNet, which the Function App joins: a mixed Project's Environment's, or its own.
  const environmentId = choices.environment === "" ? null : environmentIdOf(choices.subscription, choices.resourceGroup, choices.environment);
  const environment = environmentId === null || (existingGroup === null && environmentIdParts(choices.environment) === null) ? null : await arm.get(environmentId, apiVersions.environment, managedEnvironment);
  // A VNet someone else made: read before the region, which it sets as a brought subnet's VNet sets an Environment's.
  const borrowedAt = borrowedFunctionsVnetId({ groupId: group, environmentId, environment, subnet: choices.subnet, functionsSubnet: choices.functionsSubnet });
  const borrowed = borrowedAt === null ? null : { ...borrowedAt, vnet: await readBorrowedVnet(arm, borrowedAt.vnetId) };
  const region = chooseRegion(choices.region, regions, null, existingGroup?.location ?? null, borrowed?.vnet?.location ?? null);

  refuseGroupRegion(regions, existingGroup, choices.resourceGroup);

  const vnet = await planFunctionsNetwork(arm, {
    subscription: choices.subscription,
    resourceGroup: { name: choices.resourceGroup, id: group, exists: existingGroup !== null },
    projectId: project.projectId,
    vnets: await vnetIds(arm, project.naming, { groupId: group, environmentId, exists: existingGroup !== null, subnet: environment?.properties?.vnetConfiguration?.infrastructureSubnetId ?? null }),
    environmentId,
    environment,
    network: choices.network,
    linkedNetwork: choices.linkedNetwork,
    addressRange: choices.addressRange,
    takenRanges: choices.takenRanges ?? [],
    region: region.value,
    borrowed,
    functionsSubnet: choices.functionsSubnet,
    endpointSubnet: choices.endpointSubnet,
    privateRegistry: choices.privateRegistry === true,
    environments: () => arm.list(`${subscription}/providers/Microsoft.App/managedEnvironments`, apiVersions.environment, managedEnvironment),
    readsEveryNetwork: () => readsEveryNetwork(arm, choices.subscription),
  });

  if (vnet !== null && !providers.some((entry) => entry.namespace === "Microsoft.Network")) {
    providers.push({ namespace: "Microsoft.Network", found: await arm.get(`${subscription}/providers/Microsoft.Network`, apiVersions.provider, provider) });
  }

  const registered = (entry: (typeof providers)[number]) => entry.found?.registrationState.toLowerCase() === "registered";

  await checkProviders(arm, choices.subscription, providers.flatMap((entry) => (registered(entry) ? [] : [entry.namespace])));

  const tagsOf = (resource: { tags?: Tags | null | undefined } | null) => (resource === null ? null : { tags: resource.tags ?? {} });

  // The registry the build runs in: the Project's, made with the Plan when it doesn't exist; a private one's staging registry beside it, where the build pushes.
  const registryId = remoteBuild === undefined ? null : (existingRegistry?.id ?? `${group}/providers/Microsoft.ContainerRegistry/registries/${choices.registry}`);
  const registryPrivate = existingRegistry === null ? choices.privateRegistry === true : isPrivateRegistry(existingRegistry);

  const staging =
    registryId !== null && registryPrivate
      ? await stagingInput(arm, { registries, registryId, existing: existingRegistry !== null, registryTags: existingRegistry === null ? null : (existingRegistry.tags ?? {}), projectGroup: group, named: choices.stagingRegistry, location: existingRegistry?.location ?? region.value })
      : null;

  const registryInputs: PlanInput[] =
    registryId === null
      ? []
      : [
          { kind: "registry", id: registryId, name: existingRegistry?.name ?? choices.registry, location: region.value, wanted: true, existing: tagsOf(existingRegistry) },
          ...(staging === null ? [] : [{ ...staging.input, existing: tagsOf(staging.found) }]),
        ];

  // The build pushes as the login: in a registry in ABAC mode it needs a repository role there.
  const push =
    registryId === null ? [] : await pushInput(arm, project, staging === null ? { registry: registryId, abac: existingRegistry === null || isAbacRegistry(existingRegistry), exists: existingRegistry !== null } : pushedVia(staging));

  const inputs: PlanInput[] = [
    ...providers.map((entry): PlanInput => ({ kind: "provider", id: `${subscription}/providers/${entry.namespace}`, name: entry.namespace, wanted: true, existing: registered(entry) ? { tags: {} } : null })),
    { kind: "resource-group", id: group, name: choices.resourceGroup, location: region.value, wanted: true, existing: tagsOf(existingGroup) },
    ...registryInputs,
    ...push,
    // The VNet and the Function Apps' subnet before the Function App that joins it.
    ...(vnet === null ? [] : [vnet.vnet.input, vnet.subnet.input]),
    { kind: "identity", id: identityId, name: nameOf(identityId), location: region.value, wanted: true, existing: tagsOf(identity), app: project.app },
    ...(await planFunctionApp(arm, project, { groupId: group, groupExists: existingGroup !== null, location: region.value, linkedName: choices.containerApp, imageTag: undefined, settings: choices.settings, drift: choices.drift })),
  ];

  const items = withRecreated(diffPlan(project, inputs, [], arm.telemetry), tagsOf(identity), isAppResource);

  refuseFailedNotOwned(inputs, items);

  for (const entry of items) {
    if (entry.kind === "registry" && registryPrivate) entry.private = true;

    if (vnet === null) continue;

    if (entry.kind === "virtual-network") Object.assign(entry, vnet.vnet.item);

    if (entry.kind === "subnet" && sameId(entry.id, vnet.subnet.input.id)) Object.assign(entry, vnet.subnet.patch);
  }

  // The build tools the registry the build runs in lacks (a private registry's staging registry, else the registry), copied into it: their row right after it, as for a Container App.
  const rights = new RightsCheck(arm);
  const remoteBuildAt = await addBuildToolsRow(rights, items, remoteBuild);

  // The identity's Storage Blob Data Owner on a new storage account: a role assignment, which Contributor can't make (observed).
  const storage = items.find((entry) => entry.kind === "storage-account" && entry.action === "create");

  const roles =
    storage === undefined
      ? []
      : [{ role: builtInRole.blobDataOwner, principal: { id: identityId, principalId: identity?.properties.principalId ?? null }, scope: group, readAt: existingGroup === null ? subscription : group, expectedId: "", why: assignReasons.blobDataOwner, hint: roleAssignmentHint }];

  // Joining a subnet someone else made asks `subnets/join/action` on it (Learn, "Integrate your app with an Azure virtual network",
  // Permissions, 2026-10-29: also when setting `virtualNetworkSubnetId` directly); the Project's own VNet is in its group.
  const subnetItem = vnet === null || borrowed === null ? undefined : items.find((entry) => entry.kind === "subnet");
  const appItem = items.find((entry) => entry.kind === "function-app");

  const joins =
    subnetItem === undefined || appItem === undefined || appItem.action === "keep"
      ? []
      : [{ action: joinAction, id: subnetItem.id, exists: subnetItem.action !== "create", why: `join the Function App ${appItem.name} to the subnet ${subnetItem.name}` }];

  const scopes = { subscription, group: { id: group, exists: existingGroup !== null }, pushesTo: pushRepositories(project.projectId, project.stage), ...(joins.length > 0 && { joins }), ...remoteBuildAt };

  await rights.needed({ rights: deployRights(items, scopes, { newGroup: newGroupHint, roleAssignment: roleAssignmentHint }, targetWrite), roles });

  const plan: Plan = { version: 1, projectId: project.projectId, stage: project.stage, app: project.app, subscription: choices.subscription, resourceGroup: choices.resourceGroup, region, items };

  if (registryId !== null) plan.registryBuilds = [project.app];

  const notices = [...functionsNetworkDefault(choices, { environmentId, vnet }), ...(vnet?.notices ?? [])];

  if (notices.length > 0) plan.notices = notices;

  return plan;
}

/**
 * `environment-outside-vnet` when a Functions-only VNet Project's first
 * Container App goes to an existing Environment outside the Project's VNet:
 * accepted, as the picker accepts it, saying its Function Apps can't reach
 * it privately.
 */
async function outsideFunctionsVnet(arm: ArmClient, choices: InfrastructureChoices, at: { environment: ManagedEnvironment; projectVnet: string; groupExists: boolean }): Promise<PlanNotice[]> {
  const functionApps = choices.functionApps ?? [];

  if (functionApps.length === 0 || !at.groupExists) return [];

  const vnet = await arm.get(at.projectVnet, apiVersions.virtualNetwork, virtualNetwork);
  const subnet = at.environment.properties?.vnetConfiguration?.infrastructureSubnetId ?? null;

  if (vnet === null || (subnet !== null && sameId(vnetOfSubnet(subnet), vnet.id))) return [];

  return [
    {
      kind: "environment-outside-vnet",
      message: `${at.environment.name} is not in ${vnet.name}: ${functionApps.join(", ")} can't reach it privately`,
      environment: at.environment.name,
      vnet: vnet.name,
    },
  ];
}

/**
 * `network-default` for a Functions-only Project's first deploy that no
 * `--network` and no answer chose a network for: it stays on Azure's
 * default network.
 */
function functionsNetworkDefault(choices: InfrastructureChoices, at: { environmentId: string | null; vnet: unknown }): PlanNotice[] {
  if (choices.network !== undefined || choices.linkedNetwork !== undefined || at.environmentId !== null || at.vnet !== null) return [];

  return [{ kind: "network-default", message: "the Project is on Azure's default network, as no --network was given; it can't be put in a VNet later (a new Project with --network vnet can be)" }];
}

/**
 * `network-default` when the Plan makes a new Environment on Azure's
 * default network and nothing chose its network (no `--network`, no
 * answer, no Link: an agent's first deploy without network flags), not
 * when the Plan makes a VNet anyway (an existing private registry brings
 * one). A VNet can't be added to that Environment later, so the caller
 * says so; a person at a terminal is asked instead.
 */
function defaultNetworkNotice(choices: InfrastructureChoices, items: PlanItem[]): PlanNotice[] {
  const newEnvironment = items.some((entry) => entry.kind === "environment" && entry.action === "create");
  const vnetMade = items.some((entry) => entry.kind === "virtual-network" && entry.action === "create");

  if (!newEnvironment || vnetMade || choices.network !== undefined) return [];

  return [{ kind: "network-default", message: "the new Environment is on Azure's default network, as no --network was given; a VNet can't be added to it later (a new Environment with --network vnet can have one)" }];
}

/**
 * Refuses, before anything is read, network choices that can't go together
 * or name nothing azine can use: a `--subnet` or `--endpoint-subnet` that
 * isn't a subnet's ID, `--endpoint-subnet` without `--subnet`, `--subnet`
 * beside `--network default`, `--address-range` or `--taken-range` (its
 * VNet and range are someone else's), and a `--dns-zone` for a zone other
 * than `privatelink.azurecr.io`, the only one azine uses. All
 * `INVALID_ARGUMENTS`.
 */
function checkNetworkChoices(choices: InfrastructureChoices): void {
  for (const [flag, value] of [
    ["--subnet", choices.subnet],
    ["--endpoint-subnet", choices.endpointSubnet],
    ["--functions-subnet", choices.functionsSubnet],
  ] as const) {
    if (value !== undefined && !isSubnetId(value)) throw notASubnet(value, flag);
  }

  // The Function Apps' subnet someone else made: refused beside choices for a VNet azine makes, as --subnet is.
  if (choices.functionsSubnet !== undefined && choices.network === "default") {
    throw new AzineError("INVALID_ARGUMENTS", "--functions-subnet puts the Function Apps into a VNet, and --network default asks for Azure's default network", {
      next: { kind: "subnet-implies-vnet", subnet: "functions-subnet" },
      details: { argument: "--network" },
    });
  }

  if (choices.functionsSubnet !== undefined && (choices.addressRange !== undefined || (choices.takenRanges ?? []).length > 0)) {
    throw new AzineError("INVALID_ARGUMENTS", "--address-range and --taken-range pick the range of a VNet azine makes, and --functions-subnet's VNet is someone else's, with its own range", {
      next: { kind: "ranges-with-brought-vnet" },
      details: { argument: choices.addressRange === undefined ? "--taken-range" : "--address-range" },
    });
  }

  if (choices.subnet === undefined && choices.endpointSubnet !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--endpoint-subnet names where the endpoints go in a VNet someone else made, and this deploy has no --subnet", {
      next: { kind: "endpoint-subnet-alone" },
      details: { argument: "--endpoint-subnet" },
    });
  }

  if (choices.subnet !== undefined && choices.network === "default") {
    throw new AzineError("INVALID_ARGUMENTS", "--subnet puts the Environment into a VNet, and --network default asks for Azure's default network", {
      next: { kind: "subnet-implies-vnet", subnet: "subnet" },
      details: { argument: "--network" },
    });
  }

  if (choices.subnet !== undefined && (choices.addressRange !== undefined || (choices.takenRanges ?? []).length > 0)) {
    throw new AzineError("INVALID_ARGUMENTS", "--address-range and --taken-range pick the range of a VNet azine makes, and --subnet's VNet is someone else's, with its own range", {
      next: { kind: "ranges-with-brought-vnet" },
      details: { argument: choices.addressRange === undefined ? "--taken-range" : "--address-range" },
    });
  }

  const other = Object.keys(choices.dnsZones ?? {}).find((name) => name.toLowerCase() !== registryZoneName);

  if (other !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `--dns-zone ${other} is a zone azine doesn't use: a private registry's records go in ${registryZoneName}`, {
      next: { kind: "dns-zone-unused", zone: registryZoneName },
      details: { argument: "--dns-zone", value: other },
    });
  }
}

/**
 * The subnets someone else made that the Plan puts something into, for
 * `subnets/join/action` on each: a new Environment's brought subnet, and
 * the endpoint subnet in a VNet someone else made when the Plan opens an endpoint there. A VNet
 * azine made is the Project's own: nothing is asked of it.
 */
function subnetJoins(items: PlanItem[], vnet: PlannedNetwork | null): Join[] {
  // The Project's own VNet (a Functions-only Project's) is in its group, where its rights are read already.
  if (vnet?.subnets === undefined || vnet.projectOwn === true) return [];

  const environment = items.find((entry) => entry.kind === "environment");
  const endpoint = items.find((entry) => entry.kind === "private-endpoint");
  const rowOf = (id: string) => items.find((entry) => entry.kind === "subnet" && sameId(entry.id, id));

  return [
    ...(environment?.subnet !== undefined && environment.action === "create"
      ? [{ action: joinAction, id: environment.subnet, exists: true, why: `put the Environment ${environment.name} into the subnet ${nameOf(environment.subnet)}` }]
      : []),
    ...(endpoint?.action === "create"
      ? [{ action: joinAction, id: vnet.endpointSubnet, exists: rowOf(vnet.endpointSubnet)?.action !== "create", why: `put the private endpoint ${endpoint.name} into the subnet ${nameOf(vnet.endpointSubnet)}` }]
      : []),
  ];
}

/**
 * The joins of a private endpoint's door into what someone else made: the
 * zone its zone group names, when that zone is in a group other than the
 * Project's (a `--dns-zone` zone, or one the VNet already links), and the
 * VNet azine links a zone to, when someone else made that VNet. The
 * Project's own zone and VNet are in its group, where Owner and Contributor
 * have both.
 */
function doorJoins(items: PlanItem[], at: { projectGroup: string; borrowedVnet: boolean }): Join[] {
  const endpoint = items.find((entry) => entry.kind === "private-endpoint");
  const link = items.find((entry) => entry.kind === "dns-zone-link");
  const zone = endpoint?.endpoint?.zone;

  return [
    ...(endpoint?.action === "create" && zone !== undefined && !sameId(groupOf(zone), at.projectGroup)
      ? [{ action: zoneJoinAction, id: zone, exists: true, why: `name the zone ${nameOf(zone)} in ${nameOf(groupOf(zone))} in the private endpoint ${endpoint.name}'s zone group, where Azure writes its records` }]
      : []),
    ...(link?.action === "create" && link.vnet !== undefined && at.borrowedVnet
      ? [{ action: vnetJoinAction, id: link.vnet, exists: true, why: `link the zone ${registryZoneName} to the VNet ${nameOf(link.vnet)}, so its Apps find the private registry by name` }]
      : []),
  ];
}

/**
 * `environment-name-taken`, one per Environment of the new one's name in
 * another group of the subscription, when the production Plan creates the
 * Environment: the second one is paid for, and `--environment <its ID>`
 * shares the other instead. A login with roles on
 * its own groups only sees those groups' Environments in the
 * subscription-wide list, a 200 and no error (observed for the VNet list on
 * real Azure; assumed to hold for Microsoft.App alike), and a refused list
 * finds nothing: the lookup never fails a deploy.
 */
async function takenNameNotices(everyEnvironment: () => Promise<ManagedEnvironment[]>, choices: InfrastructureChoices, items: PlanItem[]): Promise<PlanNotice[]> {
  const made = items.find((entry) => entry.kind === "environment" && entry.action === "create");

  if (made === undefined) return [];

  const listed = await whenRefused(everyEnvironment(), []);
  const taken = listed.filter((entry) => entry.name.toLowerCase() === made.name.toLowerCase() && !sameId(entry.id, made.id));

  return taken.map((entry) => ({
    kind: "environment-name-taken",
    message: `an Environment named ${made.name} is in resource group ${groupNameOf(entry.id)} already; this deploy makes a second one in ${choices.resourceGroup}. To share it instead: --environment ${entry.id}`,
    environment: entry.id,
  }));
}

/** An Environment `--environment` or `azine.json` names by its ID that isn't there: azine never makes one it was pointed at. */
function environmentByIdNotFound(id: string): AzineError {
  return new AzineError("ENVIRONMENT_NOT_FOUND", `The Environment ${id} doesn't exist; an Environment named by its ID is one someone made, and azine won't make it; nothing was changed`, {
    next: { kind: "environment-id-not-found" },
    details: { environment: id },
  });
}

/**
 * The registry `--registry` or `azine.json` names, null when it doesn't
 * exist: by name among those the login can list, or by its full ID (one
 * in another group, or one the login can't list). An ID names an existing
 * registry, in the deploy's subscription or another (a platform team's
 * shared-services one, observed 2026-11-13): one that isn't there is
 * REGISTRY_NOT_FOUND, before any write.
 */
async function findRegistry(arm: ArmClient, choices: InfrastructureChoices, registries: Registry[]): Promise<Registry | null> {
  if (registryIdParts(choices.registry) === null) return registries.find((entry) => entry.name.toLowerCase() === choices.registry.toLowerCase()) ?? null;

  const found = registries.find((entry) => entry.id.toLowerCase() === choices.registry.toLowerCase()) ?? (await arm.get(choices.registry, apiVersions.registry, registry));

  if (found !== null) return found;

  throw registryByIdNotFound(choices.registry);
}

/**
 * The network a deploy's Environment goes on: as asked, else a VNet when an
 * existing private registry is picked for a new Environment, as only a VNet
 * reaches it. That registry with an explicit `--network default` for a new
 * Environment is INVALID_ARGUMENTS, the flags contradicting each other; an
 * existing Environment decides for itself
 * (ENVIRONMENT_NO_VNET on the default network).
 */
function networkFor(choices: InfrastructureChoices, at: { privateRegistry: string | null; newEnvironment: boolean }): InfrastructureChoices["network"] {
  if (at.privateRegistry === null || !at.newEnvironment) return choices.network;

  if (choices.network === "default") {
    throw new AzineError("INVALID_ARGUMENTS", `The registry ${at.privateRegistry} is private, reached only from inside a VNet, and --network default asks for an Environment on Azure's default network; nothing was changed`, {
      next: { kind: "private-registry-default-network" },
      details: { registry: at.privateRegistry },
    });
  }

  return "vnet";
}

/** A staging registry's Plan input (its `existing` set by the caller), and the registry when it exists. */
type PlannedStaging = { input: PlanInput; found: Registry | null };

/** A registry by ID; null when it isn't there or the login can't read it. */
async function readableRegistry(arm: ArmClient, id: string): Promise<Registry | null> {
  return whenRefused(arm.get(id, apiVersions.registry, registry), null);
}

/**
 * The private registry's staging registry: the one `azine.json` names,
 * else the pair `<registry>stg` beside it, whoever made it. Else a new one:
 * beside the registry when azine makes the registry too, or when the login
 * may make registries in its group; else in the Project's own group, named
 * from the private registry and that group, since registry names are
 * global and every Project in that position needs its own.
 */
async function stagingInput(
  arm: ArmClient,
  at: { registries: Registry[]; registryId: string; existing: boolean; registryTags: Tags | null; projectGroup: string; named: string | undefined; location: string },
): Promise<PlannedStaging> {
  const registryName = nameOf(at.registryId);
  const registryGroup = groupOf(at.registryId);
  const idIn = (groupId: string, name: string) => `${groupId}/providers/Microsoft.ContainerRegistry/registries/${name}`;

  const planned = (id: string, found: Registry | null): PlannedStaging => ({
    input: { kind: "staging-registry", id: found?.id ?? id, name: found?.name ?? nameOf(id), location: at.location, wanted: true, existing: null },
    found,
  });

  const lookUp = async (name: string): Promise<Registry | null> => {
    const listed = at.registries.find((entry) => entry.name.toLowerCase() === name.toLowerCase());

    if (listed !== undefined) return listed;

    // Not listed (a group whose registries the login can't list): read where it would be.
    for (const groupId of [registryGroup, at.projectGroup]) {
      const read = await readableRegistry(arm, idIn(groupId, name));

      if (read !== null) return read;
    }

    return null;
  };

  const pair = at.named ?? stagingRegistryName(registryName);
  const found = await lookUp(pair);

  if (found !== null) return planned(found.id, found);

  if (!at.existing || sameId(registryGroup, at.projectGroup) || (await mayMakeRegistriesIn(arm, registryGroup))) {
    const beside = planned(idIn(registryGroup, pair), null);

    // Beside a registry someone made, it takes that registry's ownership: made with its azine tags, so it is kept, handed on and deleted with it, never by a guest's destroy.
    return at.registryTags === null ? beside : { ...beside, input: { ...beside.input, madeWith: azineTagsOf(at.registryTags) } };
  }

  return planned(idIn(at.projectGroup, at.named ?? (await ownStagingName(registryName, at.projectGroup))), null);
}

/** Whether the login may make registries in a group; rights it can't read count as yes, and Azure's answer to the write decides. */
async function mayMakeRegistriesIn(arm: ArmClient, groupId: string): Promise<boolean> {
  const granted = await rightsAt(arm, groupId);

  return granted === null || allows(granted, "Microsoft.ContainerRegistry/registries/write");
}

/**
 * A staging registry in the Project's own group: `<private>stg<8 hex of
 * the group's ID>`, the private name cut so the whole fits Azure's 50
 * characters.
 */
async function ownStagingName(registryName: string, projectGroup: string): Promise<string> {
  return ownStagingRegistryName(registryName, await shortHash(projectGroup.toLowerCase(), 8));
}

/** Refuses, before any write, the registry named for the App when it is a private registry's staging registry (`registryIsStaging`). */
function refuseStagingRegistry<T extends Pick<Registry, "id" | "name" | "properties">>(registries: readonly T[], existing: T | null): void {
  const stagingOf = existing === null ? null : stagedFor(registries, existing);

  if (existing !== null && stagingOf !== null) throw registryIsStaging(existing.name, stagingOf.name);
}

/** Refuses, before any write, an existing resource group in a region the subscription's "Allowed locations" policy doesn't allow. */
function refuseGroupRegion(regions: Regions, group: { location: string } | null, name: string): void {
  const { allowed } = regions;

  if (allowed === null || allowed === "unreadable" || group === null || allowed.has(regionKey(group.location))) return;

  throw new AzineError("REGION_NOT_ALLOWED", `Resource group ${name} is in ${group.location}, which the "Allowed locations" policy there doesn't allow`, {
    next: { kind: "group-region-not-allowed" },
  });
}

/** A private registry's staging registry named as the App's registry: it only passes images through to the private one, which is the registry to name. Before any write. */
function registryIsStaging(registryName: string, privateRegistry: string): AzineError {
  return new AzineError("INVALID_ARGUMENTS", `The registry ${registryName} is the staging registry of the private registry ${privateRegistry}: it only passes images through to ${privateRegistry}, so an App can't run from it; nothing was changed`, {
    next: { kind: "registry-is-staging", privateRegistry },
    details: { registry: registryName, privateRegistry },
  });
}

/** `--private-registry` with an existing public registry: before any write. */
function registryNotPrivate(registryName: string): AzineError {
  return new AzineError("REGISTRY_NOT_PRIVATE", `The registry ${registryName} exists and is public, and azine doesn't make an existing registry private; nothing was changed`, {
    next: { kind: "registry-not-private" },
    details: { registry: registryName },
  });
}

function checkVnetForPrivate(environmentName: string, network: InfrastructureChoices["network"], environment: ManagedEnvironment | null, sentWhole: boolean, registryName: string): void {
  const inVnet = environment !== null && !sentWhole ? (environment.properties?.vnetConfiguration?.infrastructureSubnetId ?? null) !== null : network === "vnet";

  if (inVnet) return;

  throw noVnet(environmentName, { registry: registryName, exists: environment !== null && !sentWhole });
}

/**
 * The deploy's resource group, null when it doesn't exist. Azure refuses
 * the read of a group the login has no role on, whether or not it exists:
 * for a login that can't make groups either (one with a role on other
 * groups only), that is said as the group it can't use, before any write.
 */
async function readGroup(arm: ArmClient, subscription: string, name: string): Promise<ResourceGroup | null> {
  const group = `/subscriptions/${subscription}/resourceGroups/${name}`;

  return arm.get(group, apiVersions.resourceGroup, resourceGroup).catch(async (error: Error) => {
    if (!(error instanceof AzineError) || error.code !== "PERMISSION_DENIED" || (await canCreateResourceGroups(arm, subscription))) throw error;

    throw cantMakeGroups(subscription, `has no role on resource group ${name}`);
  });
}

/**
 * The Preview group, found first: the group as it is, null when it isn't
 * there and the login may make it, and `missing` when the login may not:
 * neither there, nor one it may read (a login with a role on production's
 * group alone is refused the read whether the group exists or not, observed
 * 2026-11-08).
 */
async function readPreviewGroup(arm: ArmClient, subscription: string, name: string): Promise<ResourceGroup | null | "missing"> {
  const group = await arm.get(`/subscriptions/${subscription}/resourceGroups/${name}`, apiVersions.resourceGroup, resourceGroup).catch(async (error: Error) => {
    if (!(error instanceof AzineError) || error.code !== "PERMISSION_DENIED" || (await canCreateResourceGroups(arm, subscription))) throw error;

    return "missing" as const;
  });

  if (group !== null) return group;

  return (await canCreateResourceGroups(arm, subscription)) ? null : "missing";
}

/**
 * Refuses a Preview deploy, before any read in the Preview group, whose
 * group is neither there nor one the login may make (PREVIEW_GROUP_MISSING),
 * so a caller reading the Preview's Apps first is refused for the group
 * rather than for an App the login can't see.
 */
export async function checkPreviewGroup(arm: ArmClient, subscription: string, name: string): Promise<void> {
  if ((await readPreviewGroup(arm, subscription, name)) === "missing") throw await previewGroupMissing(arm, subscription, name);
}

/** Whether the Preview group is there (true), not there and one the login may make (false), or neither ("missing"): a first deploy's CI offer reads it before asking. */
export async function previewGroupState(arm: ArmClient, subscription: string, name: string): Promise<boolean | "missing"> {
  const read = await readPreviewGroup(arm, subscription, name);

  return read === "missing" ? "missing" : read !== null;
}

/**
 * The tags of what the Preview group holds for every Preview: the group
 * itself and the env holder, `s=preview` with no `p=`, whichever deploy
 * makes them.
 */
export function previewGroupTags(projectId: string): Tags {
  return projectTags({ projectId, stage: { kind: "preview" } });
}

/** What planning the env holder reads of a Plan: a deploy's, or the bare one `ci` gives. */
type HolderPlanAt = Pick<Plan, "subscription" | "items"> & { region: { value: string } };

/** One App's keys Previews get as Previews turn on: production's values for them are copied to the env holder. */
export type PreviewsKeys = { target: DeployedApp; keys: readonly string[] };

/** The env holder's rows and writes as Previews turn on: `items` for the Plan (the holder Environment and the holder, never the Preview group, which CI's own Plan has), `set` the values. */
export type PreviewsEnvPlan = { items: PlanItem[]; set: HeldWrite[] };

/**
 * `ci init` and `ci update` turning Previews on: production's values of the
 * keys each App's Previews get, read from its App, and the env holder (with
 * its Environment in a Project with none) made or written with them, as
 * rows of CI's Plan, so a Preview's run never makes the holder under the
 * Previews' narrower identity. A key production's App no longer has is left
 * out. No key, no rows and nothing read.
 */
export async function planPreviewsEnv(arm: ArmClient, naming: Naming, at: { subscription: string; region: string; previewGroup: string; environment: string | null; tags?: ProjectTags | undefined }, apps: readonly PreviewsKeys[]): Promise<PreviewsEnvPlan> {
  const asked = apps.filter((entry) => entry.keys.length > 0);

  if (asked.length === 0) return { items: [], set: [] };

  const set: HeldWrite[] = [];

  for (const entry of asked) {
    const read = await readDeployedValues(arm, entry.target);

    for (const key of read.keys) {
      if (entry.keys.includes(key.name) && key.value !== null) set.push({ app: entry.target.app, place: { scope: "preview" }, name: key.name, value: key.value });
    }
  }

  if (set.length === 0) return { items: [], set };

  const items = await planEnvHolder(arm, naming, { subscription: at.subscription, region: { value: at.region }, items: [] }, at.previewGroup, at.environment, at.tags);

  return { items: items.filter((entry) => entry.kind !== "preview-group"), set };
}

/**
 * What a production deploy adds when a key is ticked for Preview or
 * Development: the Preview group, found or made, and the env holder in it,
 * made or written with the values. Before any write: a group neither there
 * nor one the login may make is PREVIEW_GROUP_MISSING, with the way round
 * it a production deploy has.
 *
 * `environment`: production's Environment when the Plan has none of its
 * own, as the Link names it, so a Function App's apply can write the
 * holder; null when the Project has none, its Apps all on Functions: a
 * holder not there yet then runs in the holder Environment, made in the
 * Preview group with it. A holder that is there keeps the Environment it
 * runs in. `projectOwn`: the Project's own tags, on what the Plan creates.
 */
export async function planEnvHolder(arm: ArmClient, naming: Naming, plan: HolderPlanAt, previewGroup: string, environment: string | null, projectOwn?: ProjectTags): Promise<PlanItem[]> {
  const { projectId } = naming;
  const found = await readPreviewGroup(arm, plan.subscription, previewGroup);

  if (found === "missing") throw await previewGroupMissing(arm, plan.subscription, previewGroup, "production");

  refuseDeletingGroup(found);

  const groupId = `/subscriptions/${plan.subscription}/resourceGroups/${previewGroup}`;
  const holderAt = { subscription: plan.subscription, previewGroup, exists: found !== null };
  const holderId = await envHolderId(arm, naming, holderAt);
  const holder = found === null ? null : await arm.get(holderId, apiVersions.job, holderRead);
  const tags = previewGroupTags(projectId);
  const own = plan.items.some((entry) => entry.kind === "environment");
  // Production's, else the holder Environment: read when the holder isn't there to be made in it, or runs in it.
  const holderEnvironment = own || environment !== null ? null : await holderEnvironmentId(arm, naming, holderAt);
  const runsIn = holder?.properties?.environmentId ?? environment ?? holderEnvironment;

  const items = diffPlan({ projectId, stage: productionStage }, [
    { kind: "preview-group", id: groupId, name: previewGroup, location: plan.region.value, wanted: true, existing: found === null ? null : { tags: found.tags ?? {} }, madeWith: tags },
    ...(holderEnvironment === null ? [] : await holderEnvironmentInputs(arm, holderEnvironment, holder, { groupFound: found !== null, location: plan.region.value, projectId })),
    { kind: "env-holder", id: holderId, name: nameOf(holderId), location: plan.region.value, wanted: true, existing: holder === null ? null : { tags: holder.tags ?? {} }, madeWith: tags, change: "Preview and Development values" },
  ]).map((item) => (item.kind === "env-holder" && !own && runsIn !== null ? { ...item, runsIn } : item));

  const subscription = `/subscriptions/${plan.subscription}`;

  await checkRights(arm, deployRights(items, { subscription, group: { id: groupId, exists: found !== null } }, { newGroup: newGroupHint, roleAssignment: roleAssignmentHint }, () => undefined));

  return tagItems(items, projectOwn, "production");
}

/**
 * The Preview group `--preview-group` names on a production deploy whose
 * Plan needs none: when it is there, its row, kept as it is, for azine.json
 * to link; null when it isn't there (being deleted, or one this login can't
 * see), its name then saved for the first Preview deploy to make or find.
 * Nothing is written either way.
 */
export async function namedPreviewGroup(arm: ArmClient, plan: Plan, name: string): Promise<PlanItem | null> {
  const id = `/subscriptions/${plan.subscription}/resourceGroups/${name}`;

  const found = await whenRefused(arm.get(id, apiVersions.resourceGroup, resourceGroup), null);

  if (found === null || isDeletingGroup(found)) return null;

  const [item] = diffPlan({ projectId: plan.projectId, stage: productionStage }, [{ kind: "preview-group", id, name, location: plan.region.value, wanted: true, existing: { tags: found.tags ?? {} }, madeWith: previewGroupTags(plan.projectId) }]);

  return item === undefined ? null : { ...item, action: "keep" };
}

/**
 * The holder Environment `id` as a Plan's input, for a Project with no
 * Environment of its own: there when the env holder isn't there yet, to be
 * made in it, or runs in it; none when the holder runs in another. Read
 * when the Preview group is there (`groupFound`).
 */
async function holderEnvironmentInputs(arm: ArmClient, id: string, holder: { properties?: { environmentId?: string | null | undefined } | null | undefined } | null, at: { groupFound: boolean; location: string; projectId: string }): Promise<PlanInput[]> {
  const madeIn = at.groupFound ? await arm.get(id, apiVersions.environment, managedEnvironment) : null;
  const runsIn = holder?.properties?.environmentId ?? id;

  if (holder !== null && !sameId(runsIn, id)) return [];

  return [{ kind: "holder-environment", id, name: nameOf(id), location: at.location, wanted: true, existing: madeIn === null ? null : { tags: madeIn.tags ?? {} }, madeWith: previewGroupTags(at.projectId) }];
}

/** PREVIEW_GROUP_MISSING: the group to ask for, in the subscription named as the person knows it; a production deploy's hint adds the way round it, its keys unticked for Preview and Development. */
async function previewGroupMissing(arm: ArmClient, subscription: string, name: string, stage: "preview" | "production" = "preview"): Promise<AzineError> {
  const found = await readSubscriptionOffer(arm, subscription);
  const named = found?.displayName ?? subscription;

  return new AzineError("PREVIEW_GROUP_MISSING", `${name} doesn't exist, and this login may not create resource groups`, {
    next: { kind: "preview-group-missing", group: name, subscription: named, production: stage === "production" },
    details: { resourceGroup: name, subscription },
  });
}

/**
 * RESOURCE_GROUP_DELETING, as the Plan's reading refuses it, for a read
 * before the Plan that failed: while Azure deletes a group it still
 * answers a Container App's GET in it (observed 2026-12-01), so a
 * redeploy finds its App there and its next read may fail. Read only once a read failed: none more for a deploy that
 * goes on. A group this login can't read is left to the Plan's reading.
 */
export async function refuseGroupDeleting(arm: ArmClient, subscription: string, name: string): Promise<void> {
  refuseDeletingGroup(await whenRefused(arm.get(`/subscriptions/${subscription}/resourceGroups/${name}`, apiVersions.resourceGroup, resourceGroup), null));
}

/**
 * Refuses, before any write, a deploy into a resource group Azure is
 * still deleting (an earlier destroy's one delete, or someone's in the
 * portal): Azure refuses every write into it (`409
 * ResourceGroupBeingDeleted`) until it is gone, which takes up to about
 * 25 minutes. The same for the Project's own group and another Project's
 * picked as existing.
 */
function refuseDeletingGroup(group: ResourceGroup | null): void {
  if (group === null || !isDeletingGroup(group)) return;

  throw new AzineError("RESOURCE_GROUP_DELETING", `Resource group ${group.name} is still being deleted, and Azure takes nothing new into it until it is gone; nothing was changed`, {
    next: { kind: "group-deleting", group: group.name },
    details: { resourceGroup: group.name },
  });
}

/**
 * How long Azure takes to delete a resource group holding an Environment,
 * as azine's messages say it: about 27 minutes (observed 2026-11-04), 25
 * (observed 2026-11-08), nearly all of it the Environment's delete.
 */
export const groupDeleteTime = "about 25 minutes";

/** Whether Azure is deleting a resource group (`provisioningState: Deleting`): it takes nothing new until it is gone. */
export function isDeletingGroup(group: ResourceGroup): boolean {
  return group.properties?.provisioningState.toLowerCase() === "deleting";
}

/** What reading a pasted registry ID found: the registry, or why it can't be picked, in words a picker shows as they are. */
export type RegistryById = { found: Registry } | { found: null; problem: "not-an-id" | "refused" | "not-found"; why: string };

/**
 * Reads the registry a person pasted the ID of (a registry in another
 * subscription is picked by its ID), for a picker to say at once whether it
 * can be used. ARM answers 404 both for a registry that isn't there and for
 * a subscription the login has no role in (which one it sends there is
 * untested), so a missing one says both; a refused read says the login
 * can't read it. The CLI shows `why` as it is.
 */
export async function readRegistryById(arm: ArmClient, id: string): Promise<RegistryById> {
  if (registryIdParts(id) === null) return { found: null, problem: "not-an-id", why: "not a registry's resource ID: /subscriptions/…/providers/Microsoft.ContainerRegistry/registries/<name>" };

  const read = await whenRefused(arm.get(id, apiVersions.registry, registry), "refused" as const);

  if (read === "refused") return { found: null, problem: "refused", why: "this login can't read that registry" };

  if (read === null) return { found: null, problem: "not-found", why: "no registry at this ID, or this login can't see its subscription" };

  return { found: read };
}

/**
 * The Environment a deploy names by its resource ID, as it is on Azure: one
 * someone made, so one that isn't there is ENVIRONMENT_NOT_FOUND, and one in
 * another subscription than the deploy's INVALID_ARGUMENTS. A refused read
 * throws as Azure answered it. The Plan refuses each the same way; read on
 * its own, a terminal says so before its other questions.
 */
export async function readEnvironmentById(arm: ArmClient, id: string, subscription: string): Promise<ManagedEnvironment> {
  checkEnvironmentSubscription(id, subscription);

  const found = await arm.get(id, apiVersions.environment, managedEnvironment);

  if (found === null) throw environmentByIdNotFound(id);

  return found;
}

/**
 * The registry a deploy names by its resource ID, as it is on Azure: one
 * that isn't there is REGISTRY_NOT_FOUND, or RESOURCE_GROUP_DELETING while
 * Azure is still deleting its group. A refused read throws as Azure
 * answered it. The Plan refuses each the same way.
 */
export async function readNamedRegistry(arm: ArmClient, id: string): Promise<Registry> {
  const found = await arm.get(id, apiVersions.registry, registry);

  if (found !== null) return found;

  await groupStates(arm, "").refuse(id, { holds: `the registry ${nameOf(id)}`, instead: "registry" });

  throw registryByIdNotFound(id);
}

/** What a deleting group holds that the deploy needs, and the choice to make otherwise instead of waiting for it. */
type DeletingGroupUse = { holds: string; instead?: "registry" | "dns-zone" | "subnet" };

/** How the Plan names each kind of resource it writes or uses, for a deleting group that holds one. */
const kindLabels: Record<ResourceKind, string> = {
  provider: "resource provider",
  "resource-group": "resource group",
  "preview-group": "Preview group",
  "virtual-network": "VNet",
  subnet: "subnet",
  "log-analytics": "Log Analytics workspace",
  environment: "Environment",
  registry: "registry",
  "staging-registry": "staging registry",
  "private-endpoint": "private endpoint",
  "dns-zone": "private DNS zone",
  "dns-zone-link": "zone link",
  identity: "identity",
  "pull-grant": "role assignment",
  "push-grant": "role assignment",
  "list-grant": "role assignment",
  reader: "role assignment",
  "holder-environment": "holder Environment",
  "env-holder": "env holder",
  "build-tools": "registry's build tools",
  "container-app": "Container App",
  job: "Container Apps job",
  "storage-account": "storage account",
  "functions-plan": "Functions plan",
  "function-app": "Function App",
};

/**
 * The state checks of the resource groups a Plan writes in or depends on
 * besides the deploy's own (`own`, which its first read covers): each group
 * read once, where its resource ID says it is (its own subscription), and
 * one Azure is deleting refused as RESOURCE_GROUP_DELETING naming it,
 * before any write. A group the login can't read is skipped: Azure's `409
 * ResourceGroupBeingDeleted` at the write catches it, mapped by the ARM
 * client to the same code.
 */
function groupStates(arm: ArmClient, own: string) {
  const reads = new Map<string, Promise<ResourceGroup | null>>([[own.toLowerCase(), Promise.resolve(null)]]);

  const read = (groupId: string) => {
    const key = groupId.toLowerCase();
    const known = reads.get(key);

    if (known !== undefined) return known;

    const reading = whenRefused(arm.get(groupId, apiVersions.resourceGroup, resourceGroup), null);

    reads.set(key, reading);

    return reading;
  };

  const refuseIfDeleting = (group: ResourceGroup | null, use: DeletingGroupUse) => {
    if (group === null || !isDeletingGroup(group)) return;

    const wait = `Azure can take ${groupDeleteTime} to finish deleting ${group.name}, and ${use.holds} goes with it`;

    throw new AzineError("RESOURCE_GROUP_DELETING", `Resource group ${group.name}, which holds ${use.holds}, is still being deleted, and Azure takes nothing new into it until it is gone; nothing was changed`, {
      next: { kind: "group-deleting-holds", group: group.name, wait, instead: use.instead ?? null },
      details: { resourceGroup: group.name },
    });
  };

  return {
    /** Refuses when the group `id` is in (or is) is being deleted. */
    async refuse(id: string, use: DeletingGroupUse): Promise<void> {
      const groupId = groupIdOf(id);

      if (groupId !== null) refuseIfDeleting(await read(groupId), use);
    },
    /** The same for every resource listed, their groups read together, the first deleting one in order refused. */
    async refuseAll(uses: (DeletingGroupUse & { id: string })[]): Promise<void> {
      const found = await allInOrder(uses.map(({ id }) => {
        const groupId = groupIdOf(id);

        return groupId === null ? Promise.resolve(null) : read(groupId);
      }));

      found.forEach((group, index) => {
        const use = uses[index];

        if (use !== undefined) refuseIfDeleting(group, use);
      });
    },
  };
}

/** A brought subnet (`--subnet`), its VNet's group first: refused when Azure is deleting it, as the subnet may read as gone already. */
async function readBroughtSubnetOutside(arm: ArmClient, groups: ReturnType<typeof groupStates>, subnet: string): ReturnType<typeof readBroughtSubnet> {
  await groups.refuse(subnet, { holds: `the subnet's VNet ${nameOf(vnetOfSubnet(subnet))}`, instead: "subnet" });

  return readBroughtSubnet(arm, subnet);
}

/** Whether Azure reports a resource's provisioning Failed. */
function provisioningFailed(resource: { properties?: { provisioningState?: string | undefined } | undefined }): boolean {
  return resource.properties?.provisioningState?.toLowerCase() === "failed";
}

/**
 * The App resources the Plan names its Shared rows' owners from
 * (`sharedWith`), as a shared resource carries its Project alone: the
 * Container Apps of each subscription a Shared row is in (a registry in
 * another subscription has its Project's Apps there), one list each, as
 * destroy reads them. None without a Shared row; a login refused a list
 * names no owner there.
 */
async function sharedOwnersApps(arm: ArmClient, subscription: string, shared: PlanInput[]): Promise<ContainerApp[]> {
  const subscriptions = [...new Set(shared.map((input) => (subscriptionOf(input.id) ?? subscription).toLowerCase()))];
  const listed = await Promise.all(subscriptions.map((id) => whenRefused(arm.list(`/subscriptions/${id}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp), [])));

  return listed.flat();
}

/**
 * Refuses, before any write, a Plan that uses a Shared or Borrowed
 * resource left Failed: this Project never sends it again nor deletes it.
 */
function refuseFailedNotOwned(inputs: PlanInput[], items: PlanItem[]): void {
  const failed = items.find((entry, index) => entry.ownership !== "owned" && inputs[index]?.existing?.failed === true);

  if (failed === undefined) return;

  throw new AzineError("AZURE_OPERATION_FAILED", `${failed.kind} ${failed.name} is in provisioning state Failed, and this Project didn't make it, so azine won't send it again or delete it`, {
    next: { kind: "failed-not-owned", name: failed.name },
    details: { azureCode: "ProvisioningFailed", resource: failed.id },
  });
}

/**
 * Refuses, before any write, a Plan whose resource group, Environment or
 * registry was picked as existing when the Project was linked and is now
 * gone: azine never recreates what it didn't make.
 */
function checkPickedStillExist(choices: InfrastructureChoices, found: { group: object | null; environment: object | null; registry: object | null }): void {
  const picked = new Set(choices.existing ?? []);

  const gone = (code: "RESOURCE_GROUP_NOT_FOUND" | "ENVIRONMENT_NOT_FOUND" | "REGISTRY_NOT_FOUND", what: string, name: string, field: PickedAsExisting) =>
    new AzineError(code, `${what} ${name}, which azine.json names, is gone; someone else made it, so azine won't recreate it`, {
      next: { kind: "picked-gone", what, name, field },
      details: { [field]: name },
    });

  if (picked.has("resourceGroup") && found.group === null) throw gone("RESOURCE_GROUP_NOT_FOUND", "Resource group", choices.resourceGroup, "resourceGroup");

  if (picked.has("environment") && found.environment === null) throw gone("ENVIRONMENT_NOT_FOUND", "Environment", choices.environment, "environment");

  if (picked.has("registry") && found.registry === null) throw gone("REGISTRY_NOT_FOUND", "Registry", choices.registry, "registry");
}

/**
 * Where Container Apps runs; where Flex Consumption runs, for a deploy
 * with a Function App (null for one without, or when the login can't read
 * it); and what the "Allowed locations" policy allows. All by ARM name.
 */
type Regions = { containerApps: string[]; functions: string[] | null; allowed: Set<string> | null | "unreadable" };

/** What the deploy runs on, as a region refusal names it. */
const functionsService = "Azure Functions (Flex Consumption)";

/**
 * Where Container Apps runs, where Flex Consumption runs when `withFunctions`, and what the policy allows, for a deploy into
 * `group` (null before it is known). A Project with a Function App needs both services: its Function Apps on Flex
 * Consumption, and the env holder's Environment, or a Container App added later, in the same region.
 */
async function regionsOf(arm: ArmClient, subscription: string, group: string | null, withFunctions: boolean, onAssignments?: PlanOptions["onAssignments"]): Promise<Regions> {
  const [app, locations, allowed, flex] = await Promise.all([
    arm.get(`/subscriptions/${subscription}/providers/Microsoft.App`, apiVersions.provider, provider),
    arm.list(`/subscriptions/${subscription}/locations`, apiVersions.location, location),
    allowedRegions(arm, subscription, group, onAssignments),
    withFunctions ? flexConsumptionRegions(arm, subscription) : Promise.resolve(null),
  ]);

  // ARM lists Container Apps' regions, and Flex Consumption's, by display name.
  const names = new Map(locations.flatMap((entry) => [[regionKey(entry.displayName), entry.name], [regionKey(entry.name), entry.name]]));
  const armName = (name: string) => names.get(regionKey(name)) ?? regionKey(name);

  const containerApps = (app?.resourceTypes ?? []).filter((type) => type.resourceType.toLowerCase() === "managedenvironments").flatMap((type) => type.locations.map(armName));
  const functions = flex === null ? null : flex.map((entry) => armName(entry.properties?.displayName ?? entry.name));

  return { containerApps, functions, allowed };
}

/**
 * The regions a Flex Consumption plan can go to, as the subscription
 * lists them: what `az functionapp list-flexconsumption-locations` reads
 * (https://learn.microsoft.com/en-us/azure/azure-functions/flex-consumption-how-to#view-currently-supported-regions).
 * Null when the login may not read them: the list then isn't narrowed, and
 * Azure's refusal of the plan's write says so instead.
 */
async function flexConsumptionRegions(arm: ArmClient, subscription: string): Promise<z.infer<typeof geoRegion>[] | null> {
  return arm.list(`/subscriptions/${subscription}/providers/Microsoft.Web/geoRegions?sku=FlexConsumption`, apiVersions.geoRegions, geoRegion).catch((error: Error) => {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return null;

    throw error;
  });
}

/** The regions every App of the deploy runs in, before the policy: Container Apps', and Flex Consumption's too with a Function App. An empty list: unknown. */
function offeredRegions(regions: Regions): string[] {
  const { containerApps, functions } = regions;

  if (functions === null || functions.length === 0) return containerApps;

  return containerApps.length === 0 ? functions : containerApps.filter((name) => functions.includes(name));
}

/** The regions offered that the policy allows: where a new resource group can go. */
function usableRegions(regions: Regions): string[] {
  const { allowed } = regions;
  const restricted = allowed !== null && allowed !== "unreadable";

  return offeredRegions(regions).filter((name) => !restricted || allowed.has(name));
}

/** A region a new resource group can go to: its ARM name and display name. */
export type RegionOption = { name: string; displayName: string };

/**
 * The regions a new resource group can go to: where Container Apps runs,
 * and Flex Consumption too when `withFunctions` (a deploy with a Function
 * App), less what the subscription's "Allowed locations" policy forbids,
 * sorted by display name; `restricted` when a readable policy narrowed the
 * list.
 */
export async function regionOptions(arm: ArmClient, subscription: string, withFunctions = false): Promise<{ regions: RegionOption[]; restricted: boolean }> {
  const [regions, locations] = await Promise.all([regionsOf(arm, subscription, null, withFunctions), arm.list(`/subscriptions/${subscription}/locations`, apiVersions.location, location)]);
  const { allowed } = regions;
  const restricted = allowed !== null && allowed !== "unreadable";
  const displayNames = new Map(locations.map((entry) => [entry.name, entry.displayName]));

  const options = [...new Set(usableRegions(regions))].map((name) => ({ name, displayName: displayNames.get(name) ?? name })).toSorted((a, b) => a.displayName.localeCompare(b.displayName, "en"));

  return { regions: options, restricted };
}

/**
 * The region a deploy into this subscription defaults to before its
 * Environment is known: as the Plan would choose it for new ones, so it is
 * one Container Apps runs in (and Flex Consumption, when `withFunctions`)
 * and the policy allows (read at `group`, when it is known).
 */
export async function defaultRegion(arm: ArmClient, subscription: string, candidates: InfrastructureChoices["region"], group: string | null = null, withFunctions = false): Promise<RegionChoice> {
  return chooseRegion(candidates, await regionsOf(arm, subscription, group, withFunctions), null, null);
}

/**
 * The region a first deploy's Plan will choose, for the names that have it
 * and are needed before the Plan: from the same choices, read the same way.
 */
export async function regionToName(arm: ArmClient, choices: Pick<InfrastructureChoices, "subscription" | "resourceGroup" | "environment" | "region" | "subnet" | "withFunctions">): Promise<string> {
  const { subscription, resourceGroup: group, environment, region, subnet } = choices;

  if (region.given !== undefined) return regionKey(region.given.value);

  const existingGroup = group === "" ? null : await arm.get(`/subscriptions/${subscription}/resourceGroups/${group}`, apiVersions.resourceGroup, resourceGroup);
  const environmentThere = environment !== "" && (existingGroup !== null || environmentIdParts(environment) !== null);

  const [regions, found, vnet] = await Promise.all([
    regionsOf(arm, subscription, group === "" ? null : group, choices.withFunctions === true),
    environmentThere ? arm.get(environmentIdOf(subscription, group, environment), apiVersions.environment, managedEnvironment) : null,
    subnet === undefined ? null : whenRefused(arm.get(vnetOfSubnet(subnet), apiVersions.virtualNetwork, located), null),
  ]);

  return chooseRegion(region, regions, found?.location ?? null, existingGroup?.location ?? null, vnet?.location ?? null).value;
}

/** Where a resource is. */
const located = z.object({ location: z.string() });

/** Where a region nothing in this deploy can change comes from, as a refusal names it. */
const fixedBy = {
  link: "The Project's region in azine.json",
  environment: "The Environment's region",
  network: "The VNet's region",
  "resource-group": "The resource group's region",
} as const;

/**
 * Refuses, before any write, a region the deploy can't choose (the
 * Link's, an existing Environment's, VNet's or resource group's) when the
 * deploy has a Function App and Flex Consumption doesn't run there. The
 * Link's region is the Project's, which can't move: the way on is a new
 * Project. Any other is a resource group's, which can't change either:
 * the way on is another group.
 */
function refuseWithoutFunctions(regions: Regions, region: string, source: keyof typeof fixedBy): void {
  const { functions } = regions;

  if (functions === null || functions.length === 0 || functions.includes(region)) return;

  const usable = usableRegions(regions);
  const unmoved = source === "link" ? "a Project's region" : "a resource group's region";

  throw new AzineError("INVALID_ARGUMENTS", `${fixedBy[source]} is ${region}, where ${functionsService} doesn't run, and ${unmoved} can't change`, {
    next: { kind: "functions-region-fixed", regions: usable, fixedBy: source === "link" ? "project" : "resource-group" },
    details: { region, regions: usable },
  });
}

/** A region nothing in the deploy can change, once a Function App can go there. */
function fixedRegion(regions: Regions, value: string, source: Exclude<keyof typeof fixedBy, "link">): RegionChoice {
  const key = regionKey(value);

  refuseWithoutFunctions(regions, key, source);

  return { value: key, source };
}

/**
 * The region new resources go to: `--region` or the Link's as given, else
 * an existing Environment's or resource group's, else the last used or the
 * one nearest the time zone, when every App of the deploy runs there (Container Apps, and Flex Consumption with a Function App) and the policy
 * allows it, else the first region that fits. A region given or fixed where a Function App can't go is refused.
 */
function chooseRegion(candidates: InfrastructureChoices["region"], regions: Regions, environmentRegion: string | null, groupRegion: string | null, networkRegion: string | null = null): RegionChoice {
  const { allowed } = regions;
  const restricted = allowed !== null && allowed !== "unreadable";
  const offered = offeredRegions(regions);
  const usable = usableRegions(regions);
  const { given } = candidates;

  if (given !== undefined) {
    const value = regionKey(given.value);

    // The Link's region is the Project's: a flag can't move it.
    if (given.source === "link") refuseWithoutFunctions(regions, value, "link");

    if (offered.length > 0 && !offered.includes(value)) {
      const containerApps = regions.containerApps.length > 0 && !regions.containerApps.includes(value);

      throw new AzineError("INVALID_ARGUMENTS", `${containerApps ? "Container Apps" : functionsService} doesn't run in ${given.value}`, {
        next: { kind: "region-unsupported", regions: usable },
        // A Function App's refusal lists the regions it can take, which the hint shortens.
        ...(!containerApps && { details: { region: value, regions: usable } }),
      });
    }

    if (restricted && !allowed.has(value)) {
      throw new AzineError("REGION_NOT_ALLOWED", `The subscription's "Allowed locations" policy doesn't allow ${given.value}; it allows ${[...allowed].join(", ")}`, {
        // The Link's region can't be changed by a flag; only the policy can let the Project back in.
        next: given.source === "link" ? { kind: "linked-region-not-allowed", region: given.value } : { kind: "region-not-allowed", regions: usable },
      });
    }

    return { value, source: given.source };
  }

  if (environmentRegion !== null) return fixedRegion(regions, environmentRegion, "environment");

  // A brought subnet's VNet: the Environment must be in its region.
  if (networkRegion !== null) return fixedRegion(regions, networkRegion, "network");

  if (groupRegion !== null) return fixedRegion(regions, groupRegion, "resource-group");

  const remembered = [
    { value: candidates.lastUsed, source: "last-used" as const },
    { value: candidates.timeZone, source: "time-zone" as const },
    { value: fallbackRegion, source: "default" as const },
  ];

  for (const candidate of remembered) {
    if (candidate.value !== undefined && (usable.length === 0 || usable.includes(regionKey(candidate.value)))) {
      return { value: regionKey(candidate.value), source: candidate.source };
    }
  }

  return { value: usable[0] ?? fallbackRegion, source: "policy" };
}

/** Refuses with PROVIDER_NOT_REGISTERED, before any write, when a provider isn't registered and the login can't register it. */
async function checkProviders(arm: ArmClient, subscription: string, unregistered: string[]): Promise<void> {
  if (unregistered.length === 0) return;

  // Rights that can't be read are learned from the registration itself, which comes before any other write.
  const granted = await rightsAt(arm, `/subscriptions/${subscription}`);
  const refused = granted === null ? [] : unregistered.filter((namespace) => !allows(granted, `${namespace}/register/action`));

  if (refused.length > 0) throw providerNotRegistered(subscription, refused);
}

/**
 * Refuses with PERMISSION_DENIED, before any write, when the login can't
 * do `action` at `scope` (an existing resource, group or subscription:
 * Azure answers rights per scope, so the narrowest one that exists).
 * Contributor, for one, can't create or delete role assignments, which
 * azine needs for the identity's AcrPull: without this check a deploy
 * would make half the resources first. Rights that can't be read are
 * learned from Azure's refusal of the write itself.
 */
export async function checkRight(arm: ArmClient, scope: string, action: string, why: string, next?: NextStep): Promise<void> {
  const granted = await rightsAt(arm, scope);

  if (granted === null || allows(granted, action)) return;

  throw new AzineError("PERMISSION_DENIED", `This login can't do ${action} on ${scope}, which azine needs to ${why}; nothing was changed`, { ...(next === undefined ? { hint: roleAssignmentHint } : { next }), details: { action, scope } });
}

/** Whether the login may make a resource group in the subscription; when its rights can't be read, Azure's answer to the write decides. */
export async function canCreateResourceGroups(arm: ArmClient, subscription: string): Promise<boolean> {
  const granted = await rightsAt(arm, `/subscriptions/${subscription}`);

  return granted === null || allows(granted, "Microsoft.Resources/subscriptions/resourceGroups/write");
}

const newGroupHint: NextStep = { kind: "new-group" };

/** PERMISSION_DENIED for a login that can't make resource groups and can't use the one it needs (`why`: what it lacks), before any write. */
export function cantMakeGroups(subscription: string, why: string): AzineError {
  return new AzineError("PERMISSION_DENIED", `This login ${why} and can't make resource groups in subscription ${subscription}; nothing was changed`, {
    next: newGroupHint,
    details: { action: "Microsoft.Resources/subscriptions/resourceGroups/write", scope: `/subscriptions/${subscription}` },
  });
}

const roleAssignmentHint =
  "ask the subscription's owner for Owner, User Access Administrator or Role Based Access Control Administrator on that scope (Contributor can't manage role assignments), then run the same command again";

/** PREVIEW_GROUP_MISSING's hint on a production deploy ends with this clause, which a person's screen shows as a line of its own. */
