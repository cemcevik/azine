import { z } from "zod";

import { aRecordSet, containerApp, containerAppJob, groupOf, managedEnvironment, networkApiVersion, privateDnsZone, privateDnsZoneGroup, privateEndpoint, registry, resourceGroup, sameId, subnet as subnetSchema, subscriptionOf, userAssignedIdentity, virtualNetwork, virtualNetworkLink, workspace, nameOf } from "./arm/resources.ts";
import { targetOf } from "./target.ts";
import { doorIds, zoneGroupName } from "./endpoints.ts";
import { AzineError, whenRefused } from "./errors.ts";
import { apiVersions } from "./api-versions.ts";
import { checkRight, isDeletingGroup, environmentWorkspaceId, projectResourceIds, runningIn, withoutGoing } from "./infrastructure.ts";
import { heldAssignment } from "./rights.ts";
import { builtInRole, pullRoles } from "./roles.ts";
import { grantId, isAbacRegistry, pullGrant } from "./registry-access.ts";
import { assignmentFound } from "./rights.ts";
import { buildToolsPrefix } from "./build-tools.ts";
import { isPrivateRegistry, stagingRegistryName } from "./import.ts";
import { allows, groupDeleteAction, rightsAt } from "./rights.ts";
import { registryIdParts, registryName } from "./names.ts";
import { functionsSubnetName, vnetIds, vnetLeft, vnetOfSubnet } from "./network.ts";
import { madeForProject, ownerOf, ownershipOf } from "./plan.ts";
import { envHolderId, holderEnvironmentId, holderRead } from "./env-holder.ts";
import { previewDestroyInputs } from "./preview-remove.ts";
import { planPurge } from "./purge.ts";
import { resourceUsers } from "./shared-use.ts";
import { previewRepositories, projectRepositories } from "./stage.ts";
import { madeEndpointSubnetName } from "./subnets.ts";
import { appImagesPrefix } from "./destroy.ts";
import { diffDestroy } from "./destroy-diff.ts";
import { ciDestroyInputs } from "./ci-destroy.ts";
import { ciNames, ciRoleName } from "./ci-setup.ts";
import { previewIdentityChoice } from "./resource-names.ts";
import { settledIdentity } from "./settled-names.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ContainerApp, ContainerAppJob, ResourceGroup } from "./arm/resources.ts";
import type { Tags } from "./plan.ts";
import type { NamedApp, Naming } from "./resource-names.ts";
import type { ResourceUsers } from "./shared-use.ts";
import type { DestroyInput, Contained, DestroyedProject, DestroyPlan } from "./destroy.ts";
import type { NextStep } from "./next-step.ts";

// The destroy's reads: what Azure has of the Project's resources, as the
// diff (destroy-diff.ts) takes it, and the destroy Plan made from them. The
// apply (destroy-apply.ts) reads some of them again at a step's turn.

/** Whether any tagged image is left under `prefix` in the registry, which the caller reads (the engine has no registry client). */
export type ImagesLeft = (registry: { id: string; name: string; loginServer: string }, prefix: string) => Promise<boolean>;

export const named = z.object({ id: z.string(), name: z.string(), tags: z.record(z.string(), z.string()).nullish() });

const tagsOf = (resource: { tags?: Tags | null | undefined } | null) => (resource === null ? null : { tags: resource.tags ?? {} });

/** A resource nobody uses: what `resourceUsers` finds for one that is gone. */
export const nobody: ResourceUsers = { users: [], unseen: 0, elsewhere: 0 };

/** The Container Apps and Jobs that pull images from the registry at `loginServer`, made by anyone, with their tags when they carry some. */
export function pullingFrom(pullers: (ContainerApp | ContainerAppJob)[], loginServer: string | null): Contained[] {
  if (loginServer === null) return [];

  return pullers.flatMap((puller) =>
    (puller.properties?.configuration?.registries ?? []).some((entry) => entry.server.toLowerCase() === loginServer.toLowerCase()) ? [{ id: puller.id, name: puller.name, ...("tags" in puller && { tags: puller.tags }) }] : [],
  );
}

/** Of `pullers`, the Project's own that run an image of its production Apps from the registry at `loginServer`, told by the image's repository. `contents`: what its group holds, whose tags say which are its own. */
function runningImagesOf(pullers: (ContainerApp | ContainerAppJob)[], loginServer: string | null, projectId: string, contents: Contained[]): NonNullable<DestroyInput["runsImages"]> {
  const pulling = new Set(pullingFrom(pullers, loginServer).map((entry) => entry.id));
  const own = (id: string) => contents.some((entry) => sameId(entry.id, id) && ownerOf(entry.tags ?? {}) === projectId);
  const ours = (image: string) => image.includes(`/${projectRepositories(projectId)}`) && !image.includes(`/${previewRepositories(projectId)}`);

  return pullers.flatMap(({ id, name, properties }) => (pulling.has(id) && own(id) && (properties?.template?.containers ?? []).some(({ image }) => ours(image)) ? [{ id, name }] : []));
}

/** The Project's own Container Apps and Function Apps among what the group holds that the Plan's `items` leave. */
function appsStaying(contents: Contained[], items: DestroyPlan["items"], projectId: string): string[] {
  return contents.flatMap(({ id, tags }) => (/\/(containerApps|sites)\/[^/]+$/i.test(id) && ownerOf(tags ?? {}) === projectId && !items.some((entry) => entry.action === "delete" && sameId(entry.id, id)) ? [id] : []));
}

/** Every Container Apps Job in the subscription, made by anyone: they hold an Environment and pull from registries too. */
export function listJobs(arm: ArmClient, subscription: string): Promise<ContainerAppJob[]> {
  return arm.list(`/subscriptions/${subscription}/providers/Microsoft.App/jobs`, apiVersions.job, containerAppJob);
}

/**
 * The Container Apps and Jobs that could pull from the registry `registryId`:
 * the Project's subscription's, and for a registry in another subscription
 * that one's too, where an App pulling with the registry's admin
 * credentials holds no AcrPull and is found no other way. A list the login
 * can't read there fails the destroy, as one in the Project's own
 * subscription does: nothing is deleted unaccounted for.
 */
export async function pullersOf(arm: ArmClient, subscription: string, registryId: string, known?: (ContainerApp | ContainerAppJob)[]): Promise<(ContainerApp | ContainerAppJob)[]> {
  const listIn = async (at: string) => {
    const [apps, jobs] = await Promise.all([arm.list(`/subscriptions/${at}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp), listJobs(arm, at)]);

    return [...apps, ...jobs];
  };

  const registrySubscription = subscriptionOf(registryId);
  const own = known ?? (await listIn(subscription));

  return registrySubscription === null || registrySubscription.toLowerCase() === subscription.toLowerCase() ? own : [...own, ...(await listIn(registrySubscription))];
}

/**
 * Reads what the Project has in Azure and returns its destroy Plan. Only
 * reads: nothing is written before the Plan is confirmed.
 */
export async function planDestroy(arm: ArmClient, project: NamedApp, given: DestroyedProject, imagesLeft?: ImagesLeft): Promise<DestroyPlan> {
  const { environment: environmentGiven, registry: registryGiven } = given;

  // With CI set up, before any read: CI's identities may read only their own group, so the refusal comes ahead of a read they can't make.
  if (given.ci !== undefined && given.only === undefined) await checkRight(arm, `/subscriptions/${given.subscription}/resourceGroups/${given.resourceGroup}`, "Microsoft.Authorization/roleDefinitions/delete", `remove ${ciRoleName(project.projectId)}`, ciDestroyHint);

  // No Environment or registry: a Project of Function Apps alone.
  if (environmentGiven === undefined || registryGiven === undefined) return planFunctionsDestroy(arm, project, given);

  const target = { ...given, environment: environmentGiven, registry: registryGiven };
  const subscription = `/subscriptions/${target.subscription}`;
  const group = `${subscription}/resourceGroups/${target.resourceGroup}`;

  const [existingGroup, registries, listedApps, foundEnvironment, listedJobs] = await Promise.all([
    arm.get(group, apiVersions.resourceGroup, resourceGroup),
    arm.list(`${subscription}/providers/Microsoft.ContainerRegistry/registries`, apiVersions.registry, registry),
    arm.list(`${subscription}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp),
    arm.get(target.environment, apiVersions.environment, managedEnvironment),
    listJobs(arm, target.subscription),
  ]);

  // An earlier destroy's one delete of the group is still running: everything in it goes with it, so there is nothing to plan or send.
  if (existingGroup?.properties?.provisioningState.toLowerCase() === "deleting") {
    return {
      version: 1,
      operation: "destroy",
      projectId: project.projectId,
      stage: project.stage,
      app: project.app,
      subscription: target.subscription,
      resourceGroup: target.resourceGroup,
      items: [],
      gone: [],
      registry: null,
      deleting: { id: existingGroup.id, name: existingGroup.name },
    };
  }

  // The Link names the registry by name, or by its full ID (one in another group, or one the login can't list).
  const registryIsId = registryIdParts(target.registry) !== null;
  const registryNamed = registryName(target.registry);

  const listedRegistry = registryIsId
    ? (registries.find((entry) => sameId(entry.id, target.registry)) ?? (await arm.get(target.registry, apiVersions.registry, registry)))
    : (registries.find((entry) => entry.name.toLowerCase() === target.registry.toLowerCase()) ?? null);

  const registryAt = listedRegistry?.id ?? (registryIsId ? target.registry : `${group}/providers/Microsoft.ContainerRegistry/registries/${target.registry}`);
  // The registry's group, outside the Project's own: read once, for its Plan row and for whether Azure is deleting it.
  const registryGroupId = sameId(groupOf(registryAt), group) ? null : groupOf(registryAt);
  const registryGroup = registryGroupId === null ? null : await readGroup(arm, registryGroupId);
  // A registry in a group Azure is deleting goes with the group, the pull rights on it and the images with it: nothing is sent into the group,
  // where Azure refuses every write until it is gone (409 ResourceGroupBeingDeleted), and it counts as gone.
  const registryGoing = registryGroup !== null && registryGroup !== "refused" && isDeletingGroup(registryGroup);
  const existingRegistry = registryGoing ? null : listedRegistry;

  // The Environment's group, outside the Project's own, read once as well (the registry's when they share one): an Environment in a group Azure is deleting
  // goes with it, the Reader on it and the VNet and door beside it too; nothing is sent into the group (as for the registry).
  // Read only when destroy may write there: an Environment azine made (the Project's, or another's it holds a Reader on), or a private registry's door
  // beside it. Someone else's Environment, with no door, gets nothing sent, so it costs no read.
  const environmentGroupId = sameId(groupOf(target.environment), group) ? null : groupOf(target.environment);
  const writesThere = (foundEnvironment !== null && ownershipOf(project, "environment", foundEnvironment.tags ?? {}) !== "borrowed") || (existingRegistry !== null && isPrivateRegistry(existingRegistry)) || target.stagingRegistry !== undefined;

  const environmentGroup =
    environmentGroupId === null || !writesThere ? null : registryGroupId !== null && sameId(environmentGroupId, registryGroupId) ? registryGroup : await readGroup(arm, environmentGroupId);

  const environmentGoing = environmentGroup !== null && environmentGroup !== "refused" && isDeletingGroup(environmentGroup);
  const environment = environmentGoing ? null : foundEnvironment;

  const loginServer = existingRegistry?.properties?.loginServer ?? null;
  const listedPullers = existingRegistry === null ? [] : await pullersOf(arm, target.subscription, existingRegistry.id, [...listedApps, ...listedJobs]);

  // What runs in the Environment or pulls from the registry in a group Azure is deleting goes with the group: it uses neither.
  const users = [...runningIn([...listedApps, ...listedJobs], target.environment), ...pullingFrom(listedPullers, loginServer)];
  // The groups read above, as staying or being deleted: not read again.
  const read = [{ id: registryGroupId, going: registryGoing }, { id: writesThere ? environmentGroupId : null, going: environmentGoing }];
  const known = { staying: [group, ...read.flatMap(({ id, going }) => (id === null || going ? [] : [id]))], deleting: read.flatMap(({ id, going }) => (id !== null && going ? [id] : [])) };
  const using = new Set((await withoutGoing(arm, users, known)).map(({ id }) => id.toLowerCase()));
  const stays = ({ id }: { id: string }) => using.has(id.toLowerCase()) || !users.some((user) => sameId(user.id, id));
  const [apps, allJobs, pullers] = [listedApps.filter(stays), listedJobs.filter(stays), listedPullers.filter(stays)];
  const jobs = environment === null ? [] : runningIn(allJobs, target.environment);

  const ids = await projectResourceIds(arm, project, { groupExists: existingGroup !== null, resourceGroup: group, environment: target.environment, registry: registryAt });

  const { registry: registryId } = ids;
  const environmentName = nameOf(target.environment);

  // Each App in turn, in the Link's order: its rows come together.
  const ownInputs: DestroyInput[] = [];
  const shared = { environment: environment === null ? null : target.environment, environmentId: target.environment, registryId, registry: existingRegistry?.id ?? null, registryAbac: isAbacRegistry(existingRegistry), environmentGoing };

  for (const entry of target.apps) ownInputs.push(...(await appInputs(arm, project, { groupId: group, groupExists: existingGroup !== null, entry, only: target.only, listed: apps, shared })));

  // The Environment's VNet, wherever its subnet is; with the Environment gone, the one azine would have made beside it.
  const subnet = environment?.properties?.vnetConfiguration?.infrastructureSubnetId ?? null;
  const vnets = await vnetIds(arm, project.naming, { groupId: group, environmentId: target.environment, exists: existingGroup !== null });
  const environmentLeft = subnet === null && environment === null && !environmentGoing && existingGroup !== null;
  const vnetId = subnet !== null ? vnetOfSubnet(subnet) : environmentLeft ? await vnetLeft(arm, project.naming, { named: vnets.beside, groupId: groupOf(target.environment) }) : vnets.beside;

  const privateRegistry = existingRegistry !== null && isPrivateRegistry(existingRegistry);
  const stagingName = target.stagingRegistry ?? stagingRegistryName(registryNamed);
  // With the private registry gone (a destroy cut short between the two deletes), the staging registry the Link names still goes.
  const findsStaging = privateRegistry || (existingRegistry === null && target.stagingRegistry !== undefined);
  // Beside the private registry, or in the Project's own group (a login that couldn't make registries in the registry's): read there when the login can't list it.
  const stagingIn = [groupOf(registryId), group].map((groupId) => `${groupId}/providers/Microsoft.ContainerRegistry/registries/${stagingName}`);

  const foundStaging = findsStaging
    ? (registries.find((entry) => entry.name.toLowerCase() === stagingName.toLowerCase()) ??
      (await firstReadable(stagingIn.map((id) => () => arm.get(id, apiVersions.registry, registry)))))
    : null;

  // One beside a registry going with its group goes with it too.
  const staging = registryGoing && foundStaging !== null && sameId(groupOf(foundStaging.id), registryGroupId ?? "") ? null : foundStaging;

  // `destroy --app` of an App that runs no image (a Function App) wipes none.
  // Nor does one whose images other Apps run, sharing its build: they go with the last of them, or the Project.
  const onlyImageless = target.only !== undefined && target.apps.some((entry) => entry.name === target.only && (!targetOf(entry).runsImage || entry.sharesImages === true));

  // A private registry's images are looked for in its staging registry: its own data plane is out of reach.
  const wipedFrom = privateRegistry ? staging : existingRegistry;
  const wipeServer = wipedFrom?.properties?.loginServer ?? null;

  // Log Analytics is the Project's only beside an Environment of its own: one it borrowed, or another Project's, keeps its workspace out of the Plan and out of "already gone".
  // With the Environment gone, the workspace azine made beside it is still looked for.
  // One going with its group is still read as it was: Azure answers GETs in a group it is deleting.
  const ownEnvironment = foundEnvironment === null || madeForProject(foundEnvironment.tags ?? {}, project.projectId);

  const workspaceId = ownEnvironment ? await environmentWorkspaceId(arm, project, { environment: target.environment, found: foundEnvironment, groupExists: existingGroup !== null }) : null;

  const [logs, contents, registryUsers, environmentUsers, vnet, imagesInRegistry, buildToolsInRegistry, buildToolsInStaging] = await Promise.all([
    environment === null || workspaceId === null ? Promise.resolve(null) : arm.get(workspaceId, apiVersions.workspace, workspace),
    existingGroup === null ? Promise.resolve([]) : arm.list(`${group}/resources`, apiVersions.resourceGroup, named),
    existingRegistry === null ? Promise.resolve(nobody) : resourceUsers(arm, target.subscription, existingRegistry.id),
    environment === null ? Promise.resolve(nobody) : resourceUsers(arm, target.subscription, target.environment),
    // Only a VNet Environment has one; with the Environment gone, a VNet azine made beside it is still the Project's to delete.
    environmentGoing || (subnet === null && (environment !== null || existingGroup === null))
      ? Promise.resolve(null)
      : // A VNet in a group this login can't read isn't the Project's to delete.
        whenRefused(arm.get(vnetId, networkApiVersion, virtualNetwork), null),
    // A Function App pushed no image: `destroy --app` of one wipes nothing.
    // With no way to look (no check given, no login server), or a registry that won't answer, the wipe is planned: it finds out for itself.
    onlyImageless
      ? Promise.resolve(false)
      : wipedFrom === null || wipeServer === null || imagesLeft === undefined
      ? Promise.resolve(true)
      : imagesLeft({ id: wipedFrom.id, name: wipedFrom.name, loginServer: wipeServer }, target.only === undefined ? projectRepositories(project.projectId) : appImagesPrefix(project.projectId, target.only)).catch(() => true),
    // A public registry's build tools get a row only when found there.
    privateRegistry || existingRegistry === null || loginServer === null || imagesLeft === undefined
      ? Promise.resolve(false)
      : imagesLeft({ id: existingRegistry.id, name: existingRegistry.name, loginServer }, buildToolsPrefix).catch(() => false),
    // A private registry's are in its staging registry, where its builds in Azure run, whose own API answers from here.
    !privateRegistry || staging === null || wipeServer === null || imagesLeft === undefined
      ? Promise.resolve(false)
      : imagesLeft({ id: staging.id, name: staging.name, loginServer: wipeServer }, buildToolsPrefix).catch(() => false),
  ]);

  // A private registry's door from the VNet, as the deploy made it: only a Project with a private registry (or one the Link remembers) has one.
  // One in the Environment's group goes with it when Azure is deleting that group.
  const door =
    !environmentGoing && (privateRegistry || target.stagingRegistry !== undefined)
      ? await readDoor(arm, { vnetId, registryName: existingRegistry?.name ?? registryNamed, group: groupOf(target.environment), namedZone: target.dnsZone, pulling: pullingFrom(runningIn([...apps, ...allJobs], target.environment), loginServer) })
      : null;

  // The endpoints' subnet azine made in a VNet someone else made: one the Link names with --endpoint-subnet is theirs.
  const madeEndpointSubnet = `${vnetId}/subnets/${madeEndpointSubnetName}`;
  const broughtLayout = subnet !== null && !sameId(subnet, `${vnetId}/subnets/environment`);

  const endpointSubnet =
    door !== null && broughtLayout && (target.endpointSubnet === undefined || !sameId(target.endpointSubnet, madeEndpointSubnet))
      ? await firstReadable([() => arm.get(madeEndpointSubnet, networkApiVersion, subnetSchema)])
      : null;

  // A Functions-only Project's VNet, which a first Container App may have stayed out of: the Project's to delete too,
  // looked for only by a whole destroy of a Project with a Function App.
  const functionsVnetId = vnets.project;
  const joinsOwnSubnet = target.apps.some((entry) => targetOf(entry).subnet !== undefined);
  const functionsVnet = existingGroup === null || target.only !== undefined || !joinsOwnSubnet || sameId(functionsVnetId, vnetId) ? null : await arm.get(functionsVnetId, networkApiVersion, virtualNetwork);

  // Every Preview, the Preview identity and the Preview group go first, a whole destroy's alone: the Environment and registry then hold none of them.
  const previews = target.only === undefined && target.preview !== undefined ? await previewInputs(arm, project.naming, { subscription: target.subscription, preview: target.preview, registry: existingRegistry?.id ?? null, abac: isAbacRegistry(existingRegistry) }) : [];

  // What ci init made, a whole destroy's alone: the diff puts its rows first.
  const stagingRegistry = target.stagingRegistry === undefined ? null : (staging?.id ?? `${groupOf(registryId)}/providers/Microsoft.ContainerRegistry/registries/${target.stagingRegistry}`);
  // The CI grants' IDs follow each registry's mode: one gone was azine's, so ABAC.
  const modes = { registryAbac: existingRegistry === null || isAbacRegistry(existingRegistry), stagingAbac: staging === null || isAbacRegistry(staging) };
  const ci = target.only === undefined ? await ciDestroyInputs(arm, { ...(await ciPlaceOf(arm, project, target)), environment: target.environment, registry: registryId, stagingRegistry, ...modes }, target.ci ?? null) : [];

  const inputs: DestroyInput[] = [
    ...ci,
    ...previews,
    ...ownInputs,
    ...(await releasedFunctionsSubnet(arm, project, { groupId: group, groupExists: existingGroup !== null, target, environmentSubnet: subnet, environmentGoing })),
    {
      kind: "registry",
      id: registryId,
      name: existingRegistry?.name ?? registryNamed,
      existing: tagsOf(existingRegistry),
      contents: pullingFrom(pullers, loginServer),
      imagesLeft: imagesInRegistry,
      runsImages: runningImagesOf(pullers, loginServer, project.projectId, contents),
      buildTools: buildToolsInRegistry,
      ...registryUsers,
    },
    // Only a private registry has one: none is "already gone" for a public one.
    ...(staging === null ? [] : [{ kind: "staging-registry", id: staging.id, name: staging.name, existing: tagsOf(staging), buildTools: buildToolsInStaging } as const]),
    // The registry's group, outside the Project's own: the last one out deletes it. One Azure is deleting goes on its own.
    ...(registryGroupId === null || registryGoing ? [] : [await registryGroupInput(arm, registryGroupId, project.projectId, registryGroup)]),
    {
      kind: "environment",
      id: target.environment,
      name: environmentName,
      existing: tagsOf(environment),
      contents: [...runningIn(apps, target.environment).map(({ id, name, tags }) => ({ id, name, tags })), ...jobs.map(({ id, name }) => ({ id, name }))],
      ...environmentUsers,
    },
    ...(workspaceId !== null ? [{ kind: "log-analytics", id: workspaceId, name: nameOf(workspaceId), existing: tagsOf(logs) } as const] : []),
    ...(door?.inputs ?? []),
    ...(endpointSubnet === null ? [] : [{ kind: "subnet", id: endpointSubnet.id, name: endpointSubnet.name, existing: { tags: {} } } as const]),
    // Never "already gone" for a default-network Environment, which has none.
    ...(vnet === null ? [] : [{ kind: "virtual-network", id: vnet.id, name: vnet.name, existing: tagsOf(vnet) } as const]),
    ...(functionsVnet === null ? [] : [{ kind: "virtual-network", id: functionsVnet.id, name: functionsVnet.name, existing: tagsOf(functionsVnet) } as const]),
    { kind: "resource-group", id: group, name: target.resourceGroup, existing: tagsOf(existingGroup), contents },
  ];

  const registryInput = inputs.find((input) => input.kind === "registry");

  if (privateRegistry && registryInput !== undefined && existingRegistry !== null) {
    const purge = await planPurge(arm, { registryId: existingRegistry.id, environment: environment === null ? null : target.environment, subscription: target.subscription, resourceGroup: target.resourceGroup, project, tags: target.tags });

    registryInput.private = { staging: staging?.id ?? null, purge };
  }

  const diffed = diffDestroy(project, inputs, target.only === undefined ? {} : { only: target.only }, arm.telemetry);
  const { gone } = diffed;
  // The Function Apps' subnet in a VNet this destroy deletes goes with it: a whole destroy shows `- Virtual network` alone.
  const vnetDeleted = (subnetId: string) => diffed.items.some((entry) => entry.kind === "virtual-network" && entry.action === "delete" && sameId(entry.id, vnetOfSubnet(subnetId)));
  const items = diffed.items.filter((entry) => !(entry.kind === "subnet" && entry.name === functionsSubnetName && entry.action === "delete" && vnetDeleted(entry.id)));

  // The assignments go after the Container App: the right to remove them is checked before anything is deleted.
  const pullRemoved = items.find((entry) => entry.kind === "pull-grant" && entry.action === "delete");

  if (existingRegistry !== null && pullRemoved !== undefined) {
    await checkRight(arm, existingRegistry.id, "Microsoft.Authorization/roleAssignments/delete", `remove the App's identity's ${pullRemoved.name} from the registry`);
  }

  if (items.some((entry) => entry.kind === "reader" && entry.action === "delete")) {
    await checkRight(arm, target.environment, "Microsoft.Authorization/roleAssignments/delete", `remove the App's identity's Reader from ${environmentName}`);
  }

  await checkCiRights(arm, items);

  const plan: DestroyPlan = {
    version: 1,
    operation: "destroy",
    projectId: project.projectId,
    stage: project.stage,
    app: project.app,
    subscription: target.subscription,
    resourceGroup: target.resourceGroup,
    items,
    gone,
    registry: existingRegistry === null ? null : { id: existingRegistry.id, name: existingRegistry.name, loginServer, abac: isAbacRegistry(existingRegistry) },
    apps: target.only === undefined ? target.apps.map((entry) => entry.name) : [target.only],
  };

  const staying = target.only === undefined ? appsStaying(contents, items, project.projectId) : [];

  if (staying.length > 0) plan.staying = staying;

  if (target.only !== undefined) plan.only = target.only;

  if (privateRegistry) plan.staging = staging === null ? null : { id: staging.id, name: staging.name, loginServer: wipeServer, abac: isAbacRegistry(staging) };

  return plan;
}

/**
 * The Preview group's part of a whole destroy: the group `stages.preview`
 * names, its Container Apps and what is in it, the env holder, and the
 * Preview identity with its AcrPull on the registry, read under the names
 * the Preview deploy gave them (`planPreviewInfrastructure`). A group that
 * is gone is "already gone", nothing in it read.
 */
async function previewInputs(arm: ArmClient, naming: Naming, at: { subscription: string; preview: NonNullable<DestroyedProject["preview"]>; registry: string | null; abac: boolean }): Promise<DestroyInput[]> {
  const { projectId } = naming;
  const groupId = `/subscriptions/${at.subscription}/resourceGroups/${at.preview.resourceGroup}`;
  const group = await arm.get(groupId, apiVersions.resourceGroup, resourceGroup);
  const place = { id: groupId, name: at.preview.resourceGroup, borrowed: at.preview.borrowed };

  if (group === null) return previewDestroyInputs(projectId, { group: { ...place, existing: null, contents: [] }, apps: [], holder: null, identity: null, acrPull: null });

  const holderAt = { subscription: at.subscription, previewGroup: at.preview.resourceGroup };
  const identityId = await settledIdentity(arm, await previewIdentityChoice(naming), { groupId, projectId, given: { on: at.registry ?? groupId, roles: pullRoles } });

  const [contents, apps, identity, holder, holderEnvironment] = await Promise.all([
    arm.list(`${groupId}/resources`, apiVersions.resourceGroup, named),
    arm.list(`${groupId}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp),
    arm.get(identityId, apiVersions.identity, userAssignedIdentity),
    arm.get(await envHolderId(arm, naming, holderAt), apiVersions.job, holderRead),
    // The holder Environment of a Project whose Apps all run on Functions.
    arm.get(await holderEnvironmentId(arm, naming, holderAt), apiVersions.environment, managedEnvironment),
  ]);

  // By the registry's mode, as the Preview deploy gave it.
  const grant = pullGrant(at.abac, projectId);
  const acrPullId = at.registry === null ? "" : await grantId(at.registry, identityId, grant);

  const acrPull =
    identity === null || at.registry === null
      ? null
      : await heldAssignment(arm, at.registry, identity.properties.principalId, grant.role.id, acrPullId, at.registry, at.abac ? projectRepositories(projectId) : undefined);

  return previewDestroyInputs(projectId, {
    group: { ...place, existing: tagsOf(group), contents },
    apps,
    functions: contents,
    holder,
    holderEnvironment,
    identity,
    acrPull: acrPull === null ? null : { id: acrPull.id, name: grant.role.name, ...(assignmentFound(acrPull, acrPullId)?.borrowed === true && { borrowed: true as const }) },
  });
}

/** The Environment and registry the Project's Apps share, as destroy found them: their IDs, and null for one that doesn't exist. */
type SharedFound = { environmentId: string; environment: string | null; registryId: string; registry: string | null; registryAbac: boolean; environmentGoing?: boolean };

/**
 * One App's own resources, in the order destroy removes them: what its
 * Target reads (`ownForDestroy`: a Container App; a Function App, its plan
 * and storage account), and for an App the destroy removes, the
 * identity's AcrPull and Reader when its Target makes them, and its
 * identity, under whatever name they were made (a person with the rights
 * may have made one by hand). Another App `destroy --app` keeps is its own
 * resource alone.
 */
async function appInputs(
  arm: ArmClient,
  project: NamedApp,
  at: { groupId: string; groupExists: boolean; entry: DestroyedProject["apps"][number]; only: string | undefined; listed: ContainerApp[]; shared: SharedFound | null },
): Promise<DestroyInput[]> {
  const { entry, shared } = at;
  const appTarget = targetOf(entry);
  const appProject = { ...project, app: entry.name };
  const own = await appTarget.ownForDestroy(arm, appProject, { groupId: at.groupId, groupExists: at.groupExists, resourceName: entry.resourceName, listed: at.listed });
  const inputs: DestroyInput[] = own.map((resource) => ({ ...resource, app: entry.name }));

  if (at.only !== undefined && entry.name !== at.only) return inputs.slice(0, 1);

  const ids = await projectResourceIds(arm, appProject, { groupExists: at.groupExists, resourceGroup: at.groupId, environment: shared?.environmentId ?? at.groupId, registry: shared?.registryId ?? at.groupId });
  const identity = at.groupExists ? await arm.get(ids.identity, apiVersions.identity, userAssignedIdentity) : null;
  const principalId = identity?.properties.principalId ?? null;
  const roles: DestroyInput[] = [];

  if (shared !== null && appTarget.ownKinds.includes("pull-grant")) {
    // By the registry's mode, as the deploy gave it: AcrPull keeps its ID.
    const grant = pullGrant(shared.registryAbac, project.projectId);
    const acrPullId = shared.registry === null ? ids.acrPull : await grantId(shared.registry, ids.identity, grant);

    const [acrPull, reader] = await Promise.all([
      shared.registry === null ? Promise.resolve(null) : heldAssignment(arm, shared.registry, principalId, grant.role.id, acrPullId, shared.registry, shared.registryAbac ? projectRepositories(project.projectId) : undefined),
      (shared.environment === null && shared.environmentGoing !== true) || !appTarget.ownKinds.includes("reader") ? Promise.resolve(null) : heldAssignment(arm, shared.environmentId, principalId, builtInRole.reader.id, ids.reader),
    ]);

    roles.push(
      { kind: "pull-grant", id: acrPull?.id ?? acrPullId, name: grant.role.name, existing: assignmentFound(acrPull, acrPullId), app: entry.name },
      // Only a Project using another Project's Environment has a Reader on it: one it never had isn't "already gone".
      // One on an Environment going with its group goes with it: already gone.
      ...(reader === null ? [] : [{ kind: "reader", id: reader.id, name: "Reader", existing: shared.environmentGoing === true ? null : assignmentFound(reader, ids.reader), app: entry.name } as const]),
    );
  }

  return [...inputs, ...roles, { kind: "identity", id: ids.identity, name: nameOf(ids.identity), existing: tagsOf(identity), app: entry.name }];
}

/**
 * The Function Apps' subnet a destroy releases, once it removes the
 * Project's last Function App (`destroy --app` of it, or a whole destroy;
 * Azure refuses the subnet's delete while any is joined): the one
 * `--functions-subnet` names, kept as someone else's; else the
 * `azine-functions` azine made in the Project's VNet (a Functions-only
 * Project's, else its Environment's, also in a VNet someone else made). A
 * whole destroy leaves the one in a Functions-only Project's VNet to that
 * VNet's own delete. The Function Apps outside this destroy still joined to it keep
 * it: read from the group's list of sites, each
 * naming its subnet in `properties.virtualNetworkSubnetId` (observed
 * 2026-11-22). None found: no row.
 */
async function releasedFunctionsSubnet(arm: ArmClient, project: NamedApp, at: { groupId: string; groupExists: boolean; target: DestroyedProject; environmentSubnet: string | null; environmentGoing?: boolean }): Promise<DestroyInput[]> {
  const { only } = at.target;
  // The Apps whose Target joins a subnet of its own: the Function Apps.
  const functionApps = at.target.apps.filter((entry) => targetOf(entry).subnet !== undefined);
  const joining = functionApps[0] === undefined ? undefined : targetOf(functionApps[0]).subnet;

  if (!at.groupExists || joining === undefined) return [];

  if (only !== undefined && (!functionApps.some((entry) => entry.name === only) || functionApps.some((entry) => entry.name !== only))) return [];

  // Someone else's subnet: never read for deletion; a login that can't read it gets no row.
  const readable = (id: string) =>
    whenRefused(arm.get(id, networkApiVersion, subnetSchema), null);

  if (at.target.functionsSubnet !== undefined) {
    const named = await readable(at.target.functionsSubnet);

    return named === null ? [] : [{ kind: "subnet", id: named.id, name: named.name, existing: { tags: {} }, borrowed: true }];
  }

  const { project: projectVnet } = await vnetIds(arm, project.naming, { groupId: at.groupId, environmentId: null });
  // The Environment's VNet goes with its group when Azure is deleting it.
  const environmentSubnet = at.environmentGoing === true ? null : (at.environmentSubnet ?? at.target.subnet ?? null);

  for (const vnet of [projectVnet, ...(environmentSubnet === null ? [] : [vnetOfSubnet(environmentSubnet)])]) {
    const found = await readable(`${vnet}/subnets/${joining.name}`);

    if (found === null) continue;

    if (only === undefined && sameId(vnet, projectVnet) && !(environmentSubnet !== null && sameId(vnet, vnetOfSubnet(environmentSubnet)))) return [];

    const range = found.properties?.addressPrefix ?? null;
    const leaving = new Set(functionApps.filter((entry) => only === undefined || entry.name === only).map((entry) => entry.resourceName.toLowerCase()));
    const sites = await joining.joined(arm, at.groupId);
    const usedBy = sites.filter((entry) => !leaving.has(entry.name.toLowerCase()) && sameId(entry.subnetId ?? "", found.id)).map((entry) => entry.name);

    return [{ kind: "subnet", id: found.id, name: found.name, existing: { tags: {} }, ...(range !== null && { addressRange: range }), ...(usedBy.length > 0 && { usedBy }) }];
  }

  return [];
}

/**
 * The destroy Plan of a Project whose Apps all run on Functions: no
 * Environment or registry was ever made, so only each App's own resources
 * and the group are read.
 */
async function planFunctionsDestroy(arm: ArmClient, project: NamedApp, target: DestroyedProject): Promise<DestroyPlan> {
  const subscription = `/subscriptions/${target.subscription}`;
  const group = `${subscription}/resourceGroups/${target.resourceGroup}`;
  const existingGroup = await arm.get(group, apiVersions.resourceGroup, resourceGroup);
  const base = { version: 1, operation: "destroy", projectId: project.projectId, stage: project.stage, app: project.app, subscription: target.subscription, resourceGroup: target.resourceGroup, registry: null } as const;

  // An earlier destroy's one delete of the group is still running: as for a Project on Container Apps, nothing to plan or send.
  if (existingGroup?.properties?.provisioningState.toLowerCase() === "deleting") return { ...base, items: [], gone: [], deleting: { id: existingGroup.id, name: existingGroup.name } };

  const ownInputs: DestroyInput[] = [];

  for (const entry of target.apps) ownInputs.push(...(await appInputs(arm, project, { groupId: group, groupExists: existingGroup !== null, entry, only: target.only, listed: [], shared: null })));

  const contents = existingGroup === null ? [] : await arm.list(`${group}/resources`, apiVersions.resourceGroup, named);
  // The Project's VNet, when it has one: deleted with the Project, its Function Apps' subnet with the last Function App.
  const { project: vnetId } = await vnetIds(arm, project.naming, { groupId: group, environmentId: null, exists: existingGroup !== null });
  const vnet = existingGroup === null ? null : await arm.get(vnetId, networkApiVersion, virtualNetwork);

  // Every Preview of the Function Apps and the Preview group go first, a whole destroy's alone, as in a Project on Container Apps.
  const previews = target.only === undefined && target.preview !== undefined ? await previewInputs(arm, project.naming, { subscription: target.subscription, preview: target.preview, registry: null, abac: false }) : [];

  // What ci init made: a Project of Function Apps alone has no Environment or registry, so no CI grants.
  const ci = target.only === undefined ? await ciDestroyInputs(arm, await ciPlaceOf(arm, project, target), target.ci ?? null) : [];

  const inputs: DestroyInput[] = [
    ...ci,
    ...previews,
    ...ownInputs,
    ...(await releasedFunctionsSubnet(arm, project, { groupId: group, groupExists: existingGroup !== null, target, environmentSubnet: null })),
    ...(vnet === null ? [] : [{ kind: "virtual-network", id: vnet.id, name: vnet.name, existing: tagsOf(vnet) } as const]),
    { kind: "resource-group", id: group, name: target.resourceGroup, existing: tagsOf(existingGroup), contents },
  ];

  const { items, gone } = diffDestroy(project, inputs, target.only === undefined ? {} : { only: target.only }, arm.telemetry);

  await checkCiRights(arm, items);

  const plan: DestroyPlan = { ...base, items, gone, apps: target.only === undefined ? target.apps.map((entry) => entry.name) : [target.only] };
  const staying = target.only === undefined ? appsStaying(contents, items, project.projectId) : [];

  if (staying.length > 0) plan.staying = staying;

  if (target.only !== undefined) plan.only = target.only;

  return plan;
}

/** Where the Project's CI lives, as `ci init` placed it: its Preview group whatever azine.json's `ci.previews` says, so an identity made before `--previews off` is found too. */
async function ciPlaceOf(arm: ArmClient, project: NamedApp, target: DestroyedProject) {
  const groups = { subscription: target.subscription, productionGroup: target.resourceGroup, previewGroup: target.preview?.resourceGroup ?? null };

  return { projectId: project.projectId, ...groups, names: await ciNames(arm, project.naming, groups) };
}

const ciDestroyHint: NextStep = { kind: "ci-destroy-from-terminal" };

/** Before any write, when the Plan deletes a CI role: the right to delete it where it was PUT, which CI's own role is denied, so CI can't run destroy. */
async function checkCiRights(arm: ArmClient, items: DestroyPlan["items"]): Promise<void> {
  for (const entry of items.filter((item) => item.kind === "ci-role" && item.action === "delete")) {
    await checkRight(arm, groupOf(entry.id), "Microsoft.Authorization/roleDefinitions/delete", `remove ${entry.name}`, ciDestroyHint);
  }
}

/** A resource group as read: null when it is gone, `refused` when the login may not read it. */
async function readGroup(arm: ArmClient, id: string): Promise<ResourceGroup | null | "refused"> {
  return arm.get(id, apiVersions.resourceGroup, resourceGroup).catch((error: Error) => (refusedRead(error) ? ("refused" as const) : Promise.reject(error)));
}

function refusedRead(error: Error): boolean {
  return error instanceof AzineError && error.code === "PERMISSION_DENIED";
}

/**
 * The destroy's input for the group a registry outside the Project's own
 * group is in, from its read (`found`): its tags, what is in it, and what
 * the login may not do there. Only the Project's own (handed on with the
 * registry) is read past its tags: another's gets no row.
 */
async function registryGroupInput(arm: ArmClient, id: string, projectId: string, found: ResourceGroup | null | "refused"): Promise<DestroyInput> {
  const input = { kind: "resource-group", id, name: nameOf(id), holdsRegistry: true } as const;

  if (found === "refused") return { ...input, existing: { tags: {} }, refused: "read" };

  if (found === null || !madeForProject(found.tags ?? {}, projectId)) return { ...input, existing: tagsOf(found) };

  const existing = { tags: found.tags ?? {} };

  const [contents, granted] = await Promise.all([
    arm.list(`${id}/resources`, apiVersions.resourceGroup, named).catch((error: Error) => (refusedRead(error) ? null : Promise.reject(error))),
    rightsAt(arm, id),
  ]);

  if (contents === null) return { ...input, existing, refused: "read" };

  // Rights that can't be read count as granted: Azure's refusal of the delete then says what is missing.
  return granted === null || allows(granted, groupDeleteAction) ? { ...input, existing, contents } : { ...input, existing, contents, refused: "delete" };
}

/** The first of `reads` that finds something, in order; one the login can't read counts as not found. */
async function firstReadable<T>(reads: (() => Promise<T | null>)[]): Promise<T | null> {
  for (const read of reads) {
    const found = await whenRefused(read(), null);

    if (found !== null) return found;
  }

  return null;
}

/**
 * The destroy's inputs for a VNet's door to a private registry: its
 * endpoint, the zone's link to the VNet and the zone, in the Environment's
 * group. The zone is the one the endpoint's zone group names, or the
 * Link's `--dns-zone`: one azine didn't make there is borrowed, never
 * deleted. What uses each besides the Project, with whose it is: the
 * endpoint's, what in the Environment pulls from the registry
 * (`pulling`); the link's, the VNet's other endpoints to registries; the
 * zone's, what is in it of others: records not of this registry, and links
 * to other VNets.
 */
async function readDoor(arm: ArmClient, at: { vnetId: string; registryName: string; group: string; namedZone?: string | undefined; pulling: Contained[] }): Promise<{ inputs: DestroyInput[] }> {
  const vnetName = nameOf(at.vnetId);
  const { endpoint: endpointId, zone: ownZoneId, link: ownLinkId } = doorIds(at.vnetId, at.registryName, at.group);

  const [endpoint, zoneGroup, siblings] = await Promise.all([
    arm.get(endpointId, networkApiVersion, privateEndpoint),
    arm.get(`${endpointId}/privateDnsZoneGroups/${zoneGroupName}`, networkApiVersion, privateDnsZoneGroup),
    endpointsIn(arm, at.vnetId, at.group),
  ]);

  const recordsIn = zoneGroup?.properties?.privateDnsZoneConfigs?.[0]?.properties?.privateDnsZoneId;
  const zoneId = recordsIn ?? at.namedZone ?? ownZoneId;
  const ownZone = sameId(zoneId, ownZoneId);

  const [zone, links] = await Promise.all([
    firstReadable([() => arm.get(zoneId, apiVersions.privateDns, privateDnsZone)]),
    ownZone ? Promise.resolve(null) : firstReadable([() => arm.list(`${zoneId}/virtualNetworkLinks`, apiVersions.privateDns, virtualNetworkLink)]),
  ]);

  // In a zone someone else made, the VNet's link is whichever one points at it: azine's own carries its tags.
  const link = ownZone ? await arm.get(ownLinkId, apiVersions.privateDns, virtualNetworkLink) : (links?.find((entry) => sameId(entry.properties?.virtualNetwork?.id ?? "", at.vnetId)) ?? null);

  const inputs: DestroyInput[] = [
    {
      kind: "private-endpoint",
      id: endpointId,
      name: endpoint?.name ?? nameOf(endpointId),
      existing: tagsOf(endpoint),
      contents: at.pulling,
      parts: (endpoint?.properties?.networkInterfaces ?? []).map((nic) => nic.id),
    },
    ...(ownZone || link !== null ? [{ kind: "dns-zone-link", id: link?.id ?? ownLinkId, name: link?.name ?? vnetName, existing: tagsOf(link), contents: siblings.filter((entry) => !sameId(entry.id, endpointId)) } as const] : []),
  ];

  // A zone named with --dns-zone, or linked to the VNet by someone else, is never the Project's.
  if (zone !== null) {
    inputs.push({ kind: "dns-zone", id: zone.id, name: zone.name, existing: ownZone ? tagsOf(zone) : { tags: {} }, contents: ownZone ? await othersIn(arm, zone.id, { vnetId: at.vnetId, registryName: at.registryName }) : [] });
  }

  return { inputs };
}

/** What is in a subnet: the endpoints and network interfaces Azure lists on it; nothing once it is gone. */
export async function subnetHolds(arm: ArmClient, subnetId: string): Promise<Contained[]> {
  const found = await arm.get(subnetId, networkApiVersion, subnetSchema);
  const ids = [...(found?.properties?.privateEndpoints ?? []), ...(found?.properties?.ipConfigurations ?? [])].map((entry) => entry.id);

  // A network interface's IP configuration is named by its interface: `<nic>/ipConfigurations/<name>`.
  return ids.map((id) => ({ id, name: nameOf(id.replace(/\/ipConfigurations\/[^/]+$/i, "")) }));
}

/** The VNet's endpoints to registries, in its Environment's group, with their tags: what its zone link serves. */
export async function endpointsIn(arm: ArmClient, vnetId: string, group: string): Promise<Contained[]> {
  const listed = await arm.list(`${group}/providers/Microsoft.Network/privateEndpoints`, networkApiVersion, privateEndpoint).catch((error: Error) => {
    if (error instanceof AzineError && (error.code === "PERMISSION_DENIED" || error.details?.status === 404)) return [];

    throw error;
  });

  return listed.flatMap((entry) => {
    const subnet = entry.properties?.subnet?.id;
    const reached = [...(entry.properties?.privateLinkServiceConnections ?? []), ...(entry.properties?.manualPrivateLinkServiceConnections ?? [])][0]?.properties?.privateLinkServiceId ?? "";

    return subnet !== undefined && sameId(vnetOfSubnet(subnet), vnetId) && /\/providers\/Microsoft\.ContainerRegistry\/registries\//i.test(reached) ? [{ id: entry.id, name: entry.name, tags: entry.tags }] : [];
  });
}

/** What a zone holds of others: A records not of this registry (`<registry>` and `<registry>.<region>.data`), and links to VNets other than this one, with their tags. */
export async function othersIn(arm: ArmClient, zoneId: string, ours: { vnetId: string; registryName: string } | null): Promise<Contained[]> {
  const [records, links] = await Promise.all([arm.list(`${zoneId}/A`, apiVersions.privateDns, aRecordSet), arm.list(`${zoneId}/virtualNetworkLinks`, apiVersions.privateDns, virtualNetworkLink)]);
  const name = ours?.registryName.toLowerCase();
  const ourRecord = (record: string) => name !== undefined && (record.toLowerCase() === name || (record.toLowerCase().startsWith(`${name}.`) && record.toLowerCase().endsWith(".data")));

  return [
    ...records.filter((record) => !ourRecord(record.name)).map(({ id, name: recordName }) => ({ id, name: recordName })),
    ...links.filter((entry) => ours === null || !sameId(entry.properties?.virtualNetwork?.id ?? "", ours.vnetId)).map(({ id, name: linkName, tags }) => ({ id, name: linkName, tags })),
  ];
}
