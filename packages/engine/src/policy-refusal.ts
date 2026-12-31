import { z } from "zod";

import { nameOf } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";
import { allowedByBoth, tagFlag, tagOfField } from "./tag-names.ts";

import type { ErrorDetails } from "./errors.ts";
import type { Json } from "./http/send.ts";

// What Azure Policy's refusal of a write says (`403
// RequestDisallowedByPolicy`): one `PolicyViolation` per policy, with the
// expressions it evaluated, which name the tag, whether it is missing or has
// a value the policy doesn't allow, and the values it does (observed
// 2026-12-27; Learn, "Details of the policy definition effect deny"). A
// refusal that tags alone settle is TAG_REQUIRED, any other POLICY_DENIED.

/** A tag a refused resource needs: `value` is the one it was sent with, when that is what the policy refuses. */
export type RefusedTag = { name: string; value?: string; allowed?: string[]; policy: string };

/** A policy that refused a write, and where it is assigned. */
export type DenyingPolicy = { name: string; assignment: string; scope: string };

/** What TAG_REQUIRED's details hold of the refusal, the flag that sets each tag among them. */
export const tagRefusalSchema = z.object({
  resource: z.string(),
  tags: z.array(z.object({ name: z.string(), value: z.string().exactOptional(), allowed: z.array(z.string()).exactOptional(), policy: z.string(), flag: z.string() })),
});

export type TagRefusal = z.infer<typeof tagRefusalSchema>;

const evaluated = z.object({ result: z.string().nullish(), path: z.string().nullish(), expression: z.string().nullish(), operator: z.string().nullish(), expressionValue: z.json().optional(), targetValue: z.json().optional() });

const violation = z.object({
  type: z.literal("PolicyViolation"),
  info: z.object({
    policyDefinitionName: z.string().nullish(),
    policyDefinitionDisplayName: z.string().nullish(),
    policyAssignmentName: z.string().nullish(),
    policyAssignmentScope: z.string().nullish(),
    evaluationDetails: z.object({ evaluatedExpressions: z.array(evaluated).nullish() }).nullish(),
  }),
});

type Violation = z.infer<typeof violation>["info"];

const texts = z.union([z.array(z.string()), z.string().transform((value) => [value])]);

/** What an expression says a tag needs; null for one that isn't about a tag, or that a value can't settle (a tag that mustn't be there). */
function needOf(expression: z.infer<typeof evaluated>): Omit<RefusedTag, "policy"> | null {
  const name = tagOfField(expression.path ?? expression.expression ?? "");

  if (name === null) return null;

  const held = expression.result?.toLowerCase() !== "false";
  const operator = expression.operator?.toLowerCase();

  if (operator === "exists") return String(expression.targetValue).toLowerCase() === "false" ? { name } : null;

  const value = z.string().safeParse(expression.expressionValue).data;
  // A deny holds when the tag isn't one of the values: `notIn` and `notEquals` held, `in` and `equals` didn't (their `not`).
  const allows = held ? operator === "notin" || operator === "notequals" : operator === "in" || operator === "equals";
  const allowed = allows ? texts.safeParse(expression.targetValue).data : undefined;

  return { name, ...(value !== undefined && { value }), ...(allowed !== undefined && { allowed }) };
}

/** The tags that settle one policy's violation; none for a policy about something else. */
function tagsIn(info: Violation): RefusedTag[] {
  const needed = new Map<string, RefusedTag>();

  for (const expression of info.evaluationDetails?.evaluatedExpressions ?? []) {
    const need = needOf(expression);

    if (need !== null) needed.set(need.name.toLowerCase(), { ...needed.get(need.name.toLowerCase()), ...need, policy: policyOf(info).name });
  }

  return [...needed.values()];
}

function policyOf(info: Violation): DenyingPolicy {
  return { name: info.policyDefinitionDisplayName ?? info.policyDefinitionName ?? "", assignment: info.policyAssignmentName ?? "", scope: info.policyAssignmentScope ?? "" };
}

/** Each tag once, whatever its case: two policies on one allow the values they share. */
function eachOnce(tags: readonly RefusedTag[]): RefusedTag[] {
  const found = new Map<string, RefusedTag>();

  for (const tag of tags) {
    const known = found.get(tag.name.toLowerCase());
    const allowed = allowedByBoth(known?.allowed, tag.allowed);

    found.set(tag.name.toLowerCase(), { ...tag, ...known, ...(allowed !== undefined && { allowed }) });
  }

  return [...found.values()];
}

const listed = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`);

/** How many allowed values the message names; `details` has all of them. */
export const shownValues = 10;

/** TAG_REQUIRED for the resource `id`, `details` being what else is known of the refusal. */
export function tagRequired(id: string, tags: readonly RefusedTag[], details: ErrorDetails, retryable = false): AzineError {
  const missing = tags.flatMap((tag) => (tag.value === undefined ? [tag.name] : []));
  const wrong = tags.flatMap((tag) => (tag.value === undefined ? [] : [`${tag.name}=${tag.value}${tag.allowed !== undefined && tag.allowed.length <= shownValues ? ` (allowed: ${tag.allowed.join(", ")})` : ""}`]));

  const why = [
    ...(missing.length === 0 ? [] : [`requires the ${missing.length === 1 ? "tag" : "tags"} ${listed(missing)}`]),
    ...(wrong.length === 0 ? [] : [`doesn't allow ${listed(wrong)}`]),
  ].join(" and ");

  return new AzineError("TAG_REQUIRED", `Azure refused ${nameOf(id)}: your organisation ${why}`, {
    details: { ...details, resource: id, tags: tags.map((tag) => ({ ...tag, flag: tagFlag("--tag", tag.name, "<value>") }) satisfies Record<string, Json>) },
    retryable,
  });
}

/** POLICY_DENIED for the resource `id`. */
export function policyDenied(id: string, policies: readonly DenyingPolicy[], message: string, details: ErrorDetails, cause?: Error): AzineError {
  return new AzineError("POLICY_DENIED", message, { details: { ...details, resource: id, policies: [...policies] }, ...(cause !== undefined && { cause }) });
}

/** The resource a write is about: a write of its tags alone goes to a path under it. */
const resourceOf = (path: string) => path.replace(/\/providers\/Microsoft\.Resources\/tags\/default$/i, "");

/** Azure's policy refusal of a write to `path`, as the error a caller acts on; `details` goes first in the error's. Without a violation to read, Azure's own message stands. */
export function policyRefusal(path: string, refused: { message: string; additionalInfo?: readonly unknown[] | undefined }, details: ErrorDetails): AzineError {
  const id = resourceOf(path);

  const violations = (refused.additionalInfo ?? []).flatMap((entry) => {
    const read = violation.safeParse(entry);

    return read.success ? [read.data.info] : [];
  });

  const byPolicy = violations.map((info) => tagsIn(info));

  if (byPolicy.length > 0 && byPolicy.every((tags) => tags.length > 0)) return tagRequired(id, eachOnce(byPolicy.flat()), details);

  const policies = violations.map((info) => policyOf(info));
  const names = policies.map((policy) => `"${policy.name}"`);

  return policyDenied(id, policies, names.length === 0 ? refused.message : `Azure refused ${nameOf(id)}: the ${names.length === 1 ? "policy" : "policies"} ${listed(names)} ${names.length === 1 ? "doesn't" : "don't"} allow it`, details);
}
