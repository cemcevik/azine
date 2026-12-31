import { nameOf, within } from "./arm/resources.ts";
import { allows, approvalAction, groupDeleteAction, assignAction, importAction, joinAction, pushAction, subnetWriteAction, vnetJoinAction, writeActions, zoneJoinAction } from "./rights.ts";
import { previewGroupTags, providerNamespaces } from "./infrastructure.ts";
import { appKinds, kindAccessOf } from "./target.ts";
import { appSettingsListAction } from "./functions-env.ts";
import { functionsProviders } from "./functions.ts";
import { ciTags } from "./plan.ts";
import { containerAppSecretsAt } from "./secret-store.ts";
import { jobActions } from "./container-apps-job.ts";
import { purgeRights } from "./purge.ts";
import { remoteBuildActions } from "./remote-build.ts";
import { policyRestrictionsAction } from "./required-tags.ts";
import { tagPolicyReads } from "./tag-policies.ts";
import { tagsOn, withProjectTags } from "./project-tags.ts";
import { previewRepositories, projectRepositories } from "./stage.ts";
import { shortHash, stableGuid } from "./names.ts";
import { grantCondition, grantId, listGrant, pullGrant, pushGrant, repositoryConditionVersion } from "./registry-access.ts";
import { builtInRole, pullRoles } from "./roles.ts";
import { ciIdentityChoice, previewIdentityChoice } from "./resource-names.ts";
import { settledIdentity } from "./settled-names.ts";

import type { GitHubRepository } from "./github/client.ts";
import type { Granted } from "./rights.ts";
import type { ArmClient } from "./arm/client.ts";
import type { Tags } from "./plan.ts";
import type { NameChoice, Naming } from "./resource-names.ts";
import type { RegistryGrant } from "./registry-access.ts";
import type { BuiltInRole } from "./roles.ts";
import type { GivenRoles } from "./settled-names.ts";
import type { ProjectTags } from "./project-tags.ts";

// What CI's setup on Azure looks like: two CI identities, each with one
// trust rule, one CI role per Project, and its conditioned assignments.
// Data and pure functions only: `ci init`, `ci update`, the CI rights check and
// `destroy` all read the setup from here.

/** The issuer of GitHub Actions' OIDC tokens. */
export const ciIssuer = "https://token.actions.githubusercontent.com";

/** The audience a trust rule names, Entra's for a token exchange. */
export const ciAudience = "api://AzureADTokenExchange";

/** The repository CI is set up for, as GitHub's API names it: whether it's private, and who may push to it, make no difference to the setup. */
export type CiRepo = Omit<GitHubRepository, "private" | "push">;

/** Which CI identity: production's, trusting pushes to the default branch, or the Previews', trusting pull requests. */
export type CiStage = "production" | "preview";

/**
 * The GitHub OIDC subjects the trust rules match: ID-based, so a renamed
 * or re-created repo or owner never matches.
 * Production's only on a push to the default branch; the Previews' on any
 * pull request event, `closed` included.
 */
export function ciSubjects(repo: CiRepo): Record<CiStage, string> {
  const prefix = `repo:${repo.owner}@${repo.ownerId}/${repo.name}@${repo.id}:`;

  return { production: `${prefix}ref:refs/heads/${repo.defaultBranch}`, preview: `${prefix}pull_request` };
}

/** The trust rules' names, one per CI identity. */
export const ciTrustRuleNames: Record<CiStage, string> = { production: "github-production", preview: "github-pull-requests" };

/** The CI role's name: `azine CI <Project ID>`, so two Projects never share one (role names are unique in a tenant). */
export function ciRoleName(projectId: string): string {
  return `azine CI ${projectId}`;
}

/** The CI role's GUID, fixed from the Project ID: azine finds the role by its ID, never by listing. */
export async function ciRoleGuid(projectId: string): Promise<string> {
  return stableGuid(`azine-ci-role|${projectId}`);
}

/** The roles a CI identity may grant and remove: AcrPull, Storage Blob Data Owner and Reader, the ones azine's deploys assign, and Repository Reader, the Pull right in a registry in ABAC mode. */
export const ciGrantableRoles: readonly string[] = [builtInRole.acrPull.id, builtInRole.blobDataOwner.id, builtInRole.reader.id, builtInRole.repositoryReader.id];

/** The condition language's version the assignment names. */
export const ciConditionVersion = "2.0";

/**
 * The assignments' condition (observed: Owner and Contributor refused,
 * AcrPull granted and removed): `roleAssignments/write` only for the
 * requested role, and `delete` only for the existing assignment's, among
 * `roles`. The form is Learn's ("Delegate Azure access management to
 * others", "How to delegate role assignment management with conditions")
 * without its principal-type part.
 */
export function ciAssignmentCondition(roles: readonly string[] = ciGrantableRoles): string {
  const guids = `{${roles.join(", ")}}`;

  const part = (action: string, side: "Request" | "Resource") =>
    `((!(ActionMatches{'${action}'})) OR (@${side}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals ${guids}))`;

  return `${part(assignAction, "Request")} AND ${part(roleAssignmentDelete, "Resource")}`;
}

const roleAssignmentDelete = "Microsoft.Authorization/roleAssignments/delete";

/** The role GUIDs one part of a condition in `ciAssignmentCondition`'s form lets `action` name, lowercased; null when the text has no such part. */
function rolesUnder(condition: string, action: string, side: "Request" | "Resource"): string[] | null {
  const escaped = action.replaceAll(".", "\\.");
  const part = new RegExp(`ActionMatches\\{'${escaped}'\\}\\)\\) OR \\(@${side}\\[Microsoft\\.Authorization/roleAssignments:RoleDefinitionId\\] ForAnyOfAnyValues:GuidEquals \\{([^}]*)\\}`, "i").exec(condition);

  return part?.[1] === undefined ? null : part[1].split(",").map((guid) => guid.trim().toLowerCase()).filter((guid) => guid !== "");
}

/** The role GUIDs a condition in `ciAssignmentCondition`'s form lets an assignment's write name, lowercased; null when the text isn't in that form. */
export function grantableUnder(condition: string): string[] | null {
  return rolesUnder(condition, assignAction, "Request");
}

/**
 * The roles of `roles` a CI identity's assignment condition doesn't let it
 * both grant and remove, as their GUIDs: none with no
 * condition (nothing is held back), every one for a condition not in
 * `ciAssignmentCondition`'s form, whose grants azine can't tell.
 */
export function missingCiGrants(condition: string | null | undefined, roles: readonly string[] = ciGrantableRoles): string[] {
  if (condition === null || condition === undefined) return [];

  const write = rolesUnder(condition, assignAction, "Request") ?? [];
  const remove = rolesUnder(condition, roleAssignmentDelete, "Resource") ?? [];

  return roles.filter((role) => !write.includes(role.toLowerCase()) || !remove.includes(role.toLowerCase()));
}

/**
 * Every action the engine's lists name (the role is generated from the
 * engine's rights lists): the Plan's writes and each Target's,
 * the joins, the registry's push, import and approval, a build in Azure's,
 * the jobs', the secrets and settings lists, the purge's assignments, and
 * the reads azine asks rights for. A new list belongs here.
 */
export const ciRoleActions: readonly string[] = [
  ...new Set([
    ...Object.values(writeActions),
    ...appKinds().flatMap((kind) => kindAccessOf(kind)?.write ?? []),
    subnetWriteAction,
    joinAction,
    zoneJoinAction,
    vnetJoinAction,
    pushAction,
    importAction,
    approvalAction,
    ...remoteBuildActions,
    ...Object.values(jobActions),
    containerAppSecretsAt.action,
    appSettingsListAction,
    assignAction,
    ...purgeRights,
    // The reads azine checks a login's rights for (shared-use.ts, network.ts, infrastructure.ts), and the ones every deploy makes.
    "Microsoft.ManagedIdentity/userAssignedIdentities/read",
    "Microsoft.Network/virtualNetworks/read",
    "Microsoft.Authorization/policyAssignments/read",
    policyRestrictionsAction,
    ...tagPolicyReads,
    "Microsoft.Authorization/roleAssignments/read",
    "Microsoft.Authorization/roleDefinitions/read",
    "Microsoft.Resources/subscriptions/resourceGroups/read",
    ...terminalOnlyActions(),
  ]),
];

/**
 * The actions only a person's terminal takes, which CI's role leaves out:
 * creating or deleting a group, and registering a provider (both at the
 * subscription, which the role can't reach).
 */
export function terminalOnlyActions(): string[] {
  const namespaces = [...new Set<string>([...providerNamespaces, ...functionsProviders, "Microsoft.Network"])];

  return ["Microsoft.Resources/subscriptions/resourceGroups/write", groupDeleteAction, ...namespaces.map((namespace) => `${namespace}/register/action`)];
}

/** The data actions the engine's lists name: none today; the derivation reads them all the same. */
export const ciRoleDataActions: readonly string[] = [];

/**
 * The namespaces the role takes action by action, never whole: their
 * whole service would let CI change who may do what, or make and delete
 * groups, or read and change how the organisation's policies are followed.
 * Role assignments are taken whole, as the condition is what limits them.
 */
const narrowNamespaces = new Set(["microsoft.authorization", "microsoft.resources", "microsoft.policyinsights"]);

/** The CI role's not-actions: CI can't change its own trust, its own role, delete a group, or lock or unlock anything. */
export const ciNotActions: readonly string[] = [
  "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/write",
  "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/delete",
  "Microsoft.Authorization/roleDefinitions/write",
  "Microsoft.Authorization/roleDefinitions/delete",
  groupDeleteAction,
  "Microsoft.Authorization/locks/*",
];

/** A role definition's permissions entry, as ARM writes and reads it. */
export type CiPermissions = { actions: string[]; notActions: string[]; dataActions: string[]; notDataActions: string[] };

/** One action as the role names it: its whole service (`Microsoft.App/*`), or in Authorization and Resources the action itself, role assignments whole. */
function roleEntry(action: string): string {
  const [namespace = "", type = ""] = action.split("/");

  if (!narrowNamespaces.has(namespace.toLowerCase())) return `${namespace}/*`;

  return type.toLowerCase() === "roleassignments" ? `${namespace}/roleAssignments/*` : action;
}

/**
 * The CI role's permissions, derived from the actions and data actions
 * the engine uses: each one's service, so a new action in a service
 * already named changes nothing, and a new service is a new entry an
 * existing role lacks (`missingCiActions`). Terminal-only actions are left
 * out.
 */
export function ciPermissions(actions: readonly string[] = ciRoleActions, dataActions: readonly string[] = ciRoleDataActions): CiPermissions {
  const terminal = new Set(terminalOnlyActions().map((action) => action.toLowerCase()));
  const kept = (list: readonly string[]) => [...new Set(list.flatMap((action) => (terminal.has(action.toLowerCase()) ? [] : [roleEntry(action)])))].toSorted();

  return { actions: kept(actions), notActions: [...ciNotActions], dataActions: kept(dataActions), notDataActions: [] };
}

/**
 * The tag on each Stage's CI identity naming the CI role `ci init` or `ci
 * update` last wrote: `ciRoleHash` of its permissions. Informational: nothing finds a resource by it. A CI run
 * reads it to tell a role an older azine wrote (refused at once) from
 * Azure's stale read of one just written (read again): a record
 * in the role itself can't, as a stale read answers the old record too.
 */
export const ciRoleTag = "azine-ci-role";

/** The CI role's record (`ciRoleTag`): the first 8 hex digits of the SHA-256 of its permissions, each list sorted. */
export function ciRoleHash(permissions: CiPermissions = ciPermissions()): Promise<string> {
  const sorted = (list: readonly string[]) => [...list].toSorted();

  return shortHash(JSON.stringify([sorted(permissions.actions), sorted(permissions.notActions), sorted(permissions.dataActions), sorted(permissions.notDataActions)]), 8);
}

/** An existing role's permissions as ARM answers them: data actions may be missing. */
export type FoundPermissions = { actions: string[]; notActions: string[]; dataActions?: string[] | undefined; notDataActions?: string[] | undefined };

/**
 * The actions and data actions the CI role needs that an existing role's
 * permissions don't allow (for the CI rights check and `ci update`'s
 * Plan): each of `wanted`'s entries, wildcards matched as Azure
 * matches them. Empty when the role holds everything.
 */
export function missingCiActions(existing: readonly FoundPermissions[], wanted: CiPermissions = ciPermissions()): string[] {
  const granted: Granted = existing.map((entry) => ({ actions: entry.actions, notActions: entry.notActions }));
  const grantedData: Granted = existing.map((entry) => ({ actions: entry.dataActions ?? [], notActions: entry.notDataActions ?? [] }));

  return [...wanted.actions.filter((action) => !allows(granted, action)), ...wanted.dataActions.filter((action) => !allows(grantedData, action))];
}

/**
 * Where the Project's CI lives: its subscription, its production group,
 * its Preview group (null with `previews: off`), and the location its
 * identities go in. `environment`, `registry` and `stagingRegistry`:
 * production's, by resource ID, which a Preview deploy joins, pushes to and
 * imports into; absent or null in a Project with none (its
 * Apps all on Functions), whose Previews touch nothing outside their group.
 */
export type CiPlace = {
  projectId: string;
  /** The names that hold for the CI identities and the Previews' own (`ciNames`). */
  names: CiNames;
  subscription: string;
  productionGroup: string;
  previewGroup: string | null;
  location: string;
  environment?: string | null | undefined;
  registry?: string | null | undefined;
  stagingRegistry?: string | null | undefined;
  /** Whether the registry and the staging registry are in ABAC mode: one not made yet is, as azine makes it. */
  registryAbac?: boolean | undefined;
  stagingAbac?: boolean | undefined;
  /** The Project's own tags, on whatever the setup makes: production's values on its CI identity, the Previews' on the rest. */
  tags?: ProjectTags | undefined;
  /** The Preview group whose Previews' CI identity goes as Previews go off; absent otherwise. */
  retiredPreviewGroup?: string | undefined;
};

/** The names of the CI identities, by Stage, and of the Preview identity CI makes. */
export type CiNames = Record<CiStage, string> & { previewIdentity: string };

/** The names that hold in Azure for what CI's setup makes: production's in its group, the Previews' in the Preview group, by convention alone while there is none. */
export async function ciNames(arm: ArmClient, naming: Naming, at: { subscription: string; productionGroup: string; previewGroup: string | null; registry?: string | null | undefined }): Promise<CiNames> {
  const ciRole = [await ciRoleGuid(naming.projectId)];

  const settled = async (choice: NameChoice, group: string | null, given?: GivenRoles) => {
    if (group === null) return choice.name;

    const id = groupId(at.subscription, group);

    return nameOf(await settledIdentity(arm, choice, { groupId: id, projectId: naming.projectId, given: given ?? { on: id, roles: ciRole } }));
  };

  const [production, preview, previewIdentity] = await Promise.all([
    settled(await ciIdentityChoice(naming, "production"), at.productionGroup),
    settled(await ciIdentityChoice(naming, "preview"), at.previewGroup),
    settled(await previewIdentityChoice(naming), at.previewGroup, at.registry ? { on: at.registry, roles: pullRoles } : undefined),
  ]);

  return { production, preview, previewIdentity };
}

/** One CI identity as the setup wants it: in its group, tagged, with its trust rule and its assignment of the CI role on that group. */
export type CiIdentitySetup = {
  stage: CiStage;
  name: string;
  id: string;
  group: string;
  location: string;
  tags: Tags;
  trustRule: { name: string; id: string; issuer: string; subject: string; audiences: string[] };
  assignment: { id: string; scope: string; condition: string; conditionVersion: string };
};

/** The CI role as the setup wants it: PUT at the production group, its ID at subscription level whatever scope it is PUT at. */
export type CiRoleSetup = { guid: string; id: string; putAt: string; name: string; assignableScopes: string[]; permissions: CiPermissions };

/** An assignment the setup makes by its fixed ID, on `scope`. */
export type CiScopedAssignment = { id: string; scope: string };

/**
 * A built-in role a CI identity is given outside its group (in place of
 * the CI Preview access role): whose, where, which role (`roleId` its full definition ID) and the condition
 * narrowing it, at azine's ID for it.
 */
type CiGrant = { id: string; scope: string; stage: CiStage; identityId: string; role: BuiltInRole; roleId: string; condition: string | null };

/**
 * The Previews' side outside the CI identities: the Preview group, the
 * shared Preview identity and its pull right on production's registry,
 * AcrPull or Repository Reader by the registry's mode (made here, not on
 * the first Preview deploy, which CI's Preview identity can't finish
 * alone). `identity` and `pull` are null in a Project with no registry
 * (Functions alone: a Function App Preview has its own identity, in the
 * Preview group).
 */
export type CiPreviewsSetup = {
  group: { id: string; name: string; location: string; tags: Tags };
  identity: { id: string; name: string; location: string; tags: Tags } | null;
  pull: (CiScopedAssignment & RegistryGrant) | null;
};

/**
 * What `--previews off` removes of a setup that had Previews: the
 * Previews' CI identity, if azine made it (the Project's tag and the CI
 * marker), its trust rule, its CI role assignment and its CI grants. The Preview group, the Preview identity
 * and its pull right stay: Previews deployed before may still use them.
 */
export type CiRetiredSetup = { projectId: string; identity: CiIdentitySetup; grants: CiGrant[] };

/** The whole CI setup of a Project: its identities (production's first), its role, with Previews on the Previews' side, and as Previews go off what goes. */
export type CiSetup = { identities: CiIdentitySetup[]; role: CiRoleSetup; previews: CiPreviewsSetup | null; grants: CiGrant[]; retired?: CiRetiredSetup | undefined };

/** A resource group's ID. */
function groupId(subscription: string, group: string): string {
  return `/subscriptions/${subscription}/resourceGroups/${group}`;
}

/** The ID of an assignment of `roleGuid` to the identity `identityId` on `scope`, hashed as azine's other assignments are. */
export async function ciAssignmentId(scope: string, identityId: string, roleGuid: string): Promise<string> {
  return `${scope}/providers/Microsoft.Authorization/roleAssignments/${await stableGuid(`${scope}|${identityId}|${roleGuid}`.toLowerCase())}`;
}

/** The repository only shapes the trust rules' subjects: a caller that never reads them (the rights check, destroy) passes this one. */
export const anyRepository: CiRepo = { owner: "", ownerId: 0, name: "", id: 0, defaultBranch: "" };

/**
 * The Project's CI setup: production's identity in the production group
 * and, unless Previews are off, the Previews' in the Preview group; the
 * CI role assignable on those groups alone, assigned on each
 * to its identity under the condition.
 */
export async function ciSetup(place: CiPlace, repo: CiRepo): Promise<CiSetup> {
  const subjects = ciSubjects(repo);
  const guid = await ciRoleGuid(place.projectId);
  const roleHash = await ciRoleHash();
  const production = groupId(place.subscription, place.productionGroup);
  const previews: [CiStage, string][] = place.previewGroup === null ? [] : [["preview", groupId(place.subscription, place.previewGroup)]];
  const groups: [CiStage, string][] = [["production", production], ...previews];
  const condition = ciAssignmentCondition();

  const identities = await Promise.all(
    groups.map(async ([stage, group]): Promise<CiIdentitySetup> => {
      const name = place.names[stage];
      const id = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}`;
      const ruleName = ciTrustRuleNames[stage];

      return {
        stage,
        name,
        id,
        group,
        location: place.location,
        tags: { ...(place.tags !== undefined && tagsOn(place.tags, stage)), ...ciTags(place.projectId, stage), [ciRoleTag]: roleHash },
        trustRule: { name: ruleName, id: `${id}/federatedIdentityCredentials/${ruleName}`, issuer: ciIssuer, subject: subjects[stage], audiences: [ciAudience] },
        assignment: { id: await ciAssignmentId(group, id, guid), scope: group, condition, conditionVersion: ciConditionVersion },
      };
    }),
  );

  const previewsCi = identities.find((identity) => identity.stage === "preview");
  const retired = place.previewGroup === null && place.retiredPreviewGroup !== undefined ? await retiredSetup(place, place.retiredPreviewGroup, repo) : null;

  return {
    identities,
    role: {
      guid,
      id: `/subscriptions/${place.subscription}/providers/Microsoft.Authorization/roleDefinitions/${guid}`,
      putAt: `${production}/providers/Microsoft.Authorization/roleDefinitions/${guid}`,
      name: ciRoleName(place.projectId),
      assignableScopes: groups.map(([, group]) => group),
      permissions: ciPermissions(),
    },
    previews: place.previewGroup === null || previewsCi === undefined ? null : await previewsSetup(place, place.previewGroup),
    grants: (await Promise.all(identities.map((identity) => ciGrants(place, identity)))).flat(),
    ...(retired !== null && { retired }),
  };
}

/** The Previews' CI parts as a setup with Previews on in `group` names them, for `--previews off` to remove. */
async function retiredSetup(place: CiPlace, group: string, repo: CiRepo): Promise<CiRetiredSetup | null> {
  const before = await ciSetup({ ...place, previewGroup: group, retiredPreviewGroup: undefined }, repo);
  const identity = before.identities.find((entry) => entry.stage === "preview");

  return identity === undefined ? null : { projectId: place.projectId, identity, grants: before.grants.filter((grant) => grant.stage === "preview") };
}

/** The registries of a `CiPlace`, and their modes. */
export type CiRegistries = Pick<CiPlace, "registry" | "stagingRegistry" | "registryAbac" | "stagingAbac">;

/** Where CI pushes images, the staging registry else the registry, and whether that registry is in ABAC mode (one not made yet is, as azine makes it); null for a Project with no registry. */
function pushPlace(place: CiRegistries): { pushTo: string; abac: boolean } | null {
  const registry = place.registry ?? null;

  if (registry === null) return null;

  const staging = place.stagingRegistry ?? null;

  return { pushTo: staging ?? registry, abac: (staging === null ? place.registryAbac : place.stagingAbac) ?? true };
}

/**
 * The registry the Previews' CI identity gets push and delete on as a
 * whole, by resource ID, or null when it gets none such. With Previews on
 * (`previewGroup`), where the registry CI pushes to is not in ABAC mode,
 * the identity a pull request's run signs in as gets AcrPush and AcrDelete
 * there (`ciGrants`): the narrowest built-in roles that push and delete,
 * which azine assigns with no condition, on the registry as a whole. Read
 * from the place `ciGrants` plans from (`pushPlace`), so the two can't
 * disagree.
 */
export function registryWidePush(place: CiRegistries & Pick<CiPlace, "previewGroup">): string | null {
  const pushed = pushPlace(place);

  return place.previewGroup === null || pushed === null || pushed.abac ? null : pushed.pushTo;
}

/**
 * The built-in roles a CI identity gets outside its group, in place of
 * the CI Preview access role, which `ci init` couldn't make on a
 * borrowed Environment's group:
 *
 * - The Previews': Container Apps Operator on production's Environment
 *   alone (joining it, reading it), Reader on the registry and the staging
 *   registry (the deploy reads them), and Data Importer on the registry when
 *   there is a staging one (the import).
 * - Where an image is pushed (the staging registry, else the registry): in
 *   ABAC mode, Repository Contributor under the identity's prefix
 *   (`azine/<projectId>/preview/` for the Previews', the Project's for
 *   production's) reading the build tools too, and the Catalog Lister:
 *   production's CI role gives nothing there in that mode. In the classic
 *   mode the Previews' get AcrPush and AcrDelete, the narrowest built-in
 *   roles that push and delete; production's CI role already does both in
 *   production's group.
 *
 * - Production's: the same roles, each only where its scope is outside
 *   production's group, which its CI role reaches alone (observed
 *   2026-11-29: `deploy --prod` refused `managedEnvironments/read` on a
 *   borrowed Environment). So Container Apps Operator on a borrowed
 *   Environment (the deploy reads it, joins it, and reads the identity's
 *   Reader on it), Reader on a registry
 *   outside it, Data Importer there when a staging registry imports into it,
 *   and in the classic mode AcrPush where it pushes outside it, no
 *   AcrDelete: a production deploy deletes no image.
 *
 * A Project with no registry (Functions alone) gets none.
 */
async function ciGrants(place: CiPlace, identity: CiIdentitySetup): Promise<CiGrant[]> {
  const registry = place.registry ?? null;
  const pushed = pushPlace(place);

  if (registry === null || pushed === null) return [];

  const staging = place.stagingRegistry ?? null;
  const { pushTo, abac } = pushed;
  const preview = identity.stage === "preview";
  const productionGroup = groupId(place.subscription, place.productionGroup);
  // The Previews' CI role is on the Preview group, so all of production's is outside it.
  const outside = (scope: string) => preview || !within(scope, productionGroup);
  const unconditioned = (role: BuiltInRole): RegistryGrant => ({ role, condition: null });
  const wanted: [string, RegistryGrant][] = [];
  const environment = place.environment ?? null;

  if (environment !== null && outside(environment)) wanted.push([environment, unconditioned(builtInRole.containerAppsOperator)]);

  if (outside(registry)) wanted.push([registry, unconditioned(builtInRole.reader)]);

  if (staging !== null) {
    if (outside(staging)) wanted.push([staging, unconditioned(builtInRole.reader)]);

    if (outside(registry)) wanted.push([registry, unconditioned(builtInRole.dataImporter)]);
  }

  if (abac) wanted.push([pushTo, pushGrant(preview ? previewRepositories(place.projectId) : projectRepositories(place.projectId))], [pushTo, listGrant]);
  else if (outside(pushTo)) {
    wanted.push([pushTo, unconditioned(builtInRole.acrPush)]);

    // Production deletes no image from CI: the purge runs only for a Preview (preview rm, prune).
    if (preview) wanted.push([pushTo, unconditioned(builtInRole.acrDelete)]);
  }

  return Promise.all(
    wanted.map(async ([scope, grant]) => ({
      id: await grantId(scope, identity.id, grant),
      scope,
      stage: identity.stage,
      identityId: identity.id,
      role: grant.role,
      roleId: `/subscriptions/${place.subscription}/providers/Microsoft.Authorization/roleDefinitions/${grant.role.id}`,
      condition: grantCondition(grant),
    })),
  );
}

async function previewsSetup(place: CiPlace, previewGroup: string): Promise<CiPreviewsSetup> {
  const group = groupId(place.subscription, previewGroup);
  const tags = withProjectTags(previewGroupTags(place.projectId), place.tags, "preview");
  const registry = place.registry ?? null;
  const identityName = place.names.previewIdentity;
  const identity = registry === null ? null : { id: `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${identityName}`, name: identityName, location: place.location, tags };
  // The pull right as a Preview deploy names it (infrastructure.ts, pullInput), so each finds the other's.
  const pull = pullGrant(place.registryAbac ?? true, place.projectId);
  const pullAt = registry === null || identity === null ? null : { id: await grantId(registry, identity.id, pull), scope: registry, ...pull };

  return { group: { id: group, name: previewGroup, location: place.location, tags }, identity, pull: pullAt };
}

/** The body of a CI identity's PUT. */
export function ciIdentityBody(identity: CiIdentitySetup) {
  return { location: identity.location, tags: identity.tags };
}

/** The body of a trust rule's PUT (a federated identity credential). */
export function trustRuleBody(identity: CiIdentitySetup) {
  const { issuer, subject, audiences } = identity.trustRule;

  return { properties: { issuer, subject, audiences } };
}

/** The body of the CI role's PUT. */
export function ciRoleBody(role: CiRoleSetup) {
  return {
    properties: {
      roleName: role.name,
      description: "What azine's CI may do in this Project's groups (azine ci init).",
      type: "CustomRole",
      permissions: [role.permissions],
      assignableScopes: role.assignableScopes,
    },
  };
}

/** The body of an assignment the setup makes: the role `roleId` to `principalId`, under `condition` when there is one, the identity's resource ID in the description as azine's other assignments. */
export function ciGrantBody(roleId: string, identityId: string, principalId: string, condition: string | null = null) {
  return { properties: { roleDefinitionId: roleId, principalId, principalType: "ServicePrincipal", description: identityId, ...(condition !== null && { condition, conditionVersion: repositoryConditionVersion }) } };
}

/** The body of a CI identity's assignment PUT: the CI role, to the identity's service principal, under the condition; the identity's resource ID in the description, as azine's other assignments. */
export function ciAssignmentBody(identity: CiIdentitySetup, role: CiRoleSetup, principalId: string) {
  return {
    properties: {
      roleDefinitionId: role.id,
      principalId,
      principalType: "ServicePrincipal",
      description: identity.id,
      condition: identity.assignment.condition,
      conditionVersion: identity.assignment.conditionVersion,
    },
  };
}
