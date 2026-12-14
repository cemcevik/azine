// A role assignment Azure refuses, said in plain words: which role azine
// tried to give, to which identity, on what,
// and that someone allowed to assign roles in that group must do it, or lift
// the condition on the login's role when Azure's message names one. Every
// role assignment azine writes goes through `grantRefused`: an App's or job's
// AcrPull, a Shared Environment's Reader, a Function App's Storage Blob Data
// Owner, the purge Job's AcrDelete. The dashboard reads the same error.

import { groupNameOf, nameOf } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";

import type { Operation } from "./next-step.ts";

/**
 * One role assignment azine makes: the role's name, the identity's name,
 * the scope's resource ID, and the run that makes it again.
 */
export type RoleGrant = { role: string; principal: string; scope: string; operation: Operation };

/**
 * Azure's refusal of a role assignment under an ABAC condition on the
 * login's role names it so; the same code without a condition is a login
 * with no `roleAssignments/write` at all (observed 2026-11-23).
 */
const abacCondition = /\bABAC condition\b/i;

/** The scope of a role assignment, from the assignment's resource ID: the resource it sits on. */
export function assignmentScope(assignmentId: string): string {
  return assignmentId.replace(/\/providers\/Microsoft\.Authorization\/roleAssignments\/[^/]+$/i, "");
}

/** The first half of the line: what Azure refused. */
export function roleRefused(grant: RoleGrant): string {
  return `Azure refused to give ${grant.principal} the ${grant.role} role on ${nameOf(grant.scope)}: your login may not assign roles there`;
}

/**
 * Azure's refusal of `grant` as PERMISSION_DENIED naming the role, the
 * identity and the scope (`details.role`, `details.principal`,
 * `details.scope`, beside Azure's code, status and request); any other
 * failure is returned as it is.
 */
export function grantRefused(error: Error, grant: RoleGrant): Error {
  if (!(error instanceof AzineError) || error.code !== "PERMISSION_DENIED") return error;

  const conditioned = abacCondition.test(error.message);

  return new AzineError("PERMISSION_DENIED", roleRefused(grant), {
    next: { kind: "grant-role", group: groupNameOf(grant.scope), principal: grant.principal, role: grant.role, scope: nameOf(grant.scope), conditioned, operation: grant.operation },
    details: { role: grant.role, principal: grant.principal, scope: grant.scope, ...error.details },
    cause: error,
  });
}
