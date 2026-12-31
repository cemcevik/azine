import { groupOf, sameId, within } from "./arm/resources.ts";
import { isAppKind, isAppResource } from "./target.ts";
import { buildToolsPrefix } from "./build-tools.ts";
import { functionsSubnetName } from "./network.ts";
import { appAmong, ciTagged, handedOver, madeForApp, madeForProject, ownerOf, ownershipOf, refuseNewerTags } from "./plan.ts";
import { privateImagesItem } from "./purge.ts";
import { plural } from "./plural.ts";
import { appImagesPrefix, ciDestroyOrder, goneResource, isCiRow } from "./destroy.ts";
import { projectRepositories } from "./stage.ts";

import type { NextOwner, Ownership, ProjectIdentity, Tags } from "./plan.ts";
import type { DestroyKind, DestroyAction, DestroyItem, DestroyInput, DestroyScope, Contained, GoneResource, DestroyDiff } from "./destroy.ts";
import type { TelemetrySink } from "./telemetry.ts";

// The destroy diff: the Plan's items from what the reads found (destroy-reads.ts), a pure function of them.

/**
 * The Project a resource group azine made goes to when the leaving Project
 * still finds another Project's resources in it: the first by ID, so the
 * Plan and its step agree. Its App as one of its App resources left there
 * names it, else as `appFor` finds it elsewhere. Undefined when nothing
 * left is a Project's.
 */
export function nextOwnerIn(left: Contained[], projectId: string, appFor: AppFor = () => null): NextOwner | undefined {
  const owned = left.flatMap((resource) => {
    const owner = ownerOf(resource.tags ?? {});

    return owner === null || owner === projectId ? [] : [{ id: resource.id.toLowerCase(), owner }];
  });

  const next = owned.toSorted((a, b) => a.id.localeCompare(b.id))[0]?.owner;

  return next === undefined ? undefined : { projectId: next, app: appAmong(next, left) ?? appFor(next) };
}

/** A Project's App, as an App resource read elsewhere names it: shared resources carry the Project alone. Null when none does. */
type AppFor = (projectId: string) => string | null;

/** The App each Project is named by from the App resources the destroy read: what runs in the Environment, pulls from the registry or sits in a group, and the identities using its resources. */
function appsSeen(inputs: DestroyInput[]): AppFor {
  const apps = inputs.flatMap((input) => input.contents ?? []);
  const users = inputs.flatMap((input) => input.users ?? []);

  return (projectId) => appAmong(projectId, apps) ?? users.find((user) => user.projectId === projectId && user.app !== null)?.app ?? null;
}

/** The App each Project is named by from the Plan's hand-overs, at a step's turn. */
export function appsHandedTo(items: DestroyItem[]): AppFor {
  return (projectId) => items.find((entry) => entry.handTo?.projectId === projectId && entry.handTo.app !== null)?.handTo?.app ?? null;
}

/** Why the registry's group is kept when the login can't list what is in it, or can't delete it. */
const cantReadReason = "this login can't read what is in it";
const cantDeleteReason = "this login can't delete it";

/** Why a CI piece `ci init` made is kept: the login can't read it, or can't read an assignment of the role, which Azure keeps the role for. */
const ciUnreadReason = "this login can't read it";
const ciAssignmentUnreadReason = "this login can't read every assignment of it";

/** The `ifEmpty` reason: what else a resource group or Environment holds, sorted, since Azure's list order isn't fixed. */
export function holds(names: string[]): string {
  return counted("still holds", "resource", names.toSorted());
}

/** The reason a registry is kept: the Container Apps and Jobs that still pull from it. */
export function serves(pulling: { id: string; name: string }[]): string {
  const jobs = pulling.filter((entry) => /\/providers\/Microsoft\.App\/jobs\//i.test(entry.id)).length;
  const noun = jobs === 0 ? "Container App" : jobs === pulling.length ? "Job" : "resource";

  return counted("still serves images to", noun, pulling.map((entry) => entry.name));
}

/** The reason the Project's images are kept: its Apps that azine.json doesn't list, which this destroy leaves and which run them: without the images, each would fail at its next start. */
function runImages(running: { name: string }[]): string {
  return `still run by ${shownOf(running.map((entry) => entry.name).toSorted())} · not in azine.json`;
}

/** `<what> N <noun>s: a, b, c, …`, at most three names shown. */
function counted(what: string, noun: string, names: string[]): string {
  return `${what} ${plural(names.length, noun)}: ${shownOf(names)}`;
}

/** `a, b, c, …`: at most three names. */
const shownOf = (names: string[]): string => (names.length > 3 ? [...names.slice(0, 3), "…"] : names).join(", ");

/** Why `destroy --app` keeps a resource the Project's Apps share: the Apps still using it; with none left, the Project's next App reuses it. */
function sharedByAppsReason(apps: string[]): string {
  return apps.length === 0 ? "kept for the Project's next App; destroying the Project removes it" : `still used by ${apps.join(", ")}`;
}

/** Why `destroy --app` keeps the Project's other Apps. */
const otherAppReason = "another App of this Project";

/**
 * The reason a registry or Environment is kept for identities the login
 * can't see: it never deletes what it can't account for. All of them in
 * other subscriptions, it says so, and hands it to nobody.
 */
export function unseenReason(unseen: number, elsewhere = 0): string {
  if (elsewhere > 0 && elsewhere === unseen) {
    return elsewhere === 1
      ? "still used by 1 identity in another subscription this login can't see; a login that can see that subscription hands it on to the Project there"
      : `still used by ${elsewhere} identities in other subscriptions this login can't see; a login that can see those subscriptions hands it on to a Project there`;
  }

  return `still used by ${plural(unseen, "identity", "identities")} this login can't see; a login that can read the whole subscription can destroy it`;
}

export function sharedReason(app: string | null, projectId: string, more = 0): string {
  return `shared · still used by ${app ?? `Project ${projectId}`}${more === 0 ? "" : ` and ${more} more`}`;
}

/** Why another Project's resource is kept: its owner, by the App one of that Project's App resources names, as the resource itself carries the Project alone. */
function othersReason(tags: Tags, appFor: AppFor): string {
  const owner = ownerOf(tags) ?? "unknown";

  return sharedReason(appFor(owner), owner);
}

/**
 * The destroy Plan's items, in the order they are applied: the Container
 * App, the AcrPull and Reader assignments, the identity, the images (only
 * in a registry that survives), the registry, the Environment, its Log
 * Analytics and its VNet, the resource group. CI's shape goes first,
 * whatever order the reads found it in: its assignments, its identities,
 * then its role.
 */
export function diffDestroy(project: ProjectIdentity, inputs: DestroyInput[], scope: DestroyScope = {}, sink?: TelemetrySink): DestroyDiff {
  // Every resource the destroy reads by name, and what the Project's own groups and Environments hold of it, deleted with them.
  refuseNewerTags(project.projectId, [
    ...inputs.flatMap((input) => (input.existing === null ? [] : [{ id: input.id, tags: input.existing.tags }])),
    ...inputs.flatMap((input) => (input.contents ?? []).filter((entry) => madeForProject(entry.tags ?? {}, project.projectId))),
  ], undefined, sink);

  if (scope.only !== undefined) return diffAppDestroy(project, inputs, scope.only);

  const items: DestroyItem[] = [];
  const gone: GoneResource[] = [];
  const appFor = appsSeen(inputs);
  const deleted = new Set<string>();
  let environment: DestroyItem | null = null;
  let registryEntry: DestroyItem | null = null;
  // The door's parts as they are once the destroy is done (null: deleted): what keeps the next part, and whose it is then.
  const afterTags = new Map<string, Tags | null>();

  const add = (entry: DestroyItem) => {
    items.push(entry);

    if (entry.action === "delete") for (const id of [entry.id, ...(entry.parts ?? [])]) deleted.add(id.toLowerCase());

    return entry;
  };

  const base = baseItem;
  const kept = keptItem;
  // A resource under one the Plan deletes goes with it. A group's list names such resources on their own for some types (a private DNS zone's links); never a VNet's subnets, on real Azure (observed 2026-11-14).
  /** How many Projects besides this one are among `projectIds`. */
  const otherProjects = (projectIds: string[]) => new Set(projectIds.filter((id) => id !== project.projectId)).size;
  const leftover = (input: DestroyInput) => (input.contents ?? []).filter((entry) => entry.id.toLowerCase() !== input.id.toLowerCase() && ![...deleted].some((id) => within(entry.id, id)));

  // What is left in a group, with the tags it carries once the destroy is done: what the destroy hands on is the next Project's.
  const leftAfter = (input: DestroyInput): Contained[] =>
    leftover(input).map((entry) => {
      const handed = items.find((item) => item.action === "hand-over" && item.handTo !== undefined && sameId(item.id, entry.id));

      return handed?.handTo === undefined ? entry : { ...entry, tags: handedOver(entry.tags ?? {}, handed.handTo) ?? entry.tags };
    });

  /** A group azine made for this Project (or handed to it): deleted if empty at its turn, handed to another Project still in it, else kept naming what it holds. */
  const ownGroupItem = (input: DestroyInput): DestroyItem => {
    const left = leftAfter(input);
    const next = nextOwnerIn(left, project.projectId, appFor);

    if (left.length === 0) return { ...base(input, "owned", "delete"), ifEmpty: true };

    if (next === undefined) return kept(input, "owned", holds(left.map((resource) => resource.name)));

    return { ...base(input, "owned", "hand-over"), reason: sharedReason(next.app, next.projectId, otherProjects(left.flatMap((resource) => ownerOf(resource.tags ?? {}) ?? [])) - 1), handTo: next };
  };

  /** The registry's group outside the Project's own, once the registry goes: as the Project's own group, or kept for what the login may not do there; another Project's, or one azine didn't make, has no row. */
  const registryGroupItem = (input: DestroyInput): DestroyItem | null => {
    const tags = input.existing?.tags ?? {};
    const ours = madeForProject(tags, project.projectId);

    // A group the login can't read at all shows no tags: it is named, as it may be the Project's.
    if (input.refused === "read") return ours || ownerOf(tags) === null ? kept(input, ownershipOf(project, input.kind, tags), cantReadReason) : null;

    if (!ours || azureOwnGroup(input.name)) return null;

    const entry = ownGroupItem(input);

    return entry.action === "delete" && input.refused === "delete" ? kept(input, "owned", cantDeleteReason) : entry;
  };

  for (const input of ciFirst(inputs)) {
    if (input.holdsRegistry === true) {
      // The registry's group outside the Project's own: only when the registry goes, and only the Project's (handed on with it); nothing to say of one gone.
      const registryGoes = registryEntry?.action === "delete" || gone.some((entry) => entry.kind === "registry");
      const entry = registryGoes && input.existing !== null ? registryGroupItem(input) : null;

      if (entry !== null) add(entry);

      continue;
    }

    if (input.existing === null) {
      gone.push(goneResource(input));

      continue;
    }

    const { tags } = input.existing;

    // A CI piece the login can't read, or a CI role with such an assignment, is kept saying so, never taken as gone.
    if (isCiRow(input) && (input.refused === "read" || input.refused === "assignments")) {
      add(kept(input, "owned", input.refused === "read" ? ciUnreadReason : ciAssignmentUnreadReason));
      continue;
    }

    switch (input.kind) {
      case "pull-grant":
      case "reader":
      case "ci-assignment":
      case "ci-role":
        // A role assignment carries no tags: the Project's identity holding it at azine's own ID makes it the Project's; any other is Borrowed, kept. The CI role is named from the Project ID, so it is the Project's too.
        add(input.existing.borrowed === true ? kept(input, "borrowed", "borrowed") : base(input, "owned", "delete"));
        break;

      case "ci-identity":
        // A CI identity is the Project's when its tags name the Project and carry the CI marker.
        add(madeForProject(tags, project.projectId) && ciTagged(tags) ? base(input, "owned", "delete") : kept(input, "borrowed", "borrowed"));
        break;

      case "functions-plan":
      case "function-app":
      case "storage-account":
        // A Function App's plan, site and storage account are its own only when their tags name the Project and the App.
        add(ownFunctionResource(input, project) ? base(input, "owned", "delete") : kept(input, "borrowed", "borrowed"));
        break;

      case "container-app":
      case "job":
      case "env-holder":
      case "holder-environment":
      case "identity":
        add(madeForProject(tags, project.projectId) ? base(input, "owned", "delete") : kept(input, "borrowed", "borrowed"));
        break;

      case "registry":
      case "environment": {
        const ownership = ownershipOf(project, input.kind, tags);
        const next = (input.users ?? []).find((user) => user.projectId !== project.projectId);
        let entry: DestroyItem;

        if (ownership === "owned" && next === undefined && (input.unseen ?? 0) > 0) {
          entry = kept(input, ownership, unseenReason(input.unseen ?? 0, input.elsewhere));
        } else if (ownership === "owned" && next === undefined) {
          // What runs in an Environment, or pulls from a registry, keeps it, whoever made it.
          const left = leftover(input);

          entry = left.length === 0 ? base(input, ownership, "delete") : kept(input, ownership, input.kind === "environment" ? holds(left.map((resource) => resource.name)) : serves(left));

          // An Environment holding anything once its turn comes is kept after all.
          if (entry.action === "delete" && input.kind === "environment") entry.ifEmpty = true;
        } else if (ownership === "owned" && next !== undefined) {
          entry = { ...base(input, ownership, "hand-over"), reason: sharedReason(next.app, next.projectId, otherProjects((input.users ?? []).map((user) => user.projectId)) - 1), handTo: next };
        } else if (ownership === "shared") {
          // The Project stops using it by deleting its own AcrPull or Reader on it.
          entry = kept(input, ownership, othersReason(tags, appFor));
        } else {
          entry = kept(input, ownership, "borrowed");
        }

        if (input.kind === "registry" && entry.action !== "delete") {
          const running = (input.runsImages ?? []).filter((user) => !deleted.has(user.id.toLowerCase()));

          for (const images of survivingImages(input, projectRepositories(project.projectId))) add(running.length === 0 ? images : keptImages(images, running));
        }

        add(entry);

        // After the registry, which decides at its turn whether they go with it.
        if (input.kind === "registry" && input.buildTools === true) add(buildToolsRow(input, entry));

        if (input.kind === "environment") environment = entry;

        if (input.kind === "registry") registryEntry = entry;

        break;
      }

      case "staging-registry": {
        // One the Project made in its own group, away from a registry someone else has, serves only this Project: it goes with it.
        const entry =
          registryEntry !== null && registryEntry.action !== "delete" && madeForProject(tags, project.projectId) && !sameId(groupOf(input.id), groupOf(registryEntry.id))
            ? base(input, "owned", "delete")
            : followParent(input, project.projectId, registryEntry, "withRegistry");

        add(entry);

        // A private registry's builds in Azure run in its staging registry, so its build tools are there: after it, going or staying with it.
        if (input.buildTools === true) add(buildToolsRow(input, entry));

        break;
      }

      case "private-endpoint":
      case "dns-zone-link":
      case "dns-zone": {
        // The VNet's door to the registry: each part kept while a Project uses it, handed on with its user, deleted by the last one out.
        const entry = doorItem(input, project.projectId, items, leftover(input), afterTags, appFor);

        add(entry);
        afterTags.set(input.id.toLowerCase(), entry.action === "delete" ? null : entry.handTo === undefined ? tags : (handedOver(tags, entry.handTo) ?? tags));

        break;
      }

      case "subnet": {
        // The Function Apps' subnet: one named with --functions-subnet kept, azine's deleted unless a Function App outside this destroy is joined to it.
        const functions = functionsSubnetItem(input);

        if (functions !== null) {
          add(functions);

          break;
        }

        // The endpoint subnet azine made in a VNet someone else made (a subnet carries no tags: the destroy only ever reads that one): it goes once the endpoint in it does, and only if nothing else is in it then.
        const endpoint = items.find((entry) => entry.kind === "private-endpoint");

        add(endpoint === undefined || endpoint.action === "delete" ? { ...base(input, "owned", "delete"), ifEmpty: true } : kept(input, "owned", `holds the endpoint ${endpoint.name}, which is kept`));

        break;
      }

      case "log-analytics":
      case "virtual-network": {
        // Log Analytics and the VNet go with their Environment: deleted, handed over or kept along with it.
        if (!madeForProject(tags, project.projectId)) {
          const ownership = ownershipOf(project, input.kind, tags);

          add(kept(input, ownership, ownership === "shared" && environment !== null ? withParentReason(input.kind, environment.name) : "borrowed"));
        } else if (environment === null || environment.action === "delete") {
          const deleted = base(input, "owned", "delete");

          if (environment !== null) deleted.withEnvironment = true;

          add(deleted);
        } else if (environment.action === "hand-over" && environment.handTo !== undefined) {
          add({ ...base(input, "owned", "hand-over"), reason: environment.reason ?? "", handTo: environment.handTo });
        } else {
          add(kept(input, "owned", withParentReason(input.kind, environment.name)));
        }

        break;
      }

      case "resource-group": {
        if (azureOwnGroup(input.name)) {
          add(kept(input, "borrowed", "Azure's own: azine never deletes it"));

          break;
        }

        // A Preview group someone else made (`stages.preview.existing`): kept whatever its tags say, once azine's own are out of it.
        if (input.borrowed === true) {
          add(kept(input, "borrowed", "borrowed"));

          break;
        }

        if (!madeForProject(tags, project.projectId)) {
          // Another Project's group azine made is Shared, handed on as a registry is; one azine didn't make is Borrowed.
          const ownership = ownershipOf(project, input.kind, tags);

          add(kept(input, ownership, ownership === "shared" ? othersReason(tags, appFor) : "borrowed"));

          break;
        }

        // azine made it for this Project: another Project still in it takes it over, as with a Shared registry or Environment.
        add(ownGroupItem(input));
      }
    }
  }

  return { items, gone };
}

/** Why a zone is kept: the records of other endpoints, or other VNets' links, are in it. */
export function othersInZone(others: Contained[]): string {
  const records = others.flatMap((entry) => (/\/A\/[^/]+$/i.test(entry.id) ? [entry.name] : [])).toSorted();
  const links = others.flatMap((entry) => (/\/virtualNetworkLinks\/[^/]+$/i.test(entry.id) ? [entry.name] : [])).toSorted();
  const listed = (names: string[], one: string, many: string) => `${plural(names.length, one, many)}: ${(names.length > 3 ? [...names.slice(0, 3), "…"] : names).join(", ")}`;

  const parts = [
    ...(records.length > 0 ? [`still holds ${listed(records, "record of another endpoint", "records of other endpoints")}`] : []),
    ...(links.length > 0 ? [`still links ${listed(links, "other VNet", "other VNets")}`] : []),
  ];

  return parts.join("; ");
}

/** The door's kinds: a private endpoint, its zone's link to the VNet, and the zone. */
export const doorKinds = new Set<DestroyKind>(["private-endpoint", "dns-zone-link", "dns-zone"]);

/**
 * A part of the VNet's door: another Project's is kept as Shared, a
 * Borrowed one as borrowed, except a zone azine made that nothing else
 * will hold, which the last one out deletes whoever made it. The Project's
 * own is deleted when nothing uses it (`after`: the
 * door's parts already decided, with their tags once the destroy is done,
 * null when deleted), handed to the Project using it next (as a registry
 * or Environment is), or kept, saying what still uses it, when that is no
 * Project's.
 */
function doorItem(input: DestroyInput, projectId: string, items: DestroyItem[], left: Contained[], after: Map<string, Tags | null>, appFor: AppFor): DestroyItem {
  const tags = input.existing?.tags ?? {};
  const ownership = ownershipOf({ projectId }, input.kind, tags);
  const base = { kind: input.kind, id: input.id, name: input.name, ownership };
  // What uses it besides the Project: an endpoint's, what in the Environment pulls through it (`left`); a link's, the VNet's other endpoints and this one while it stays; a zone's, others' records and links, and this VNet's link and endpoint while they stay.
  const others = left;
  const keeps: DestroyKind[] = input.kind === "private-endpoint" ? [] : input.kind === "dns-zone-link" ? ["private-endpoint"] : ["dns-zone-link", "private-endpoint"];
  const staying = keeps.flatMap((kind) => items.filter((entry) => entry.kind === kind && entry.action !== "delete"));
  // What stays, as Contained with the tags it carries once the destroy is done: whose it is then.
  const stayingAfter = staying.map((entry) => ({ id: entry.id, name: entry.name, tags: after.get(entry.id.toLowerCase()) ?? {} }));
  const users = [...others, ...stayingAfter];

  if (ownership !== "owned") {
    const zoneLeftEmpty = input.kind === "dns-zone" && ownership === "shared" && users.length === 0;

    if (zoneLeftEmpty) return { ...base, action: "delete", symbol: "-", ifEmpty: true };

    return { ...base, action: "keep", symbol: "=", reason: ownership === "shared" ? othersReason(tags, appFor) : "borrowed" };
  }

  if (users.length === 0) {
    const deleted: DestroyItem = { ...base, action: "delete", symbol: "-" };

    if (input.kind === "dns-zone") deleted.ifEmpty = true;

    // An endpoint's network interfaces go with it: the group holds nothing of the endpoint's once it is deleted.
    return (input.parts ?? []).length > 0 ? { ...deleted, parts: input.parts ?? [] } : deleted;
  }

  const next = nextOwnerIn(users, projectId, appFor);

  if (next !== undefined) {
    const more = new Set(users.flatMap((user) => ownerOf(user.tags ?? {}) ?? []).filter((owner) => owner !== projectId)).size - 1;

    return { ...base, action: "hand-over", symbol: "=", reason: sharedReason(next.app, next.projectId, more), handTo: next };
  }

  return { ...base, action: "keep", symbol: "=", reason: doorKeptReason(input.kind, others, staying) };
}

/** The inputs with CI's first, in `ciDestroyOrder`, the others as they came. */
function ciFirst(inputs: DestroyInput[]): DestroyInput[] {
  const rank = (input: DestroyInput) => ciDestroyOrder.findIndex((kind) => kind === input.kind);
  const ci = inputs.filter(isCiRow).toSorted((one, other) => rank(one) - rank(other));

  return [...ci, ...inputs.filter((input) => !isCiRow(input))];
}

/** A Plan item for `input`: deleted (`-`) or kept, handed over included (`=`); an App's own resource names its App. */
function baseItem(input: DestroyInput, ownership: Ownership, action: DestroyAction): DestroyItem {
  const item: DestroyItem = { kind: input.kind, id: input.id, name: input.name, ownership, action, symbol: action === "delete" ? "-" : "=" };

  if (input.app !== undefined) item.app = input.app;

  if (input.addressRange !== undefined) item.addressRange = input.addressRange;

  if (input.preview !== undefined) item.preview = input.preview;

  return item;
}

function keptItem(input: DestroyInput, ownership: Ownership, reason: string): DestroyItem {
  return { ...baseItem(input, ownership, "keep"), reason };
}

/**
 * The Function Apps' subnet's row: one `--functions-subnet` named is
 * someone else's, kept as borrowed; the
 * `azine-functions` azine made is kept while a Function App outside this
 * destroy is joined to it (another Project's in a Shared or Borrowed
 * VNet), else deleted. Null for any other subnet.
 */
function functionsSubnetItem(input: DestroyInput): DestroyItem | null {
  if (input.borrowed === true) return keptItem(input, "borrowed", "borrowed");

  if (input.name !== functionsSubnetName) return null;

  const [first, ...more] = input.usedBy ?? [];

  return first === undefined ? baseItem(input, "owned", "delete") : keptItem(input, "shared", `shared · still used by ${first}${more.length === 0 ? "" : ` and ${more.length} more`}`);
}

/** A Function App's own resources, each the App's only when both its tags name it. */
const functionResources = new Set<DestroyInput["kind"]>(["function-app", "functions-plan", "storage-account"]);

/** Whether a Function App's plan, site or storage account, read by destroy, is its App's own: its tags name the Project and the App. */
function ownFunctionResource(input: DestroyInput, project: ProjectIdentity): boolean {
  const { branch, name } = input.preview ?? {};
  // A Function App Preview's, in production's destroy: its Preview's Stage, as its tags name it.
  const stage: ProjectIdentity["stage"] = branch !== undefined && name !== undefined ? { kind: "preview", branch, name } : project.stage;

  return input.existing !== null && input.app !== undefined && madeForApp(input.existing.tags, { ...project, stage, app: input.app });
}

/**
 * `destroy --app <only>`: the App's own resources go as a whole destroy's
 * do (its Container App, AcrPull, Reader and identity), then its images
 * (wiped from a public registry, purged from inside the network from a
 * private one); the Project's other Apps, and the Environment, registry
 * and resource group they share, are kept, naming the Apps still using
 * them. What only goes with the whole Project (Log Analytics, the VNet and
 * its door, a staging registry, a registry's own group) gets no row.
 */
function diffAppDestroy(project: ProjectIdentity, inputs: DestroyInput[], only: string): DestroyDiff {
  const own: DestroyItem[] = [];
  const kept: DestroyItem[] = [];
  const gone: GoneResource[] = [];
  const appFor = appsSeen(inputs);
  const others = inputs.flatMap((input) => (isAppResource(input.kind) && input.app !== undefined && input.app !== only && input.existing !== null ? [input.app] : []));
  const sharedReasonHere = sharedByAppsReason(others);

  for (const input of inputs) {
    if (input.app === only && isAppKind(input.kind)) {
      if (input.existing === null) gone.push(goneResource(input));
      else if (input.kind === "pull-grant" || input.kind === "reader") own.push(input.existing.borrowed === true ? keptItem(input, "borrowed", "borrowed") : baseItem(input, "owned", "delete"));
      else own.push((functionResources.has(input.kind) ? ownFunctionResource(input, project) : madeForProject(input.existing.tags, project.projectId)) ? baseItem(input, "owned", "delete") : keptItem(input, "borrowed", "borrowed"));

      continue;
    }

    if (input.existing === null || input.holdsRegistry === true) continue;

    // The Function Apps' subnet, planned only when the App is the Project's last Function App: it goes after the App,
    // unless someone else's or still joined by a Function App outside this destroy.
    const functions = input.kind === "subnet" ? functionsSubnetItem(input) : null;

    if (functions !== null) {
      own.push(functions);

      continue;
    }

    if (isAppResource(input.kind) && input.app !== undefined) {
      kept.push(keptItem(input, madeForProject(input.existing.tags, project.projectId) ? "owned" : "borrowed", otherAppReason));

      continue;
    }

    if (input.kind !== "registry" && input.kind !== "environment" && input.kind !== "resource-group") continue;

    const { tags } = input.existing;
    const ownership = ownershipOf(project, input.kind, tags);

    if (input.kind === "registry") own.push(...survivingImages(input, appImagesPrefix(project.projectId, only)));

    kept.push(keptItem(input, ownership, ownership === "owned" ? sharedReasonHere : ownership === "shared" ? othersReason(tags, appFor) : "borrowed"));
  }

  // The Kept line as `destroy --app` shows it: the other Apps, then the Environment, the registry and the group.
  const keptOrder: DestroyKind[] = ["environment", "registry", "resource-group"];
  const rank = (kind: DestroyKind): number => (isAppResource(kind) ? -1 : keptOrder.indexOf(kind));

  return { items: [...own, ...kept.toSorted((one, other) => rank(one.kind) - rank(other.kind))], gone };
}

/** Why the Project's part of the door is kept for what no Project of azine's uses: an endpoint's pullers, a link's endpoints, a zone's records and links. */
export function doorKeptReason(kind: DestroyKind, others: Contained[], staying: DestroyItem[]): string {
  if (kind === "private-endpoint") return serves(others);

  if (others.length > 0) return kind === "dns-zone" ? othersInZone(others) : counted("still used by", "endpoint", others.map((entry) => entry.name));

  const [first] = staying;

  if (kind === "dns-zone-link") return withParentReason(kind, first?.name ?? "");

  return `holds ${first?.kind === "private-endpoint" ? "the records of" : "the link of"} ${first?.name ?? ""}, which is kept`;
}

/** Why a registry that stays keeps its build tools. */
export const buildToolsKeptReason = "other Projects build with them";

/**
 * The build tools' row of a registry that holds them: deleted with a
 * registry the destroy deletes (no call of its own), kept with one that
 * stays.
 */
function buildToolsRow(input: DestroyInput, registryEntry: DestroyItem): DestroyItem {
  const base = { kind: "build-tools" as const, id: `${input.id}/repositories/${buildToolsPrefix}`, name: "azine/build-tools", ownership: registryEntry.ownership };

  return registryEntry.action === "delete" ? { ...base, action: "delete", symbol: "-", withRegistry: true } : { ...base, action: "keep", symbol: "=", reason: buildToolsKeptReason };
}

/**
 * The images items of a registry that survives the destroy. Its images go,
 * so nobody else can read them; a private registry's data plane is out of
 * reach, so what is left in its staging registry goes, and the images in
 * it are kept, saying why.
 */
function survivingImages(input: DestroyInput, prefix: string): DestroyItem[] {
  const wipedFrom = input.private === undefined ? input.id : input.private.staging;
  const wiped: DestroyItem[] = wipedFrom === null || input.imagesLeft === false ? [] : [{ kind: "images", id: `${wipedFrom}/repositories/${prefix}`, name: prefix, ownership: "owned", action: "delete", symbol: "-" }];

  if (input.private === undefined) return wiped;

  return [...wiped, privateImagesItem(input, input.private.purge, prefix)];
}

/** The images' row when Apps this destroy leaves run them: kept whole, the removed Apps' among them, until a destroy that takes those Apps too. */
function keptImages({ kind, id, name, ownership }: DestroyItem, running: { name: string }[]): DestroyItem {
  return { kind, id, name, ownership, action: "keep", symbol: "=", reason: runImages(running) };
}

/**
 * A resource that goes with another (a staging registry with its private
 * registry): another Project's is kept; the Project's own is deleted,
 * handed over or kept along with its `parent`'s item.
 */
function followParent(input: DestroyInput, projectId: string, parent: DestroyItem | null, flag: "withRegistry" | "withEnvironment"): DestroyItem {
  const tags = input.existing?.tags ?? {};
  const base = { kind: input.kind, id: input.id, name: input.name };

  if (!madeForProject(tags, projectId)) {
    const ownership = ownershipOf({ projectId }, input.kind, tags);

    return { ...base, ownership, action: "keep", symbol: "=", reason: ownership === "shared" && parent !== null ? withParentReason(input.kind, parent.name) : "borrowed" };
  }

  if (parent === null || parent.action === "delete") {
    const deleted: DestroyItem = { ...base, ownership: "owned", action: "delete", symbol: "-" };

    if (parent !== null) deleted[flag] = true;

    return deleted;
  }

  if (parent.action === "hand-over" && parent.handTo !== undefined) return { ...base, ownership: "owned", action: "hand-over", symbol: "=", reason: parent.reason ?? "", handTo: parent.handTo };

  return { ...base, ownership: "owned", action: "keep", symbol: "=", reason: withParentReason(input.kind, parent.name) };
}

/** The kinds that go with their Environment: deleted, handed over or kept along with it. */
export const followsEnvironment = new Set<DestroyKind>(["log-analytics", "virtual-network"]);

/** Why Log Analytics or a VNet is kept: its Environment is; why a staging registry is: its private registry is. */
export function withParentReason(kind: DestroyKind, parentName: string): string {
  const roles: Partial<Record<DestroyKind, string>> = { "virtual-network": "network", "staging-registry": "staging", "private-endpoint": "endpoint", "dns-zone-link": "zone link" };
  const role = roles[kind] ?? "logs";

  return `${role} of ${parentName}, which is kept`;
}

/**
 * Azure's own resource groups, never deleted: `NetworkWatcherRG`, which
 * Azure makes for every VNet in a region and other VNets in the
 * subscription keep using, and an Environment's `ME_…` group, which Azure
 * deletes with its Environment.
 */
function azureOwnGroup(name: string): boolean {
  return /^NetworkWatcherRG$/i.test(name) || /^ME_/i.test(name);
}

/**
 * The destroy Plan's resource group item when the destroy deletes the
 * group in one request: the Plan deletes the group, so it holds nothing
 * but the Project's own resources, and deletes everything in it. Anything
 * outside the group (an AcrPull or Reader on another Project's registry or
 * Environment, images in a registry that survives) still goes on its own
 * first. Null otherwise: a Borrowed group, or one something in it keeps,
 * goes one resource at a time.
 */
export function wholeGroupDelete(items: DestroyItem[], ownGroup?: string): DestroyItem | null {
  // The Project's own group, last; a registry's group outside it goes on its own, before.
  const group = items.findLast((item) => item.kind === "resource-group" && (ownGroup === undefined || sameId(item.id, ownGroup)));

  if (group?.action !== "delete") return null;

  // An endpoint subnet in a VNet someone else made goes only after the endpoint in the group: Azure won't delete a subnet in use, and a group's one delete returns before it is done.
  if (items.some((item) => item.kind === "subnet" && item.action === "delete" && !within(item.id, group.id))) return null;

  return items.every((item) => item.action === "delete" || !within(item.id, group.id)) ? group : null;
}

/**
 * The Preview group's item when a whole destroy deletes it in one
 * request: azine made it for this Project, and the Plan deletes everything
 * in it. What lies outside it (the Preview identity's pull grant on the
 * registry) still goes on its own, first. Null otherwise: a group
 * someone else made is kept, one another Project is in is handed on, and
 * either goes one resource at a time.
 */
export function wholePreviewGroup(items: DestroyItem[]): DestroyItem | null {
  const group = items.find((item) => item.kind === "resource-group" && item.preview !== undefined);

  if (group?.action !== "delete") return null;

  return items.every((item) => item === group || item.action === "delete" || !within(item.id, group.id)) ? group : null;
}
