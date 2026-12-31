import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { policyAssignment, provider } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";

import type { ArmClient } from "./arm/client.ts";

// The tag rules read from the policies themselves, for a subscription where
// Azure's policy service (Microsoft.PolicyInsights) isn't registered: its
// restrictions API then answers that nothing is required, although Azure
// refuses the writes all the same (observed 2026-12-27). azine never
// registers it. Only Azure's own four "Require a tag…" policies are
// recognised; what a custom policy asks for can't be told from here.

export type PolicyAssignment = z.infer<typeof policyAssignment>;

/** The policy assignments that hold at a scope, a subscription or a resource group, those above it included; "unreadable" when the login may not list them. */
export type AssignmentsRead = { scope: string; assignments: PolicyAssignment[] | "unreadable" };

/** The reads of the policies that a login needs, beside the assignments' (Learn, "Azure permissions for Management and governance", Microsoft.Authorization, read 2026-12-27). */
export const tagPolicyReads: readonly string[] = ["Microsoft.Authorization/policySetDefinitions/read", "Microsoft.Authorization/policyExemptions/read"];

/**
 * Azure's built-in policies that refuse a write over a tag, by definition
 * ID: what each covers, and whether it asks for one value (Learn, "Assign
 * policy definitions for tag compliance"; parameters and effect:
 * https://github.com/Azure/azure-policy, built-in-policies/policyDefinitions/Tags;
 * both read 2026-12-27).
 */
const requireTagPolicies = new Map<string, { on: "groups" | "resources"; valued: boolean }>([
  ["96670d01-0a4d-4649-9c89-2d3abc0a5025", { on: "groups", valued: false }],
  ["8ce3da23-7156-49e4-b145-24f95f9dcb46", { on: "groups", valued: true }],
  ["871b6d14-10aa-478d-b590-94f262ecfa99", { on: "resources", valued: false }],
  ["1e30110a-5ceb-460c-a204-c1c3969c6d62", { on: "resources", valued: true }],
]);

const builtInPrefix = "/providers/microsoft.authorization/";

/** The built-in "Require a tag…" policy a definition ID names. */
function requireTagPolicy(definitionId: string) {
  const id = definitionId.toLowerCase();

  return id.startsWith(`${builtInPrefix}policydefinitions/`) ? requireTagPolicies.get(id.split("/").at(-1) ?? "") : undefined;
}

/** An assignment that refuses nothing: Azure only reports on it, or enforces it for the resources enrolled in it alone. */
const isEnforced = ({ properties }: PolicyAssignment) => (properties.enforcementMode ?? "Default").toLowerCase() === "default";

/**
 * Whether an assignment may require a tag: one of the four built-in
 * policies, or a custom policy or initiative. None of Azure's own other
 * policies and initiatives does: no built-in initiative holds one of the
 * four (https://github.com/Azure/azure-policy, searched 2026-12-27).
 */
export function mayRequireTag(assignment: PolicyAssignment): boolean {
  const { policyDefinitionId } = assignment.properties;

  return isEnforced(assignment) && (requireTagPolicy(policyDefinitionId) !== undefined || !policyDefinitionId.toLowerCase().startsWith(builtInPrefix));
}

/** The enforced assignments at a scope; null where there is none (a group that doesn't exist yet). */
async function assignmentsIn(arm: ArmClient, scope: string): Promise<PolicyAssignment[] | "unreadable" | null> {
  return arm.list(`${scope}/providers/Microsoft.Authorization/policyAssignments?$filter=atScope()`, apiVersions.policyAssignment, policyAssignment).catch((error: Error) => {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return "unreadable" as const;

    if (error instanceof AzineError && error.details?.status === 404) return null;

    throw error;
  });
}

/**
 * The policy assignments that bind what goes into `group`, read there with
 * `atScope()`: those at the group and above it. While the group doesn't
 * exist, or none is named, the subscription's: they bind a new group.
 * (Unfiltered, ARM also lists those on groups inside the subscription.)
 */
export async function assignmentsAt(arm: ArmClient, subscription: string, group: string | null): Promise<AssignmentsRead> {
  const subscriptionScope = `/subscriptions/${subscription}`;
  const groupScope = `${subscriptionScope}/resourceGroups/${group ?? ""}`;
  const atGroup = group === null ? null : await assignmentsIn(arm, groupScope);

  if (atGroup !== null) return { scope: groupScope, assignments: atGroup };

  // The subscription itself is never missing: ARM answers that read as a refusal.
  return { scope: subscriptionScope, assignments: (await assignmentsIn(arm, subscriptionScope)) ?? "unreadable" };
}

/** Null for a read Azure refused or couldn't answer; anything else (no network) is thrown. */
export function unanswered(error: Error): null {
  if (error instanceof AzineError && error.details?.status !== undefined) return null;

  throw error;
}

/** Whether the policy service is registered in the subscription, so that its answers count; null when the login can't tell. */
export async function policyServiceRegistered(arm: ArmClient, subscription: string): Promise<boolean | null> {
  const found = await arm.get(`/subscriptions/${subscription}/providers/Microsoft.PolicyInsights`, apiVersions.provider, provider).catch(unanswered);

  return found === null ? null : found.registrationState.toLowerCase() === "registered";
}

/** One "Require a tag…" policy as assigned; `reference`: its name inside the initiative that was assigned, "" for one assigned on its own. */
export type TagPolicy = { assignmentId: string; notScopes: string[]; on: "groups" | "resources"; tag: string; value?: string; reference: string };

const parameterValues = z.record(z.string(), z.object({ value: z.json().optional() })).nullish();

/** An initiative: the policies it holds, and its own parameters' defaults (Learn, "Policy Set Definitions - Get"). */
const policySet = z.object({
  properties: z.object({
    parameters: z.record(z.string(), z.object({ defaultValue: z.json().optional() })).nullish(),
    policyDefinitions: z.array(z.object({ policyDefinitionId: z.string(), policyDefinitionReferenceId: z.string().nullish(), parameters: parameterValues })),
  }),
});

const text = z.string().min(1);

/** A field of a JSON object by its name in any case, as Azure reads parameter names. */
function named<T>(fields: Record<string, T> | null | undefined, name: string): T | undefined {
  return Object.entries(fields ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

/** A policy's rule from its definition's ID and its parameters, each read by `parameter`: "unknown" where one can't be told, null for another policy. */
function ruleOf(definitionId: string, parameter: (name: string) => string | undefined): Pick<TagPolicy, "on" | "tag" | "value"> | "unknown" | null {
  const policy = requireTagPolicy(definitionId);

  if (policy === undefined) return definitionId.toLowerCase().startsWith(builtInPrefix) ? null : "unknown";

  const tag = parameter("tagName");
  const value = policy.valued ? parameter("tagValue") : undefined;

  if (tag === undefined || (policy.valued && value === undefined)) return "unknown";

  return { on: policy.on, tag, ...(value !== undefined && { value }) };
}

/**
 * The policies of a custom initiative that require a tag. A parameter there
 * is a plain value or `[parameters('<name>')]`, the initiative's own, given
 * by the assignment or its default; any other expression isn't worked out.
 */
async function rulesInSet(arm: ArmClient, assignment: PolicyAssignment): Promise<{ rule: ReturnType<typeof ruleOf>; reference: string }[]> {
  const set = await arm.get(assignment.properties.policyDefinitionId, apiVersions.policySetDefinition, policySet).catch(unanswered);

  if (set === null) return [{ rule: "unknown", reference: "" }];

  return set.properties.policyDefinitions.map(({ policyDefinitionId, policyDefinitionReferenceId, parameters }) => {
    const parameter = (name: string) => {
      const written = text.safeParse(named(parameters, name)?.value).data;

      if (written === undefined || !written.startsWith("[")) return written;

      // Two brackets are how a template writes a value that starts with one.
      if (written.startsWith("[[")) return written.slice(1);

      const own = /^\[\s*parameters\(\s*'([^']+)'\s*\)\s*\]$/i.exec(written)?.[1];

      return own === undefined ? undefined : text.safeParse(named(assignment.properties.parameters, own)?.value ?? named(set.properties.parameters, own)?.defaultValue).data;
    };

    return { rule: ruleOf(policyDefinitionId, parameter), reference: policyDefinitionReferenceId ?? "" };
  });
}

/**
 * The tag policies among these assignments, those in initiatives included.
 * `complete` is false when an assignment may ask for more than was
 * recognised: a custom policy, an initiative the login can't read, an
 * assignment narrowed or changed by selectors or overrides (Learn, "Azure
 * Policy assignment structure"), or one that excludes a management group, as
 * which subscriptions are in that can't be told here.
 */
export async function tagPoliciesIn(arm: ArmClient, assignments: readonly PolicyAssignment[]): Promise<{ policies: TagPolicy[]; complete: boolean }> {
  const read = await Promise.all(
    assignments.map(async (assignment) => {
      if (!mayRequireTag(assignment)) return [];

      const { policyDefinitionId, parameters, notScopes, resourceSelectors, overrides } = assignment.properties;
      const adjusted = (resourceSelectors ?? []).length > 0 || (overrides ?? []).length > 0 || (notScopes ?? []).some((scope) => !scope.toLowerCase().startsWith("/subscriptions/"));
      const isSet = /\/policySetDefinitions\/[^/]+$/i.test(policyDefinitionId);
      const direct = () => [{ rule: ruleOf(policyDefinitionId, (name) => text.safeParse(named(parameters, name)?.value).data), reference: "" }];
      const rules = adjusted ? [{ rule: "unknown" as const, reference: "" }] : isSet ? await rulesInSet(arm, assignment) : direct();

      return rules.map((entry) => ({ ...entry, assignmentId: assignment.id, notScopes: notScopes ?? [] }));
    }),
  );

  const found = read.flat();

  return {
    policies: found.flatMap(({ rule, ...where }) => (rule === null || rule === "unknown" ? [] : [{ ...where, ...rule }])),
    complete: !found.some(({ rule }) => rule === "unknown"),
  };
}

/** What an assignment doesn't apply to for a while, or for good (Learn, "Azure Policy exemption structure"). */
const policyExemption = z.object({
  id: z.string(),
  properties: z.object({
    policyAssignmentId: z.string(),
    policyDefinitionReferenceIds: z.array(z.string()).nullish(),
    expiresOn: z.string().nullish(),
  }),
});

export type PolicyExemption = z.infer<typeof policyExemption>;

/** The exemptions in force at a scope and above it; null when they can't be read. */
export async function exemptionsAt(arm: ArmClient, scope: string): Promise<PolicyExemption[] | null> {
  const found = await arm.list(`${scope}/providers/Microsoft.Authorization/policyExemptions?$filter=atScope()`, apiVersions.policyExemption, policyExemption).catch(unanswered);
  const now = arm.reach.deps.clock.now();

  return found?.filter(({ properties }) => properties.expiresOn === null || properties.expiresOn === undefined || !(Date.parse(properties.expiresOn) <= now)) ?? null;
}

/** The scope something is assigned at, from its ID. */
const scopeOf = (id: string) => id.toLowerCase().split("/providers/microsoft.authorization/policy")[0] ?? "";

const isWithin = (id: string, scope: string) => `${id.toLowerCase()}/`.startsWith(`${scope.toLowerCase()}/`);

/**
 * Whether what is assigned at `scope`, listed for a group or for the
 * subscription it is in, reaches the group: a resource group's own reaches
 * that group alone, and what is listed from above reaches every one.
 */
const reaches = (scope: string, group: string) => !scope.startsWith("/subscriptions/") || isWithin(group, scope);

/**
 * The policies that hold for `group`'s resources, or with `on: "groups"` for
 * the group itself. One with an exemption is left out, even where the
 * exemption's selectors narrow it to some resources or people: azine would
 * otherwise ask for a tag that may not be required.
 */
export function policiesFor(policies: readonly TagPolicy[], exemptions: readonly PolicyExemption[], group: string, on: TagPolicy["on"]): TagPolicy[] {
  const isExempt = (policy: TagPolicy) =>
    exemptions.some(({ id, properties }) => {
      const references = properties.policyDefinitionReferenceIds ?? [];

      return (
        properties.policyAssignmentId.toLowerCase() === policy.assignmentId.toLowerCase() &&
        reaches(scopeOf(id), group) &&
        (references.length === 0 || references.some((reference) => reference.toLowerCase() === policy.reference.toLowerCase()))
      );
    });

  return policies.filter((policy) => policy.on === on && reaches(scopeOf(policy.assignmentId), group) && !policy.notScopes.some((scope) => isWithin(group, scope)) && !isExempt(policy));
}
