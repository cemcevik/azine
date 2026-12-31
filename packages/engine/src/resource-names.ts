import { z } from "zod";

import { AzineError } from "./errors.ts";
import { maxAppName, projectHash, shortHash } from "./names.ts";
import { conventionFor, cut, filled, holds, kept, kindRules, namingConventionsSchema, shortened } from "./naming-conventions.ts";

import type { NameValues, NamingConventions, NamingKind } from "./naming-conventions.ts";
import type { AppIdentity, ProjectIdentity } from "./plan.ts";
import type { PreviewStage, Stage } from "./stage.ts";

// The names azine gives the Azure resources and app registrations it makes,
// one function per kind, worked out from the Project's naming conventions
// (`naming-conventions.ts`): deploy, destroy, Previews, CI, env, status and
// access all ask here, so a command finds what another one made. A name read
// back into its parts is read here too, beside the function that built it.
//
// The person may name the resource group, the Environment and the registry
// of a first deploy otherwise, and `azine.json` keeps each App's resource's name once it
// is deployed. Named where they are planned instead: a staging registry,
// subnets, private endpoints and DNS links, which follow the resource they
// belong to, and the CI role, its trust rules and role assignments.

/** The most characters of a branch's slug kept in a Preview's name, so the App part keeps at least 8. */
const maxSlug = 18;

/** A storage account's name: at most 24 lowercase letters and digits, unique across Azure (Learn, "Naming rules and restrictions for Azure resources"). */
const maxStorage = 24;

/** The most characters of an App's name a Function App's keeps: with the hash it fits the 32 `azine.json` keeps an App's own resource's name in. */
const maxSiteApp = 23;

/** A storage account's name: `text` in lowercase letters and digits, cut so `hash` after it still fits. */
function storageName(text: string, hash: string): string {
  return `${text.toLowerCase().replaceAll(/[^a-z0-9]/g, "").slice(0, maxStorage - hash.length)}${hash}`;
}

/** A branch as letters, digits and single hyphens, lowercase, cut to `maxSlug`; empty for a branch with no letter or digit. */
function branchSlug(branch: string): string {
  const slug = branch
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");

  return cut(slug, maxSlug);
}

/**
 * A Preview's part of its resources' names, `<branch-slug>-<hash4>`: the
 * hash is of the Project ID and the full branch name, so a laptop and CI
 * name the same Preview.
 */
export async function previewNamePart(projectId: string, branch: string): Promise<string> {
  const slug = branchSlug(branch);
  const hash = await shortHash(`${projectId}|${branch}`, 4);

  return slug === "" ? hash : `${slug}-${hash}`;
}

const savedName = z.string().optional();

/** The names `azine.json` saves for an App's single resources: its own resource (`containerApp`), and those that don't follow their convention. */
const savedAppNames = z.object({ resource: savedName, identity: savedName, functionPlan: savedName, storageAccount: savedName });

type SavedAppNames = z.infer<typeof savedAppNames>;

/** The names `azine.json` saves for the Project's single resources, each only when it doesn't follow its convention. */
const savedProjectNames = z.object({ logAnalytics: savedName, vnet: savedName, ciIdentity: savedName, previewIdentity: savedName, previewCiIdentity: savedName, envHolder: savedName });

/**
 * How one Project's resources are named: what every name here is worked out
 * from. `older`: an azine before 0.1.4 made the Project (`namingScheme: 1`),
 * and it keeps the names of then.
 */
export const namingSchema = z.object({
  projectId: z.string(),
  /** The Project's name, which its shared resources are named after. */
  project: z.string(),
  older: z.boolean(),
  /** The Project's region, which a convention may name; not there while a first deploy hasn't settled it. */
  region: z.string().optional(),
  /** The conventions that differ from azine's own: `azine.json`'s `names`, or this machine's for a new Project. */
  conventions: namingConventionsSchema.optional(),
  saved: savedProjectNames,
  /** The names an earlier command settled: the one saved, else the convention's, whatever has it in Azure now. */
  settled: z.array(z.enum(["log-analytics", "vnet", "ci-identity", "preview-ci-identity", "env-holder"])).optional(),
  /** Its Apps, in `azine.json`'s order: each one's name, whether it is a job or a Function App, and the names saved for it. */
  apps: z.array(z.object({ name: z.string(), job: z.boolean(), functionApp: z.boolean(), saved: savedAppNames })),
});

export type Naming = z.infer<typeof namingSchema>;

/** The part of a Project's naming its conventions are filled in from. */
export type ConventionsIn = Pick<Naming, "project" | "region" | "conventions">;

/** A Project with how its resources are named. */
export type NamedProject = ProjectIdentity & { naming: Naming };

/** One App of a Project with how its resources are named. */
export type NamedApp = AppIdentity & { naming: Naming };

/**
 * The name of one resource: `name` while it is free or this Project's own,
 * `taken` when something else has it; null when there is no other name to
 * take (one `azine.json` saves, one that has the hash already), so a name
 * held by something else is refused.
 */
export type NameChoice = { name: string; taken: string | null };

/** A convention and what its placeholders stand for, before a Preview's branch is among them. */
type ToFill = { text: string; values: NameValues };

/** A name with nothing to fall back on. */
const only = (name: string): NameChoice => ({ name, taken: null });

/** Whether a kind's name can't be worked out yet, as its convention has the region and none is settled. */
export function awaitsRegion(naming: Naming, kind: NamingKind): boolean {
  return !naming.older && naming.region === undefined && usesRegion(naming.conventions, kind);
}

/** Whether a kind's convention, for production or Previews, has `{region}`. */
export function usesRegion(conventions: NamingConventions | undefined, kind: NamingKind): boolean {
  return holds(conventionFor(conventions, kind, "production"), "region") || holds(conventionFor(conventions, kind, "preview"), "region");
}

/** A kind's convention in a Project, and what it is filled in with: `name` the App's or the Project's. */
function toFill(naming: ConventionsIn, kind: NamingKind, stage: Stage["kind"], name: string, hash: string): ToFill {
  const text = conventionFor(naming.conventions, kind, stage);

  if (text === null) throw new AzineError("INTERNAL_ERROR", `${stage} has no ${kind} of its own to name`);

  if (holds(text, "region") && naming.region === undefined) throw new AzineError("INTERNAL_ERROR", `The ${kind} was named before the Project's region was settled`);

  const { hyphens } = kindRules[kind];
  const value = (given: string) => kept(given, hyphens);

  return { text, values: { name: value(name), project: value(naming.project), region: value(naming.region ?? ""), hash } };
}

/**
 * A kind's name by its convention, and the one with the hash of `hashOf`
 * for when that is taken. A name that doesn't fit the kind (too long, too
 * short, nothing left of it) has the hash from the start, its {name} part
 * cut, so two long names can't become one. A convention with {hash} has
 * nothing to fall back on.
 */
async function byConvention(naming: Naming, kind: NamingKind, stage: Stage["kind"], name: string, hashOf: string): Promise<NameChoice> {
  const { min, max, hyphens } = kindRules[kind];
  const hash = await projectHash(hashOf);
  const { text, values } = toFill(naming, kind, stage, name, hash);
  const ending = holds(text, "hash") ? "" : hyphens ? `-${hash}` : hash;
  const plain = filled(text, values);
  const short = filled(text, shortened(text, values, plain.length + ending.length - max));
  const hashed = ending === "" ? short : `${short.replace(/-+$/, "")}${ending}`.replace(/^-+/, "");

  return values.name !== "" && ending !== "" && plain.length >= min && plain.length <= max ? { name: plain, taken: hashed } : only(hashed);
}

/** A shared resource's name: the one saved, else by its convention from the Project's name. */
async function ofProject(naming: Naming, kind: NamingKind, stage: Stage["kind"], saved?: string): Promise<NameChoice> {
  return saved === undefined ? byConvention(naming, kind, stage, naming.project, naming.projectId) : only(saved);
}

/** `choice` for a resource an earlier command settled (`naming.settled`): its name, whatever has it now. */
async function unlessSettled(naming: Naming, kind: NonNullable<Naming["settled"]>[number], choice: Promise<NameChoice>): Promise<NameChoice> {
  const found = await choice;

  return naming.settled?.includes(kind) === true ? only(found.name) : found;
}

/** An App's own resource's name: by its convention from the App's name, the hash of the Project and the App. */
function ofApp(naming: Naming, kind: NamingKind, app: string): Promise<NameChoice> {
  return byConvention(naming, kind, "production", app, `${naming.projectId}|${app}`);
}

/** The names azine.json saves for the App `app`; none for one it doesn't list. */
function savedFor(naming: Naming, app: string): SavedAppNames {
  return naming.apps.find((entry) => entry.name === app)?.saved ?? {};
}

/**
 * The name that holds for a resource, and the resource by that name (null
 * when there is none): `choice.name`, unless something not this Project's
 * has it (`held`), or nothing has it here but it isn't free across Azure
 * (`free`, for the kinds whose names are). Every command asks this way, so
 * each finds what another made, also where no azine.json could be saved.
 */
export async function settledName<T>(choice: NameChoice, read: (name: string) => Promise<T | null>, held: (found: T) => boolean | Promise<boolean>, free?: (name: string) => Promise<boolean>): Promise<{ name: string; found: T | null }> {
  const found = await read(choice.name);

  if (choice.taken === null) return { name: choice.name, found };

  const usable = found === null ? free === undefined || (await free(choice.name)) : !(await held(found));

  return usable ? { name: choice.name, found } : { name: choice.taken, found: await read(choice.taken) };
}

/** The Preview group's name, unless `azine.json` or `--preview-group` names one: `rg-<project>-preview`; `<group>-preview` in an older Project. */
export async function previewGroupChoice(naming: Naming, productionGroup: string): Promise<NameChoice> {
  return naming.older ? only(olderPreviewGroupName(productionGroup)) : ofProject(naming, "resourceGroup", "preview");
}

/** The Preview group's name beside production's group in an older Project: `<group>-preview`. */
export function olderPreviewGroupName(productionGroup: string): string {
  return `${productionGroup}-preview`;
}

/**
 * The registry azine names for a Project that gets one without the registry
 * question (a Functions-only Project whose workspace Function App builds in
 * Azure): `cr<project>`. In an older Project `azine` and the first 16 hex
 * digits of its Project ID, which is random, so the name is the Project's
 * alone among Azure's registry names.
 */
export async function registryChoice(naming: Naming): Promise<NameChoice> {
  return naming.older ? only(`azine${naming.projectId.replaceAll("-", "").toLowerCase().slice(0, 16)}`) : ofProject(naming, "registry", "production");
}

/**
 * The name azine proposes for a new resource group, Environment or registry,
 * which a person may type over: `rg-<project>`, `cae-<project>`,
 * `cr<project>` by azine's own conventions. Null in an older Project, whose
 * names no convention gives, and while a convention waits for the region.
 */
export async function proposedNameChoice(naming: Naming, kind: "resource-group" | "environment" | "registry"): Promise<NameChoice | null> {
  const named = kind === "resource-group" ? "resourceGroup" : kind;

  return naming.older || awaitsRegion(naming, named) ? null : ofProject(naming, named, "production");
}

/** The Log Analytics workspace of a new Environment in an older Project: `<environment>-logs`. */
export function olderWorkspaceName(environment: string): string {
  return `${environment}-logs`;
}

/** The Log Analytics workspace of a new Environment: `log-<project>`; `<environment>-logs` in an older Project. */
export async function workspaceChoice(naming: Naming, environment: string): Promise<NameChoice> {
  return naming.older ? only(olderWorkspaceName(environment)) : unlessSettled(naming, "log-analytics", ofProject(naming, "logAnalytics", "production", naming.saved.logAnalytics));
}

/**
 * The Project's VNet: `vnet-<project>`, whichever of its Apps brought it. In
 * an older Project the one made with a new Environment is
 * `<environment>-vnet`, and the one of a Project that had no Environment then
 * (`environment` null) `vnet-<hash8>` of the Project ID.
 */
export async function vnetChoice(naming: Naming, environment: string | null): Promise<NameChoice> {
  if (!naming.older) return unlessSettled(naming, "vnet", ofProject(naming, "vnet", "production", naming.saved.vnet));

  return only(environment === null ? `vnet-${await projectHash(naming.projectId)}` : `${environment}-vnet`);
}

/** The holder Environment's name: the env holder's own, but never the one saved for the holder, as each of the two may be taken alone. */
export async function holderEnvironmentChoice(naming: Naming): Promise<NameChoice> {
  return naming.older ? envHolderChoice(naming) : ofProject(naming, "envHolder", "preview");
}

/** An App as `azine.json` lists it, as far as its own resource's name goes; `naming.apps` has the kind of resource it is. */
export type AppToName = { name: string; containerApp?: string | undefined };

/** The kind of an App's own resource. */
const ownKind = (app: { job: boolean; functionApp: boolean }) => (app.job ? "job" : app.functionApp ? "functionApp" : "containerApp");

/**
 * An App's own resource's name before anything is read of Azure: the one
 * `azine.json` saves (`containerApp`, from its first deploy on), else the
 * name its first deploy looks for first.
 */
export async function appResourceName(naming: Naming, app: AppToName): Promise<string> {
  if (app.containerApp !== undefined) return app.containerApp;

  if (naming.older) return app.name;

  return (await ofApp(naming, ownKind(naming.apps.find((entry) => entry.name === app.name) ?? { job: false, functionApp: false }), app.name)).name;
}

/** The own resource's name of an App on Container Apps (its Container App, its job): the one `azine.json` saves, else its convention's; when something else has it, with a hash. */
export async function appResourceChoice(naming: Naming, app: { name: string; containerApp?: string | undefined; job: boolean }): Promise<NameChoice> {
  if (app.containerApp !== undefined) return only(app.containerApp);

  if (naming.older) return { name: app.name, taken: await olderTakenAppName(app.name, naming.projectId) };

  return ofApp(naming, app.job ? "job" : "containerApp", app.name);
}

/** An App's own resource's name in an older Project when something else holds `<app>` in the group: `<app>-<hash8>` of the Project ID, the App part cut so the whole keeps to `maxAppName`. */
async function olderTakenAppName(app: string, projectId: string): Promise<string> {
  const hash = await projectHash(projectId);

  return `${cut(app, maxAppName - 1 - hash.length)}-${hash}`;
}

/**
 * The name of an App's own resource in a Preview: `<app>-<branch-slug>-<hash4>`
 * by azine's own convention, at most 32 characters. In an older Project the
 * App's name alone is cut.
 */
export async function previewResourceName(naming: PreviewNaming, stage: PreviewStage, app: string): Promise<string> {
  if (naming.older) return `${cut(app, maxAppName - stage.name.length - 1)}-${stage.name}`;

  return ofPreview(naming, isFunctionApp(naming, app) ? "functionApp" : "containerApp", stage, app);
}

/** What a Preview's names are worked out from. */
export type PreviewNaming = Pick<Naming, "projectId" | "project" | "older" | "region" | "conventions" | "apps">;

/** Whether the App `app` runs on Functions, as `azine.json` or the deploy that adds it says. */
const isFunctionApp = (naming: Pick<Naming, "apps">, app: string) => naming.apps.some((entry) => entry.name === app && entry.functionApp);

/** A Preview's name part taken apart: its branch's slug, empty when it has none, and its hash. */
type NameParts = { slug: string; hash: string };

function nameParts(stage: PreviewStage): NameParts {
  const at = stage.name.lastIndexOf("-");

  return { slug: at === -1 ? "" : stage.name.slice(0, at), hash: stage.name.slice(at + 1) };
}

/**
 * The name of a resource each Preview has of its own, by its convention. Too
 * long, the branch's slug is shortened first, as the hash after it keeps
 * branches apart. An App's name that doesn't fit even without a slug is cut
 * and has 4 characters of its own hash, unless the convention has {hash}.
 */
async function ofPreview(naming: PreviewNaming, kind: NamingKind, stage: PreviewStage, app: string, parts: NameParts = nameParts(stage)): Promise<string> {
  const { max, hyphens } = kindRules[kind];
  const { text, values } = await previewToFill(naming, kind, app);
  const separator = hyphens ? "-" : "";
  const slug = kept(parts.slug, hyphens);
  const named = (branch: string) => filled(text, { ...values, branch });
  const alone = named(parts.hash);
  const room = max - alone.length - separator.length;
  const shown = cut(slug, Math.max(0, room));

  return shown === "" ? alone : named(`${shown}${separator}${parts.hash}`);
}

/** A Preview's convention with what fills it, but for the branch: the App's name cut where it doesn't fit beside a branch's hash. */
async function previewToFill(naming: PreviewNaming, kind: NamingKind, app: string): Promise<ToFill> {
  const { max, hyphens } = kindRules[kind];
  const { text, values } = toFill(naming, kind, "preview", app, await projectHash(`${naming.projectId}|${app}`));
  const over = filled(text, { ...values, branch: "0000" }).length - max;

  if (over <= 0) return { text, values };

  const own = holds(text, "hash") ? "" : `${hyphens ? "-" : ""}${await shortHash(values.name, 4)}`;
  const short = shortened(text, values, over + own.length);

  return { text, values: { ...short, name: `${short.name}${own}` } };
}

/** The App, among `apps`, whose own resource in some Preview a name is; null when it is none's. */
export type PreviewNames = (name: string, apps: readonly string[]) => string | null;

/**
 * Reads `previewResourceName` back, for the Project's Apps and `also` (one
 * `azine.json` no longer lists). A name is a Preview's only when it is its
 * convention filled in, with any branch's slug and hash: everything else in
 * it is known.
 */
export async function previewNames(naming: PreviewNaming, also: readonly string[] = []): Promise<PreviewNames> {
  if (naming.older) return olderPreviewResourceApp;

  // The longest first: `web-api-fix-1a2b` is the App `web-api`'s before it is `web`'s.
  const all = [...new Set([...naming.apps.filter((app) => !app.job).map((app) => app.name), ...also])].toSorted((a, b) => b.length - a.length);

  const patterns = await Promise.all(
    all.map(async (app) => {
      // One that isn't listed any more may have run on either.
      const kinds = naming.apps.some((entry) => entry.name === app) ? ([isFunctionApp(naming, app) ? "functionApp" : "containerApp"] as const) : (["containerApp", "functionApp"] as const);

      return { app, patterns: await Promise.all(kinds.map((kind) => previewPattern(naming, kind, app))) };
    }),
  );

  return (name, apps) => {
    const owner = patterns.find((entry) => entry.patterns.some((pattern) => pattern.test(name)))?.app;

    return owner !== undefined && apps.includes(owner) ? owner : null;
  };
}

/** What an App's own resource is called in any Preview: its convention filled in, a slug (at most `maxSlug`) and 4 hex digits where the branch goes. */
async function previewPattern(naming: PreviewNaming, kind: NamingKind, app: string): Promise<RegExp> {
  const { text, values } = await previewToFill(naming, kind, app);
  // Letters no name has, so the branch's place is found again.
  const [before = "", after = ""] = filled(text, { ...values, branch: "BRANCH" }).split("BRANCH");
  const literal = (part: string) => part.replaceAll(/[^A-Za-z0-9]/g, String.raw`\$&`);

  return new RegExp(`^${literal(before)}(?:[a-z0-9](?:[a-z0-9-]{0,${maxSlug - 2}}[a-z0-9])?-)?[0-9a-f]{4}${literal(after)}$`);
}

/** An older Project's `PreviewNames`: an App's part may be cut short only in a name at its longest. */
function olderPreviewResourceApp(name: string, apps: readonly string[]): string | null {
  if (!/-[0-9a-f]{4}$/.test(name)) return null;

  const owner = apps.find((app) => {
    if (name.startsWith(`${app}-`)) return true;

    // A cut may take a hyphen with it.
    if (name.length < maxAppName - 1) return false;

    return [...app].some((_, length) => {
      const part = cut(app, length);

      return part !== "" && name.startsWith(`${part}-`);
    });
  });

  return owner ?? null;
}

/** The names of a Function App's own resources. */
type FunctionAppNames = { site: NameChoice; plan: NameChoice; storage: NameChoice };

/**
 * A Function App's own resources' names: the site `<app>`, as its name is
 * also its global host name (`<site>.azurewebsites.net`), the plan
 * `asp-<app>`, as a Flex Consumption plan holds one app, and the storage
 * account `st<app>`, unique across Azure as the site is. A Preview's end in
 * the branch's part.
 * In an older Project the site is `<app>-<hash8>`, the plan `<site>-plan` and
 * the storage account the group's and the App's names with the same hash;
 * a Preview's site and plan are named as its other own resources.
 */
export async function functionAppChoices(naming: Naming, project: { stage: Stage; app: string }, resourceGroup: string): Promise<FunctionAppNames> {
  const { stage, app } = project;
  const { projectId } = naming;

  if (stage.kind === "preview") {
    const site = await previewResourceName(naming, stage, app);

    if (naming.older) return { site: only(site), plan: only(site), storage: only(await olderPreviewStorageName(projectId, stage, app)) };

    // The account's name is unique across Azure, so its branch's hash is of the Project and the App too.
    const parts = { slug: branchSlug(stage.branch), hash: await shortHash(`${projectId}|${app}|${stage.branch}`, 4) };
    const [plan, storage] = await Promise.all([ofPreview(naming, "functionPlan", stage, app), ofPreview(naming, "storageAccount", stage, app, parts)]);

    return { site: only(site), plan: only(plan), storage: only(storage) };
  }

  const saved = savedFor(naming, app);

  if (naming.older) {
    const hash = await projectHash(`${projectId}|${app}`);
    const site = `${cut(app, maxSiteApp)}-${hash}`;

    // At most 37 characters: a plan's name is 1-60, unique in its group (Learn, "Naming rules and restrictions for Azure resources", Microsoft.Web serverfarms, read 2026-11-24).
    return { site: only(saved.resource ?? site), plan: only(`${site}-plan`), storage: only(storageName(`${resourceGroup}${app}`, hash)) };
  }

  const [site, plan, storage] = await Promise.all([ofApp(naming, "functionApp", app), ofApp(naming, "functionPlan", app), ofApp(naming, "storageAccount", app)]);

  // Deployed before: azine.json saves every name that isn't the convention's, so none is taken anew when something else has it now.
  if (saved.resource !== undefined) return { site: only(saved.resource), plan: only(saved.functionPlan ?? plan.name), storage: only(saved.storageAccount ?? storage.name) };

  return {
    site,
    plan: saved.functionPlan === undefined ? plan : only(saved.functionPlan),
    storage: saved.storageAccount !== undefined ? only(saved.storageAccount) : (await sharesStorageName(naming, app, storage.name)) ? only(storage.taken ?? storage.name) : storage,
  };
}

/** Whether a Function App listed before `app` has the storage account's name `app`'s would be, as such a name holds no hyphens (`a-b` and `ab`). */
async function sharesStorageName(naming: Naming, app: string, name: string): Promise<boolean> {
  const at = naming.apps.findIndex((entry) => entry.name === app);
  const earlier = (at === -1 ? naming.apps : naming.apps.slice(0, at)).filter((entry) => entry.functionApp && entry.saved.storageAccount === undefined);
  const names = await Promise.all(earlier.map((entry) => ofApp(naming, "storageAccount", entry.name)));

  return names.some((entry) => entry.name === name);
}

/** A Function App Preview's storage account in an older Project: the App and the branch's slug in letters and digits, cut to 20, then 4 hex digits of the Project, App and branch. */
async function olderPreviewStorageName(projectId: string, stage: PreviewStage, app: string): Promise<string> {
  return storageName(`${app}${branchSlug(stage.branch)}`, await shortHash(`${projectId}|${app}|${stage.branch}`, 4));
}

/**
 * An App's own identity: `id-<app>`, and a Function App Preview's `id-<app>-<branch>`;
 * a Container App's Previews share the Preview identity instead
 * (`previewIdentityChoice`). An App whose identity would have the name of one
 * of the Project's own (an App `shop-ci` in a Project `shop`) has the hash,
 * whichever of the two is made first. In an older Project `id-<app>-<hash8>` of
 * the Project ID, and a Preview's is named as its other own resources.
 */
export async function appIdentityChoice(naming: Naming, project: { stage: Stage; app: string }): Promise<NameChoice> {
  const { stage, app } = project;

  if (stage.kind === "preview") return only(naming.older ? await previewResourceName(naming, stage, app) : await ofPreview(naming, "identity", stage, app));

  if (naming.older) return only(`id-${app}-${await projectHash(naming.projectId)}`);

  const saved = savedFor(naming, app);

  if (saved.identity !== undefined) return only(saved.identity);

  const choice = await ofApp(naming, "identity", app);
  const projects = [ofProject(naming, "previewIdentity", "preview"), ofProject(naming, "ciIdentity", "production"), ofProject(naming, "ciIdentity", "preview")];

  return (await Promise.all(projects)).some((own) => own.name === choice.name) ? only(choice.taken ?? choice.name) : saved.resource === undefined ? choice : only(choice.name);
}

/** The Preview identity's name, one for all of a Project's Previews: `id-<project>-preview`; `id-preview-<hash8>` of the Project ID in an older Project. */
export async function previewIdentityChoice(naming: Naming): Promise<NameChoice> {
  return naming.older ? only(`id-preview-${await projectHash(naming.projectId)}`) : ofProject(naming, "previewIdentity", "preview", naming.saved.previewIdentity);
}

/** A CI identity's name: `id-<project>-ci`, the Previews' `id-<project>-ci-preview`; `id-ci-prod-<hash8>` and `id-ci-preview-<hash8>` of the Project ID in an older Project. */
export async function ciIdentityChoice(naming: Naming, stage: Stage["kind"]): Promise<NameChoice> {
  if (naming.older) return only(`id-ci-${stage === "production" ? "prod" : "preview"}-${await projectHash(naming.projectId)}`);

  return stage === "production"
    ? unlessSettled(naming, "ci-identity", ofProject(naming, "ciIdentity", "production", naming.saved.ciIdentity))
    : unlessSettled(naming, "preview-ci-identity", ofProject(naming, "ciIdentity", "preview", naming.saved.previewCiIdentity));
}

/** The env holder's Job name, one per Project: `azine-env-<project>`; `azine-env-<hash8>` of the Project ID in an older Project. */
export async function envHolderChoice(naming: Naming): Promise<NameChoice> {
  return naming.older ? only(`azine-env-${await projectHash(naming.projectId)}`) : unlessSettled(naming, "env-holder", ofProject(naming, "envHolder", "preview", naming.saved.envHolder));
}

/** The purge Job's name: `azine-purge-` and 8 hex of the Project and App, within Container Apps' 32 characters. It lives for minutes, so no convention names it. */
export async function purgeJobName(project: AppIdentity): Promise<string> {
  return `azine-purge-${await projectHash(`${project.projectId}|${project.app}`)}`;
}

/** What an app registration is named from. An older Project's never follow a convention. */
export type RegistrationNaming = Pick<Naming, "project" | "older" | "region" | "conventions">;

/** A registration's name by its convention, or azine's own in an older Project. It needn't be unique, so it is never cut and has no hash. */
function registrationBy(naming: RegistrationNaming, stage: Stage["kind"], app?: string): string {
  const { project, region = "", older, conventions } = naming;
  const text = conventionFor(older ? undefined : conventions, app === undefined ? "appRegistration" : "limitedAppRegistration", stage) ?? "";

  return text.replaceAll(/\{(name|project|region)\}/g, (_, key: string) => (key === "name" ? (app ?? project) : key === "project" ? project : region));
}

/** The name of the Project's registration for its `tenant` Apps: `azine-<project>`; a `people` App's own: `azine-<project>-<app>`. */
export function registrationName(naming: RegistrationNaming, app?: string): string {
  return registrationBy(naming, "production", app);
}

/** The name of the Previews' own registration for `tenant` Apps: `azine-<project>-previews`; for a `people` App's Previews: `azine-<project>-<app>-previews`. */
export function previewsRegistrationName(naming: RegistrationNaming, app?: string): string {
  return registrationBy(naming, "preview", app);
}

/** Whose registration a name by azine's own conventions says it is: the Project's name for its shared one, else the App's (`previews` for the Previews' own); null for any other name, which says it itself. */
export function registrationOwner(name: string, naming: RegistrationNaming): string | null {
  const { project, conventions } = naming;

  if (!naming.older && (conventions?.appRegistration !== undefined || conventions?.limitedAppRegistration !== undefined)) return null;

  const shared = registrationName(naming);

  if (name === shared) return project;

  return name.startsWith(`${shared}-`) ? name.slice(shared.length + 1) : null;
}
