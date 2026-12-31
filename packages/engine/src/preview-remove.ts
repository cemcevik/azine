import { z } from "zod";

import { containerApp, registry, resourceGroup } from "./arm/resources.ts";
import { apiVersions } from "./api-versions.ts";
import { isPrivateRegistry } from "./import.ts";
import { registryIdParts, registryName } from "./names.ts";
import { appOf, branchTag, madeForApp, madeForProject, previewOf, previewTagged, refuseNewerTags, tagValue } from "./plan.ts";
import { planPurge, privateImagesItem } from "./purge.ts";
import { stageImagesPrefix } from "./destroy.ts";
import { previewRepositories } from "./stage.ts";
import { branchValues, envHolderId, readHolder } from "./env-holder.ts";
import { isAbacRegistry } from "./registry-access.ts";
import { checkPreviewRemover } from "./rights.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Registry } from "./arm/resources.ts";
import type { Contained, DestroyInput, DestroyItem, DestroyPlan } from "./destroy.ts";
import type { ImagesLeft } from "./destroy-reads.ts";
import type { Tags } from "./plan.ts";
import type { ProjectTags } from "./project-tags.ts";
import type { PurgePlan } from "./purge.ts";
import type { Naming } from "./resource-names.ts";
import type { PreviewStage } from "./stage.ts";
import type { TelemetrySink } from "./telemetry.ts";

// `azine preview rm`: a Preview's Apps and their images go, read and
// deleted only in the Preview group and the registry, so the Preview
// identity, which holds rights on those alone, can run it on a closed pull
// request. The Plan is a destroy Plan of the Preview's Stage, applied by
// the destroy's apply; it never names the group, which the Project's other
// Previews and the Preview identity share.

/** A resource the Preview group's list gives. */
const named = z.object({ id: z.string(), name: z.string(), tags: z.record(z.string(), z.string()).nullish() });

/** Where a Preview is: production's subscription and region, the Preview group, and production's Environment and registry, as `azine.json` names them. */
export type PreviewPlace = {
  subscription: string;
  /** The Preview group's name. */
  resourceGroup: string;
  /** Production's group, where a registry `azine.json` names by name alone is. */
  productionGroup: string;
  /** Production's region: the purge Job's, so the Environment isn't read for it. */
  region: string;
  /** The Environment's full resource ID. */
  environment?: string | undefined;
  /** The registry's name, or its full resource ID. */
  registry?: string | undefined;
  /** The Project's own tags, for the Job that purges a private registry. */
  tags?: ProjectTags | undefined;
};

/** What a Preview's removal found: its Apps in the Preview group, the registry's images, and the Project's other Previews there. */
export type PreviewFound = {
  /** Every Container App in the Preview group. */
  apps: Contained[];
  /** Everything in the Preview group, where a Function App Preview's site, plan, storage account and identity are. */
  contents?: Contained[];
  /** The registry, when it is there; `private` when only its network reaches it. */
  registry: { id: string; name: string; private: boolean } | null;
  /** A public registry: whether any tagged image is left under the Preview's prefix. */
  imagesLeft: boolean;
  /** A private registry with the Preview's Apps found: whether its images can be purged. */
  purge?: PurgePlan;
};

/** A Preview's removal: the destroy Plan, the Apps it removes, and the Project's other Previews kept (the Plan's `= Kept` row). */
export type PreviewRemoval = { items: DestroyItem[]; apps: string[]; others: string[] };

/**
 * The rows of a Preview's removal, from what was found: a delete for each
 * Container App azine made for this Project's Preview (its packed tag's
 * `s=preview` and `p=`), then its images, wiped from a public registry or
 * purged from a private one. Anything else in the Preview group is left:
 * another Preview's Apps, the Preview identity, what azine didn't make.
 */
export function diffPreviewRemove(projectId: string, stage: PreviewStage, found: PreviewFound, sink?: TelemetrySink): PreviewRemoval {
  refuseNewerTags(projectId, [...found.apps, ...(found.contents ?? [])].filter((resource) => madeForProject(resource.tags ?? {}, projectId)), undefined, sink);

  const ours = found.apps.flatMap((app) => {
    const tags = app.tags ?? {};
    const name = appOf(tags);

    return name !== null && madeForApp(tags, { projectId, stage, app: name }) ? [{ app, name }] : [];
  });

  // A Function App Preview's own resources, the site first.
  const functions = functionPreviewResources(projectId, found.contents ?? []).filter((entry) => madeForApp(entry.resource.tags ?? {}, { projectId, stage, app: entry.app }));
  const apps = [...new Set([...ours.map((entry) => entry.name), ...functions.map((entry) => entry.app)])];

  const others = [
    ...new Set([
      ...found.apps.flatMap((app) => {
        const tags = app.tags ?? {};
        const preview = previewOf(tags);

        return madeForProject(tags, projectId) && preview !== null && preview !== stage.name ? [preview] : [];
      }),
      ...functionPreviewResources(projectId, found.contents ?? []).flatMap((entry) => (entry.preview.name === stage.name ? [] : [entry.preview.name])),
    ]),
  ];

  const prefix = stageImagesPrefix(projectId, stage);

  const images: DestroyItem[] =
    found.registry === null
      ? []
      : found.registry.private
        ? found.purge === undefined
          ? []
          : [privateImagesItem(found.registry, found.purge, prefix)]
        : found.imagesLeft
          ? [{ kind: "images", id: `${found.registry.id}/repositories/${prefix}`, name: prefix, ownership: "owned", action: "delete", symbol: "-" }]
          : [];

  const items: DestroyItem[] = [
    ...ours.map(({ app, name }): DestroyItem => ({ kind: "container-app", id: app.id, name: app.name, ownership: "owned", action: "delete", symbol: "-", app: name })),
    ...functions.map(({ kind, resource, app }): DestroyItem => ({ kind, id: resource.id, name: resource.name, ownership: "owned", action: "delete", symbol: "-", app })),
    ...images,
  ];

  return { items, apps, others };
}

/**
 * Reads what the branch's Preview has and returns its removal's Plan.
 * Reads only the Preview group (the group, its Container Apps) and the
 * registry (the registry, the login's rights on it, its images); writes
 * nothing. A Preview group that isn't there holds no Preview. On a private
 * registry the images are purged only along with the Preview's Apps: a
 * Preview without any holds no images azine can look for, and a purge for
 * nothing would run a Job for minutes.
 */
export async function planPreviewRemove(arm: ArmClient, naming: Naming, stage: PreviewStage, place: PreviewPlace, imagesLeft?: ImagesLeft): Promise<{ plan: DestroyPlan; others: string[] }> {
  const { projectId } = naming;
  const registryId = previewRegistryId(place);

  // AcrDelete and Reader on the registry, asked before anything.
  if (registryId !== null) await checkPreviewRemover(arm, registryId);

  const groupId = `/subscriptions/${place.subscription}/resourceGroups/${place.resourceGroup}`;
  const group = await arm.get(groupId, apiVersions.resourceGroup, resourceGroup);
  const [apps, contents] = group === null ? [[], []] : await Promise.all([arm.list(`${groupId}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp), arm.list(`${groupId}/resources`, apiVersions.resourceGroup, named)]);

  const found = await readPreviewRegistry(arm, place);
  const loginServer = found?.properties?.loginServer ?? null;
  const privateOne = found !== null && isPrivateRegistry(found);
  const prefix = stageImagesPrefix(projectId, stage);
  const own = diffPreviewRemove(projectId, stage, { apps, registry: null, imagesLeft: false }, arm.telemetry);

  const left = found === null || privateOne || loginServer === null || imagesLeft === undefined ? false : await imagesLeft({ id: found.id, name: found.name, loginServer }, prefix).catch(() => true);

  const purge =
    found !== null && privateOne && own.apps.length > 0
      ? await planPurge(arm, {
          registryId: found.id,
          environment: place.environment ?? null,
          subscription: place.subscription,
          resourceGroup: place.resourceGroup,
          project: { projectId, stage, app: stage.name },
          location: place.region,
          tags: place.tags,
        })
      : undefined;

  const removal = diffPreviewRemove(projectId, stage, {
    apps,
    contents,
    registry: found === null ? null : { id: found.id, name: found.name, private: privateOne },
    imagesLeft: left,
    ...(purge !== undefined && { purge }),
  }, arm.telemetry);

  // The branch's own values on the env holder, after its Images in preview rm's Plan; the holder stays for the other Previews.
  const holderId = await envHolderId(arm, naming, { subscription: place.subscription, previewGroup: place.resourceGroup, exists: group !== null });
  const held = group === null ? null : await readHolder(arm, holderId, projectId);
  const values = held === null ? 0 : branchValues(held, stage.branch).length;
  const envValues: DestroyItem[] = values === 0 ? [] : [{ kind: "env-values", id: holderId, name: `${values} of ${stage.branch}'s own, on the env holder`, ownership: "owned", action: "delete", symbol: "-" }];

  const plan: DestroyPlan = {
    version: 1,
    operation: "destroy",
    projectId,
    stage,
    app: stage.name,
    subscription: place.subscription,
    resourceGroup: place.resourceGroup,
    items: [...removal.items, ...envValues],
    gone: [],
    registry: found === null ? null : { id: found.id, name: found.name, loginServer, abac: isAbacRegistry(found) },
    apps: removal.apps,
  };

  return { plan, others: removal.others };
}

/** The registry `azine.json` names, read: by its full ID, or by name in production's group. Null when it names none or it is gone. */
async function readPreviewRegistry(arm: ArmClient, place: Pick<PreviewPlace, "subscription" | "productionGroup" | "registry">): Promise<Registry | null> {
  const id = previewRegistryId(place);

  return id === null ? null : arm.get(id, apiVersions.registry, registry);
}

/** The full ID of the registry `azine.json` names; null when it names none. */
function previewRegistryId(place: Pick<PreviewPlace, "subscription" | "productionGroup" | "registry">): string | null {
  if (place.registry === undefined) return null;

  return registryIdParts(place.registry) !== null
    ? place.registry
    : `/subscriptions/${place.subscription}/resourceGroups/${place.productionGroup}/providers/Microsoft.ContainerRegistry/registries/${registryName(place.registry)}`;
}

/** The Previews' registry as a prune needs it: its name and login server, and whether only its network reaches it. */
export type PreviewRegistry = { id: string; name: string; loginServer: string | null; private: boolean };

/** Reads the registry the Previews push to, production's: one ARM read of the registry alone; null when there is none. */
export async function previewRegistry(arm: ArmClient, place: Pick<PreviewPlace, "subscription" | "productionGroup" | "registry">): Promise<PreviewRegistry | null> {
  const found = await readPreviewRegistry(arm, place);

  return found === null ? null : { id: found.id, name: found.name, loginServer: found.properties?.loginServer ?? null, private: isPrivateRegistry(found) };
}

/** A gone Preview's images: its name, and the prefix its repositories are under. */
export type GoneImages = { preview: string; prefix: string };

/**
 * The Previews whose images are left with no Preview: the names under
 * `azine/<projectId>/preview/` among the registry's `repositories` that
 * none of `living` (the Preview group's Previews) has, as when its Apps
 * were deleted outside azine. A Preview deploy running on another machine
 * pushes its image before its App exists, so a prune in between would take
 * that image, so a prune keeps a gone Preview's images while any was pushed
 * recently (`pushedRecently`).
 */
export function goneImagePreviews(projectId: string, repositories: string[], living: string[]): GoneImages[] {
  const root = previewRepositories(projectId);
  const names = new Set(repositories.flatMap((repository) => (repository.startsWith(root) ? [repository.slice(root.length).split("/")[0] ?? ""] : [])));

  return [...names]
    .filter((name) => name !== "" && !living.includes(name))
    .toSorted()
    .map((name) => ({ preview: name, prefix: `${root}${name}/` }));
}

/** How long a prune leaves a gone Preview's images after a push to any of its repositories. */
export const recentPushMinutes = 30;

/**
 * Whether any of a gone Preview's repositories was updated in the last
 * `recentPushMinutes`: `updated` holds each one's `lastUpdateTime` as the
 * registry gives it, null for one gone since it was listed. A Preview deploy on another machine pushes App by App before
 * its App exists, so one fresh repository keeps all of the Preview's. A
 * time later than `now`, a clock behind the registry's, counts as recent;
 * one that doesn't parse too, as nothing says it is old.
 */
export function pushedRecently(updated: (string | null)[], now: number): boolean {
  return updated.some((time) => {
    if (time === null) return false;

    const at = Date.parse(time);

    return Number.isNaN(at) || now - at < recentPushMinutes * 60_000;
  });
}

/** What production's `destroy` found in the Preview group: the group, its Container Apps, and the Preview identity with its AcrPull on the registry. */
export type PreviewsFound = {
  group: { id: string; name: string; existing: { tags: Tags } | null; contents: Contained[]; borrowed: boolean };
  /** Every Container App in the Preview group. */
  apps: Contained[];
  /** Everything in the Preview group, where the Function App Previews' own resources are. */
  functions?: Contained[];
  /** The env holder, null when no deploy made it. */
  holder: Contained | null;
  /** The holder Environment, null when the Project has an Environment of its own or no deploy made it. */
  holderEnvironment?: Contained | null;
  /** The Preview identity, null when no Preview deploy made it. */
  identity: Contained | null;
  /** The identity's pull right on the registry, named by its role (AcrPull, or Repository Reader in ABAC mode), null when it holds none. */
  acrPull: { id: string; name: string; borrowed?: true } | null;
};

/**
 * The Preview group's part of production's destroy, ahead of production's
 * own inputs so one diff sees the Environment and registry the Previews ran
 * in and pulled from emptied: each Preview's Container Apps (those this
 * Project's tags mark as a Preview's, Preview by Preview), the env holder,
 * the Preview identity's AcrPull and the identity, then the group, kept
 * when someone else made it. Each row is marked `preview`, a Preview's own
 * with its branch and name.
 */
export function previewDestroyInputs(projectId: string, found: PreviewsFound): DestroyInput[] {
  const own = found.apps.flatMap((app) => {
    const tags = app.tags ?? {};
    const name = previewOf(tags);

    if (!madeForProject(tags, projectId) || name === null) return [];

    const branch = tagValue(tags, branchTag) ?? name;

    return [{ app, name, branch, appName: appOf(tags) }];
  });

  // Preview by Preview, in the order the group lists them.
  const names = [...new Set(own.map((entry) => entry.name))];

  const apps = names.flatMap((name) =>
    own
      .filter((entry) => entry.name === name)
      .map(({ app, branch, appName }): DestroyInput => ({ kind: "container-app", id: app.id, name: app.name, existing: { tags: app.tags ?? {} }, preview: { branch, name }, ...(appName !== null && { app: appName }) })),
  );

  // Each Function App Preview's site, plan, storage account and identity, after the Container Apps.
  const functions = functionPreviewResources(projectId, found.functions ?? []).map(({ kind, resource, app, preview }): DestroyInput => ({ kind, id: resource.id, name: resource.name, existing: { tags: resource.tags ?? {} }, preview, app }));

  // The env holder after the Previews it gave their env to, in destroy's Preview rows.
  const holder: DestroyInput[] = found.holder === null ? [] : [{ kind: "env-holder", id: found.holder.id, name: found.holder.name, existing: { tags: found.holder.tags ?? {} }, preview: {} }];
  // The holder Environment right after the holder it runs.
  const made = found.holderEnvironment ?? null;

  holder.push(...(made === null ? [] : [{ kind: "holder-environment" as const, id: made.id, name: made.name, existing: { tags: made.tags ?? {} }, preview: {} }]));

  const identity: DestroyInput[] =
    found.identity === null
      ? []
      : [
          ...(found.acrPull === null ? [] : [{ kind: "pull-grant", id: found.acrPull.id, name: found.acrPull.name, existing: { tags: {}, ...(found.acrPull.borrowed === true && { borrowed: true as const }) }, preview: {} } as const]),
          { kind: "identity", id: found.identity.id, name: found.identity.name, existing: { tags: found.identity.tags ?? {} }, preview: {} },
        ];

  const { group } = found;

  return [...apps, ...functions, ...holder, ...identity, { kind: "resource-group", id: group.id, name: group.name, existing: group.existing, contents: group.contents, preview: {}, ...(group.borrowed && { borrowed: true as const }) }];
}

/** A Function App Preview's own resource kinds by ID, in the order they go: the site, its plan (409 while the site exists), its storage account, its identity. */
const functionPreviewKinds: [RegExp, "function-app" | "functions-plan" | "storage-account" | "identity"][] = [
  [/\/providers\/Microsoft\.Web\/sites\/[^/]+$/i, "function-app"],
  [/\/providers\/Microsoft\.Web\/serverfarms\/[^/]+$/i, "functions-plan"],
  [/\/providers\/Microsoft\.Storage\/storageAccounts\/[^/]+$/i, "storage-account"],
  [/\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[^/]+$/i, "identity"],
];

/** One of a Function App Preview's own resources found in the Preview group, with its App and Preview from its tags. */
type FunctionPreviewResource = { kind: (typeof functionPreviewKinds)[number][1]; resource: Contained; app: string; preview: { branch: string; name: string } };

/**
 * The Function App Previews' own resources among what the Preview group
 * holds: each tagged with this Project, an App and a Preview (`p=` and the
 * branch tag), Preview by Preview and App by App, in the order they go. The Container App Previews' shared Preview identity
 * names no App, so it is never among them.
 */
function functionPreviewResources(projectId: string, contents: Contained[]): FunctionPreviewResource[] {
  const found = contents.flatMap((resource): FunctionPreviewResource[] => {
    const tags = resource.tags ?? {};
    const kind = functionPreviewKinds.find(([pattern]) => pattern.test(resource.id))?.[1];
    const preview = previewTagged(tags);
    const app = appOf(tags);

    if (kind === undefined || preview === null || app === null || !madeForProject(tags, projectId)) return [];

    return [{ kind, resource, app, preview }];
  });

  const rank = (entry: FunctionPreviewResource) => functionPreviewKinds.findIndex(([, kind]) => kind === entry.kind);

  return found.toSorted((a, b) => a.preview.name.localeCompare(b.preview.name) || a.app.localeCompare(b.app) || rank(a) - rank(b));
}
