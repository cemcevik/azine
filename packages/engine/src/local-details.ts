// What an older azine.local.json lacks, found in Azure. A teammate added an
// App to a Template and deployed it: azine.json, which git brings, lists
// the App, and this folder's local file says nothing of it. Its resources
// carry the Project's and the App's names in their tags, so azine finds
// them whatever they are called, and its sign-in is in its own settings.
//
// Only tags prove that a resource is the App's. Where they don't, or this
// login can't read them, the answer is `unsure`, never a guess: a second
// App would be made, or someone else's written over.

import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { groupIdAt, groupOf, managedEnvironment, nameOf, networkApiVersion, registry, sameId, virtualNetwork } from "./arm/resources.ts";
import { appTagged, findRegistration, previewsRegistrationKey, appPreviewsKey, projectRegistrations, registrationTag } from "./easy-auth.ts";
import { AzineError, whenRefused } from "./errors.ts";
import { isRequestDenied } from "./graph/client.ts";
import { isPrivateRegistry, stagingRegistryName } from "./import.ts";
import { linkFileName, namingOf, withPlannedNames } from "./link.ts";
import { localAppOf, localFileName } from "./link-files.ts";
import { needsLogin } from "./login-plan.ts";
import { registryName } from "./names.ts";
import { vnetOfSubnet } from "./network.ts";
import { appOf, madeForApp, madeForProject, ownerOf } from "./plan.ts";
import { appIdentityChoice } from "./resource-names.ts";
import { imageRepository, productionStage } from "./stage.ts";
import { appResourceId, targetOf } from "./target.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Registry } from "./arm/resources.ts";
import type { Application } from "./easy-auth.ts";
import type { GraphClient } from "./graph/client.ts";
import type { AppEntry, JsonObject, Link } from "./link.ts";
import type { PlanItem, ResourceKind, Tags } from "./plan.ts";
import type { Target } from "./target.ts";

/**
 * An App whose resource in Azure can't be told: `why` is the rest of a
 * sentence that names it, `resource` the one it is about, by its ID.
 */
export type UnsureApp = { app: string; why: string; resource?: string };

/**
 * What Azure has of the Apps a Link says nothing about. `link`: the Link
 * with the details of those `found`. `notThere`: Azure has no such App,
 * which is then a new one. `unsure`: nothing of theirs is in `link`.
 * `signIn`: those the Link has, all but the registration they sign in
 * with, which `link` now names.
 * `signInUnread`: those `found` whose registration Entra ID didn't let this
 * login read, so its ID is as the App in Azure has it.
 */
export type DetailsInAzure = { link: Link; found: string[]; signIn: string[]; notThere: string[]; unsure: UnsureApp[]; signInUnread: string[] };

/** The Apps azine.json lists that the Project's local file says nothing about: a teammate's, or new ones. None in a Project that is no Template, whose azine.json says it all. */
export function appsWithoutDetails(link: Link): AppEntry[] {
  return link.template === true ? link.apps.filter((app) => app.movedTo === undefined && app.containerApp === undefined) : [];
}

/** The deployed Apps that sign people in with a registration the Project's local file doesn't name: a teammate turned their sign-in on. */
export function appsWithoutRegistration(link: Link): AppEntry[] {
  if (link.template !== true) return [];

  return link.apps.filter((app) => {
    const access = app.access ?? "public";

    if (app.movedTo !== undefined || app.containerApp === undefined || targetOf(app).login === undefined || !needsLogin(access)) return false;

    const from = access === "tenant" ? link : app;

    return from.appRegistration === undefined && from.madeAppRegistration === undefined;
  });
}

/** The Apps whose local file lacks something that Azure may have, by name, each once. */
export function appsLacking(link: Link): string[] {
  return [...new Set([...appsWithoutDetails(link), ...appsWithoutRegistration(link)].map((app) => app.name))];
}

/** One of a group's resources, whichever its kind: whose it is, the identities it runs with, and where it runs. */
const ownRead = z.object({
  id: z.string(),
  name: z.string(),
  tags: z.record(z.string(), z.string()).nullish(),
  identity: z.object({ userAssignedIdentities: z.record(z.string(), z.json()).nullish() }).nullish(),
  properties: z
    .object({
      environmentId: z.string().nullish(),
      managedEnvironmentId: z.string().nullish(),
      configuration: z.object({ registries: z.array(z.object({ server: z.string(), identity: z.string().nullish() })).nullish() }).nullish(),
      template: z.object({ containers: z.array(z.object({ image: z.string().nullish() })).nullish() }).nullish(),
      /** A Function App's plan. */
      serverFarmId: z.string().nullish(),
    })
    .nullish(),
});

type OwnRead = z.infer<typeof ownRead>;

/** Where each kind of an App's own resources is listed in a group, and what a person calls them. */
const lists = {
  "container-app": { path: "Microsoft.App/containerApps", apiVersion: apiVersions.containerApp, noun: "Container Apps" },
  job: { path: "Microsoft.App/jobs", apiVersion: apiVersions.job, noun: "Container Apps Jobs" },
  "function-app": { path: "Microsoft.Web/sites", apiVersion: apiVersions.web, noun: "Function Apps" },
  "functions-plan": { path: "Microsoft.Web/serverfarms", apiVersion: apiVersions.web, noun: "Functions plans" },
  "storage-account": { path: "Microsoft.Storage/storageAccounts", apiVersion: apiVersions.storage, noun: "storage accounts" },
  identity: { path: "Microsoft.ManagedIdentity/userAssignedIdentities", apiVersion: apiVersions.identity, noun: "managed identities" },
} as const;

type OwnKind = keyof typeof lists;

/** An App that can't be told, as thrown and caught within this file. */
class Unsure extends Error {
  constructor(
    readonly why: string,
    readonly resource?: string,
  ) {
    super(why);
  }
}

/** A group's resources of a kind, each kind listed once; empty in a group that is gone. */
class GroupReads {
  private readonly listed = new Map<OwnKind, Promise<OwnRead[] | null>>();

  constructor(
    private readonly arm: ArmClient,
    readonly groupId: string,
  ) {}

  /** Null when this login may not list them. */
  all(kind: OwnKind): Promise<OwnRead[] | null> {
    const known = this.listed.get(kind) ?? whenRefused(gone(this.arm.list(`${this.groupId}/providers/${lists[kind].path}`, lists[kind].apiVersion, ownRead)), null);

    this.listed.set(kind, known);

    return known;
  }

  /** Those a decision rests on: an unread list leaves the App unsure. */
  async needed(kind: OwnKind): Promise<OwnRead[]> {
    const all = await this.all(kind);

    if (all === null) throw new Unsure(`this login may not read the ${lists[kind].noun} in ${nameOf(this.groupId)}`, this.groupId);

    return all;
  }
}

/** A list in a group that is gone: nothing is there. */
async function gone<T>(read: Promise<T[]>): Promise<T[]> {
  return read.catch((error: Error) => {
    if (error instanceof AzineError && error.details?.status === 404) return [];

    throw error;
  });
}

/**
 * Finds in Azure what `link`'s local file lacks: for each App it says
 * nothing about, the App's own resource, its identity, a Function App's
 * plan and storage account, and the app registration it signs in with; for
 * the Project's first Container App, the Environment and registry too, when
 * azine made them; and for an App it names without its registration, that
 * one. Only reads, and nothing at all when nothing lacks.
 *
 * It never throws for one App: what can't be told is in `unsure`, for the
 * caller to say, or to stop at (`localFileOutdated`). Entra ID is asked only
 * when an App that was found signs people in.
 */
export async function detailsInAzure(arm: ArmClient, graph: GraphClient, link: Link): Promise<DetailsInAzure> {
  const answer: DetailsInAzure = { link, found: [], signIn: [], notThere: [], unsure: [], signInUnread: [] };

  if (appsLacking(link).length === 0) return answer;

  const reads = new GroupReads(arm, groupIdAt(link.stages.production));
  const registrations = new Registrations(graph, link.projectId);

  // One after another: the first Container App found brings the Environment that the next ones are held to.
  for (const { name } of appsWithoutDetails(link)) {
    try {
      const completed = await withApp(arm, reads, registrations, answer.link, name);

      answer.link = completed.link;
      (completed.there ? answer.found : answer.notThere).push(name);

      if (completed.signInUnread) answer.signInUnread.push(name);
    } catch (error) {
      if (!(error instanceof Unsure)) throw error;

      answer.unsure.push(unsureOf(name, error));
    }
  }

  for (const { name } of appsWithoutRegistration(link)) {
    try {
      const app = entryOf(answer.link, name);
      const signed = await withSignIn(arm, registrations, answer.link, name, await resourceNamed(link, app), targetOf(app));

      // Not set up in Azure yet: the App's next deploy does it.
      if (signed.link === answer.link) continue;

      answer.link = signed.link;
      answer.signIn.push(name);

      if (signed.unread) answer.signInUnread.push(name);
    } catch (error) {
      if (!(error instanceof Unsure)) throw error;

      answer.unsure.push(unsureOf(name, error));
    }
  }

  return answer;
}

/** What `unsure` says of the App. */
function unsureOf(app: string, { why, resource }: Unsure): UnsureApp {
  return { app, why, ...(resource !== undefined && { resource }) };
}

/** The App's own resource as the Link names it. */
async function resourceNamed(link: Link, app: AppEntry): Promise<{ id: string; name: string }> {
  const id = await appResourceId(namingOf(link), app, groupIdAt(link.stages.production));

  return { id, name: nameOf(id) };
}

/** A resource as a group's list gives it, whatever its kind. */
const listedRead = z.object({ id: z.string(), tags: z.record(z.string(), z.string()).nullish() });

/** An App's own resource by its ID, and what an entry of azine.json says of such an App. */
const appSorts: [RegExp, Pick<AppEntry, "kind" | "target">][] = [
  [/\/providers\/Microsoft\.App\/containerApps\/[^/]+$/i, {}],
  [/\/providers\/Microsoft\.App\/jobs\/[^/]+$/i, { kind: "job" }],
  [/\/providers\/Microsoft\.Web\/sites\/[^/]+$/i, { target: "functions" }],
];

/** The Apps of the Project in Azure that neither of its files names. `apps`: what the local file holds of each; `link`: the Link with what it shares with them, such as the registration of its `tenant` Apps. */
export type AppsNamedNowhere = { link: Link; names: string[]; apps: JsonObject[]; unsure: UnsureApp[] };

/**
 * Production's Apps in Azure that aren't among `known`, the names both
 * files have: a teammate's, whose code isn't in this checkout yet. A copy
 * of the local file saved without them would have less than the teammate's.
 */
export async function appsNamedNowhere(arm: ArmClient, graph: GraphClient, link: Link, known: readonly string[]): Promise<AppsNamedNowhere> {
  const groupId = groupIdAt(link.stages.production);
  const reads = new GroupReads(arm, groupId);
  const registrations = new Registrations(graph, link.projectId);
  const answer: AppsNamedNowhere = { link, names: [], apps: [], unsure: [] };
  const entries = new Map<string, AppEntry>();

  for (const { id, tags } of await gone(arm.list(`${groupId}/resources`, apiVersions.resourceGroup, listedRead))) {
    const sort = appSorts.find(([path]) => path.test(id))?.[1];
    const name = appOf(tags ?? {});

    if (sort === undefined || name === null || known.includes(name) || !madeForApp(tags ?? {}, { projectId: link.projectId, stage: productionStage, app: name })) continue;

    entries.set(name, { name, path: ".", ...sort });
  }

  for (const [name, entry] of entries) {
    try {
      const { link: completed, there } = await withApp(arm, reads, registrations, { ...answer.link, apps: [...answer.link.apps, entry] }, name);

      // Gone since the list, which Azure keeps for a while.
      if (!there) continue;

      const signed = await withSignInAsAzure(arm, registrations, completed, name);

      answer.names.push(name);
      answer.apps.push(localAppOf(entryOf(signed, name)));
      answer.link = { ...signed, apps: signed.apps.filter((app) => app.name !== name) };
    } catch (error) {
      if (!(error instanceof Unsure)) throw error;

      answer.unsure.push(unsureOf(name, error));
    }
  }

  return answer;
}

/** `withSignIn` for an App whose access only its azine.json says: `tenant` where it signs in with the registration the Project's `tenant` Apps share, else its own. */
async function withSignInAsAzure(arm: ArmClient, registrations: Registrations, link: Link, name: string): Promise<Link> {
  const app = entryOf(link, name);
  const target = targetOf(app);
  const resource = await resourceNamed(link, app);
  const read = target.login === undefined ? { clientId: null } : await whenRefused(target.login.read(arm, resource.id), null);

  if (read === null) throw new Unsure(`this login may not read how ${resource.name} signs people in`, resource.id);

  const { clientId } = read;

  if (clientId === null) return link;

  const owner = await registrations.ownerOf(clientId);
  const isShared = (owner?.made === true && owner.key === null) || sameId(clientId, link.appRegistration ?? link.madeAppRegistration ?? "");

  return (await withSignIn(arm, registrations, withEntry(link, { ...app, access: isShared ? "tenant" : "people" }), name, resource, target)).link;
}

/** The Link with one App's details; `there` false when Azure has no such App, though parts of one that a deploy left unfinished may be. */
async function withApp(arm: ArmClient, reads: GroupReads, registrations: Registrations, link: Link, name: string): Promise<{ link: Link; there: boolean; signInUnread: boolean }> {
  const app = entryOf(link, name);
  const target = targetOf(app);
  const resource = await ownResource(reads, link, app, target);
  const items = await ownParts(reads, link, app, target, resource);

  if (resource === null) return { link: await withPlannedNames(link, { stage: productionStage, items }), there: false, signInUnread: false };

  // First what the App shares with others: one in someone else's Environment stops here.
  const placed = target.runsImage ? await withShared(arm, link, resource) : { link, items: [] };
  const named = await withPlannedNames(withEntry(placed.link, { ...app, containerApp: resource.name }), { stage: productionStage, items: [...items, ...placed.items] });
  const signIn = await withSignIn(arm, registrations, named, name, resource, target);

  return { link: signIn.link, there: true, signInUnread: signIn.unread };
}

function entryOf(link: Link, name: string): AppEntry {
  const found = link.apps.find((app) => app.name === name);

  if (found === undefined) throw new AzineError("INTERNAL_ERROR", `${name} isn't in ${linkFileName}`);

  return found;
}

const withEntry = (link: Link, entry: AppEntry): Link => ({ ...link, apps: link.apps.map((app) => (app.name === entry.name ? entry : app)) });

const names = (resources: readonly { name: string }[]) => resources.map((entry) => entry.name).join(" and ");

/** Those of `resources` whose tags say azine made them for production's App `app`. */
function madeFor(link: Link, app: string, resources: readonly OwnRead[]): OwnRead[] {
  return resources.filter((entry) => madeForApp(entry.tags ?? {}, { projectId: link.projectId, stage: productionStage, app }));
}

/** The only one of `resources`, whose tags each say that it is `whose`; null for none. */
function oneOf(reads: GroupReads, resources: readonly OwnRead[], whose: string): OwnRead | null {
  const [first] = resources;

  if (resources.length > 1) throw new Unsure(`the tags of ${names(resources)} in ${nameOf(reads.groupId)} each say that they are ${whose}`, first?.id);

  return first ?? null;
}

/** The App's own resource, by its tags; null when Azure has none. */
async function ownResource(reads: GroupReads, link: Link, app: AppEntry, target: Target): Promise<OwnRead | null> {
  const all = await reads.needed(ownKindOf(target));
  const own = oneOf(reads, madeFor(link, app.name, all), app.name);

  if (own !== null) return own;

  const lookalike = await runningAs(reads, link, app, all);

  if (lookalike !== undefined) throw new Unsure(`${lookalike.name} in ${nameOf(reads.groupId)} looks like it, but its tags don't say that azine made it for this Project`, lookalike.id);

  return null;
}

function ownKindOf(target: Target): OwnKind {
  const { kind } = target;

  if (kind === "container-app" || kind === "job" || kind === "function-app") return kind;

  throw new AzineError("INTERNAL_ERROR", `${kind} is no App's own resource`);
}

/** The identities a resource runs with, by ID. */
const identitiesOf = (resource: OwnRead) => Object.keys(resource.identity?.userAssignedIdentities ?? {});

/** Whether the tags name nobody's App: azine's own are gone, or were never there. */
function unnamed(tags: Tags, projectId: string): boolean {
  return ownerOf(tags) === null || (madeForProject(tags, projectId) && appOf(tags) === null);
}

/** A resource without azine's tags that runs the App's image or as its identity: the App itself, its tags lost. One that another App of the Link has isn't. */
async function runningAs(reads: GroupReads, link: Link, app: AppEntry, all: readonly OwnRead[]): Promise<OwnRead | undefined> {
  const taken = new Set(link.apps.flatMap((entry) => (entry.containerApp === undefined ? [] : [entry.containerApp.toLowerCase()])));
  const candidates = all.filter((entry) => unnamed(entry.tags ?? {}, link.projectId) && !taken.has(entry.name.toLowerCase()));

  if (candidates.length === 0) return undefined;

  const identities = (await reads.all("identity")) ?? [];
  const choice = await appIdentityChoice(namingOf(link), { stage: productionStage, app: app.name });
  const byName = [choice.name, choice.taken].flatMap((name) => (name === null ? [] : [`${reads.groupId}/providers/${lists.identity.path}/${name}`]));
  // By name only where its tags don't give it to another App.
  const others = identities.filter((entry) => !unnamed(entry.tags ?? {}, link.projectId));
  const own = [...madeFor(link, app.name, identities).map((entry) => entry.id), ...byName.filter((id) => !others.some((entry) => sameId(entry.id, id)))];
  const image = `/${imageRepository(link.projectId, productionStage, app.from ?? app.name)}`;

  return candidates.find((entry) => {
    const images = (entry.properties?.template?.containers ?? []).flatMap((container) => container.image ?? []);

    return identitiesOf(entry).some((id) => own.some((one) => sameId(one, id))) || images.some((at) => at.includes(`${image}:`) || at.includes(`${image}@`));
  });
}

/** One of an App's resources, or one the Apps share, as a deploy's Plan has it: what `withPlannedNames` reads. */
function kept(kind: ResourceKind, resource: { id: string; name: string }, app?: string): PlanItem {
  return { kind, id: resource.id, name: resource.name, ownership: "owned", action: "keep", symbol: "=", ...(app !== undefined && { app }) };
}

/** The App's identity, and a Function App's plan and storage account. `resource` null: those a deploy that stopped halfway left. */
async function ownParts(reads: GroupReads, link: Link, app: AppEntry, target: Target, resource: OwnRead | null): Promise<PlanItem[]> {
  const identity = await ownIdentity(reads, link, app, resource);
  const items = identity === null ? [] : [kept("identity", identity, app.name)];

  if (ownKindOf(target) !== "function-app") return items;

  for (const kind of ["functions-plan", "storage-account"] as const) {
    const own = oneOf(reads, madeFor(link, app.name, await reads.needed(kind)), `${app.name}'s`);

    const runsOn = kind === "functions-plan" ? resource?.properties?.serverFarmId : null;

    if (resource !== null && (own === null || (runsOn != null && !sameId(runsOn, own.id)))) {
      throw new Unsure(`none of the ${lists[kind].noun} in ${nameOf(reads.groupId)} says by its tags that it is ${resource.name}'s`, resource.id);
    }

    if (own !== null) items.push(kept(kind, own, app.name));
  }

  return items;
}

/** The identity the App runs as; without the App, the one its tags give it. Null when there is none. */
async function ownIdentity(reads: GroupReads, link: Link, app: AppEntry, resource: OwnRead | null): Promise<{ id: string; name: string } | null> {
  if (resource === null) return oneOf(reads, madeFor(link, app.name, await reads.needed("identity")), `${app.name}'s`);

  const assigned = identitiesOf(resource);
  const tagged = madeFor(link, app.name, (await reads.all("identity")) ?? []).filter((entry) => assigned.some((id) => sameId(id, entry.id)));
  // One that carries no tags, as a platform team makes it: the App pulls its image with it, or has no other.
  const pulls = (resource.properties?.configuration?.registries ?? []).flatMap((entry) => (assigned.some((id) => sameId(id, entry.identity ?? "")) ? [entry.identity ?? ""] : []));
  const own = [tagged.map((entry) => entry.id), pulls, assigned].find((ids) => new Set(ids.map((id) => id.toLowerCase())).size === 1)?.[0];

  if (own === undefined || !sameId(groupOf(own), reads.groupId)) throw new Unsure(`which managed identity ${resource.name} runs as can't be told`, resource.id);

  return { id: own, name: nameOf(own) };
}

/** Whether `server`, a registry's login server, is that of the registry `name`: `<name>.azurecr.io`, or `<name>-<hash>.azurecr.io` for one whose domain name label has a hash. */
function isServerOf(server: string, name: string): boolean {
  const [host = ""] = server.toLowerCase().split(".");

  return host === name.toLowerCase() || host.startsWith(`${name.toLowerCase()}-`);
}

/**
 * The Environment and registry the App runs with: those the Link names, or,
 * for the first Container App of a Project whose local file names none, the
 * ones Azure has, when azine made them for this Project. Someone else's
 * leave the App unsure: that they are Borrowed is only in the local file.
 */
async function withShared(arm: ArmClient, link: Link, resource: OwnRead): Promise<{ link: Link; items: PlanItem[] }> {
  const { production } = link.stages;
  const environmentId = resource.properties?.managedEnvironmentId ?? resource.properties?.environmentId ?? "";
  const servers = resource.properties?.configuration?.registries ?? [];
  const items: PlanItem[] = [];
  let added: Partial<Link["stages"]["production"]> = {};

  if (production.environment === undefined) {
    const found = await environmentDetails(arm, link, resource, environmentId);

    added = { environment: environmentId, ...found.fields };
    items.push(...found.items);
  } else if (!sameId(production.environment, environmentId)) {
    throw new Unsure(`${resource.name} runs in the Environment ${nameOf(environmentId)}, and ${localFileName} names ${nameOf(production.environment)}`, environmentId);
  }

  if (production.registry === undefined) {
    added = { ...added, ...(await registryDetails(arm, link, resource, servers.map((entry) => entry.server))) };
  } else {
    const linked = registryName(production.registry);

    if (servers.length > 0 && !servers.some((entry) => isServerOf(entry.server, linked))) throw new Unsure(`${resource.name} pulls its image from ${names(servers.map((entry) => ({ name: entry.server })))}, and ${localFileName} names the registry ${linked}`, resource.id);
  }

  return { link: { ...link, stages: { ...link.stages, production: { ...production, ...added } } }, items };
}

/** An Environment's details for the Link, and the Plan items whose names it keeps. */
type EnvironmentDetails = { fields: Pick<Link["stages"]["production"], "addressRange">; items: PlanItem[] };

/** What azine.local.json holds of an Environment azine made: its VNet's range, and as Plan items its VNet and workspace, for their names. */
async function environmentDetails(arm: ArmClient, link: Link, resource: OwnRead, id: string): Promise<EnvironmentDetails> {
  const { projectId } = link;
  const notNamed = (what: string, at: string) => new Unsure(`${resource.name} runs in ${what}, which azine didn't make for this Project, and ${localFileName} doesn't name it`, at);
  const environment = await readOrUnsure(arm.get(id, apiVersions.environment, managedEnvironment), id);

  if (!madeForProject(environment.tags ?? {}, projectId)) throw notNamed(`the Environment ${environment.name}`, id);

  const subnet = environment.properties?.vnetConfiguration?.infrastructureSubnetId ?? null;
  const items: PlanItem[] = [];
  let addressRange: string | undefined;

  if (subnet !== null) {
    const vnetId = vnetOfSubnet(subnet);
    const vnet = await readOrUnsure(arm.get(vnetId, networkApiVersion, virtualNetwork), vnetId);
    const [range] = vnet.properties?.addressSpace?.addressPrefixes ?? [];

    if (!madeForProject(vnet.tags ?? {}, projectId)) throw notNamed(`the VNet ${vnet.name}`, vnetId);

    items.push(kept("virtual-network", vnet));

    if (range !== undefined && link.stages.production.addressRange === undefined) addressRange = range;
  }

  const workspaces = await readOrUnsure(arm.list(`${groupOf(id)}/providers/Microsoft.OperationalInsights/workspaces`, apiVersions.workspace, ownRead), groupOf(id));
  const [workspace, ...others] = workspaces.filter((entry) => madeForProject(entry.tags ?? {}, projectId));

  if (workspace !== undefined && others.length === 0) items.push(kept("log-analytics", workspace));

  return { fields: { ...(addressRange !== undefined && { addressRange }) }, items };
}

/** What azine.local.json holds of a registry azine made in the Project's group: its name, and a private one's staging registry. */
async function registryDetails(arm: ArmClient, link: Link, resource: OwnRead, servers: readonly string[]): Promise<Partial<Link["stages"]["production"]>> {
  const { resourceGroup } = link.stages.production;
  const groupId = groupIdAt(link.stages.production);
  const all = (await readOrUnsure(arm.list(`${groupId}/providers/Microsoft.ContainerRegistry/registries`, apiVersions.registry, registry), groupId)).filter((entry) => madeForProject(entry.tags ?? {}, link.projectId));
  const serves = (entry: Registry) => servers.some((server) => server.toLowerCase() === entry.properties?.loginServer?.toLowerCase());
  const own = all.find(serves);

  if (own === undefined) throw new Unsure(`${resource.name} pulls its image from ${names(servers.map((name) => ({ name })))}, which azine didn't make for this Project, and ${localFileName} doesn't name it`, resource.id);

  if (!isPrivateRegistry(own)) return { registry: own.name };

  const staging = all.find((entry) => entry.name.toLowerCase() === stagingRegistryName(own.name).toLowerCase());

  if (staging === undefined) throw new Unsure(`the staging registry of ${own.name} isn't in ${resourceGroup}`, own.id);

  return { registry: own.name, registryPrivate: true, stagingRegistry: staging.name };
}

/** What `read` found; one that is gone, or that this login may not read, leaves the App unsure. */
async function readOrUnsure<T>(read: Promise<T | null>, id: string): Promise<T> {
  const found = await whenRefused(read, "refused" as const);

  if (found === "refused") throw new Unsure(`this login may not read ${nameOf(id)}`, id);

  if (found === null) throw new Unsure(`${nameOf(id)}, which it runs with, isn't in Azure`, id);

  return found;
}

/** The registrations azine made for the Project, read from Entra ID once, and only when asked; null when it refuses this login. */
class Registrations {
  private listed: Promise<Application[] | null> | undefined;

  constructor(
    private readonly graph: GraphClient,
    private readonly projectId: string,
  ) {}

  made(): Promise<Application[] | null> {
    this.listed ??= unlessEntraRefuses(projectRegistrations(this.graph, this.projectId));

    return this.listed;
  }

  /** Whether azine made the registration for this Project, and what it is for (`appTagged`); null when Entra ID doesn't say. */
  async ownerOf(clientId: string): Promise<{ made: boolean; key: string | null } | null> {
    const made = await this.made();
    const listed = made?.find((entry) => entry.appId === clientId);

    if (listed !== undefined) return { made: true, key: appTagged(listed) };

    // Entra ID may leave a new one out of a list for a while, so it is asked for by its ID too.
    const found = made === null ? null : await unlessEntraRefuses(findRegistration(this.graph, clientId));

    if (found === null) return null;

    return found.tags?.includes(registrationTag(this.projectId)) === true ? { made: true, key: appTagged(found) } : { made: false, key: null };
  }
}

/** What `read` found in Entra ID, or null when it refuses this login. */
async function unlessEntraRefuses<T>(read: Promise<T>): Promise<T | null> {
  return read.catch((error: Error) => {
    if (isRequestDenied(error)) return null;

    throw error;
  });
}

/**
 * The Link with the registration the App signs in with, from its own
 * settings in Azure, and those of its Previews, by their tags. Where Entra
 * ID says nothing, `unread`: the ID is kept as one azine made, which a later
 * deploy by a login that may read it puts right (`planLogins`).
 */
async function withSignIn(arm: ArmClient, registrations: Registrations, link: Link, name: string, resource: Pick<OwnRead, "id" | "name">, target: Target): Promise<{ link: Link; unread: boolean }> {
  const app = entryOf(link, name);
  const access = app.access ?? "public";

  if (target.login === undefined || !needsLogin(access)) return { link, unread: false };

  const read = await whenRefused(target.login.read(arm, resource.id), null);

  if (read === null) throw new Unsure(`this login may not read how ${resource.name} signs people in`, resource.id);

  const { clientId } = read;

  // Its sign-in isn't set up yet: the deploy does that.
  if (clientId === null) return { link, unread: false };

  const linked = access === "tenant" ? (link.appRegistration ?? link.madeAppRegistration) : undefined;
  const owner = await registrations.ownerOf(clientId);
  const differs = () => new Unsure(`${resource.name} signs in with the app registration ${clientId}, and ${localFileName} names ${linked ?? "another"}`, resource.id);
  const made = (await registrations.made()) ?? [];
  const withPreviews = withPreviewRegistrations(link, name, made);

  if (linked !== undefined && linked.toLowerCase() === clientId.toLowerCase()) return { link: withPreviews, unread: owner === null };

  // Whose it is can't be told, or it is another than the one the local file says was given.
  if (linked !== undefined && (owner === null || link.appRegistration !== undefined)) throw differs();

  const isMade = owner?.made ?? true;

  // azine's own, and for something else: the App's access changed since, and its deploy settles the rest.
  if (owner?.made === true && owner.key !== (access === "tenant" ? null : name)) return { link: withPreviews, unread: false };

  const field = isMade ? { madeAppRegistration: clientId } : { appRegistration: clientId };

  return { link: access === "tenant" ? { ...withPreviews, ...field } : withEntry(withPreviews, { ...entryOf(withPreviews, name), ...field }), unread: owner === null };
}

/** The Link with the registrations azine made for the Previews of the App, and of the `tenant` Apps where CI is set up, that it doesn't name. */
function withPreviewRegistrations(link: Link, name: string, made: readonly Application[]): Link {
  const app = entryOf(link, name);
  const own = made.find((entry) => appTagged(entry) === appPreviewsKey(name))?.appId;
  const shared = made.find((entry) => appTagged(entry) === previewsRegistrationKey)?.appId;
  const next = own === undefined || app.madePreviewRegistration !== undefined || app.previewAppRegistration !== undefined ? link : withEntry(link, { ...app, madePreviewRegistration: own });

  if (shared === undefined || next.ci === undefined || next.ci.madePreviewRegistration !== undefined || next.ci.previewAppRegistration !== undefined) return next;

  return { ...next, ci: { ...next.ci, madePreviewRegistration: shared } };
}

/**
 * The Apps among `unsure` that a deploy of `deployed` rests on: those it
 * deploys, those whose image one of them runs, and those whose address one
 * of them holds.
 */
export function unsureIn(link: Link, unsure: readonly UnsureApp[], deployed: readonly string[]): UnsureApp[] {
  const used = new Set(
    deployed.flatMap((name) => {
      const app = link.apps.find((entry) => entry.name === name);

      return [name, ...(app?.from === undefined ? [] : [app.from]), ...Object.values(app?.addresses ?? {}).map((address) => address.app)];
    }),
  );

  return unsure.filter((entry) => used.has(entry.app));
}

/**
 * LOCAL_FILE_OUTDATED for Apps azine can't find by itself: a teammate's
 * newer local file has what is missing. `command` runs again after it;
 * `ci`: this is a CI run, whose copy of the file `azine ci update` renews.
 */
export function localFileOutdated(unsure: readonly UnsureApp[], run: { command: string; ci: boolean }): AzineError {
  const apps = unsure.map((entry) => entry.app);
  const whys = unsure.map((entry) => (unsure.length === 1 ? entry.why : `${entry.app}: ${entry.why}`)).join("; ");

  return new AzineError("LOCAL_FILE_OUTDATED", `${localFileName} says nothing of ${apps.join(", ")}, and azine can't tell what in Azure is ${apps.length === 1 ? "that App" : "theirs"}: ${whys}. Nothing was changed`, {
    hint: run.ci
      ? "on a computer that has the newest azine.local.json, run azine ci update, then run the workflow again"
      : `ask a teammate for the newest ${localFileName}, put it beside ${linkFileName}, then run ${run.command} again`,
    details: { file: localFileName, apps: unsure.map(({ app, why, resource }) => ({ name: app, reason: why, ...(resource !== undefined && { resource }) })) },
  });
}
