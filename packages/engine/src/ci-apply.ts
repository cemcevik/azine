import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { groupOf, tagsOnly, nameOf } from "./arm/resources.ts";
import { anyRepository, ciAssignmentBody, ciAssignmentId, ciGrantBody, ciIdentityBody, ciPermissions, ciRoleBody, ciRoleGuid, ciRoleHash, ciRoleName, ciRoleTag, ciSetup, missingCiActions, missingCiGrants, trustRuleBody } from "./ci-setup.ts";
import { assignAction, heldAssignment } from "./rights.ts";
import { builtInRoleById } from "./roles.ts";
import { grantCondition, isAbacRegistry, registryByIdNotFound } from "./registry-access.ts";
import { AzineError, whenRefused } from "./errors.ts";
import { ciTagChanges } from "./ci-plan.ts";
import { mergeTags } from "./shared-tags.ts";
import { ciTagged, madeForProject, ownerOf, refuseNewerTags, refuseTaken, tagValue } from "./plan.ts";
import { ciIdentityChoice } from "./resource-names.ts";
import { settledIdentity } from "./settled-names.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Logger } from "./deps.ts";
import type { CiFound, CiPlan, CiPlanItem, FoundAssignment, FoundCiIdentity, FoundCiRole, FoundPreviews, FoundRetired } from "./ci-plan.ts";
import type { CiIdentitySetup, CiPermissions, CiPreviewsSetup, CiRetiredSetup, CiSetup, CiStage } from "./ci-setup.ts";
import type { NextStep } from "./next-step.ts";
import type { Tags } from "./plan.ts";
import type { Naming } from "./resource-names.ts";
import type { RightNeeded } from "./rights.ts";

// `ci init`'s reads, rights and writes on Azure: what of the CI setup
// (ci-setup.ts) exists, the rights the CI Plan (ci-plan.ts) needs, and the
// writes that carry it out. `ci update` uses the same three.

/** The api-version azine reads and writes role definitions with: the role assignments' (Learn, "Role Definitions - Create Or Update", 2022-04-01). */
export const roleDefinitionApiVersion = apiVersions.permissions;

const identityRead = z.object({ tags: z.record(z.string(), z.string()).nullish(), properties: z.object({ principalId: z.string(), clientId: z.string() }) });

/**
 * A CI or Preview identity found by the name azine computes for the Project
 * its wanted tags name: another Project's is RESOURCE_TAKEN before any write,
 * so `ci init` never adds a trust rule or a role to it.
 */
function refuseTakenIdentity(wanted: { id: string; tags: Tags }, found: { tags?: Tags | null | undefined } | null): void {
  if (found !== null) refuseTaken(ownerOf(wanted.tags) ?? "", { id: wanted.id, tags: found.tags });
}

const trustRuleRead = z.object({ properties: z.object({ issuer: z.string(), subject: z.string(), audiences: z.array(z.string()) }) });

const permissionsRead = z.object({ actions: z.array(z.string()), notActions: z.array(z.string()), dataActions: z.array(z.string()).nullish().transform((value) => value ?? undefined), notDataActions: z.array(z.string()).nullish().transform((value) => value ?? undefined) });

const roleRead = z.object({ properties: z.object({ assignableScopes: z.array(z.string()), permissions: z.array(permissionsRead) }) });

const assignmentRead = z.object({ properties: z.object({ roleDefinitionId: z.string(), principalId: z.string(), condition: z.string().nullish(), conditionVersion: z.string().nullish() }) });

/** A CI identity's IDs: its client ID (which the workflow signs in with) and its service principal's object ID (which its assignment names). */
export type CiIdentityIds = { name: string; clientId: string; principalId: string };

/** What the reads found, with each CI identity's IDs (null when it isn't there), and the Preview group's tags when it is there (whose it is, for azine.json's `existing`). */
export type CiRead = { found: CiFound; ids: Partial<Record<CiStage, CiIdentityIds | null>>; previewGroupTags?: Tags | null };

/**
 * What exists of the CI setup: each CI identity (by its ID, its name fixed
 * from the Project ID) and its trust rule, the CI role (read at the
 * production group it is PUT at, which a login with a role on the groups
 * alone may read), and each identity's assignment.
 */
export async function readCiSetup(arm: ArmClient, setup: CiSetup): Promise<CiRead> {
  const identities = await Promise.all(
    setup.identities.map(async (identity) => {
      const found = await arm.get(identity.id, apiVersions.identity, identityRead);

      refuseTakenIdentity(identity, found);

      const rule = found === null ? null : await arm.get(identity.trustRule.id, apiVersions.identity, trustRuleRead);
      const assignment = await arm.get(identity.assignment.id, apiVersions.roleAssignment, assignmentRead);

      return { identity, found, rule, assignment };
    }),
  );

  const role = await arm.get(setup.role.putAt, roleDefinitionApiVersion, roleRead);
  const found: CiFound = { role: role === null ? null : ({ assignableScopes: role.properties.assignableScopes, permissions: role.properties.permissions } satisfies FoundCiRole), identities: {}, assignments: {} };
  const ids: CiRead["ids"] = {};

  for (const { identity, found: made, rule, assignment } of identities) {
    found.identities[identity.stage] = made === null ? null : ({ principalId: made.properties.principalId, trustRule: rule?.properties ?? null, tags: made.tags ?? {} } satisfies FoundCiIdentity);
    found.assignments[identity.stage] = assignment === null ? null : (assignment.properties satisfies FoundAssignment);
    ids[identity.stage] = made === null ? null : { name: identity.name, ...made.properties };
  }

  // Each CI grant by its ID: the ID names the scope, the identity, the role and the prefix, so one found is the one wanted.
  found.grants = Object.fromEntries(await Promise.all(setup.grants.map(async (grant) => [grant.id, (await arm.get(grant.id, apiVersions.roleAssignment, assignmentRead))?.properties ?? null] as const)));

  if (setup.retired !== undefined) found.retired = await readRetired(arm, setup.retired);

  if (setup.previews === null) return { found, ids };

  const previews = await readPreviews(arm, setup.previews);

  found.previews = previews.found;

  return { found, ids, previewGroupTags: previews.tags };
}

/**
 * What a first deploy's CI section plans from before the deploy: no CI part
 * of a new Project exists, its names all coming from its new Project ID,
 * so only the Preview group, which someone else may have made, is read;
 * production's group may not be there yet.
 */
export async function projectedCiSetup(arm: ArmClient, setup: CiSetup): Promise<CiRead> {
  const found: CiFound = { role: null, identities: {}, assignments: {}, grants: Object.fromEntries(setup.grants.map((grant) => [grant.id, null])) };
  const ids: CiRead["ids"] = {};

  for (const identity of setup.identities) {
    found.identities[identity.stage] = null;
    found.assignments[identity.stage] = null;
    ids[identity.stage] = null;
  }

  if (setup.previews === null) return { found, ids };

  const previews = await readPreviews(arm, setup.previews);

  found.previews = previews.found;

  return { found, ids, previewGroupTags: previews.tags };
}

const taggedIdentityRead = z.object({ tags: z.record(z.string(), z.string()).nullish(), properties: z.object({ principalId: z.string() }) });

/**
 * What exists of the Previews' CI parts `--previews off` removes, each by
 * the ID `ci init` gave it: the identity (azine's when it carries the
 * Project's tag and the CI marker, as `destroy` tells them), its trust
 * rule, its CI role assignment and its CI grants.
 */
async function readRetired(arm: ArmClient, retired: CiRetiredSetup): Promise<FoundRetired> {
  const { identity } = retired;
  const found = await arm.get(identity.id, apiVersions.identity, taggedIdentityRead);
  const rule = found === null ? null : await arm.get(identity.trustRule.id, apiVersions.identity, z.unknown());
  const assignment = await arm.get(identity.assignment.id, apiVersions.roleAssignment, z.unknown());
  const grants = await Promise.all(retired.grants.map(async (grant) => ((await arm.get(grant.id, apiVersions.roleAssignment, z.unknown())) === null ? [] : [grant.id])));
  const tags = found?.tags ?? {};

  refuseNewerTags(retired.projectId, [{ id: identity.id, tags }]);

  return {
    identity: found === null ? null : { principalId: found.properties.principalId, made: madeForProject(tags, retired.projectId) && ciTagged(tags) },
    trustRule: rule !== null,
    assignment: assignment !== null,
    grants: grants.flat(),
  };
}

/**
 * What exists of the Previews' side: the Preview group, the Preview
 * identity in it, and its pull right on the registry (under whatever name,
 * as a Preview deploy finds it: AcrPull, or Repository Reader covering the
 * Project's repositories in ABAC mode).
 */
async function readPreviews(arm: ArmClient, previews: CiPreviewsSetup): Promise<{ found: FoundPreviews; tags: Tags | null }> {
  const group = await arm.get(previews.group.id, apiVersions.resourceGroup, tagsOnly);
  const identity = group === null || previews.identity === null ? null : await arm.get(previews.identity.id, apiVersions.identity, identityRead);

  if (previews.identity !== null) refuseTakenIdentity(previews.identity, identity);

  const principalId = identity?.properties.principalId ?? null;
  const pull = previews.pull;
  const pullHeld = principalId === null || pull === null ? null : await heldAssignment(arm, pull.scope, principalId, pull.role.id, pull.id, pull.scope, pull.condition?.reads[0]);

  return {
    found: {
      group: group !== null,
      identity: principalId === null ? null : { principalId },
      pull: pullHeld !== null,
      groupTags: group?.tags,
      identityTags: identity?.tags,
    },
    tags: group === null ? null : (group.tags ?? {}),
  };
}

/** Why `ci init` needs each right, as `details.needed[]` says it. */
const reasons = {
  identity: "make the CI identity GitHub Actions signs in as",
  trustRule: "let GitHub Actions sign in as the CI identity (its trust rule)",
  roleWrite: "make the CI role, assignable on this group",
  assignment: "give the CI identity the CI role here",
  assignmentDelete: "take the CI role off the CI identity made before, to give it to the one made again",
  previewGroupTags: "set the Project's tags on the Preview group",
  previewIdentity: "make the Preview identity every Preview pulls its image with",
  acrPull: "give the Preview identity its pull right on the registry",
  grant: (role: string) => `give a CI identity ${role} here`,
  grantDelete: (role: string) => `take ${role} off the CI identity made before, to give it to the one made again`,
  retiredIdentity: "delete the Previews' CI identity, as Previews go off",
  retiredTrustRule: "delete the Previews' CI identity's trust rule, as Previews go off",
  retiredAssignment: "take the Previews' CI identity's role off, as Previews go off",
} as const;

/** The rights the `-` rows of `--previews off` need: each delete where its row is. */
function retiredRightsNeeded(retired: CiRetiredSetup, plan: CiPlan): RightNeeded[] {
  const group = retired.identity.group;
  const need = (action: string, scope: string, why: string): RightNeeded => ({ action, scope, readAt: scope, why });

  return plan.items.flatMap((item) => {
    if (item.action !== "delete") return [];

    switch (item.kind) {
      case "ci-assignment":
        return item.id === retired.identity.assignment.id ? [need("Microsoft.Authorization/roleAssignments/delete", group, reasons.retiredAssignment)] : [];
      case "ci-grant":
        return item.scope === undefined ? [] : [need("Microsoft.Authorization/roleAssignments/delete", item.scope, reasons.retiredAssignment)];
      case "trust-rule":
        return [need("Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/delete", group, reasons.retiredTrustRule)];
      case "ci-identity":
        return [need("Microsoft.ManagedIdentity/userAssignedIdentities/delete", group, reasons.retiredIdentity)];
      default:
        return [];
    }
  });
}

/** Deletes what `--previews off` removes, each `-` row in the Plan's order, before anything is written: a delete Azure finds done already is done. */
async function removeRetired(arm: ArmClient, plan: CiPlan): Promise<void> {
  const versions: Partial<Record<CiPlanItem["kind"], string>> = { "ci-assignment": apiVersions.roleAssignment, "ci-grant": apiVersions.roleAssignment, "trust-rule": apiVersions.identity, "ci-identity": apiVersions.identity };

  for (const item of plan.items) {
    const apiVersion = versions[item.kind];

    if (item.action === "delete" && apiVersion !== undefined) await arm.delete(item.id, apiVersion);
  }
}

/**
 * The rights the CI Plan's changes need (Owner on the two groups covers
 * them all): making an identity and its trust rule in its group, the CI role's definition on every group it is
 * assignable on (Azure checks the write at each), and each assignment in
 * its group. A row kept needs none.
 */
export function ciRightsNeeded(setup: CiSetup, plan: CiPlan): RightNeeded[] {
  const changed = (kind: CiPlanItem["kind"], stage?: CiStage) => plan.items.find((item) => item.kind === kind && item.stage === stage && item.action !== "keep");
  const need = (action: string, scope: string, why: string): RightNeeded => ({ action, scope, readAt: scope, why });
  const needs: RightNeeded[] = [];

  for (const identity of setup.identities) {
    if (changed("ci-identity", identity.stage) !== undefined) needs.push(need("Microsoft.ManagedIdentity/userAssignedIdentities/write", identity.group, reasons.identity));

    if (changed("trust-rule", identity.stage) !== undefined) needs.push(need("Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/write", identity.group, reasons.trustRule));
  }

  if (changed("ci-role") !== undefined) needs.push(...setup.role.assignableScopes.map((scope) => need("Microsoft.Authorization/roleDefinitions/write", scope, reasons.roleWrite)));

  for (const identity of setup.identities) {
    const row = changed("ci-assignment", identity.stage);

    if (row === undefined) continue;

    needs.push(need(assignAction, identity.group, reasons.assignment));

    if (row.action === "update" && row.reason === "its identity is made again") needs.push(need("Microsoft.Authorization/roleAssignments/delete", identity.group, reasons.assignmentDelete));
  }

  if (setup.previews !== null) needs.push(...previewsRightsNeeded(setup.previews, plan));

  if (setup.retired !== undefined) needs.push(...retiredRightsNeeded(setup.retired, plan));

  for (const grant of setup.grants) {
    const row = plan.items.find((item) => item.kind === "ci-grant" && item.id === grant.id && item.action !== "keep");

    if (row === undefined) continue;

    needs.push(need(assignAction, grant.scope, reasons.grant(grant.role.name)));

    if (row.action === "update" && row.reason === "its identity is made again") needs.push(need("Microsoft.Authorization/roleAssignments/delete", grant.scope, reasons.grantDelete(grant.role.name)));
  }

  // Rights in a Preview group `ci init` makes are read at the subscription: the group isn't there to read them at (the login's right to make it is checked apart, checkPreviewGroup).
  const making = setup.previews !== null && changed("preview-group", "preview")?.action === "create" ? setup.previews.group.id.toLowerCase() : null;
  const subscription = setup.role.id.split("/providers/")[0] ?? setup.role.id;

  const placed = needs.map((need) => (making !== null && need.readAt.toLowerCase() === making ? { ...need, readAt: subscription } : need));

  // One entry per action and scope: two grants on one registry need its right once.
  return placed.filter((need, index) => placed.findIndex((other) => other.action === need.action && other.scope.toLowerCase() === need.scope.toLowerCase()) === index);
}

/**
 * What `ci init` writes in `group` for its CI identity there, as a first
 * deploy's CI offer checks it before "Set up GitHub Actions?": the
 * identity, its trust rule, the CI role assignable there
 * and its assignment (`ciRightsNeeded`'s actions; Owner on the group
 * covers them). Read at `readAt`: the group, or its
 * subscription while the group is still to be made.
 */
export function ciGroupRights(group: string, readAt: string): RightNeeded[] {
  const need = (action: string, why: string): RightNeeded => ({ action, scope: group, readAt, why });

  return [
    need("Microsoft.ManagedIdentity/userAssignedIdentities/write", reasons.identity),
    need("Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/write", reasons.trustRule),
    need("Microsoft.Authorization/roleDefinitions/write", reasons.roleWrite),
    need(assignAction, reasons.assignment),
  ];
}

/** The rights the Previews' side's changes need: the Preview identity in the Preview group, and its pull right on the registry. */
function previewsRightsNeeded(previews: CiPreviewsSetup, plan: CiPlan): RightNeeded[] {
  const changed = (kind: CiPlanItem["kind"], id?: string) => plan.items.find((item) => item.kind === kind && (id === undefined || item.id === id) && item.action !== "keep");
  const need = (action: string, scope: string, why: string): RightNeeded => ({ action, scope, readAt: scope, why });
  const needs: RightNeeded[] = [];

  if (changed("preview-group")?.action === "update") needs.push(need("Microsoft.Resources/subscriptions/resourceGroups/write", previews.group.id, reasons.previewGroupTags));

  if (previews.identity !== null && changed("preview-identity") !== undefined) needs.push(need("Microsoft.ManagedIdentity/userAssignedIdentities/write", previews.group.id, reasons.previewIdentity));

  if (previews.pull !== null && changed("pull-grant") !== undefined) needs.push(need(assignAction, previews.pull.scope, reasons.acrPull));

  return needs;
}

/**
 * Carries out the CI Plan in its order: the Preview group and the Preview
 * identity, CI identities, trust rules, the roles, then the assignments,
 * each row kept left alone. An assignment whose identity was made again is
 * deleted first (Azure doesn't move an assignment to another principal);
 * one whose condition or role differs is PUT again. A resource that is
 * there gets its tags alone, merged into those it has. Returns each CI
 * identity's IDs.
 */
export async function applyCiPlan(arm: ArmClient, setup: CiSetup, plan: CiPlan, read: CiRead): Promise<Record<CiStage, CiIdentityIds | undefined>> {
  const action = (kind: CiPlanItem["kind"], stage?: CiStage) => plan.items.find((item) => item.kind === kind && item.stage === stage);
  const writes = (kind: CiPlanItem["kind"], stage?: CiStage) => (action(kind, stage)?.action ?? "keep") !== "keep";
  const makes = (kind: CiPlanItem["kind"]) => action(kind, "preview")?.action === "create";

  const retag = async (kind: CiPlanItem["kind"], stage: CiStage, wanted: { id: string; tags: Tags }, has: Tags | null | undefined) => {
    if (action(kind, stage)?.action === "update") await mergeTags(arm, wanted.id, ciTagChanges(has ?? {}, wanted.tags));
  };

  const ids: Record<CiStage, CiIdentityIds | undefined> = { production: undefined, preview: undefined };
  const previews = setup.previews;

  // What goes as Previews go off first, before the CI role drops the Preview group from its scopes (diffCiPlan says why).
  if (setup.retired !== undefined) await removeRetired(arm, plan);

  // The Preview group first: the Previews' CI identity and the Preview identity go in it.
  if (previews !== null) await retag("preview-group", "preview", previews.group, read.found.previews?.groupTags);

  if (previews !== null && makes("preview-group")) await arm.put(previews.group.id, apiVersions.resourceGroup, { location: previews.group.location, tags: previews.group.tags }, z.unknown());

  const previewIdentity = previews?.identity ?? null;

  if (previewIdentity !== null) await retag("preview-identity", "preview", previewIdentity, read.found.previews?.identityTags);

  const madeIdentity = previewIdentity !== null && makes("preview-identity") ? await arm.put(previewIdentity.id, apiVersions.identity, { location: previewIdentity.location, tags: previewIdentity.tags }, identityRead) : null;
  const previewPrincipal = madeIdentity?.properties.principalId ?? read.found.previews?.identity?.principalId ?? null;

  for (const identity of setup.identities) {
    const known = read.ids[identity.stage] ?? null;

    ids[identity.stage] = known !== null && action("ci-identity", identity.stage)?.action !== "create" ? known : await makeIdentity(arm, identity);
  }

  for (const identity of setup.identities) {
    if (writes("trust-rule", identity.stage)) await arm.put(identity.trustRule.id, apiVersions.identity, trustRuleBody(identity), z.unknown());
  }

  if (writes("ci-role")) await arm.put(setup.role.putAt, roleDefinitionApiVersion, ciRoleBody(setup.role), z.unknown());

  // An identity there whose tag names another CI role, or that has none is tagged after the role is written, so a CI run never reads the new tag beside a role not yet written.
  for (const identity of setup.identities) {
    if ((read.ids[identity.stage] ?? null) !== null) await retag("ci-identity", identity.stage, identity, read.found.identities[identity.stage]?.tags);
  }

  for (const identity of setup.identities) {
    const row = action("ci-assignment", identity.stage);
    const principalId = ids[identity.stage]?.principalId;

    if (row === undefined || row.action === "keep" || principalId === undefined) continue;

    if (row.action === "update" && row.reason === "its identity is made again") await arm.delete(identity.assignment.id, apiVersions.roleAssignment);

    await arm.put(identity.assignment.id, apiVersions.roleAssignment, ciAssignmentBody(identity, setup.role, principalId), z.unknown());
  }

  if (previews !== null) await applyPreviews(arm, setup.role.id.split("/providers/")[0] ?? "", previews, plan, previewPrincipal);

  // The CI grants last, each to its identity's principal.
  for (const grant of setup.grants) {
    const row = plan.items.find((item) => item.kind === "ci-grant" && item.id === grant.id);
    const principalId = ids[grant.stage]?.principalId;

    if (row === undefined || row.action === "keep" || principalId === undefined) continue;

    if (row.action === "update" && row.reason === "its identity is made again") await arm.delete(grant.id, apiVersions.roleAssignment);

    await arm.put(grant.id, apiVersions.roleAssignment, ciGrantBody(grant.roleId, grant.identityId, principalId, grant.condition), z.unknown());
  }

  return ids;
}

/** The Previews' side's writes after the CI role's assignments: the Preview identity's pull right, unless kept. */
async function applyPreviews(arm: ArmClient, subscription: string, previews: CiPreviewsSetup, plan: CiPlan, previewPrincipal: string | null): Promise<void> {
  const item = (kind: CiPlanItem["kind"], id: string) => plan.items.find((entry) => entry.kind === kind && entry.id === id);
  const writes = (kind: CiPlanItem["kind"], id: string) => (item(kind, id)?.action ?? "keep") !== "keep";

  if (previews.pull !== null && previews.identity !== null && previewPrincipal !== null && writes("pull-grant", previews.pull.id)) {
    await arm.put(previews.pull.id, apiVersions.roleAssignment, ciGrantBody(`${subscription}/providers/Microsoft.Authorization/roleDefinitions/${previews.pull.role.id}`, previews.identity.id, previewPrincipal, grantCondition(previews.pull)), z.unknown());
  }
}

async function makeIdentity(arm: ArmClient, identity: CiIdentitySetup): Promise<CiIdentityIds> {
  const made = await arm.put(identity.id, apiVersions.identity, ciIdentityBody(identity), identityRead);

  return { name: identity.name, ...made.properties };
}

/** Whether the resource group exists (the Preview group `ci init` sets the Previews' CI identity up in, when there). */
export async function groupExists(arm: ArmClient, subscription: string, group: string): Promise<boolean> {
  return (await arm.get(`/subscriptions/${subscription}/resourceGroups/${group}`, apiVersions.resourceGroup, z.unknown())) !== null;
}

const registryRead = z.object({ id: z.string(), name: z.string(), properties: z.object({ roleAssignmentMode: z.string().nullish() }).nullish() });

/**
 * Production's registry and staging registry by resource ID, from
 * azine.json's names (where the CI grants are assigned): an ID as it is; a
 * name read in production's group, else looked for among the
 * subscription's registries, else taken to be in production's group. The
 * staging registry is looked for in the registry's group, then
 * production's. Null for a Project with no registry. With each, whether it
 * is in ABAC mode: one named by its name and not found is, as azine makes
 * it so; one the login may not read is taken to be classic, as a borrowed
 * one most likely is. One named by its ID and gone is REGISTRY_NOT_FOUND,
 * as a deploy's: a Borrowed registry's mode can't be known, and nothing
 * can be pushed to it.
 */
export async function ciRegistryIds(
  arm: ArmClient,
  production: { subscription: string; resourceGroup: string; registry?: string | undefined; stagingRegistry?: string | undefined },
): Promise<{ registry: string | null; stagingRegistry: string | null; registryAbac?: boolean; stagingAbac?: boolean }> {
  const { registry } = production;

  if (registry === undefined) return { registry: null, stagingRegistry: null };

  const modes = new Map<string, boolean>();

  const productionGroup = `/subscriptions/${production.subscription}/resourceGroups/${production.resourceGroup}`;
  const idIn = (group: string, name: string) => `${group}/providers/Microsoft.ContainerRegistry/registries/${name}`;

  const named = async (name: string, groups: string[]): Promise<string | null> => {
    for (const group of groups) {
      const found = await whenRefused(arm.get(idIn(group, name), apiVersions.registry, registryRead), null);

      if (found !== null) {
        modes.set(found.id.toLowerCase(), isAbacRegistry(found));

        return found.id;
      }
    }

    return null;
  };

  // A login with a role on the groups alone may not list the subscription's registries: none listed then.
  const listed = async (name: string): Promise<string | null> => {
    const all = await whenRefused(arm.list(`/subscriptions/${production.subscription}/providers/Microsoft.ContainerRegistry/registries`, apiVersions.registry, registryRead), []);

    const found = all.find((entry) => entry.name.toLowerCase() === name.toLowerCase()) ?? null;

    if (found !== null) modes.set(found.id.toLowerCase(), isAbacRegistry(found));

    return found?.id ?? null;
  };

  // A registry not yet read is read for its mode; one refused is classic. One gone that azine.json names by its ID is Borrowed: its mode can't be known and nothing can be pushed to it, so REGISTRY_NOT_FOUND, as a deploy's; one named by its name is ABAC, as azine makes it so.
  const modeOf = async (id: string): Promise<boolean> => {
    const known = modes.get(id.toLowerCase());

    if (known !== undefined) return known;

    const found = await whenRefused(arm.get(id, apiVersions.registry, registryRead), undefined);

    if (found === undefined) return false;

    if (found !== null) return isAbacRegistry(found);

    if (id === registry && registry.startsWith("/")) throw registryByIdNotFound(registry);

    return true;
  };

  const registryId = registry.startsWith("/") ? registry : ((await named(registry, [productionGroup])) ?? (await listed(registry)) ?? idIn(productionGroup, registry));
  const registryGroup = groupOf(registryId);
  const staging = production.stagingRegistry;
  const stagingRegistry = staging === undefined ? null : ((await named(staging, [...new Set([registryGroup, productionGroup])])) ?? idIn(registryGroup, staging));

  return { registry: registryId, stagingRegistry, registryAbac: await modeOf(registryId), ...(stagingRegistry !== null && { stagingAbac: await modeOf(stagingRegistry) }) };
}

/**
 * The Entra tenant the subscription is in, where the CI identities sign in
 * from the subscriptions the login sees (Learn, "Subscriptions - List",
 * 2022-12-01: `subscriptionId`, `tenantId`; the call `azine` already makes
 * to choose a subscription); null when the list doesn't hold it.
 */
export async function subscriptionTenant(arm: ArmClient, subscription: string): Promise<string | null> {
  const listed = await whenRefused(arm.list("/subscriptions", apiVersions.subscription, z.object({ subscriptionId: z.string(), tenantId: z.string() })), []);

  return listed.find((entry) => entry.subscriptionId.toLowerCase() === subscription.toLowerCase())?.tenantId ?? null;
}

/**
 * Where a CI run checks its rights: the Project, the group of the Stage it
 * deploys or removes, the Project's groups, whose
 * Owners can repair CI, and production's Environment and registries as
 * azine.json names them, where a run's CI identity holds its CI grants.
 */
export type CiRightsPlace = {
  projectId: string;
  naming: Naming;
  subscription: string;
  group: string;
  stage: CiStage;
  ownerGroups: string[];
  production: { resourceGroup: string; environment?: string | undefined; registry?: string | undefined; stagingRegistry?: string | undefined };
};

/** A role's display name from its GUID: the built-in role's name, else the GUID. */
function roleNameOf(guid: string): string {
  return builtInRoleById(guid)?.name ?? guid;
}

/** The api-version a CI grant's scope is read with: an Environment's or a registry's. */
function scopeApiVersion(scope: string): string {
  return /\/providers\/Microsoft\.App\/managedEnvironments\//i.test(scope) ? apiVersions.environment : apiVersions.registry;
}

type Outdated = (message: string, missing: string[], of: { id: string; name: string }, more?: { missingGrants: string[] }) => AzineError;

type Refused = (error: Error) => never;

/** A read of a CI role: the client, its definition's ID at the group (`at`), the role as errors and log entries name it, this version's actions and how a refused read is reported. */
type CiRoleRead = { arm: ArmClient; at: string; role: { id: string; name: string }; wanted: CiPermissions; refused: Refused };

/**
 * CI's rights check before the Plan: the CI role read in the Stage's
 * group, which its CI identity holds the role on (as `readCiSetup` reads it at
 * production's group; assumed to read the same at the Preview group), compared
 * with this version's actions, and the identity's assignment of it there with
 * the roles its condition lets it grant and remove. A run also reads its
 * CI identity's built-in roles at production's Environment and registries
 * (`checkCiGrants`). A role gone, one lacking actions, an assignment
 * gone or one whose condition holds back a role is CI_ROLE_OUTDATED naming
 * what's missing and who repairs it. A group, Environment or registry gone
 * is left to the deploy's own error for it (PREVIEW_GROUP_MISSING,
 * NOT_DEPLOYED), never worked round; a read Azure refuses is
 * PERMISSION_DENIED with the same repair.
 */
export async function checkCiRights(arm: ArmClient, place: CiRightsPlace): Promise<void> {
  const group = `/subscriptions/${place.subscription}/resourceGroups/${place.group}`;
  // The refusal's own next step, if any, gives way to this one: only an Owner of the groups repairs CI's setup.
  const fix: NextStep = { kind: "ci-update", ownerGroups: place.ownerGroups };

  const refused: Refused = (error) => {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") throw new AzineError("PERMISSION_DENIED", error.message, { next: fix, ...(error.details !== undefined && { details: error.details }), cause: error });

    throw error;
  };

  if ((await arm.get(group, apiVersions.resourceGroup, z.unknown()).catch(refused)) === null) return;

  const guid = await ciRoleGuid(place.projectId);
  const name = ciRoleName(place.projectId);
  const role = { id: `/subscriptions/${place.subscription}/providers/Microsoft.Authorization/roleDefinitions/${guid}`, name };
  const wanted = ciPermissions();
  const outdated: Outdated = (message, missing, of, more) => new AzineError("CI_ROLE_OUTDATED", message, { next: fix, details: { missing, role: of, ...more } });

  const identityId = await settledIdentity(arm, await ciIdentityChoice(place.naming, place.stage), { groupId: group, projectId: place.projectId, given: { on: group, roles: [guid] } }).catch(refused);
  const identity = nameOf(identityId);
  // The identity's tag answers its last PUT at once, unlike a role definition (observed 2026-12-06: 100 of 100 reads 2-3 s after the PUT).
  const tags = (await arm.get(identityId, apiVersions.identity, identityRead).catch(refused))?.tags ?? {};
  const current = tagValue(tags, ciRoleTag) === (await ciRoleHash(wanted));

  await checkRole({ arm, at: `${group}/providers/Microsoft.Authorization/roleDefinitions/${guid}`, role, wanted, refused }, current, outdated);

  const assignment = await arm.get(await ciAssignmentId(group, identityId, guid), apiVersions.roleAssignment, assignmentRead).catch(refused);

  if (assignment === null) throw outdated(`CI's identity ${identity} doesn't hold CI's role ${name} on ${place.group}, which this azine needs.`, [...wanted.actions, ...wanted.dataActions], role);

  const held = missingCiGrants(assignment.properties.condition).map(roleNameOf);

  if (held.length > 0) throw outdated(`CI's identity ${identity} may not grant ${held.join(", ")} on ${place.group}, which this azine needs.`, [], role, { missingGrants: held });

  await checkCiGrants(arm, place, identity, outdated);
}

/**
 * A CI role read (`read.at`) and compared with this version's actions: gone is
 * CI_ROLE_OUTDATED at once; lacking one is CI_ROLE_OUTDATED at once
 * unless `current` (the CI identity's tag names this version's role), when
 * it is read again (`whileRoleLags`) and CI_ROLE_OUTDATED only if it still
 * lacks one.
 */
async function checkRole(read: CiRoleRead, current: boolean, outdated: Outdated): Promise<void> {
  const { role, wanted } = read;
  const missing = await ciRoleMissing(read, current);

  if (missing === null) throw outdated(`CI's role ${role.name} isn't there, and this azine needs it.`, [...wanted.actions, ...wanted.dataActions], role);

  if (missing.length > 0) throw outdated(`CI's role ${role.name} lacks ${missing.join(", ")}, which this azine needs.`, missing, role);
}

/**
 * What the CI role at `read.at` lacks of `read.wanted`, null when it isn't there.
 * When `current` (the CI identity's `ciRoleTag` names this
 * version's role, so `ci update` wrote it and Azure may still answer the
 * old one), a read lacking an action is read again (`whileRoleLags`), so
 * this is what the last read lacks. A role gone at the first read, or
 * lacking an action while not `current` (an older azine's role), is not
 * waited for.
 */
export async function ciRoleMissing(read: CiRoleRead, current: boolean): Promise<string[] | null> {
  const found = await read.arm.get(read.at, roleDefinitionApiVersion, roleRead).catch(read.refused);

  if (found === null) return null;

  const lacking = missingCiActions(found.properties.permissions, read.wanted);

  return lacking.length === 0 || !current ? lacking : whileRoleLags(read, lacking);
}

/**
 * How long a CI run reads its CI role again while it lacks an action, and
 * how often: a role definition read after its PUT may answer the old one
 * for minutes, and one read that sees the new role doesn't mean the next
 * will (observed on real Azure 2026-12-04 and 2026-12-05: a CI run a few
 * minutes after `azine ci update`, whose own read had held the action
 * again, read the role without it). Learn gives no time for a
 * role definition's change ("Troubleshoot Azure RBAC" names "up to 10
 * minutes" for role assignments alone, read 2026-12-05); 5 minutes, read
 * every 10 s, as the grant wait (`grantWait`), which ci update's notice
 * ("may wait a few minutes") covers.
 */
export const ciRoleWait = { limitMs: 5 * 60_000, everyMs: 10_000 };

/**
 * Reads the CI role at `read.at` again every `ciRoleWait.everyMs` (the cloud's
 * retry wait when shorter: floci's) until it holds this version's actions
 * or `ciRoleWait.limitMs` has passed, logged as `ci.role-waiting` and,
 * once it holds them, `ci.role-settled`. Returns what the last read lacks
 * (nothing once a read held it all), or null as soon as a read finds no
 * role: a role deleted while CI waits is gone, not lagging.
 */
async function whileRoleLags(read: CiRoleRead, lacking: string[]): Promise<string[] | null> {
  const { arm, at, role, wanted, refused } = read;
  const { deps, cloud } = arm.reach;
  const until = deps.clock.now() + ciRoleWait.limitMs;
  const every = Math.min(ciRoleWait.everyMs, cloud.retryWaitMs);
  let missing = lacking;

  logCiRoleWait(deps.logger, { event: "ci.role-waiting", role: role.name, roleId: role.id, missing: lacking.join(", "), until: new Date(until).toISOString() });

  while (deps.clock.now() < until) {
    await deps.clock.sleep(every);

    const found = await arm.get(at, roleDefinitionApiVersion, roleRead).catch(refused);

    // A role gone mid-wait ends the wait.
    if (found === null) return null;

    missing = missingCiActions(found.properties.permissions, wanted);

    if (missing.length === 0) {
      logCiRoleWait(deps.logger, { event: "ci.role-settled", role: role.name, roleId: role.id });

      return missing;
    }
  }

  return missing;
}

/**
 * The log entries of a CI run's wait for its CI role (`whileRoleLags`),
 * one schema for the engine that writes them and for every reader, as the CLI's
 * line. `ci.role-waiting` as the wait starts: the role, what its read lacks
 * (its actions joined by ", ") and when the wait gives up; `ci.role-settled`
 * once a read holds this version's actions.
 */
export const ciRoleWaitEvent = z.discriminatedUnion("event", [
  z.object({ event: z.literal("ci.role-waiting"), role: z.string(), roleId: z.string(), missing: z.string(), until: z.string() }),
  z.object({ event: z.literal("ci.role-settled"), role: z.string(), roleId: z.string() }),
]);

/** A log entry of a CI run's wait for its CI role (`ciRoleWaitEvent`). */
export type CiRoleWaitEvent = z.infer<typeof ciRoleWaitEvent>;

function logCiRoleWait(logger: Logger, { event, ...fields }: CiRoleWaitEvent): void {
  logger.log("info", event, fields);
}

/**
 * A run's CI grants: the built-in roles its CI identity holds outside its
 * group at production's Environment and registries, each read by its ID.
 * One gone whose scope is there is CI_ROLE_OUTDATED naming the role; a
 * scope gone has nothing to check (the deploy's own error names it; a
 * registry named by its ID and gone is REGISTRY_NOT_FOUND here already).
 * A read Azure refuses is left unchecked:
 * production's CI identity may read nothing on a borrowed registry, and
 * the push's own error then names the right.
 */
async function checkCiGrants(arm: ArmClient, place: CiRightsPlace, identity: string, outdated: Outdated): Promise<void> {
  const registries = await ciRegistryIds(arm, { subscription: place.subscription, ...place.production });
  // Only this Stage's grants are read, so its identity's name stands for them all.
  const names = { production: identity, preview: identity, previewIdentity: identity };
  const placed = { projectId: place.projectId, names, subscription: place.subscription, productionGroup: place.production.resourceGroup, previewGroup: place.stage === "preview" ? place.group : null, location: "", environment: place.production.environment ?? null, ...registries };
  const setup = await ciSetup(placed, anyRepository);
  const unread = () => undefined;

  for (const grant of setup.grants.filter((entry) => entry.stage === place.stage)) {
    const found = await arm.get(grant.id, apiVersions.roleAssignment, assignmentRead).catch(unread);

    if (found !== null) continue;

    if ((await arm.get(grant.scope, scopeApiVersion(grant.scope), z.unknown()).catch(unread)) === null) continue;

    throw outdated(`CI's identity ${identity} doesn't hold ${grant.role.name} on ${nameOf(grant.scope)}, which this azine needs.`, [], { id: grant.roleId, name: grant.role.name });
  }
}

