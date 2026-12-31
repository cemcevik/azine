import { z } from "zod";

import { nameOf } from "./arm/resources.ts";
import { appliedValues, fingerprintIn, fingerprintLast, movedFingerprint, withFingerprintPart } from "./fingerprint.ts";
import { driftConflictSchema, driftSchema, isNotedReason, notedSchema } from "./drift.ts";
import { resetEntries } from "./forced.ts";
import { AzineError } from "./errors.ts";
import { formatNewer, generationNewer, newestGeneration } from "./format-newer.ts";
import { newestOf, releaseFormats, upgradedToNewest } from "./formats.ts";
import { jobPlanSchema } from "./job-spec.ts";
import { registrationItemSchema } from "./login-plan.ts";
import { plannedAddressSchema } from "./planned-addresses.ts";
import { inStage, sharedTagParts, stageSchema, stageTagParts } from "./stage.ts";

import type { AppSettings } from "./app-settings.ts";
import type { DestroyKind } from "./destroy.ts";
import type { Drift, DriftConflict, Noted } from "./drift.ts";
import type { FingerprintKind } from "./fingerprint.ts";
import type { Formats } from "./formats.ts";
import type { JobPlan } from "./job-spec.ts";
import type { RegistrationItem } from "./login-plan.ts";
import type { PlannedAddress } from "./planned-addresses.ts";
import type { Stage } from "./stage.ts";
import type { Json } from "./http/send.ts";
import type { TelemetrySink } from "./telemetry.ts";

// The Plan: the resources a Project should have,
// each with its ownership class, compared against what exists. Plain data
// throughout, so it can be shown, saved and handed to `apply()` as it is;
// the schemas below parse it back where it crossed a process boundary
// (the background driver's handover), and the types are theirs.

/** Owned: made for this Project. Shared: made by azine for another Project and used by this one too. Borrowed: not made by azine. */
export const ownershipSchema = z.enum(["owned", "shared", "borrowed"]);

export type Ownership = z.infer<typeof ownershipSchema>;

const planActions = z.enum(["create", "update", "keep", "delete"]);

export type PlanAction = z.infer<typeof planActions>;

const planSymbols = z.enum(["+", "~", "=", "-"]);

export type PlanSymbol = z.infer<typeof planSymbols>;

const symbols: Record<PlanAction, PlanSymbol> = { create: "+", update: "~", keep: "=", delete: "-" };

/**
 * The kinds of resource a Plan holds; `apply()` makes them in this order.
 *
 * - `pull-grant`: the App identity's right to pull from the registry; `push-grant`: the login's right to push to the registry it pushes to, in a registry in ABAC mode, and `list-grant` its right to list that registry's repositories there.
 * - `reader`: the identity's Reader on another Project's Environment, the record that this Project uses it.
 * - `virtual-network`: an Environment's VNet, its subnets inline, made before the Environment it holds.
 * - `subnet`: a subnet azine writes in a VNet someone else made: the endpoint subnet it makes there, or a brought subnet it delegates to Container Apps; one used as it is shows kept.
 * - `staging-registry`: the Basic registry paired with a private one, which images are pushed to and imported from.
 * - `build-tools`: the images a build in Azure runs on, copied into the registry the run pushes to: no resource, a row of the Plan all the same.
 * - `private-endpoint` (with its zone group), `dns-zone` and `dns-zone-link`: the VNet's door to a private registry and the `privatelink.*` zone its records go in, linked to that VNet.
 * - `preview-group`: the Preview group a production Plan makes or finds for the env holder; a Preview's Plan has it as its `resource-group`.
 * - `env-holder`: the never-run Manual job in the Preview group holding the Preview and Development env.
 * - `holder-environment`: the Consumption-only Environment in the Preview group the env holder runs in when the Project has no Environment, its Apps all on Functions.
 * - `job`: a Container Apps Job, an App of kind `job`, beside the Container Apps in the Environment.
 * - `storage-account` (with its deployment container and the identity's Storage Blob Data Owner on it), `functions-plan` and `function-app`: a Function App's own.
 */
const resourceKinds = z.enum([
  "provider",
  "resource-group",
  "preview-group",
  "virtual-network",
  "subnet",
  "log-analytics",
  "environment",
  "registry",
  "staging-registry",
  "private-endpoint",
  "dns-zone",
  "dns-zone-link",
  "identity",
  "pull-grant",
  "push-grant",
  "list-grant",
  "reader",
  "holder-environment",
  "env-holder",
  "build-tools",
  "container-app",
  "job",
  "storage-account",
  "functions-plan",
  "function-app",
]);

export type ResourceKind = z.infer<typeof resourceKinds>;

export type Tags = Record<string, string>;

/**
 * The Container App's env as the Plan shows it: names and counts, never
 * values. `files`: where the keys come from; `add`, `change` and
 * `remove`: key names (a first deploy only adds); `notice`: a key left out;
 * `fromApp`: the App the keys come from instead.
 */
export const envSummarySchema = z.object({
  files: z.array(z.string()),
  add: z.array(z.string()),
  change: z.array(z.string()),
  remove: z.array(z.string()),
  notice: z.string().exactOptional(),
  /** Those of `add` whose value a person gave at the terminal, in place of a file. */
  given: z.array(z.string()).exactOptional(),
  /** The App whose env a new App made beside it on another Target takes, as it runs on Azure, in place of files. */
  fromApp: z.string().exactOptional(),
  /** A new Preview's keys come from the env holder in place of files: `own`, those whose value is its branch's own. */
  held: z.object({ own: z.array(z.string()) }).exactOptional(),
});

export type EnvSummary = z.infer<typeof envSummarySchema>;

/** A taken range a VNet's range overlaps: the VNet it belongs to (or a peering's remote VNet), or "declared". */
const overlapSchema = z.object({ source: z.string(), prefix: z.string() });

/**
 * Something about the Plan's network to tell the user that never stops
 * the deploy: `address-range-overlap`, a range that overlaps ranges azine
 * can see (a warning: that VNet can't be peered with them later);
 * `networks-unseen`, the login couldn't list VNets outside its group, so
 * the range is a best guess.
 */
export const planNoticeSchema = z.discriminatedUnion("kind", [
  /** A new Environment on Azure's default network because nothing chose its network (an agent's first deploy without network flags): a VNet can't be added to it later. */
  z.object({ kind: z.literal("network-default"), message: z.string() }),
  z.object({ kind: z.literal("address-range-overlap"), message: z.string(), range: z.string(), overlaps: z.array(overlapSchema) }),
  z.object({ kind: z.literal("networks-unseen"), message: z.string(), resourceGroup: z.string() }),
  /** A Functions-only VNet Project's first Container App in an existing Environment outside that VNet: its Function Apps can't reach it privately. */
  z.object({ kind: z.literal("environment-outside-vnet"), message: z.string(), environment: z.string(), vnet: z.string() }),
  /** An imported image whose delete from the staging registry failed: the deploy went on. */
  z.object({ kind: z.literal("staging-image-kept"), message: z.string(), registry: z.string(), image: z.string() }),
  /** An ASP.NET Core App for which Azure refused the setting that keeps people signed in: the deploy went on without it. */
  z.object({ kind: z.literal("sign-in-keys-refused"), message: z.string(), app: z.string() }),
  /** A login that may not approve its endpoint to a resource: the endpoint goes as a request its owner approves, and the deploy stops before the Container App. */
  z.object({ kind: z.literal("endpoint-approval"), message: z.string(), endpoint: z.string(), resource: z.string() }),
  /** A Function App Preview's timer functions, turned off after its upload: `functions` by name, empty when it has none. */
  z.object({ kind: z.literal("timers-off"), message: z.string(), app: z.string(), functions: z.array(z.string()) }),
  /**
   * Sign-in that needs a line on the app registration the login couldn't
   * add (Graph refused the read or the write): on the deploy that first
   * sets up an App's login. `line`: the whole-label wildcard of the
   * Environment's default domain, or a Function App's own callback;
   * `uris`: the registration's redirect URIs, null when the read was
   * refused; `command`: what the registration's owner runs. The pull
   * request comment shows `line`.
   */
  z.object({
    kind: z.literal("redirect-uri-needed"),
    message: z.string(),
    registration: z.object({ name: z.string(), clientId: z.string() }),
    line: z.string(),
    uris: z.array(z.string()).nullable(),
    command: z.string(),
    apps: z.array(z.string()),
    stage: stageSchema,
  }),
  /**
   * People who can't sign in until an administrator approves the app
   * registration for the tenant, which the login may not do: those on an
   * App's list (`access` `people`), or everyone in a tenant that lets nobody
   * approve for themselves (`tenant`). `link`: Entra's page where they approve it, null where no address
   * is on the registration to come back to; `command`: the same by `az`.
   */
  z.object({
    kind: z.literal("sign-in-approval-needed"),
    message: z.string(),
    registration: z.object({ name: z.string(), clientId: z.string() }),
    link: z.string().nullable(),
    command: z.string(),
    access: z.enum(["tenant", "people"]),
    apps: z.array(z.string()),
    stage: z.enum(["production", "preview"]),
  }),
  /** Resources of the Project whose tags this login may not write, with the tags they go without: the deploy goes on. */
  z.object({ kind: z.literal("tags-not-set"), message: z.string(), resources: z.array(z.object({ id: z.string(), name: z.string(), tags: z.record(z.string(), z.string()) })) }),
  /** A new Environment whose name an Environment in another group of the subscription has: `environment` is that one's ID, which `--environment` takes to share it. One per match. */
  z.object({ kind: z.literal("environment-name-taken"), message: z.string(), environment: z.string() }),
]);

export type PlanNotice = z.infer<typeof planNoticeSchema>;

/** A role assignment's role definition GUID, its repository condition, and its principal's object ID when it isn't the App's identity. */
const grantSchema = z.object({ role: z.string(), condition: z.string().exactOptional(), principal: z.string().exactOptional() });

type PlanGrant = z.infer<typeof grantSchema>;

/**
 * What a deploy does about the sign-in keys of an ASP.NET Core App: `set`
 * has Azure keep them from now on, `kept` leaves Azure keeping them, `off`
 * leaves the setting off, as someone turned it off in Azure, and `refused`
 * says that Azure doesn't take the API version that has it.
 */
const signInKeysSchema = z.enum(["set", "kept", "off", "refused"]);

export type SignInKeys = z.infer<typeof signInKeysSchema>;

/** One resource of the Plan and what applying it does. */
const planItemSchema = z.object({
  kind: resourceKinds,
  /** Its ARM resource ID; a provider's is `/subscriptions/<id>/providers/<namespace>`. */
  id: z.string(),
  name: z.string(),
  /** null for a resource provider, which belongs to the subscription. */
  ownership: ownershipSchema.nullable(),
  action: planActions,
  symbol: planSymbols,
  /** Where a created resource goes. */
  location: z.string().exactOptional(),
  /** Every tag the resource carries once created or updated. */
  tags: z.record(z.string(), z.string()).exactOptional(),
  /** The tags the Project's own resource has in Azure, on one that is there and takes tags. */
  has: z.record(z.string(), z.string()).exactOptional(),
  /** The Project's own tags a tags write adds to that resource or corrects on it; its other tags stay. */
  retag: z.record(z.string(), z.string()).exactOptional(),
  /** Why the Project's own resource is updated (`new image`, or `failed` when it is sent again). */
  reason: z.string().exactOptional(),
  /** A Container App only its Environment's other Apps reach: no public address (internal-app.ts). */
  internal: z.literal(true).exactOptional(),
  /** What this deploy does to an existing Container App's public address, as its access changed: gives it one (`opens`) or takes it away (`closes`). */
  ingress: z.enum(["opens", "closes"]).exactOptional(),
  /** What this write does about an ASP.NET Core App's sign-in keys (sign-in-keys.ts); absent for any other App. */
  signInKeys: signInKeysSchema.exactOptional(),
  /** The Container App's env, on a first deploy's create. */
  env: envSummarySchema.exactOptional(),
  /** The App's env keys that stand for another App's address, and what the deploy does with each. */
  addresses: z.array(plannedAddressSchema).exactOptional(),
  /** A VNet's address range. */
  addressRange: z.string().exactOptional(),
  /** A VNet's subnets, inside its range: the Environment's (delegated to Container Apps) and the endpoints'. */
  subnets: z.object({ environment: z.string(), endpoint: z.string() }).exactOptional(),
  /** A registry with public access off: Premium, reached only through its private endpoint, fed by import from its staging registry. */
  private: z.literal(true).exactOptional(),
  /** A VNet's overlaps the Plan already warned of: the check after its create names only new ones. */
  overlaps: z.array(overlapSchema).exactOptional(),
  /** A private endpoint's subnet, the resource it reaches (its group `registry`), and the zone its one zone group names; `manual`: sent as a request the resource's owner approves, the login not being allowed to. */
  endpoint: z.object({ subnet: z.string(), resource: z.string(), zone: z.string(), manual: z.literal(true).exactOptional() }).exactOptional(),
  /** A zone link's VNet. */
  vnet: z.string().exactOptional(),
  /** A Shared resource's owner, as its packed tag names it: the App of the Project that made it, or took it over. */
  sharedWith: z.string().exactOptional(),
  /** An Environment's subnet when someone else made it (`--subnet`): the Environment goes there, not into a VNet azine made. */
  subnet: z.string().exactOptional(),
  /** The App an App's own resource (its identity, AcrPull, Reader, Container App) is for, in a Plan of several Apps; absent on what the Apps share. */
  app: z.string().exactOptional(),
  /** The build tools a registry lacks, which the deploy copies into it (build-tools.ts). */
  tools: z.array(z.enum(["docker-cli", "buildkit", "railpack-frontend"])).exactOptional(),
  /** The registry the build tools are copied into, by name. */
  into: z.string().exactOptional(),
  /** A job's schedule or trigger and its command's arguments, as the deploy writes them. */
  job: jobPlanSchema.exactOptional(),
  /** The env holder's Environment when it isn't the Plan's own `environment`: production's, looked up, or the holder Environment of a Project whose Apps all run on Functions. A Function App's apply writes such a holder. */
  runsIn: z.string().exactOptional(),
  /** A role assignment's role when it isn't AcrPull, the condition narrowing it to repositories, and its principal when it isn't the App's identity (the login's object ID on `push-grant`). */
  grant: grantSchema.exactOptional(),
  /** An App resource's fingerprinted fields that drifted, and what the deploy does about each: `drift[]`'s entries, and the Plan's rows for them. */
  drift: z.array(driftSchema).exactOptional(),
  /** The values a tags-only write notes in `h=`, on an item whose reason is `driftNotedReason`: a front end names each before the reason. */
  noted: z.array(notedSchema).exactOptional(),
  /** Fields changed both in `azine.json` and in Azure on a person's machine, until `settleConflicts` turns each into a `drift` entry: their terminal asks, or `--prefer-file` / `--prefer-azure` settles them, and off a terminal they are DRIFT_CONFLICT. */
  conflicts: z.array(driftConflictSchema).exactOptional(),
});

export type PlanItem = z.infer<typeof planItemSchema>;

/** One resource as the diff sees it: whether the Project wants it, and what Azure has (null when it doesn't exist). */
export type PlanInput = {
  kind: ResourceKind;
  id: string;
  name: string;
  location?: string;
  wanted: boolean;
  /** For a provider, non-null when it is registered. `failed`: Azure reports its provisioning Failed. */
  existing: { tags: Tags; failed?: true; borrowed?: true } | null;
  /** Why the resource differs from what the Project wants (a Container App's `new image`); acted on only when the Project owns it. */
  change?: string;
  /**
   * The tags a new resource is made with when it goes with someone else's
   * (a staging registry made beside another Project's private registry
   * takes that registry's azine tags); its ownership follows them. Absent:
   * the Project's own tags.
   */
  madeWith?: Tags;
  /** The App an App's own resource is made for (its Container App, its identity), which its packed tag names; absent on the Project's shared resources, which carry the Project alone. */
  app?: string;
  /** A role assignment's role, condition and principal, carried to the Plan item. */
  grant?: PlanGrant;
  /** An App resource's drift as its Target settled it (drift.ts), carried to the Plan item of one the Project owns. */
  drift?: Drift[];
  /** An App resource's conflicts its Target found (drift.ts), carried to the Plan item. */
  conflicts?: DriftConflict[];
  /** The values its drift only notes in `h=` (drift.ts), carried to the Plan item a tags-only write updates. */
  noted?: Noted[];
  /** What the deploy does to a Container App's public address, carried to the Plan item. */
  ingress?: "opens" | "closes";
  /** What the deploy does about an ASP.NET Core App's sign-in keys, carried to the Plan item. */
  signInKeys?: SignInKeys;
  /** A job's Plan with the values its drift applies from Azure, which its write sends in place of `azine.json`'s. */
  job?: JobPlan;
  /** An App resource's keys that stand for another App's address, carried to its Plan item. */
  addresses?: PlannedAddress[];
};

/** The Project the engine works for, in one Stage: its shared resources carry its ID and no App, and the Stage. */
export type ProjectIdentity = { projectId: string; stage: Stage };

/** One App of a Project: what its own resources (its Container App, its identity, its image repository `azine/<projectId>/<app>`) are made for. */
export type AppIdentity = ProjectIdentity & { app: string };

/** Where a region answer came from. */
const regionSources = z.enum(["flag", "link", "picked", "environment", "network", "resource-group", "last-used", "time-zone", "policy", "default"]);

export type RegionSource = z.infer<typeof regionSources>;

/** The region new resources go to, and where that answer came from. */
const regionChoiceSchema = z.object({ value: z.string(), source: regionSources });

export type RegionChoice = z.infer<typeof regionChoiceSchema>;

/** The Plan for one deploy. */
export const planSchema = z.object({
  version: z.literal(1),
  projectId: z.string(),
  /** The Stage the Plan deploys. */
  stage: stageSchema,
  /** The App the Plan deploys; the first of `apps` in a Plan of several. */
  app: z.string(),
  /** Every App a Plan of several deploys, in order (one Plan covers them); absent for one App. */
  apps: z.array(z.string()).exactOptional(),
  subscription: z.string(),
  resourceGroup: z.string(),
  region: regionChoiceSchema,
  items: z.array(planItemSchema),
  /** What the Plan tells about its network. */
  notices: z.array(planNoticeSchema).exactOptional(),
  /** The Entra registrations the Apps' logins sign in with; absent when no App has or had a login. */
  registrations: z.array(registrationItemSchema).exactOptional(),
  /**
   * The Function Apps whose workspace folder is built in Azure, in the
   * Project's registry: each one's apply makes the registry, its staging
   * registry and the build tools when they aren't made yet; absent when
   * none is.
   */
  registryBuilds: z.array(z.string()).exactOptional(),
});

export type Plan = z.infer<typeof planSchema>;

/** The Plan's item of `kind`, which the apply needs; INTERNAL_ERROR when the Plan has none. */
export function requiredItem(plan: Plan, kind: ResourceKind): PlanItem {
  const found = plan.items.find((entry) => entry.kind === kind);

  if (found === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan has no ${kind}`);

  return found;
}

/** A resource's PUT body as the Plan item has it: its location and tags, with `extra`'s fields. */
export function itemBody(item: PlanItem, extra: Record<string, Json> = {}): Json {
  return { location: item.location ?? null, tags: item.tags ?? {}, ...extra };
}

/**
 * The kinds a Function App's build in Azure uses beside its own Target's: where the build runs, its tools, and the
 * login's push and list grants there, which a registry in ABAC mode needs before the build.
 */
export const registryBuildKinds: readonly ResourceKind[] = ["registry", "staging-registry", "build-tools", "push-grant", "list-grant"];

/** The Plan with these login rows in place of the ones it had; none leaves the field out, as a Plan without a login has it. */
export function withRegistrations(plan: Plan, registrations: RegistrationItem[]): Plan {
  const { registrations: _replaced, ...rest } = plan;
  const withResets = { ...rest, items: rest.items.map((entry) => withConfigReset(entry, plan.app, registrations)) };

  return registrations.length === 0 ? withResets : { ...withResets, registrations };
}

/** The App resources that carry an Easy Auth config. */
const loginKinds = new Set<ResourceKind>(["container-app", "function-app"]);

/**
 * An App's own resource with its `easyAuth` reset when a login row writes
 * its Easy Auth config again, a Forced setting changed in Azure: a
 * `drift[]` entry and a Plan row; the config is written beside the
 * resource, so the item's own action stays as it was. Replaces one a Plan
 * planned before.
 */
function withConfigReset(entry: PlanItem, app: string, registrations: readonly RegistrationItem[]): PlanItem {
  if (!loginKinds.has(entry.kind)) return entry;

  const others = (entry.drift ?? []).filter((drift) => drift.field !== "easyAuth");
  const reset = registrations.some((row) => row.reset?.includes(entry.app ?? app) === true);
  const drift = [...others, ...resetEntries(reset ? [{ field: "easyAuth", azure: null, set: null }] : [])];
  const { drift: _before, ...rest } = entry;

  return drift.length === 0 ? rest : { ...rest, drift };
}

/** The reason the Plan gives for sending an Owned resource left Failed again. */
export const failedReason = "failed";

/** The tag every resource of a Project carries its ID in. */
export const projectTag = "azine-project";

/** The packed tag: whose a resource is and how azine made it. */
export const packedTag = "azine";

// Only an azine-made registry or Environment is shared between Projects; anything else of another Project is Borrowed.
// A VNet goes with its Environment: Shared when the Environment is.
// A staging registry goes with its private registry.
// An endpoint, a zone and a zone link are Shared while another Project uses them, and handed on to it.
const shareable = new Set<ResourceKind | DestroyKind>(["resource-group", "registry", "staging-registry", "environment", "virtual-network", "private-endpoint", "dns-zone", "dns-zone-link"]);

/** The kinds that are role assignments. */
export const assignmentKinds = new Set<ResourceKind>(["pull-grant", "push-grant", "list-grant", "reader"]);

/** Whether a row's kind is a role assignment (AcrPull, Reader, the login's push and list rights) rather than a resource. */
export function isAssignmentKind(kind: string): boolean {
  return [...assignmentKinds].some((entry) => entry === kind);
}

/** Whether a kind is one of the login's own rights in a registry in ABAC mode, to push and to list. */
export function isLoginGrant(kind: string): boolean {
  return kind === "push-grant" || kind === "list-grant";
}

// Neither a provider nor a role assignment can carry tags.
// A subnet can't either: it is part of its VNet.
const untagged = new Set<ResourceKind>(["provider", "pull-grant", "push-grant", "list-grant", "reader", "subnet"]);

/** Whether a resource of `kind` carries tags; the build tools are images in the registry, no resource. */
export function takesTags(kind: ResourceKind): boolean {
  return !untagged.has(kind) && kind !== "build-tools";
}

/** The packed tag of a resource azine made, at the newest tag format `formats` know: the App's name only on an App's own resource, then its Stage (`s=`, and a Preview's `p=` on an App's own). */
function packed(stageParts: string[], app: string | null, formats: Formats): string {
  return [String(newestOf(formats, "tag")), ...(app === null ? [] : [`a=${app}`]), ...stageParts, "own"].join(";");
}

/** The tags azine writes on a shared resource it creates for the Project (group, Environment, registry, network…), in the PUT that creates it: the Project, and no App; a Preview group's resources take the Stage's kind alone. */
export function projectTags(project: { projectId: string; stage: Pick<Stage, "kind"> }, formats: Formats = releaseFormats) {
  return { [projectTag]: project.projectId, [packedTag]: packed(sharedTagParts(project.stage.kind), null, formats) };
}

/** The tags azine writes on an App's own resource (its Container App, its identity): the Project, and the App as `a=`. */
export function appTags(app: AppIdentity, formats: Formats = releaseFormats): Tags {
  const tags = { [projectTag]: app.projectId, [packedTag]: packed(stageTagParts(app.stage, app.app), app.app, formats) };

  // A Preview's branch in a tag of its own, as a branch may hold characters the packed tag can't.
  return app.stage.kind === "preview" ? { ...tags, [branchTag]: app.stage.branch } : tags;
}

/** The packed tag's part on a CI identity: `1;s=production;ci;own`. */
const ciMark = "ci";

/** The tags on a CI identity: the Project, and the packed tag with its Stage's kind and the CI marker, no App. */
export function ciTags(projectId: string, kind: Stage["kind"], formats: Formats = releaseFormats) {
  return { [projectTag]: projectId, [packedTag]: [String(newestOf(formats, "tag")), ...sharedTagParts(kind), ciMark, "own"].join(";") };
}

/** Whether a resource with these tags is a CI identity azine made: its packed tag carries the CI marker. */
export function ciTagged(tags: Tags): boolean {
  return (packedOf(tags) ?? "").split(";").includes(ciMark);
}

/** The tag a Preview's own resources carry their branch's full name in. */
export const branchTag = "azine-branch";

/** The Preview an App's own resource is in, from its tags: the packed tag's `s=preview` and `p=`, and the branch tag; null for any other resource. */
export function previewTagged(tags: Tags): { branch: string; name: string } | null {
  const parts = (packedOf(tags) ?? "").split(";");
  const name = parts.find((part) => part.startsWith("p="))?.slice(2);
  const branch = tagValue(tags, branchTag);

  return parts.includes("s=preview") && name !== undefined && name !== "" && branch !== undefined ? { branch, name } : null;
}

/** The packed tag's part on a Job whose Schedule trigger azine wrote. */
const scheduleMark = "sch";

/**
 * Whether azine wrote the Schedule trigger of the Job with these tags: so
 * a job `job set --trigger azure` moved off its schedule is told apart
 * from one whose Schedule someone set in the portal.
 */
export function scheduledByAzine(tags: Tags): boolean {
  return (packedOf(tags) ?? "").split(";").includes(scheduleMark);
}

/** A Job's tags as its write sends them: the packed tag with `sch` when the write is a schedule's, without it when the trigger is set in Azure; everything else as it was. */
export function withScheduleMark(tags: Tags, job: { schedule?: string; trigger?: string }) {
  const value = packedOf(tags);

  if (value === undefined) return tags;

  const parts = value.split(";").filter((part) => part !== scheduleMark);

  return { ...tags, [keyOf(tags, packedTag)]: fingerprintLast([...parts, ...(job.trigger === undefined ? [scheduleMark] : [])]).join(";") };
}

/**
 * The packed tag's part on an App's own identity once Azure accepted its
 * App resource's write: the App resource was made once, so its 404 later
 * means someone deleted it.
 */
const madeMark = "made";

/** Whether an App's identity with these tags says its App resource was made (`madeMark`). */
export function appMadeTagged(tags: Tags): boolean {
  return (packedOf(tags) ?? "").split(";").includes(madeMark);
}

/** An App identity's tags with the made mark in its packed tag; everything else as it was. Tags with no packed tag are left as they are. */
export function withMadeMark(tags: Tags) {
  const value = packedOf(tags);

  if (value === undefined) return tags;

  const parts = value.split(";").filter((part) => part !== madeMark);

  return { ...tags, [keyOf(tags, packedTag)]: fingerprintLast([...parts, madeMark]).join(";") };
}

/**
 * The identity write that marks an App's resource made: the identity
 * whole, as Azure read it, with the made mark, once the deploy's create of the App resource was accepted. Null
 * when there is nothing to write: the App resource was there before (an update:
 * its create wrote the mark), the identity is not this App's own (a Container
 * App Preview's, shared by every Preview), or it carries the mark already (a
 * recreate).
 */
export function madeIdentityWrite(identity: { location: string; tags?: Tags | null | undefined }, app: { action: PlanAction; name: string }, appName: string): { location: string; tags: Tags } | null {
  const tags = identity.tags ?? {};

  if (app.action !== "create" || appOf(tags) !== appName || appMadeTagged(tags)) return null;

  return { location: identity.location, tags: withMadeMark(tags) };
}

/** What a gone App resource's Plan row says, and its `--json` Plan row's `reason`. */
export const recreatedReason = "gone from Azure, made again";

/**
 * One App's Plan items with its App resource marked as made again
 * (`recreatedReason`) when Azure has no App resource but the App's own
 * identity carries the made mark (`appMadeTagged`): the App resource was
 * made once and someone deleted it. Without the mark the App is new, or a
 * first deploy resuming that stopped before its App resource (a rate
 * limit, an endpoint awaiting approval, a role refused): made with no
 * question. A Container App's Preview shares one identity across Previews,
 * which carries no mark: it reads as new. `isAppResource` names the App
 * resource's kinds.
 */
export function withRecreated(items: PlanItem[], identity: { tags: Tags } | null, isAppResource: (kind: string) => boolean): PlanItem[] {
  if (identity === null || !appMadeTagged(identity.tags)) return items;

  return items.map((entry) => (isAppResource(entry.kind) && entry.action === "create" && entry.ownership === "owned" ? { ...entry, reason: recreatedReason } : entry));
}

/** The Apps whose App resource the Plan makes again, in its order. */
export function recreatedApps(plan: Plan): string[] {
  return plan.items.flatMap((entry) => (entry.reason === recreatedReason ? [entry.app ?? plan.app] : []));
}

/**
 * An App resource's tags as its write sends them: the packed tag with the
 * Fingerprint of what this write applies as its `h=`, in place of the one
 * it had; everything else as it was. Tags with no packed tag are left as
 * they are.
 */
export function withFingerprint(tags: Tags, hashes: readonly string[]) {
  const value = packedOf(tags);

  if (value === undefined) return tags;

  return { ...tags, [keyOf(tags, packedTag)]: withFingerprintPart(value.split(";"), hashes).join(";") };
}

/** The packed tag alone, as a tags-only write merges it; empty when `tags` has none. */
export function packedTagOnly(tags: Tags): Tags {
  const value = packedOf(tags);

  return value === undefined ? {} : { [keyOf(tags, packedTag)]: value };
}

/**
 * The tags of an App resource of `kind` with `h=` moved for the sizing `app
 * set` writes (`settings`): each field it names hashed as its new value,
 * the rest as the tag had them (`movedFingerprint`). Tags without `h=` (a
 * resource deployed by an older azine) are kept as they are: nothing known.
 */
export async function withSettingsFingerprint(tags: Tags, kind: FingerprintKind, settings: AppSettings): Promise<Tags> {
  const tag = fingerprintTagged(tags, kind);

  return tag === null ? tags : withFingerprint(tags, await movedFingerprint(kind, tag, appliedValues(kind, { settings })));
}

/** The Fingerprint an App resource's tags hold, in its kind's field order; null when there is none (deployed by an older azine): nothing known. */
export function fingerprintTagged(tags: Tags, kind: FingerprintKind): string[] | null {
  return fingerprintIn(packedOf(tags) ?? "", kind);
}

/** A tag's value; Azure's tag names are case-insensitive. */
export function tagValue(tags: Tags, name: string): string | undefined {
  return Object.entries(tags).find(([key]) => key.toLowerCase() === name)?.[1];
}

/**
 * The packed `azine` tag, upgraded to the newest format `formats` know by
 * each step after its own: every reader of its parts reads the newest
 * shape, and a write that keeps its parts (`withFingerprint`,
 * `withMadeMark`, `withScheduleMark`) writes it, so tags upgrade only on
 * resources a Plan already writes. As it is without
 * a well-formed mark or with a newer one, which `refuseNewerTags` refuses.
 */
export function packedOf(tags: Tags, formats: Formats = releaseFormats): string | undefined {
  const value = tagValue(tags, packedTag);

  return value === undefined ? value : upgradedToNewest(formats, "tag", markOf(value.split(";")[0]), value);
}

/** The Project azine made a resource for, from its Project tag. */
export function ownerOf(tags: Tags): string | null {
  return tagValue(tags, projectTag) ?? null;
}

/**
 * The Project azine made a resource for, when azine made it: its packed
 * tag, read upgraded from an older format (`packedOf`), says `own`, and its
 * Project tag names the Project. Null for a resource azine didn't make.
 */
export function madeByAzine(tags: Tags, formats: Formats = releaseFormats): string | null {
  const project = ownerOf(tags);

  return project !== null && (packedOf(tags, formats) ?? "").split(";").includes("own") ? project : null;
}

/** Whether azine made a resource with these tags for this Project. */
export function madeForProject(tags: Tags, projectId: string): boolean {
  return tagValue(tags, projectTag) === projectId;
}

/** Whether the tags say another Project has the resource: its name is then taken, and azine never changes it. */
export function heldByOther(projectId: string, tags: Tags): boolean {
  const owner = ownerOf(tags);

  return owner !== null && owner !== projectId;
}

/** The hint of RESOURCE_TAKEN. */
const takenHint = "rename or remove the resource in Azure, or deploy from the Project it belongs to";

/**
 * The ownership check of a by-name write: a resource found by the name
 * azine computes for the Project `projectId` (an identity, the env holder
 * and its Environment, the Project's VNet) whose `azine-project` names
 * another Project is RESOURCE_TAKEN, before any write. One without
 * `azine-project` keeps its kind's own rule.
 */
export function refuseTaken(projectId: string, resource: { id: string; tags?: Tags | null | undefined }): void {
  const tags = resource.tags ?? {};

  if (!heldByOther(projectId, tags)) return;

  const owner = ownerOf(tags) ?? "";

  throw new AzineError("RESOURCE_TAKEN", `${nameOf(resource.id)} belongs to another azine Project (${owner}); azine won't change it`, { hint: takenHint, details: { resource: resource.id, project: owner } });
}

/** The kinds a Plan always finds by the name azine computes from the Project ID, so another Project's is RESOURCE_TAKEN (`refuseTaken`). */
const byName = new Set<ResourceKind>(["identity", "env-holder", "holder-environment"]);

/** A packed tag's mark: its leading number, or a `g=` part's, when it is a whole number from 1; undefined when absent or malformed. */
function markOf(part: string | undefined): number | undefined {
  return part !== undefined && /^[1-9]\d*$/.test(part) ? Number(part) : undefined;
}

/** A resource whose tags a reader looks at, by its ARM ID. */
type TaggedResource = { id: string; tags?: Tags | null | undefined };

/**
 * FORMAT_NEWER for what a command reads and might write, before any Plan
 * is built or anything written: a packed tag
 * whose leading number is above what this azine reads, on any of
 * `resources` (another Project's Shared one included), naming the newest;
 * then the Project's shape generation, the highest `g=` (missing: 1) on
 * the resources whose `azine-project` is `projectId` alone, above what
 * this azine knows, `details.resource` the resource that carries it. A
 * malformed mark is no mark. `projectId` null: tag formats only.
 */
export function refuseNewerTags(projectId: string | null, resources: readonly TaggedResource[], formats: Formats = releaseFormats, sink?: TelemetrySink): void {
  const supported = newestOf(formats, "tag");
  let format: { found: number; id: string } | null = null;
  let generation: { found: number; id: string } | null = null;
  // The highest shape generation the Project's own resources carry (missing: 1), for telemetry's tagGeneration.
  let read: number | null = null;

  for (const resource of resources) {
    const parts = (tagValue(resource.tags ?? {}, packedTag) ?? "").split(";");
    const found = markOf(parts[0]);

    if (found !== undefined && found > (format?.found ?? supported)) format = { found, id: resource.id };

    const ours = projectId !== null && madeForProject(resource.tags ?? {}, projectId);
    const setup = markOf(parts.find((part) => part.startsWith("g="))?.slice(2));

    if (ours) read = Math.max(read ?? 1, setup ?? 1);

    if (ours && setup !== undefined && setup > (generation?.found ?? newestGeneration)) generation = { found: setup, id: resource.id };
  }

  if (read !== null) sink?.({ kind: "format-read", store: "tag", mark: read });

  if (format !== null) throw formatNewer({ store: "tag", found: format.found, supported, resource: format.id });

  if (generation !== null) throw generationNewer(generation.found, generation.id);
}

/** Whether azine made a resource for this Project's App in its Stage: its Project tag, and its packed tag's `a=` and Stage, all name it. */
export function madeForApp(tags: Tags, app: AppIdentity): boolean {
  return madeForProject(tags, app.projectId) && appOf(tags) === app.app && inStage((packedOf(tags) ?? "").split(";"), app.stage, app.app);
}

/** Whose a resource is, from the tags azine wrote when it made it. */
export function ownershipOf(project: Pick<ProjectIdentity, "projectId">, kind: ResourceKind | DestroyKind, tags: Tags): Ownership {
  if (madeForProject(tags, project.projectId)) return "owned";

  return madeByAzine(tags) !== null && shareable.has(kind) ? "shared" : "borrowed";
}

/** The name a resource spells a tag with (Azure's tag names are case-insensitive), else azine's spelling. */
export function keyOf(tags: Tags, name: string): string {
  return Object.keys(tags).find((key) => key.toLowerCase() === name) ?? name;
}

/** A Project using a resource, and its App's name when azine can tell it: the next owner of one handed on. */
export type NextOwner = { projectId: string; app: string | null };

/**
 * The tags of a resource the Project hands on: `next` owns it from now on
 * (its Project tag, and a packed tag naming no App: only shared resources
 * are handed on, at the newest tag format `formats` know); every other
 * tag kept. Null when `next` owns it already.
 */
export function handedOver(tags: Tags, next: NextOwner, formats: Formats = releaseFormats): Tags | null {
  if (tagValue(tags, projectTag) === next.projectId) return null;

  return { ...tags, [keyOf(tags, projectTag)]: next.projectId, [keyOf(tags, packedTag)]: packed(sharedTagParts("production"), null, formats) };
}

/** A resource's azine tags only (its Project tag and packed tag, as it spells them): what a resource that goes with it is made with. */
export function azineTagsOf(tags: Tags): Tags {
  return Object.fromEntries(Object.entries(tags).filter(([key]) => key.toLowerCase() === projectTag || key.toLowerCase() === packedTag));
}

/** The Preview an App's own resource was made for, from its packed tag's `p=`; null for production's and a shared resource. */
export function previewOf(tags: Tags): string | null {
  return (packedOf(tags) ?? "").split(";").find((part) => part.startsWith("p="))?.slice(2) ?? null;
}

/** The App an App's own resource was made for, from its packed tag's `a=`; a shared resource names none. */
export function appOf(tags: Tags): string | null {
  return (packedOf(tags) ?? "").split(";").find((part) => part.startsWith("a="))?.slice(2) ?? null;
}

/** An App's own resource, by its ID: a Container App, a Container Apps Job, a Function App, or a user-assigned identity. */
const appResource = /\/providers\/(Microsoft\.App\/(containerApps|jobs)|Microsoft\.Web\/sites|Microsoft\.ManagedIdentity\/userAssignedIdentities)\/[^/]+$/i;

/**
 * The App of `projectId` that these resources name: the first by ID of
 * its App resources (a shared resource carries no App), so the Plan and
 * its step agree. Null when none of them is that Project's.
 */
export function appAmong(projectId: string, resources: { id: string; tags?: Tags | null | undefined }[]): string | null {
  const named = resources.flatMap((resource) => {
    const app = appResource.test(resource.id) && madeForProject(resource.tags ?? {}, projectId) ? appOf(resource.tags ?? {}) : null;

    return app === null ? [] : [{ id: resource.id.toLowerCase(), app }];
  });

  return named.toSorted((a, b) => a.id.localeCompare(b.id))[0]?.app ?? null;
}

function item(input: PlanInput, ownership: Ownership | null, action: PlanAction): PlanItem {
  return { kind: input.kind, id: input.id, name: input.name, ownership, action, symbol: symbols[action], ...(input.grant !== undefined && { grant: input.grant }), ...(input.addresses !== undefined && input.addresses.length > 0 && { addresses: input.addresses }) };
}

/** One of a Project's App resources a Shared row's owner is named from: a Container App, with its tags. */
type AppResource = { id: string; tags?: Tags | null | undefined };

/** A Shared row with the App of the Project it is another's of, when one of that Project's App resources (`apps`) names it: the resource itself carries its Project alone. */
function withOwner(entry: PlanItem, tags: Tags, apps: AppResource[]): PlanItem {
  const owner = ownerOf(tags);
  const app = entry.ownership === "shared" && owner !== null ? appAmong(owner, apps) : null;

  return app === null ? entry : { ...entry, sharedWith: app };
}

/** What the Plan does with one resource. */
function diffOne(project: ProjectIdentity, input: PlanInput, apps: AppResource[]): PlanItem {
  if (input.kind === "provider") return item(input, null, input.existing === null ? "create" : "keep");

  if (input.existing === null) {
    // Nothing to delete for a resource that isn't there; one the Project wants is made for it, or with the one it goes with.
    const { madeWith } = input;
    const ownership = madeWith === undefined || !input.wanted ? "owned" : ownershipOf(project, input.kind, madeWith);
    const created = item(input, ownership, input.wanted ? "create" : "keep");

    if (!input.wanted) return created;

    if (input.location !== undefined) created.location = input.location;

    if (input.signInKeys !== undefined) created.signInKeys = input.signInKeys;

    if (!untagged.has(input.kind)) created.tags = madeWith ?? (input.app === undefined ? projectTags(project) : appTags({ ...project, app: input.app }));

    return withOwner(created, madeWith ?? {}, apps);
  }

  // A role assignment carries no tags: one the Project's identity holds at azine's own ID is its own, any other Borrowed.
  const assignmentOwnership = input.existing.borrowed === true ? "borrowed" : "owned";
  const ownership = assignmentKinds.has(input.kind) ? assignmentOwnership : ownershipOf(project, input.kind, input.existing.tags);

  if (ownership === "owned") {
    if (!input.wanted) return item(input, ownership, "delete");

    // A resource left Failed is sent again, whatever else differs.
    const reason = input.existing.failed === true ? failedReason : input.change;
    const drifted = { ...(input.drift !== undefined && input.drift.length > 0 && { drift: input.drift }), ...(input.conflicts !== undefined && input.conflicts.length > 0 && { conflicts: input.conflicts }) };

    const has = untagged.has(input.kind) ? {} : { has: input.existing.tags };

    if (reason === undefined) return { ...item(input, ownership, "keep"), ...has, ...drifted };

    // The update is a PUT of the whole resource, so it carries the location and every tag it has.
    const updated: PlanItem = { ...item(input, ownership, "update"), reason, tags: input.existing.tags, ...has, ...drifted };

    if (isNotedReason(reason) && input.noted !== undefined) updated.noted = input.noted;

    if (input.location !== undefined) updated.location = input.location;

    if (input.ingress !== undefined) updated.ingress = input.ingress;

    if (input.signInKeys !== undefined) updated.signInKeys = input.signInKeys;

    return updated;
  }

  // Shared and Borrowed resources are never changed: a Project's use of a Shared one is its identity's role assignment there.
  return withOwner(item(input, ownership, "keep"), input.existing.tags, apps);
}

/** The Plan's items for these resources, in the order given; `apps`: the App resources a Shared row's owner is named from. */
export function diffPlan(project: ProjectIdentity, inputs: PlanInput[], apps: AppResource[] = [], sink?: TelemetrySink): PlanItem[] {
  refuseNewerTags(project.projectId, inputs.flatMap((input) => (input.existing === null ? [] : [{ id: input.id, tags: input.existing.tags }])), undefined, sink);

  for (const input of inputs) {
    if (input.existing !== null && byName.has(input.kind)) refuseTaken(project.projectId, { id: input.id, tags: input.existing.tags });
  }

  return inputs.map((input) => diffOne(project, input, apps));
}

/** The resources the Plan uses that another Project made (its Shared rows), whose owners it names from that Project's App resources. */
export function sharedInputs(project: ProjectIdentity, inputs: PlanInput[]): PlanInput[] {
  return inputs.filter((input) => input.kind !== "provider" && ownershipOf(project, input.kind, input.existing?.tags ?? input.madeWith ?? {}) === "shared");
}

/** Whether applying the Plan changes anything in Azure. */
export function changesAzure(items: PlanItem[]): boolean {
  return items.some((entry) => entry.action !== "keep");
}

/**
 * Whether the Plan needs the user's yes: it creates or deletes something.
 * Updates alone (a new image) go ahead without one, so a code-change
 * redeploy is one command.
 */
export function needsConfirmation(items: PlanItem[]): boolean {
  // Copying azine's own build tools makes no resource of the Project's, as pushing its image doesn't.
  return items.some((entry) => entry.kind !== "build-tools" && (entry.action === "create" || entry.action === "delete"));
}

