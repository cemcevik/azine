import { z } from "zod";

import { ciConditionVersion, ciRoleTag, missingCiActions } from "./ci-setup.ts";
import { ciSecretNames, ciWorkflowPath } from "./ci-workflow.ts";
import { sameId } from "./arm/resources.ts";
import { isAzineTag, retagWords, tagChanges } from "./project-tags.ts";
import { madeForProject, ownerOf, tagValue } from "./plan.ts";

import type { CiIdentitySetup, CiRetiredSetup, CiRoleSetup, CiSetup, CiStage, FoundPermissions } from "./ci-setup.ts";
import type { Tags } from "./plan.ts";

// The CI Plan: what `ci init` and `ci update` would make, change or leave
// of the CI setup, a Plan apart from a deploy's. A pure function of the
// setup and what the reads found.

/**
 * A CI Plan row's kind: a CI identity, its trust rule, the CI role, an
 * identity's assignment of it, a GitHub secret a Template's workflow reads,
 * or the workflow file; and the Previews' side: the Preview group, the Preview identity and
 * its pull right; the built-in roles the CI identities get outside their
 * groups; and how Previews sign in: azine.json's `ci.signIn`, the
 * wildcard line on each registration, and the `per-preview` grant (Graph's
 * OwnedBy app role and an owner entry per registration, or the P1
 * directory role and its assignment per registration).
 */
export const ciPlanKinds = z.enum([
  "preview-group",
  "preview-identity",
  "ci-identity",
  "trust-rule",
  "ci-role",
  "ci-assignment",
  "pull-grant",
  "ci-grant",
  "sign-in",
  "redirect-uri",
  "graph-permission",
  "registration-owner",
  "directory-role",
  "role-assignment",
  "github-secret",
  "workflow",
  "app-registration",
  "sign-in-approval",
]);

export type CiPlanKind = z.infer<typeof ciPlanKinds>;

const ciPlanItemSchema = z.object({
  kind: ciPlanKinds,
  /** Whose: production's CI identity or the Previews'; the roles are both's and name none, the Previews' side's rows name `preview`. */
  stage: z.enum(["production", "preview"]).exactOptional(),
  id: z.string(),
  name: z.string(),
  /** Where an `pull-grant` or `ci-grant` row's assignment is: the resource it is on. */
  scope: z.string().exactOptional(),
  /** `delete`: a sign-in grant removed when Previews stop signing in `per-preview`; the Previews' CI identity, its trust rule and grants, and `ci.signIn`, removed as Previews go off. */
  action: z.enum(["create", "update", "keep", "delete"]),
  symbol: z.enum(["+", "~", "=", "-"]),
  /** Why a row is updated. */
  reason: z.string().exactOptional(),
  /** The Project's own tags (azine.json's `tags`) a resource is made with, or gets or has corrected where it is there. */
  tags: z.record(z.string(), z.string()).exactOptional(),
  /** For a role: the actions it lacks, as `missingCiActions` names them. */
  missing: z.array(z.string()).exactOptional(),
  /** For a sign-in row: the app registration it is on, by its name. */
  registration: z.string().exactOptional(),
  /** For an `app-registration` or `sign-in-approval` row: the Apps whose Previews sign in with it. */
  apps: z.array(z.string()).exactOptional(),
  /** For an `app-registration` row the Previews share with production: the Apps that sign in with it in production. */
  production: z.array(z.string()).exactOptional(),
});

export type CiPlanItem = z.infer<typeof ciPlanItemSchema>;

/** The CI Plan: its rows in the order they are applied (the Preview group, identities, trust rules, the roles, the assignments). */
export const ciPlanSchema = z.object({ items: z.array(ciPlanItemSchema) });

export type CiPlan = z.infer<typeof ciPlanSchema>;

/** A trust rule as ARM answers it. */
export type FoundTrustRule = { issuer: string; subject: string; audiences: string[] };

/** An assignment as ARM answers it: its role, its principal, its condition (null without one). */
export type FoundAssignment = { roleDefinitionId: string; principalId: string; condition?: string | null | undefined; conditionVersion?: string | null | undefined };

/** A CI identity as the reads found it: its service principal, its trust rule (null when gone) and its tags. */
export type FoundCiIdentity = { principalId: string; trustRule: FoundTrustRule | null; tags: Tags };

/** The CI role as the reads found it. */
export type FoundCiRole = { assignableScopes: string[]; permissions: FoundPermissions[] };

/**
 * What the reads found of the Previews' side: whether the Preview group is
 * there, the Preview identity's principal (null when gone), whether it
 * holds its pull right on the registry, and the tags of each that is there.
 */
export type FoundPreviews = { group: boolean; identity: { principalId: string } | null; pull: boolean; groupTags?: Tags | null | undefined; identityTags?: Tags | null | undefined };

/**
 * What the reads found of the Previews' CI parts `--previews off` removes:
 * the identity (null when gone; `made` when azine made it), whether its
 * trust rule and its CI role assignment are there, and the IDs of its CI
 * grants found.
 */
export type FoundRetired = { identity: { principalId: string; made: boolean } | null; trustRule: boolean; assignment: boolean; grants: string[] };

/** What the reads found of the CI setup: the role, and per CI identity the identity and its assignment, each null when gone; the Previews' side when the setup has one; each CI grant by its ID, null when gone; what goes as Previews go off. */
export type CiFound = {
  role: FoundCiRole | null;
  identities: Partial<Record<CiStage, FoundCiIdentity | null>>;
  assignments: Partial<Record<CiStage, FoundAssignment | null>>;
  previews?: FoundPreviews | undefined;
  grants?: Record<string, FoundAssignment | null> | undefined;
  retired?: FoundRetired | undefined;
};

const symbols = { create: "+", update: "~", keep: "=", delete: "-" } as const;

type Row = { kind: CiPlanKind; id: string; name: string; stage?: CiStage; scope?: string };

function row(base: Row, action: CiPlanItem["action"], extra: { reason?: string; missing?: string[]; tags?: Tags } = {}): CiPlanItem {
  return { ...base, action, symbol: symbols[action], ...extra };
}

/**
 * The tags a write merges into a resource of the setup that is there, whose
 * tags are `has`: those of `wanted` it lacks or has another value for. On
 * one azine didn't make for the Project, the CI role's alone, on an identity.
 */
export function ciTagChanges(has: Tags, wanted: Tags): Tags {
  const changes = tagChanges(has, wanted);

  return madeForProject(has, ownerOf(wanted) ?? "") ? changes : Object.fromEntries(Object.entries(changes).filter(([name]) => name.toLowerCase() === ciRoleTag));
}

/** The row of a resource with tags: created with `wanted`, updated where the one there, whose tags are `has` (null: gone), needs any written, else kept. */
function taggedRow(base: Row, wanted: Tags, has: Tags | null): CiPlanItem {
  const own = (tags: Tags) => Object.fromEntries(Object.entries(tags).filter(([name]) => !isAzineTag(name) && name.toLowerCase() !== ciRoleTag));
  const shown = (tags: Tags) => (Object.keys(own(tags)).length === 0 ? {} : { tags: own(tags) });

  if (has === null) return row(base, "create", shown(wanted));

  const changes = ciTagChanges(has, wanted);

  if (Object.keys(changes).length === 0) return row(base, "keep");

  // Its tag naming the CI role written: one naming another role, or none, is written again, after the role (applyCiPlan).
  const role = tagValue(changes, ciRoleTag) === undefined ? [] : [tagValue(has, ciRoleTag) === undefined ? "has no CI role tag" : "names another CI role"];
  const retag = retagWords({ has, retag: own(changes) });
  const reason = [...role, ...(retag === undefined ? [] : [retag])].join(", ");

  // azine's own tags alone, spelled in another case or changed by someone: left as they are.
  return reason === "" ? row(base, "keep") : row(base, "update", { reason, ...shown(changes) });
}

/** The same strings, whatever their order and case. */
function sameSet(one: readonly string[], other: readonly string[]): boolean {
  const lower = (list: readonly string[]) => [...new Set(list.map((entry) => entry.toLowerCase()))].toSorted();
  const [a, b] = [lower(one), lower(other)];

  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

/** Why a trust rule found differs from the setup's, or null when it matches. */
function trustRuleChange(wanted: CiIdentitySetup["trustRule"], found: FoundTrustRule): string | null {
  if (found.subject !== wanted.subject) return `trusts ${found.subject}`;

  if (found.issuer !== wanted.issuer) return `trusts tokens from ${found.issuer}`;

  if (!sameSet(found.audiences, wanted.audiences)) return `names the audience ${found.audiences.join(", ")}`;

  return null;
}

/** Why a role found differs from the setup's, with the actions it lacks; null when it matches. */
function roleChange(setup: CiRoleSetup, found: FoundCiRole): { reason: string; missing?: string[] } | null {
  const missing = missingCiActions(found.permissions, setup.permissions);

  if (missing.length > 0) return { reason: `lacks ${missing.join(", ")}`, missing };

  if (!sameSet(found.assignableScopes, setup.assignableScopes)) return { reason: "is assignable on other scopes" };

  const all = (pick: (entry: FoundPermissions) => string[] | undefined) => found.permissions.flatMap((entry) => pick(entry) ?? []);

  if (!sameSet(all((entry) => entry.notActions), setup.permissions.notActions)) return { reason: "its not-actions differ" };

  if (!sameSet(all((entry) => entry.actions), setup.permissions.actions) || !sameSet(all((entry) => entry.dataActions), setup.permissions.dataActions)) return { reason: "allows more than azine's CI needs" };

  return null;
}

/** A role's row: created when gone, updated when it differs, else kept. */
function roleRow(base: Row, setup: CiRoleSetup, found: FoundCiRole | null): CiPlanItem {
  const change = found === null ? null : roleChange(setup, found);

  return found === null ? row(base, "create") : change === null ? row(base, "keep") : row(base, "update", change);
}

const remade = "its identity is made again";

/** Why an assignment found differs from the setup's, or null when it matches. */
function assignmentChange(wanted: { condition: string | null; conditionVersion: string | null }, roleId: string, found: FoundAssignment, identity: { principalId: string } | null): string | null {
  // Azure doesn't move an assignment to another principal: a CI identity made again needs its assignment made again (the apply deletes and puts it).
  if (identity === null || found.principalId !== identity.principalId) return remade;

  if (!sameId(found.roleDefinitionId, roleId)) return "names another role";

  if ((found.condition ?? null) !== wanted.condition || (found.conditionVersion ?? null) !== wanted.conditionVersion) return "its condition differs";

  return null;
}

/** An assignment's row: created when gone, updated when it differs (saying why), else kept. */
function assignmentRow(base: Row, wanted: { condition: string | null; conditionVersion: string | null }, roleId: string, found: FoundAssignment | null, identity: { principalId: string } | null): CiPlanItem {
  const change = found === null ? null : assignmentChange(wanted, roleId, found, identity);

  if (found === null) return row(base, "create");

  return change === null ? row(base, "keep") : row(base, "update", { reason: change });
}

/**
 * The CI Plan from the setup and what the reads found: each identity, its
 * trust rule, the role and each assignment created when gone, updated
 * when it differs (saying why; the role naming the actions it lacks), else
 * kept. An identity gone takes its trust rule with it. With Previews on,
 * the Preview group, the Preview identity and its AcrPull are created when
 * gone, else kept. Each CI grant follows the assignments' rules, last.
 */
export function diffCiPlan(setup: CiSetup, found: CiFound): CiPlan {
  const identityRows: CiPlanItem[] = [];
  const ruleRows: CiPlanItem[] = [];
  const assignmentRows: CiPlanItem[] = [];

  for (const identity of setup.identities) {
    const { stage } = identity;
    const foundIdentity = found.identities[stage] ?? null;
    const foundAssignment = found.assignments[stage] ?? null;
    const rule = { kind: "trust-rule", id: identity.trustRule.id, name: identity.trustRule.name, stage } as const;
    const assignment = { kind: "ci-assignment", id: identity.assignment.id, name: identity.name, stage } as const;

    const identityRow = { kind: "ci-identity", id: identity.id, name: identity.name, stage } as const;

    identityRows.push(taggedRow(identityRow, identity.tags, foundIdentity?.tags ?? null));

    const foundRule = foundIdentity?.trustRule ?? null;
    const ruleChange = foundRule === null ? null : trustRuleChange(identity.trustRule, foundRule);

    if (foundRule === null) ruleRows.push(row(rule, "create"));
    else ruleRows.push(ruleChange === null ? row(rule, "keep") : row(rule, "update", { reason: ruleChange }));

    assignmentRows.push(assignmentRow(assignment, identity.assignment, setup.role.id, foundAssignment, foundIdentity));
  }

  const ciRole = roleRow({ kind: "ci-role", id: setup.role.id, name: setup.role.name }, setup.role, found.role);
  const previews = setup.previews === null ? null : previewsRows(setup, found.previews);

  const grantRows = setup.grants.map((grant) =>
    assignmentRow(
      { kind: "ci-grant", id: grant.id, name: grant.role.name, stage: grant.stage, scope: grant.scope },
      { condition: grant.condition, conditionVersion: grant.condition === null ? null : ciConditionVersion },
      grant.roleId,
      found.grants?.[grant.id] ?? null,
      found.identities[grant.stage] ?? null,
    ),
  );

  // What goes as Previews go off first, before the CI role drops the Preview group from its scopes, so no assignment is left on a scope the role no longer names: Azure refuses that narrowing, 412 RoleScopeBeingRemovedContainsAssignments, while one sits there (observed 2026-12-02).
  const retired = setup.retired === undefined ? [] : retiredRows(setup.retired, found.retired);

  return { items: [...retired, ...(previews?.first ?? []), ...identityRows, ...ruleRows, ciRole, ...assignmentRows, ...(previews?.last ?? []), ...grantRows] };
}

/**
 * The `-` rows of what `--previews off` removes, in the order they are
 * deleted: the CI role assignment, the CI grants, the trust rule, then the
 * identity, only if azine made it (a
 * brought one stays, losing only azine's grants and its trust rule).
 */
function retiredRows(retired: CiRetiredSetup, found: FoundRetired | undefined): CiPlanItem[] {
  if (found === undefined) return [];

  const { identity } = retired;
  const stage = "preview" as const;

  return [
    ...(found.assignment ? [row({ kind: "ci-assignment", id: identity.assignment.id, name: identity.name, stage }, "delete")] : []),
    ...retired.grants.filter((grant) => found.grants.includes(grant.id)).map((grant) => row({ kind: "ci-grant", id: grant.id, name: grant.role.name, stage, scope: grant.scope }, "delete")),
    ...(found.trustRule ? [row({ kind: "trust-rule", id: identity.trustRule.id, name: identity.trustRule.name, stage }, "delete")] : []),
    ...(found.identity?.made === true ? [row({ kind: "ci-identity", id: identity.id, name: identity.name, stage }, "delete")] : []),
  ];
}

/** A Previews setup's rows: the ones before production's and the grants after them. */
type PreviewsRows = { first: CiPlanItem[]; last: CiPlanItem[] };

/** The Previews' side's rows: the group and the Preview identity first, its pull right after the CI assignments. */
function previewsRows(setup: CiSetup, found: FoundPreviews | undefined): PreviewsRows {
  const previews = setup.previews;

  if (previews === null) return { first: [], last: [] };

  const stage = "preview" as const;
  const first: CiPlanItem[] = [taggedRow({ kind: "preview-group", id: previews.group.id, name: previews.group.name, stage }, previews.group.tags, found?.group === true ? (found.groupTags ?? {}) : null)];
  const last: CiPlanItem[] = [];
  const identityFound = found?.identity ?? null;

  if (previews.identity !== null) first.push(taggedRow({ kind: "preview-identity", id: previews.identity.id, name: previews.identity.name, stage }, previews.identity.tags, identityFound === null ? null : (found?.identityTags ?? {})));

  if (previews.pull !== null) last.push(row({ kind: "pull-grant", id: previews.pull.id, name: previews.identity?.name ?? "", stage, scope: previews.pull.scope }, identityFound !== null && found?.pull === true ? "keep" : "create"));

  return { first, last };
}

/** The rows that are neither Azure's nor Entra's: the workflow file and the secrets are the repository's, `ci.signIn` azine.json's. */
const outsideAzure: ReadonlySet<CiPlanKind> = new Set(["workflow", "github-secret", "sign-in"]);

/** Whether the CI Plan changes anything in Azure or Entra. */
export function ciPlanChangesAzure(plan: CiPlan): boolean {
  return plan.items.some((entry) => !outsideAzure.has(entry.kind) && entry.action !== "keep");
}

/**
 * The rows of the GitHub secrets a Template's CI reads, in the order they
 * are saved, by name alone: one is always written, as GitHub never shows
 * what it holds. `saved`: the names the repository has.
 */
export function secretPlanItems(saved: readonly string[], previews: boolean): CiPlanItem[] {
  const { tenantId, production, preview, localFile } = ciSecretNames;

  return [tenantId, production, ...(previews ? [preview] : []), localFile].map((name) => row({ kind: "github-secret", id: name, name }, saved.includes(name) ? "update" : "create"));
}

/**
 * The workflow file's row, last: made when the repository has
 * none, kept when it holds what azine writes, changed otherwise.
 * `written` is null while a CI identity the file names is still to be
 * made, its client ID unknown until then.
 */
export function workflowPlanItem(existing: string | null, written: string | null): CiPlanItem {
  const base = { kind: "workflow", id: ciWorkflowPath, name: ciWorkflowPath } as const;

  if (existing === null) return row(base, "create");

  if (written === null) return row(base, "update", { reason: "written anew for the new CI identities" });

  return existing === written ? row(base, "keep") : row(base, "update", { reason: "differs from the one azine writes" });
}
