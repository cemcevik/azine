import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { nameOf } from "./arm/resources.ts";
import { apiVersionOf } from "./infrastructure.ts";
import { takesTags } from "./plan.ts";
import { hasValueEach, tagOn, valuesFrom } from "./project-tags.ts";
import { allowedByBoth, tagOfField } from "./tag-names.ts";
import { assignmentsAt, exemptionsAt, mayRequireTag, policiesFor, policyServiceRegistered, tagPoliciesIn, unanswered } from "./tag-policies.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Json } from "./http/send.ts";
import type { Plan } from "./plan.ts";
import type { ProjectTags } from "./project-tags.ts";
import type { Stage } from "./stage.ts";
import type { AssignmentsRead, TagPolicy } from "./tag-policies.ts";

// The tags an organisation's Azure Policy requires on what a deploy makes,
// asked of Azure's policy restrictions API before anything is written: it
// answers for built-in and custom rules alike, inside initiatives too, and
// leaves out rules that aren't enforced (observed 2026-12-27; Learn, "Policy
// Restrictions - Check At Resource Group Scope"). Where Azure's policy service
// isn't registered, that API says nothing is required, and the policies
// themselves are read instead (tag-policies.ts).

/** A tag the organisation's rules require, with the values they allow where they limit them. */
export type RequiredTag = { name: string; allowed?: string[] };

/**
 * What the rules require of what the Plan has for production (`tags`), and
 * of a Project's Previews: of what the Plan has for them, and as far as
 * production's rules say, one assigned to a resource group holding in that
 * group alone, as the Previews have their own. A Preview deploy leaves
 * production's resources alone, so its `tags` is empty. `complete` is false
 * when a rule may be missing: some read was refused or failed, or a custom
 * policy holds where the policy service can't be asked about it.
 */
export type RequiredTags = { stage: Stage["kind"]; tags: RequiredTag[]; previews: RequiredTag[]; complete: boolean };

/** A required tag the Project has no usable value for: `value` is the one it has, which the rule doesn't allow. */
export type MissingTag = RequiredTag & { value?: string };

/** A missing tag as a production deploy settles it: one value for production and Previews (`both`), or the value of the one Stage that lacks it. `onPreviews`: the values the rules allow the Previews, where they limit them. */
export type TagToSettle = MissingTag & { on: "both" | "production" | "preview"; onPreviews?: string[] };

const restrictionsRead = z.object({
  fieldRestrictions: z
    .array(
      z.object({
        field: z.string().nullish(),
        restrictions: z.array(z.object({ policy: z.object({ policyAssignmentId: z.string().nullish() }).nullish(), result: z.string().nullish(), policyEffect: z.string().nullish(), values: z.array(z.string()).nullish() })).nullish(),
      }),
    )
    .nullish(),
});

export type Restrictions = z.infer<typeof restrictionsRead>;

/** Asking which rules hold for a resource: a POST whose right is a read (Learn, "Azure permissions for Management and governance", Microsoft.PolicyInsights, read 2026-12-27). */
export const policyRestrictionsAction = "Microsoft.PolicyInsights/checkPolicyRestrictions/read";

/** A resource group's type, as a policy names it (observed 2026-12-27: `Microsoft.Resources/resourceGroups` isn't it). */
const groupType = "Microsoft.Resources/subscriptions/resourceGroups";

/**
 * The tags these answers require, each once whatever its case, sorted by
 * name. Only rules that deny count: one that appends or modifies adds its tag
 * itself. Rules that limit the same tag allow the values they share;
 * where they share none no value satisfies them, and the first rule's list
 * stands.
 */
export function requiredIn(answers: readonly Restrictions[]): RequiredTag[] {
  const found = new Map<string, RequiredTag>();

  for (const { field, restrictions } of answers.flatMap((answer) => answer.fieldRestrictions ?? [])) {
    const name = tagOfField(field ?? "");

    if (name === null) continue;

    for (const { result, policyEffect, values } of restrictions ?? []) {
      if (result?.toLowerCase() !== "required" || policyEffect?.toLowerCase() !== "deny") continue;

      const known = found.get(name.toLowerCase()) ?? { name };
      const allowed = allowedByBoth(known.allowed, values ?? undefined);

      found.set(name.toLowerCase(), { name: known.name, ...(allowed !== undefined && { allowed }) });
    }
  }

  return [...found.values()].toSorted((one, other) => one.name.toLowerCase().localeCompare(other.name.toLowerCase()));
}

/** An answer without the rules assigned to one resource group. */
export function everywhere(answer: Restrictions): Restrictions {
  const isGroups = (assignment: string | null | undefined) => /^\/subscriptions\/[^/]+\/resourceGroups\//i.test(assignment ?? "");

  return { fieldRestrictions: (answer.fieldRestrictions ?? []).map((entry) => ({ ...entry, restrictions: (entry.restrictions ?? []).filter(({ policy }) => !isGroups(policy?.policyAssignmentId)) })) };
}

/** A resource's type and name by its ID, a child's with its parent's (`zone/link`); null for an ID that isn't a resource's. */
function typeAndName(id: string): { type: string; name: string } | null {
  const [, provider] = /\/providers\/([^/]+\/.+)$/i.exec(id) ?? [];
  const [namespace, ...rest] = (provider ?? "").split("/");

  if (namespace === undefined || rest.length < 2 || rest.length % 2 !== 0) return null;

  return { type: [namespace, ...rest.filter((_, index) => index % 2 === 0)].join("/"), name: rest.filter((_, index) => index % 2 === 1).join("/") };
}

/** A question for Azure about a resource in `group`, or the group itself (`on`); `forPreviews`: about one that takes the Previews' values. */
type Asked = { scope: string; body: Json; group: string; on: TagPolicy["on"]; forPreviews: boolean };

/**
 * The question about `resource`. Azure answers one without the resource's
 * API version with 400 and names no rule (observed 2026-12-28), so it names
 * the version azine writes that kind of resource with.
 */
const askAbout = (scope: string, group: string, resource: { type: string; name: string; apiVersion: string }, forPreviews: boolean): Asked => ({
  scope,
  group,
  on: resource.type === groupType ? "groups" : "resources",
  forPreviews,
  body: { resourceDetails: { apiVersion: resource.apiVersion, resourceContent: { type: resource.type, name: resource.name } }, pendingFields: [{ field: "tags" }] },
});

/** What is read of a Plan to know its required tags. */
type TaggedPlan = Pick<Plan, "subscription" | "items"> & { stage: Pick<Stage, "kind"> };

/**
 * What to ask for the Plan's items: each kind of resource once, at its
 * group, or at the subscription while the group isn't there. A new resource
 * group is asked for at the subscription by its name: without it, or at a
 * group that doesn't exist, Azure names no rule (observed 2026-12-27).
 */
function questionsFor(plan: TaggedPlan): Asked[] {
  const subscription = `/subscriptions/${plan.subscription}`;
  const groups = plan.items.filter((item) => item.kind === "resource-group" || item.kind === "preview-group");
  const isNew = (group: string) => groups.some((item) => item.action === "create" && item.id.toLowerCase() === group.toLowerCase());
  const asked = new Map<string, Asked>();

  const ask = (scope: string, group: string, resource: { type: string; name: string; apiVersion: string }, key: string, forPreviews: boolean) => {
    const at = `${scope} ${key} ${String(forPreviews)}`.toLowerCase();

    if (!asked.has(at)) asked.set(at, askAbout(scope, group, resource, forPreviews));
  };

  for (const item of plan.items) {
    const from = valuesFrom(item, plan.stage.kind);

    if (item.ownership !== "owned" || item.action === "delete" || !takesTags(item.kind) || from === null) continue;

    if (groups.includes(item)) {
      // Each group on its own: a rule may match on the name.
      ask(item.action === "create" ? subscription : item.id, item.id, { type: groupType, name: item.name, apiVersion: apiVersions.resourceGroup }, item.name, from === "preview");
      continue;
    }

    const resource = typeAndName(item.id);
    const group = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+/i.exec(item.id)?.[0];

    if (resource !== null && group !== undefined) ask(isNew(group) ? subscription : group, group, { ...resource, apiVersion: apiVersionOf(item.kind) }, resource.type, from === "preview");
  }

  return [...asked.values()];
}

/** The question's answer as the policies themselves give it, in the restrictions API's own form. */
function answerOf(policies: readonly TagPolicy[]): Restrictions {
  return {
    fieldRestrictions: policies.map(({ assignmentId, tag, value }) => ({
      field: `tags['${tag}']`,
      restrictions: [{ policy: { policyAssignmentId: assignmentId }, result: "Required", policyEffect: "Deny", ...(value !== undefined && { values: [value] }) }],
    })),
  };
}

/** A question's answer, and whether it names every rule there may be. */
type Answered = { answer: Restrictions; complete: boolean };

/** The policies as they answer a question, each scope's assignments and exemptions read once and only when asked for. */
function policyReader(arm: ArmClient, subscription: string, held: AssignmentsRead | undefined) {
  const assignments = new Map<string, Promise<AssignmentsRead["assignments"]>>();
  const policies = new Map<string, ReturnType<typeof tagPoliciesIn>>();
  const exemptions = new Map<string, ReturnType<typeof exemptionsAt>>();

  const once = <T>(kept: Map<string, Promise<T>>, scope: string, read: () => Promise<T>) => {
    const found = kept.get(scope.toLowerCase()) ?? read();

    kept.set(scope.toLowerCase(), found);

    return found;
  };

  // What was read at a group holds what is assigned above it too, so it answers for the subscription.
  const isHeld = (scope: string) => held !== undefined && `${held.scope.toLowerCase()}/`.startsWith(`${scope.toLowerCase()}/`);

  const assignmentsOf = (scope: string) =>
    once(assignments, scope, async () => {
      if (held !== undefined && isHeld(scope)) return held.assignments;

      const group = /\/resourceGroups\/([^/]+)$/i.exec(scope)?.[1] ?? null;

      return (await assignmentsAt(arm, subscription, group).catch(unanswered))?.assignments ?? "unreadable";
    });

  const answer = async ({ scope, group, on }: Asked): Promise<Answered> => {
    const nothing = { answer: {}, complete: false };
    const assigned = await assignmentsOf(scope);

    // An empty list is also what a login gets that can't see the assignments at the subscription (observed 2026-11-08).
    if (assigned === "unreadable" || assigned.length === 0) return nothing;

    const found = await once(policies, scope, () => tagPoliciesIn(arm, assigned));

    if (found.policies.length === 0) return { answer: {}, complete: found.complete };

    const exempt = await once(exemptions, scope, () => exemptionsAt(arm, scope));

    // A tag may be exempt: azine doesn't ask for one the organisation may not require.
    return exempt === null ? nothing : { answer: answerOf(policiesFor(found.policies, exempt, group, on)), complete: found.complete };
  };

  return { assignmentsOf, answer };
}

/**
 * The answers to these questions. Reads alone. Where a policy assigned there
 * may require a tag, whether the policy service is registered is read first:
 * not registered, its API says nothing is required, so the policies
 * themselves are read, as they are where the login may not ask the API.
 */
async function answersTo(arm: ArmClient, subscription: string, questions: readonly Asked[], held?: AssignmentsRead): Promise<(Answered & Pick<Asked, "forPreviews">)[]> {
  const policies = policyReader(arm, subscription, held);
  const assigned = await Promise.all([...new Set(questions.map(({ scope }) => scope))].map(policies.assignmentsOf));
  // With no such policy the API's answer is right either way; with none that can be read it is all there is.
  const registered = !assigned.some((list) => list !== "unreadable" && list.some(mayRequireTag)) || (await policyServiceRegistered(arm, subscription));

  return Promise.all(
    questions.map(async (question) => {
      const { scope, body, forPreviews } = question;
      const answer = registered === false ? null : await arm.post(`${scope}/providers/Microsoft.PolicyInsights/checkPolicyRestrictions`, apiVersions.policyRestrictions, body, restrictionsRead).catch(unanswered);

      if (answer !== null && registered === true) return { answer, complete: (answer.fieldRestrictions ?? []).length > 0 || (await policies.assignmentsOf(scope)) !== "unreadable", forPreviews };

      const own = await policies.answer(question);

      return { answer: { fieldRestrictions: [...(answer?.fieldRestrictions ?? []), ...(own.answer.fieldRestrictions ?? [])] }, complete: own.complete, forPreviews };
    }),
  );
}

/**
 * The tags the organisation's rules require on what the Plan makes or
 * owns. `held`: the assignments the Plan has read already. What can't be
 * read leaves `complete` false and stops nothing: Azure still refuses a
 * write that breaks a rule.
 */
export async function requiredTags(arm: ArmClient, plan: TaggedPlan, held?: AssignmentsRead): Promise<RequiredTags> {
  const answered = await answersTo(arm, plan.subscription, questionsFor(plan), held);

  return {
    stage: plan.stage.kind,
    tags: requiredIn(answered.flatMap(({ answer, forPreviews }) => (forPreviews ? [] : [answer]))),
    previews: requiredIn(answered.map(({ answer, forPreviews }) => (forPreviews ? answer : everywhere(answer)))),
    complete: answered.every(({ complete }) => complete),
  };
}

/** The tags the rules require on a new resource group `name`, each with the assignment that requires it; none where no rule can be read. */
export async function tagsForGroup(arm: ArmClient, subscription: string, name: string): Promise<(RequiredTag & { policy: string })[]> {
  const scope = `/subscriptions/${subscription}`;
  const answers = (await answersTo(arm, subscription, [askAbout(scope, `${scope}/resourceGroups/${name}`, { type: groupType, name, apiVersion: apiVersions.resourceGroup }, false)])).map(({ answer }) => answer);

  const policyOf = (tag: string) =>
    answers
      .flatMap(({ fieldRestrictions }) => fieldRestrictions ?? [])
      .filter(({ field }) => tagOfField(field ?? "")?.toLowerCase() === tag.toLowerCase())
      .flatMap(({ restrictions }) => restrictions ?? [])
      .find(({ policyEffect }) => policyEffect?.toLowerCase() === "deny")?.policy?.policyAssignmentId ?? "";

  return requiredIn(answers).map((tag) => ({ ...tag, policy: nameOf(policyOf(tag.name)) }));
}

/** The value of a rule that allows a single one: there is nothing to choose. */
export function onlyValue(tag: RequiredTag): string | undefined {
  return tag.allowed?.length === 1 ? tag.allowed[0] : undefined;
}

/** The required tags the Project's own tags don't settle on the Stage: those without a value, and those whose value the rule doesn't allow. */
export function missingTags<T extends RequiredTag>(required: readonly T[], own: ProjectTags, stage: Stage["kind"]): (T & { value?: string })[] {
  return required.flatMap((tag): (T & { value?: string })[] => {
    const value = tagOn(own, tag.name, stage);

    if (value === undefined) return [tag];

    return tag.allowed === undefined || tag.allowed.includes(value) ? [] : [{ ...tag, value }];
  });
}

/**
 * What to settle of the tags Azure refused a resource over, `stage` the side
 * whose values it is made with: one value for both Stages, unless the
 * Project has one for each, or production's stands and the Previews' was
 * refused. A tag that has another, usable value by now is left out: the
 * resource was sent without it.
 */
export function refusedToSettle(refused: readonly MissingTag[], own: ProjectTags, stage: Stage["kind"]): TagToSettle[] {
  return refused.flatMap(({ name, value, allowed }): TagToSettle[] => {
    const current = tagOn(own, name, stage);

    if (current !== undefined && current !== value && allowed?.includes(current) !== false) return [];

    const alone = hasValueEach(own, name) || (stage === "preview" && tagOn(own, name, "production") !== undefined);

    return [{ name, ...(value !== undefined && { value }), ...(allowed !== undefined && { allowed }), on: alone ? stage : "both" }];
  });
}

/**
 * What a deploy has to settle, a tag at a time: one value for production and
 * Previews, unless the Project has a value for each, or the rules refuse its
 * one value on Previews alone. A Preview deploy asks for both where the
 * Project has no value at all, so production's next deploy has one.
 */
export function tagsToSettle(required: Pick<RequiredTags, "stage" | "tags" | "previews">, own: ProjectTags): TagToSettle[] {
  const production = missingTags(required.tags, own, "production");
  const previews = missingTags(required.previews, own, "preview");
  const named = (tags: readonly MissingTag[], name: string) => tags.find((tag) => tag.name.toLowerCase() === name.toLowerCase());
  const names = [...production, ...previews.filter((tag) => named(production, tag.name) === undefined)].map((tag) => tag.name);

  return names
    .toSorted((one, other) => one.toLowerCase().localeCompare(other.toLowerCase()))
    .flatMap((name): TagToSettle[] => {
      const missing = named(production, name);
      const missingOnPreviews = named(previews, name);
      const onPreviews = required.previews.find((tag) => tag.name.toLowerCase() === name.toLowerCase())?.allowed;
      const limited = onPreviews !== undefined && { onPreviews };

      if (missing !== undefined && !hasValueEach(own, name)) return [{ ...missing, on: "both", ...limited }];

      if (required.stage === "preview" && missingOnPreviews !== undefined && tagOn(own, name, "production") === undefined && !hasValueEach(own, name)) return [{ ...missingOnPreviews, on: "both", ...limited }];

      return [...(missing === undefined ? [] : [{ ...missing, on: "production" as const }]), ...(missingOnPreviews === undefined ? [] : [{ ...missingOnPreviews, on: "preview" as const, ...limited }])];
    });
}
