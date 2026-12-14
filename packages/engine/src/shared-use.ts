import { whenRefused } from "./errors.ts";
import { roleAssignment, sameId, subscription as subscriptionSchema, subscriptionOf, userAssignedIdentity } from "./arm/resources.ts";
import { apiVersions } from "./api-versions.ts";
import { allowsAtSubscription } from "./rights.ts";
import { builtInRole, roleGuid } from "./roles.ts";
import { appOf, ownerOf } from "./plan.ts";

import type { ArmClient } from "./arm/client.ts";
import type { RoleAssignment } from "./arm/resources.ts";
import type { NextOwner } from "./plan.ts";

// Which Projects use a Shared registry or Environment: each Project's
// identity holds a role assignment on it, AcrPull on a registry, Reader on
// an Environment. Read from Azure like any other relationship, never from a
// tag.

/**
 * Who uses a resource: the Projects found, how many identities holding
 * azine's role on it this login can't see, and how many of those are in
 * another subscription (a platform team's registry used from a team's
 * own subscription).
 */
export type ResourceUsers = { users: NextOwner[]; unseen: number; elsewhere: number };

/** An identity resource ID, as azine writes it in the description of the assignments it makes. */
const identityId = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[^/]+$/i;

/**
 * The Projects using a resource, earliest assignment first: the distinct
 * `azine-project` of the identities holding a role assignment on the
 * resource itself (`atScope()` lists inherited ones too, which don't
 * count). Each with its App, from the identity's packed tag. An assignment
 * whose principal is no identity azine made (a person, a deleted identity)
 * names no Project.
 *
 * A login that can't list every identity in the subscription (Owner on one
 * resource group sees only that group's) looks up the identity
 * an unmatched AcrPull or Reader names in its description: gone, it is a
 * deleted identity's leftover; readable, its Project uses the resource;
 * refused, or not named, it is `unseen`, and destroy keeps the resource.
 *
 * An identity named in another subscription is in no list of this one, so
 * it is always looked up there, whatever the login lists here: readable,
 * its Project uses the resource; refused, it is `unseen` and counted in
 * `elsewhere`. Gone counts as a
 * deleted identity's leftover only where the login can read that
 * subscription: one it has no role in may answer 404 too (not observed:
 * SubscriptionNotFound or AuthorizationFailed).
 */
export async function resourceUsers(arm: ArmClient, subscription: string, resourceId: string): Promise<ResourceUsers> {
  const [assignments, identities] = await Promise.all([
    arm.list(`${resourceId}/providers/Microsoft.Authorization/roleAssignments?$filter=atScope()`, apiVersions.roleAssignment, roleAssignment),
    arm.list(`/subscriptions/${subscription}/providers/Microsoft.ManagedIdentity/userAssignedIdentities`, apiVersions.identity, userAssignedIdentity),
  ]);

  const byPrincipal = new Map<string, Record<string, string> | "unseen">(identities.map((identity) => [identity.properties.principalId, identity.tags ?? {}]));

  const direct = assignments
    .filter((assignment) => assignment.properties.scope.toLowerCase() === resourceId.toLowerCase())
    .toSorted((a, b) => createdAt(a.properties.createdOn) - createdAt(b.properties.createdOn));

  const unmatched = direct.filter((assignment) => !byPrincipal.has(assignment.properties.principalId) && couldBeAzineGrant(assignment));

  // An identity named in another subscription is in no list of this one.
  const inAnotherSubscription = (assignment: RoleAssignment) => {
    const named = namedIdentityId(assignment);

    return named !== null && !sameId(subscriptionOf(named) ?? "", subscription);
  };

  const here = unmatched.filter((assignment) => !inAnotherSubscription(assignment));
  const lookedUp = here.length > 0 && !(await listsEveryIdentity(arm, subscription)) ? unmatched : unmatched.filter(inAnotherSubscription);

  await Promise.all(
    lookedUp.map(async (assignment) => {
      const found = await namedIdentity(arm, assignment, subscription);

      if (found !== null) byPrincipal.set(assignment.properties.principalId, found);
    }),
  );

  const users = new Map<string, NextOwner>();
  const unseen = new Set<string>();
  const unseenElsewhere = new Set<string>();

  for (const assignment of direct) {
    const { principalId } = assignment.properties;
    const tags = byPrincipal.get(principalId);

    if (tags === "unseen") {
      unseen.add(principalId);

      if (inAnotherSubscription(assignment)) unseenElsewhere.add(principalId);

      continue;
    }

    const projectId = tags === undefined ? null : ownerOf(tags);

    if (tags !== undefined && projectId !== null && !users.has(projectId)) users.set(projectId, { projectId, app: appOf(tags) });
  }

  return { users: [...users.values()], unseen: unseen.size, elsewhere: unseenElsewhere.size };
}

/** An assignment an azine identity could hold: AcrPull, Repository Reader (a registry in ABAC mode) or Reader, to a service principal (a person's or a group's never is). */
function couldBeAzineGrant({ properties }: RoleAssignment): boolean {
  const role = roleGuid(properties.roleDefinitionId);

  return (properties.principalType ?? "ServicePrincipal") === "ServicePrincipal" && (role === builtInRole.acrPull.id || role === builtInRole.repositoryReader.id || role === builtInRole.reader.id);
}

/** Whether the subscription's identity list holds every identity: the login can read identities at the subscription. Rights it can't read count as no. */
function listsEveryIdentity(arm: ArmClient, subscription: string): Promise<boolean> {
  return allowsAtSubscription(arm, subscription, "Microsoft.ManagedIdentity/userAssignedIdentities/read");
}

/** The identity an assignment's description names, as azine writes it; null when it names none. */
function namedIdentityId({ properties: { description } }: RoleAssignment): string | null {
  return description !== undefined && description !== null && identityId.test(description) ? description : null;
}

/**
 * The tags of the identity an assignment's description names; null when
 * it is gone (or made again, a new principal), "unseen" when it can't be
 * read or none is named. One in another subscription is gone only where
 * the login can read that subscription.
 */
async function namedIdentity(arm: ArmClient, assignment: RoleAssignment, subscription: string): Promise<Record<string, string> | "unseen" | null> {
  const named = namedIdentityId(assignment);

  if (named === null) return "unseen";

  const identity = await whenRefused(arm.get(named, apiVersions.identity, userAssignedIdentity), "refused" as const);

  if (identity === "refused") return "unseen";

  if (identity === null) {
    const itsSubscription = subscriptionOf(named) ?? "";

    if (sameId(itsSubscription, subscription)) return null;

    const found = await whenRefused(arm.get(`/subscriptions/${itsSubscription}`, apiVersions.subscription, subscriptionSchema.pick({ subscriptionId: true })), "refused" as const);

    return found === null || found === "refused" ? "unseen" : null;
  }

  return identity.properties.principalId === assignment.properties.principalId ? (identity.tags ?? {}) : null;
}

/** When an assignment was made, as a number to order by: its digits of a second vary, so its text doesn't sort. One without a time comes last. */
function createdAt(createdOn: string | null | undefined): number {
  const time = Date.parse(createdOn ?? "");

  return Number.isNaN(time) ? Number.MAX_SAFE_INTEGER : time;
}
